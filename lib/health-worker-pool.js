/**
 * 会话巡检的工作线程池（2026-11-28，0.3.2 起；0.3.4 补生命周期）。
 *
 * 为什么要有它：整轮扫描 10630ms 里，解压占 6514ms（61%）、JSONL 解析占 4002ms（38%），
 * 读盘只有 113ms（1%）。所以「按偏移只读」省不到东西，真正要做的是把解压+解析搬出主线程。
 * 实测依据（.cache/probe-event-loop-lag.mjs，100ms 采样）：静止时事件循环延迟 max 22.4ms；
 * 扫描期间只采到 8 个样本、p95/p99/max 全部 11386ms —— 主线程被整体卡住 11.4 秒。
 *
 * 设计取舍：
 * - 常驻一个 worker，不每轮新建。增量状态（每个会话解到第几个字节）必须跨轮活着，
 *   否则每轮都是从零解压，取不到增量带来的收益。
 * - worker 只做「读 + 解压 + 解析 + 汇总」，不碰标题和复读台账——那两样要靠宿主 ctx，
 *   留在主线程补（合计约 6ms，不值得搬）。
 * - 起不来或中途崩了，scan 返回 null（绝不抛），调用方据 null 决定退避还是退回同步。
 *
 * 0.3.4 修的三处（Codex 复核指出，均已实测复现）：
 * 1. error 事件以前置 broken=true 就**永久**不再 spawn，而 exit 只清 worker 能重建；
 *    两条失败路径行为不一致，一次抛错等于线程功能瘫痪到重启。现在两者都只是「本代结束」，
 *    重新 spawn 受退避闸控制。
 * 2. 取消（dispose）与失败以前都 resolve(null)，调用方分不清「主动卸载」与「线程坏了」，
 *    卸载后还会退回同步扫 6 秒并写快照。现在取消返回 {cancelled:true}，差异显式带出。
 * 3. 没有超时：线程卡死在一次 postMessage 上，调用方永远等不到。现在按 timeoutMs 兜底。
 */
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const WORKER_URL = new URL('./health-worker.js', import.meta.url);

/** 退避基数与上限：连续失败 n 次后，下次允许重建的时间 = 基数 × 2^(n-1)，封顶上限。 */
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 10 * 60_000;

/** 单次扫描超时兜底：正常一轮 1.7–3 秒（55 会话），给到 2 分钟足够宽松。 */
export const SCAN_TIMEOUT_MS = 120_000;

/** 第 n 次连续失败后的退避毫秒数（n 从 1 起）。 */
export function backoffMs(failures) {
  const n = Math.max(1, Math.floor(Number(failures) || 1));
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, n - 1));
}

/**
 * 建一个扫描器。返回 { scan(params), dispose(), isBroken(), stats() }。
 *
 * scan 永不 reject：
 *   - 正常拿到结果 → 返回 worker 回包对象
 *   - 线程不可用/正在退避/超时/崩溃 → 返回 null（调用方据此决定退回同步）
 *   - 已卸载（取消） → 返回 {cancelled:true}（调用方据此**不要**退回同步）
 *
 * 为什么不直接 resolve(null) 表示取消：调用方拿 null 会走「线程坏了→同步兜底」分支，
 * 而卸载后再同步扫一遍既没意义（插件都卸了）又会白卡 6 秒并把快照写脏。
 */
