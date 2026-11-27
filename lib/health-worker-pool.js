/**
 * 会话巡检的工作线程池（2026-11-28，0.3.2）。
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
 * - 起不来或中途崩了，调用方退回同步 scan()。所以这里所有失败都必须 reject 或返回 null，
 *   绝不能静默吞掉让上层以为扫完了。
 */
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const WORKER_URL = new URL('./health-worker.js', import.meta.url);

/**
 * 建一个扫描器。返回 { scan(params), dispose() }。
 * scan 永远不抛：拿不到结果就 resolve(null)，调用方据 null 退回同步路径。
 */
export function createWorkerScanner({ log = () => {} } = {}) {
  let worker = null;
  let seq = 0;
  let broken = false;
  let disposed = false;
  const pending = new Map();

  function failAll(reason) {
    for (const [, p] of pending) p.resolve(null);
    pending.clear();
    if (reason) log('工作线程不可用：' + reason);
  }

  function spawn() {
    const w = new Worker(fileURLToPath(WORKER_URL));
    // unref：宿主退出时不必等它；正在跑的 scan 仍会正常回消息。
    w.unref?.();
    w.on('message', (msg) => {
      const p = pending.get(msg?.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg);
      else {
        log('工作线程扫描失败：' + msg.error);
        p.resolve(null);
      }
    });
    w.on('error', (e) => {
      broken = true;
      worker = null;
      failAll(String((e && e.message) || e));
    });
    w.on('exit', () => {
      // 非主动 dispose 的退出 = 崩了。下次 scan 重新拉一个（增量状态丢失，代价是一轮全量）。
      if (worker === w) worker = null;
      failAll('工作线程已退出');
    });
    return w;
  }

  function ensure() {
    if (disposed || broken) return null;
    if (!worker) {
      try {
        worker = spawn();
      } catch (e) {
        broken = true;
        log('工作线程启动失败：' + String((e && e.message) || e));
        return null;
      }
    }
    return worker;
  }

  function scan(params) {
    const w = ensure();
    if (!w) return Promise.resolve(null);
    const id = ++seq;
    return new Promise((resolve) => {
      pending.set(id, { resolve });
      try {
        w.postMessage({ type: 'scan', id, ...params });
      } catch (e) {
        pending.delete(id);
        broken = true;
        log('投递扫描任务失败：' + String((e && e.message) || e));
        resolve(null);
      }
    });
  }

  function dispose() {
    disposed = true;
    const w = worker;
    worker = null;
    failAll('已卸载');
    if (w) {
      try {
        w.terminate();
      } catch {
        /* 卸载期报错不影响别的插件 */
      }
    }
  }

  return { scan, dispose, isBroken: () => broken };
}