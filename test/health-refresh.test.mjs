import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSessionHealth } from '../lib/health.js';

// 2026-11-28 0.3.4：引擎层 refresh 的两条语义（Codex 复核提出，均已实测复现）。
// ①in-flight 必须收在引擎层：HTTP handler 的 inflight 只合并请求，拦不到定时 tick
//   （tick 不经 handler），同一引擎连调两次 refresh 会各起一轮，白扫一遍全盘。
// ②卸载后不得退回同步：dispose 把挂起请求 resolve 掉，refresh 见空以为线程坏了，
//   于是同步扫 6.2 秒并写快照。取消必须显式带出并停手。
//
// 用 impl 注入替身扫描：真扫全盘 25 秒。注意不能靠 engine.scanAsync = ... 覆盖，
// refresh 走闭包里的函数声明，属性赋值影响不到（实测踩过）。

function makeEngine() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-r-home-'));
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-r-cache-'));
  const counter = { asyncCalls: 0, syncCalls: 0 };
  let release = null;
  const gate = () => new Promise((res) => (release = res));
  const empty = () => ({ ok: true, at: Date.now(), tookMs: 1, scanned: 0, changed: 0, summary: { total: 0, warn: 0, watch: 0, ok: 0, recentWarn: 0, recentWatch: 0, recentOk: 0 }, sessions: [] });
  const engine = createSessionHealth({
    wsDir: home,
    home,
    cacheDir: cache,
    maxAgeDays: 1,
    limit: 5,
    log: () => {},
    loadTitles: async () => new Map(),
    impl: {
      scanAsync: async () => {
        counter.asyncCalls += 1;
        await gate();
        return empty();
      },
      scan: () => {
        counter.syncCalls += 1;
        return empty();
      },
    },
  });
  return { engine, counter, release: () => release && release() };
}

test('in-flight 收在引擎层：并发两次 refresh 只起一轮扫描', async () => {
  const { engine, counter, release } = makeEngine();
  const p1 = engine.refresh('tick');
  const p2 = engine.refresh('request');
  assert.equal(p1, p2, '并发 refresh 应共享同一个 Promise');
  const st = engine.refreshStats();
  assert.equal(st.inflight, true);
  assert.equal(st.count, 1, '只应起一轮');
  release();
  const r1 = await p1;
  assert.equal(r1.via, 'async');
  assert.equal(engine.refreshStats().coalesced, 1, '第二次应记为合并');
  assert.equal(counter.asyncCalls, 1, 'scanAsync 只该被调一次');
  engine.dispose();
});

test('卸载后 refresh 返回 cancelled，不退回同步、不写快照', async () => {
  const { engine, counter } = makeEngine();
  const stateFile = engine.statePath;
  engine.dispose();
  const r = await engine.refresh('tick');
  assert.equal(r.via, 'cancelled');
  assert.equal(r.result, null);
  assert.equal(counter.asyncCalls, 0, '已卸载就不再起线程');
  assert.equal(counter.syncCalls, 0, '关键：不能退回同步扫');
  assert.equal(engine.build(), null, '不应写快照');
  assert.equal(fs.existsSync(stateFile), false, '卸载后不得写状态文件');
});

test('卸载时正在飞的那一轮结束后，后续 refresh 一律 cancelled', async () => {
  const { engine, release } = makeEngine();
  const p = engine.refresh('request');
  engine.dispose();
  release();
  await p;
  assert.equal(engine.refreshStats().disposed, true);
  const next = await engine.refresh('tick');
  assert.equal(next.via, 'cancelled');
});

test('成功一轮后 refreshStats 记下最后一条触发来源', async () => {
  const { engine, release } = makeEngine();
  const p = engine.refresh('tick');
  release();
  await p;
  const st = engine.refreshStats();
  assert.equal(st.last.trigger, 'tick');
  assert.equal(st.last.via, 'async');
  assert.equal(st.last.ok, true);
  engine.dispose();
});
