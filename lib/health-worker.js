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

parentPort.on('message', (msg) => {
  if (msg?.type !== 'scan') return;
  try {
    const out = scanSessions({
      home: msg.home,
      maxAgeDays: msg.maxAgeDays,
      limit: msg.limit,
      files,
      stallMs: msg.stallMs,
      // 2026-11-28 0.3.5.2：观察窗由主线程定（= 定时器周期），线程只负责透传。
      // 不传时 scanSessions 用默认 300 秒，行为与旧版一致。

    });
    parentPort.postMessage({ id: msg.id, ok: true, ...out });
  } catch (e) {
    parentPort.postMessage({ id: msg.id, ok: false, error: String((e && e.message) || e) });
  }
});