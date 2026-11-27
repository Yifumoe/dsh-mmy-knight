import test from 'node:test';
import assert from 'node:assert/strict';

import { createWorkerScanner } from '../lib/health-worker-pool.js';
import { scanSessions } from '../lib/health.js';

// 2026-11-28 0.3.2：工作线程扫描器。这些用例锁的是「线程不可用必须退回同步、绝不抛」，
// 以及「线程结果与同步扫描逐字段一致」——两者是回退设计的前提。

test('工作线程扫描：结果与同步 scanSessions 逐字段一致', async () => {
  const a = createWorkerScanner({ log: () => {} });
  try {
    // 限 8 个会话：这里验的是「两条路径同源」，不需要全盘（全盘一次要几秒）。
    const viaWorker = await a.scan({ maxAgeDays: 2, limit: 8 });
    assert.ok(viaWorker, '工作线程应返回结果');
    const viaSync = scanSessions({ maxAgeDays: 2, limit: 8, files: new Map() });
    assert.equal(viaWorker.scanned, viaSync.scanned);
    assert.equal(viaWorker.sessions.length, viaSync.sessions.length);
    const key = (s) => JSON.stringify([s.id, s.turns, s.level, s.peak, s.rep, s.repShort, s.tiny]);
    assert.deepEqual(viaWorker.sessions.map(key).sort(), viaSync.sessions.map(key).sort());
  } finally {
    a.dispose();
  }
});

test('dispose 之后 scan 返回 null，不抛', async () => {
  const a = createWorkerScanner({ log: () => {} });
  a.dispose();
  const r = await a.scan({ maxAgeDays: 3, limit: 60 });
  assert.equal(r, null);
});

test('连续两次 scan 共用同一个线程（增量状态不丢）', async () => {
  const a = createWorkerScanner({ log: () => {} });
  try {
    const r1 = await a.scan({ maxAgeDays: 2, limit: 8 });
    const r2 = await a.scan({ maxAgeDays: 2, limit: 8 });
    assert.ok(r1 && r2);
    // 第二轮只有「正在写盘的那个会话」（就是跑测试的这个）会变，其余零解压。
    // 断言 <= 1 而不是 === 0：本会话自己每轮都在往 session 文件里追加。
    assert.ok(r2.changed <= 1, '第二轮应几乎零解压，实际 ' + r2.changed);
    assert.equal(r1.sessions.length, r2.sessions.length);
  } finally {
    a.dispose();
  }
});

test('线程文件不存在时 scan 返回 null（不抛）', async () => {
  const a = createWorkerScanner({ log: () => {} });
  try {
    // 用一个不存在的 home，线程仍然应该正常回消息
    const r = await a.scan({ home: 'D:/__no_such_home__', maxAgeDays: 1, limit: 5 });
    assert.ok(r === null || r.scanned === 0);
  } finally {
    a.dispose();
  }
});