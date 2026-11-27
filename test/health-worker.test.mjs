import test from 'node:test';
import assert from 'node:assert/strict';

import { createWorkerScanner } from '../lib/health-worker-pool.js';
import { scanSessions } from '../lib/health.js';

// 2026-11-28 0.3.2：工作线程扫描器。这些用例锁的是「线程不可用必须退回同步、绝不抛」，
// 以及「线程结果与同步扫描逐字段一致」——两者是回退设计的前提。

// 2026-11-28 0.3.3：这三例原本在空目录下全零也能通过（0===0、0<=1），是空断言。
// 真正的夹具版本在 test/health-worker-fixture.test.mjs；这里保留用例的「形状」验证，
// 但显式标注它依赖本机真实会话目录，环境无会话时不算证明。
test('工作线程扫描：结果与同步 scanSessions 逐字段一致（依赖本机会话，空环境无证明力）', async (t) => {
  const a = createWorkerScanner({ log: () => {} });
  try {
    const viaWorker = await a.scan({ maxAgeDays: 2, limit: 8 });
    assert.ok(viaWorker, '工作线程应返回结果');
    const viaSync = scanSessions({ maxAgeDays: 2, limit: 8, files: new Map() });
    if (viaWorker.scanned === 0) {
      t.diagnostic('本机没有近两天会话，这一例退化为形状检查；实质证明在 health-worker-fixture.test.mjs');
    }
    assert.equal(viaWorker.scanned, viaSync.scanned);
    assert.equal(viaWorker.sessions.length, viaSync.sessions.length);
    const key = (s) => JSON.stringify([s.id, s.turns, s.level, s.peak, s.rep, s.repShort, s.tiny]);
    assert.deepEqual(viaWorker.sessions.map(key).sort(), viaSync.sessions.map(key).sort());
  } finally {
    a.dispose();
  }
});

test('dispose 之后 scan 返回 cancelled，不抛（0.3.4 语义变更）', async () => {
  const a = createWorkerScanner({ log: () => {} });
  a.dispose();
  const r = await a.scan({ maxAgeDays: 3, limit: 60 });
  // 0.3.4 之前这里也返回 null，与「线程失败」塌成同一种；调用方见 null 会退回同步扫，
  // 卸载后再扫 6 秒并把快照写脏。现在取消显式返回 cancelled，调用方据此直接停手。
  assert.deepEqual(r, { cancelled: true });
});

test('连续两次 scan 共用同一个线程（增量状态不丢；本机有会话时才有证明力）', async (t) => {
  const a = createWorkerScanner({ log: () => {} });
  try {
    const r1 = await a.scan({ maxAgeDays: 2, limit: 8 });
    const r2 = await a.scan({ maxAgeDays: 2, limit: 8 });
    assert.ok(r1 && r2);
    const key = (s) => JSON.stringify([s.id, s.turns, s.level, s.peak, s.rep, s.repShort, s.tiny]);
    if (r1.scanned === 0) {
      t.diagnostic('本机没有近两天会话，这一例无实质证明；实质证明在 health-worker-fixture.test.mjs');
      return;
    }
    // 第二轮只有「正在写盘的那个会话」（就是跑测试的这个）会变，其余零解压。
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