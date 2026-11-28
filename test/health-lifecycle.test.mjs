import test from 'node:test';
import assert from 'node:assert/strict';

import { createWorkerScanner, backoffMs, BACKOFF_BASE_MS, BACKOFF_MAX_MS } from '../lib/health-worker-pool.js';

// 2026-11-28 0.3.4：工作线程生命周期。
// Codex 复核要求「超时 / 失败(error) / dispose 取消」三类分开测——它们的返回值语义不同：
//   失败 → null（调用方可退回同步）
//   取消 → {cancelled:true}（调用方**不得**退回同步）
// 这三类以前全塌成 null，卸载后还会同步扫 6 秒把快照写脏。
//
// 为什么用假 worker 造 error/exit：health-worker.js:15-28 把 message 处理整段包在 try/catch 里，
// 任何参数错误都转成 {ok:false} 回包，往真线程投坏参数永远触发不了 'error' 事件。
// 所以真 Worker 只用来测正常路径，失败路径一律用可注入的 createWorker 造。

/** 造一个可编程的假 worker：记录 postMessage，手动触发事件。 */
function fakeWorker() {
  const handlers = { message: [], error: [], exit: [] };
  return {
    posted: [],
    terminated: 0,
    unref() {},
    on(evt, fn) {
      handlers[evt].push(fn);
      return this;
    },
    postMessage(msg) {
      this.posted.push(msg);
    },
    terminate() {
      this.terminated += 1;
    },
    emit(evt, arg) {
      for (const fn of handlers[evt]) fn(arg);
    },
  };
}

/** 时钟可拨动的 now。 */
function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

test('退避：连续失败按 2 的幂增长并封顶', () => {
  assert.equal(backoffMs(1), BACKOFF_BASE_MS);
  assert.equal(backoffMs(2), BACKOFF_BASE_MS * 2);
  assert.equal(backoffMs(3), BACKOFF_BASE_MS * 4);
  assert.equal(backoffMs(99), BACKOFF_MAX_MS, '再多次也不超过上限');
});

test('error 事件不再永久瘫痪：退避到期后能重建', async () => {
  const clock = fakeClock();
  const made = [];
  const a = createWorkerScanner({
    log: () => {},
    now: clock.now,
    createWorker: () => {
      const w = fakeWorker();
      made.push(w);
      return w;
    },
  });

  // 第一次：投递后线程报 error。
  const p1 = a.scan({});
  made[0].emit('error', new Error('boom'));
  assert.equal(await p1, null, 'error 那次返回 null');
  const st1 = a.stats();
  assert.equal(st1.failures, 1);
  assert.ok(st1.nextAttemptAt > clock.now(), '应进入退避');

  // 退避期没到：不再建新线程，直接 null。
  const p2 = a.scan({});
  assert.equal(await p2, null);
  assert.equal(made.length, 1, '退避期内不得重建');

  // 拨过退避：允许重建，且这一轮能正常成功。
  clock.advance(BACKOFF_BASE_MS + 1);
  const p3 = a.scan({});
  assert.equal(made.length, 2, '退避到期后应重建');
  made[1].emit('message', { id: made[1].posted.at(-1).id, ok: true, scanned: 3, changed: 1, sessions: [] });
  const r3 = await p3;
  assert.ok(r3, '重建后应拿到结果');
  const st2 = a.stats();
  assert.equal(st2.failures, 0, '成功一次就把失败计数清零');
  assert.equal(st2.nextAttemptAt, 0);
});

test('exit 事件也走同一条退避路径（与 error 行为一致）', async () => {
  const clock = fakeClock();
  const made = [];
  const a = createWorkerScanner({
    log: () => {},
    now: clock.now,
    createWorker: () => {
      const w = fakeWorker();
      made.push(w);
      return w;
    },
  });
  const p1 = a.scan({});
  made[0].emit('exit', 1);
  assert.equal(await p1, null);
  assert.equal(a.stats().failures, 1, 'exit 与 error 一样记失败');

  const p2 = a.scan({});
  assert.equal(await p2, null);
  assert.equal(made.length, 1, '同样受退避闸约束');
  clock.advance(BACKOFF_BASE_MS + 1);
  const p3 = a.scan({});
  assert.equal(made.length, 2);
  made[1].emit('message', { id: made[1].posted.at(-1).id, ok: true, scanned: 1, changed: 0, sessions: [] });
  assert.ok(await p3);
});

