/**
 * 0.3.5.3 回归 · 真实异步路径的卸载时序（team knight-0353 / t8）。
 *
 * 复核第二轮提的 R1：异步路径上有两道卸载闸 —— lib/health.js:1112（await worker 返回后
 * 立刻判）与 :1178（写盘前复判）。两点之间没有 await，同步段插不进 dispose，
 * 所以「只有 :1112」和「只有 :1178」在行为上不可区分：这是结构性不可测，不是测试缺失，
 * 本文件不试图做单点用例。
 *
 * 本文件要钉住的是真真空：**两道同时废掉之后，真实 scanAsync 这一轮仍然不能写盘**。
 *
 * 判据为什么可能成立（读实现得到，不是猜）：
 *   · health-worker-pool.js:225-245 的 dispose() 会把 pending 里的在飞请求 resolve 成
 *     {cancelled:true}，并对 worker terminate —— 取消与「线程坏了」（null）是分开的；
 *   · lib/health.js:1115 `if (base.cancelled) return { cancelled: true }` 是第三道语义保护；
 *   · lib/health.js:1236-1237 refresh 侧还会把 cancelled 翻成 via:'cancelled'。
 * 所以本用例真正钉的是「取消语义在整条链上贯通」：哪怕 :1112/:1178 双双失守，
 * 也不许退回同步扫（via:'sync'）、不许写快照、不许推进 lastScan。
 * 变异 D（把 :1112 / :1178 / :1115 三道一起废掉）会把它打红，见交付说明。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { createSessionHealth } from '../lib/health.js';

const WS = '--fixture-async--';

function frame(turn) {
  const body =
    JSON.stringify({ type: 'turn/start', data: { turn } }) +
    '\n' +
    JSON.stringify({
      type: 'assistant/message',
      data: { turn, message: { content: [{ type: 'reasoning', text: '异步卸载用例里的一轮正常内容。' }] } },
    }) +
    '\n';
  return zlib.zstdCompressSync(Buffer.from(body, 'utf8'));
}

function seedSessions(home, count) {
  for (let i = 0; i < count; i += 1) {
    const dir = path.join(home, 'sessions', WS, 'a-' + i);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([frame(1), frame(2)]));
  }
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

test('R1：真实 scanAsync 在飞时 dispose → cancelled、不写盘、lastScan 不前进、不退回同步', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-0353-async-home-'));
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-0353-async-cache-'));
  // 会话数刻意小：真 worker 一轮几十毫秒，才抓得住「在飞」这个窗口。
  seedSessions(home, 6);

  const engine = createSessionHealth({
    wsDir: home,
    home,
    cacheDir: cache,
    log: () => {},
    loadTitles: async () => new Map(),
  });

  try {
    // 基线：先让同步路径真扫一次，落地快照 —— 后面才有「不许被覆盖」的东西可比。
    const first = engine.scan();
    assert.equal(first.ok, true, '前提：基线同步扫描必须成功');
    assert.equal(first.scanned, 6, '前提：6 个会话都要被扫到');
    const statePath = engine.statePath;
    const before = fs.readFileSync(statePath);
    const scan1 = engine.lastScan();
    assert.equal(scan1.via, 'sync', '基线那一轮的 via 必须是 sync');

    // 真实异步路径：refresh('tick') → runRefresh → scanAsync → workerScanner.scan。
    const p = engine.refresh('tick');

    // 等到「请求确实在 worker 手里」的那一刻再卸载：这才是 :1112 想挡的在飞窗口。
    let sawInflight = false;
    for (let i = 0; i < 2000; i += 1) {
      const st = engine.refreshStats();
      if (st.worker && st.worker.pending === 1) {
        sawInflight = true;
        break;
      }
      if (st.inflight !== true) break; // 这一轮已经结束了，抓不到窗口
      await sleep(1);
    }
    assert.equal(sawInflight, true, '必须真的抓到「worker 在飞」的窗口，否则这条用例证明不了什么');
    assert.equal(engine.refreshStats().worker.spawns, 1, '真线程必须被拉起来过（走的是 scanAsync，不是同步兜底）');

    engine.dispose();
    // 卸载后这一轮必须被取消语义收住。若实现把取消对象当成功结果继续拼装，
    // 这里会拿到异常（例如 base.sessions 不可迭代）—— 显式断言比裸 TypeError 说得清。
    let threw = null;
    const r = await p.catch((e) => {
      threw = e;
      return null;
    });
    assert.equal(threw, null, '卸载后不许继续拼装或写盘（实际抛出：' + (threw && threw.message) + '）');
    assert.ok(r && typeof r === 'object', '卸载后 refresh 仍须返回结果对象，不许空手而归');

    // ① 返回 cancelled，不是 null、不是退回同步的结果对象。
    assert.equal(r.via, 'cancelled', '卸载后的异步这一轮必须报 cancelled');
    assert.notEqual(r.via, 'sync', '绝不许退回同步扫（via 不能是 sync）');
    assert.equal(r.result, null, '不许把结果当成功交出去');
    assert.notEqual(r.via, 'degraded', '取消不是「线程坏了」，不许走降级分支');

    // ② 状态文件前后逐字节相同（未生成 / 未更新）。
    assert.equal(fs.existsSync(statePath), true, '前提：基线那一轮写过快照');
    const after = fs.readFileSync(statePath);
    assert.equal(Buffer.compare(before, after), 0, '卸载后状态文件必须逐字节不变');

    // ③ lastScan 的 at 与 scanId 都不前进；lastResult 还是基线那份。
    const scan2 = engine.lastScan();
    assert.equal(scan2.scanId, scan1.scanId, 'lastScan.scanId 不许前进');
    assert.equal(scan2.at, scan1.at, 'lastScan.at 不许前进');
    assert.equal(scan2.via, 'sync', 'lastScan 仍应停在基线那一轮');
    assert.equal(engine.build(), first, 'lastResult 必须还是基线那份');
    assert.equal(engine.build().at, first.at);

    // ④ 线程确实被收掉了，且不产生第二轮 spawn。
    const ws = engine.refreshStats().worker;
    assert.equal(ws.disposed, true, 'workerScanner 必须已置卸载');
    assert.equal(ws.spawns, 1, '卸载后不许再建线程');
    assert.equal(ws.hasWorker, false, '线程句柄必须已释放');
  } finally {
    try {
      engine.dispose();
    } catch {
      /* 收尾 */
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cache, { recursive: true, force: true });
  }
});

test('R1 补充：卸载后再发起 refresh 直接短路，连 threads 都不碰', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-0353-async2-home-'));
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-0353-async2-cache-'));
  seedSessions(home, 3);
  const engine = createSessionHealth({
    wsDir: home,
    home,
    cacheDir: cache,
    log: () => {},
    loadTitles: async () => new Map(),
  });
  try {
    engine.dispose();
    const r = await engine.refresh('tick');
    assert.equal(r.via, 'cancelled');
    assert.equal(r.result, null);
    assert.equal(engine.refreshStats().count, 0, '卸载后的 refresh 不该计入轮次');
    assert.equal(engine.refreshStats().worker.spawns, 0, '不该建线程');
    assert.equal(fs.existsSync(engine.statePath), false, '不该写状态文件');
  } finally {
    try {
      engine.dispose();
    } catch {
      /* 收尾 */
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cache, { recursive: true, force: true });
  }
});
