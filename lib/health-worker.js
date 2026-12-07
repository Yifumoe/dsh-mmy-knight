/**
 * 会话巡检的工作线程（2026-11-28，0.3.2）。
 *
 * 只做「列文件 + 读盘 + 解压 zstd 帧 + 解析 JSONL + 按轮汇总」。
 * 标题（要宿主 ctx）与复读台账（要缓存目录读文件，仅 6ms）留在主线程补。
 *
 * 增量状态 files 必须活在这个线程里：每轮复用「上次解到第几个字节 + 累积的轮统计」，
 * 文件没长就零解压。线程重启会丢这份状态，代价是下一轮全量重扫一次——可接受。
 */
import { parentPort } from 'node:worker_threads';
import { scanSessions } from './health.js';

const files = new Map();

// R3-10 / t2-F1，2026-12-06：函数不能跨线程结构化克隆，日志只能在 worker 里攒着、
// 随回包带回主线程补记（主线程 scanAsync 会逐条 log 出去）。200 条上限：一轮真实告警
// 是个位数，防的是坏目录 / 坏名单导致每轮几十条刷屏。
const MAX_LOGS_PER_SCAN = 200;

parentPort.on('message', (msg) => {
  if (msg?.type !== 'scan') return;
  const logs = [];
  const log = (line) => {
    if (logs.length < MAX_LOGS_PER_SCAN) logs.push(String(line));
  };
  try {
    const out = scanSessions({
      home: msg.home,
      maxAgeDays: msg.maxAgeDays,
      limit: msg.limit,
      files,
      stallMs: msg.stallMs,
      // 2026-12-06（审查 F2）：注入面与主线程 scanSessions 对齐——now/log/readdirSync/statSync
      // 都显式接收。函数不能跨线程结构化克隆（postMessage 会 DataCloneError），生产路径通常
      // 拿不到它们，worker 内只能用默认实现；这里是给可序列化替身留的口子，参数面不再少四项。
      now: typeof msg.now === 'function' ? msg.now : undefined,
      log,
      readdirSync: typeof msg.readdirSync === 'function' ? msg.readdirSync : undefined,
      statSync: typeof msg.statSync === 'function' ? msg.statSync : undefined,
      // 2026-11-28 0.3.5.2：观察窗由主线程定（= 定时器周期），线程只负责透传。
      // 不传时 scanSessions 用默认 300 秒，行为与旧版一致。

    });
    parentPort.postMessage({ id: msg.id, ok: true, ...out, logs });
  } catch (e) {
    // 失败也带日志：读盘失败前的告警（归档名单、目录）正是排查要看的。
    parentPort.postMessage({ id: msg.id, ok: false, error: String((e && e.message) || e), logs });
  }
});