test('取消与失败必须分开：dispose 返回 cancelled，失败返回 null', async () => {
  const made = [];
  const a = createWorkerScanner({
    log: () => {},
    createWorker: () => {
      const w = fakeWorker();
      made.push(w);
      return w;
    },
  });

  // 挂起一个扫描，然后 dispose：应拿到 cancelled 而不是 null。
  const hanging = a.scan({});
  a.dispose();
  assert.deepEqual(await hanging, { cancelled: true }, '卸载中的挂起请求是 cancelled');

  // 卸载后再次 scan 仍是 cancelled（不是 null，调用方不该退回同步）。
  assert.deepEqual(await a.scan({}), { cancelled: true });
  assert.equal(made[0].terminated, 1, 'dispose 应真终止线程');

  // 对照：失败场景返回 null。
  const b = createWorkerScanner({
    log: () => {},
    now: () => 1,
    createWorker: () => {
      const w = fakeWorker();
      b._w = w;
      return w;
    },
  });
  const p = b.scan({});
  b._w.emit('error', new Error('x'));
  assert.equal(await p, null, '失败是 null，与 cancelled 不同');
});

test('超时：线程不回消息就按 timeoutMs 返回 null 并换一代', async () => {
  const made = [];
  const a = createWorkerScanner({
    log: () => {},
    timeoutMs: 20,
    createWorker: () => {
      const w = fakeWorker();
      made.push(w);
      return w;
    },
  });
  const t0 = Date.now();
  const r = await a.scan({});
  const cost = Date.now() - t0;
  assert.equal(r, null, '超时应返回 null（不是 cancelled）');
  assert.ok(cost >= 15, '应真的等过超时阈值，实际 ' + cost + 'ms');
  const st = a.stats();
  assert.equal(st.failures, 1, '超时算一次失败，进退避');
  assert.equal(made[0].terminated, 1, '超时后应终止卡住的线程');
  assert.equal(st.hasWorker, false, '超时后不留线程句柄');
});

test('正常成功会清空失败计数与退避闸', async () => {
  const clock = fakeClock();
  const made = [];
  const a = createWorkerScanner({
    log: () => {},
    now: clock.now,
    createWorker: () => {
      const w = fakeWorker();
      made.push(w);
      return w;
    },
  });
  // 先失败一次进退避
  const p1 = a.scan({});
  made[0].emit('error', new Error('first'));
  await p1;
  assert.equal(a.stats().failures, 1);
  clock.advance(BACKOFF_BASE_MS + 1);
  // 再成功一次
  const p2 = a.scan({});
  made[1].emit('message', { id: made[1].posted.at(-1).id, ok: true, scanned: 2, changed: 0, sessions: [] });
  await p2;
  const st = a.stats();
  assert.equal(st.failures, 0);
  assert.equal(st.nextAttemptAt, 0, '退避闸应解除');
});

test('继任 Worker 成功后，前一代迟到的 exit 不会重新触发退避', async (t) => {
  const clock = fakeClock();
  const retired = fakeWorker();
  const active = fakeWorker();
  const workers = [retired, active];
  const scanner = createWorkerScanner({ now: clock.now, createWorker: () => workers.shift() });
  t.after(() => scanner.dispose());

  const first = scanner.scan({});
  retired.emit('error', new Error('first'));
  assert.equal(await first, null);
  clock.advance(BACKOFF_BASE_MS);

  const recovered = scanner.scan({});
  active.emit('message', { id: active.posted[0].id, ok: true });
  assert.ok(await recovered);
  retired.emit('exit', 1);
  assert.equal(scanner.stats().failures, 0);
  assert.equal(scanner.stats().nextAttemptAt, 0);

  const next = scanner.scan({});
  assert.equal(active.posted.length, 2);
  active.emit('message', { id: active.posted[1].id, ok: true });
  assert.ok(await next);
});