export function createWorkerScanner({
  log = () => {},
  now = () => Date.now(),
  timeoutMs = SCAN_TIMEOUT_MS,
  // 0.3.4：可注入的建线程函数，只为测试能造 error/exit 两种失败。
  // 为什么必须能注入：health-worker.js:15-28 把 message 处理整段包在 try/catch 里，
  // 异常都转成 {ok:false} 回包，往真线程投坏参数永远触发不了 'error' 事件。
  createWorker = () => new Worker(fileURLToPath(WORKER_URL)),
} = {}) {
  let worker = null;
  let seq = 0;
  let disposed = false;
  // 连续失败次数 + 下次允许重建的时刻（用注入的 now，便于测试固定时钟）。
  let failures = 0;
  let nextAttemptAt = 0;
  let lastError = '';
  let spawns = 0;
  const pending = new Map();

  function failAll(reason, cancelled) {
    for (const [, p] of pending) {
      if (p.timer) clearTimeout(p.timer);
      p.resolve(cancelled ? { cancelled: true } : null);
    }
    pending.clear();
    if (reason) log('工作线程不可用：' + reason);
  }

  /** 记一次失败：连续失败数 +1，并按退避算出下次可重建时刻。 */
  function recordFailure(reason) {
    failures += 1;
    lastError = String(reason || '');
    nextAttemptAt = now() + backoffMs(failures);
    log('工作线程失败第 ' + failures + ' 次（' + lastError + '），' + Math.round(backoffMs(failures) / 1000) + ' 秒后再试');
  }

  /** 一次扫描成功：清零失败计数，退避闸随即解除。 */
  function recordSuccess() {
    failures = 0;
    nextAttemptAt = 0;
    lastError = '';
  }

  function spawn() {
    const w = createWorker();
    spawns += 1;
    // unref：宿主退出时不必等它；正在跑的 scan 仍会正常回消息。
    w.unref?.();
    w.on('message', (msg) => {
      const p = pending.get(msg?.id);
      if (!p) return;
      pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.ok) {
        recordSuccess();
        p.resolve(msg);
      } else {
        // 线程活着但这一轮算坏了：记一次失败（触发退避），本次返回 null。
        recordFailure('扫描失败：' + msg.error);
        p.resolve(null);
      }
    });
    w.on('error', (e) => {
      // 0.3.4：以前这里置 broken=true 永久瘫痪；现在只是「本代结束」，重建受退避闸控制。
      if (worker === w) worker = null;
      recordFailure(String((e && e.message) || e));
      failAll(null, false);
    });
    w.on('exit', () => {
      // 非主动 dispose 的退出 = 崩了。下次 scan 按退避闸决定何时重建（增量状态丢失，代价一轮全量）。
      if (worker === w) worker = null;
      if (disposed) return;
      recordFailure('工作线程已退出');
      failAll(null, false);
    });
    return w;
  }

  function ensure() {
    if (disposed) return null;
    if (!worker) {
      // 退避闸：还没到下次可试时刻就不重建，本轮直接拿到 null。
      if (now() < nextAttemptAt) return null;
      try {
        worker = spawn();
      } catch (e) {
        recordFailure('启动失败：' + String((e && e.message) || e));
        return null;
      }
    }
    return worker;
  }

  function scan(params) {
    if (disposed) return Promise.resolve({ cancelled: true });
    const w = ensure();
    if (!w) return Promise.resolve(null);
    const id = ++seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        recordFailure('扫描超时 ' + Math.round(timeoutMs / 1000) + ' 秒');
        // 超时说明线程卡住了，直接换一代，别让它继续占着。
        const dead = worker;
        worker = null;
        try {
          dead?.terminate?.();
        } catch {
          /* ignore */
        }
        resolve(null);
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, timer });
      try {
        w.postMessage({ type: 'scan', id, ...params });
      } catch (e) {
        pending.delete(id);
        clearTimeout(timer);
        recordFailure('投递任务失败：' + String((e && e.message) || e));
        worker = null;
        resolve(null);
      }
    });
  }

  function dispose() {
    disposed = true;
    const w = worker;
    worker = null;
    // 取消与失败必须分开：调用方见 cancelled 就不再退回同步。
    failAll('已卸载', true);
    if (w) {
      try {
        w.terminate();
      } catch {
        /* 卸载期报错不影响别的插件 */
      }
    }
  }

  return {
    scan,
    dispose,
    isBroken: () => failures > 0,
    // 诊断用：调用方与测试都用它判断退避闸是否生效，别去读私有变量。
    stats: () => ({ disposed, failures, nextAttemptAt, lastError, spawns, pending: pending.size, hasWorker: worker !== null, backoffMs: failures > 0 ? backoffMs(failures) : 0 }),
  };
}
