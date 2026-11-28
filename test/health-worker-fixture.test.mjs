import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { scanSessions, createSessionHealth } from '../lib/health.js';
import { createWorkerScanner } from '../lib/health-worker-pool.js';

// 2026-11-28 0.3.3：这些夹具替换原来的空断言。
// 旧的两例（结果与同步一致 / 两轮零解压）在空目录下全零也能通过，证明不了任何事。
// 现在写入两份真实 zstd 会话，锁「首扫 2 → 热扫 0 → 追加 1」三段，并断言轮数真的从 1 变 2。

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-fixture-'));
const WS = '--fixture--';

/** 造一行 assistant/message，reasoning 里带若干短行（让 ingest 有东西可数）。 */
function turnLine(turn, shorts) {
  const reasoning = Array.from({ length: shorts }, () => '好。').join('\n');
  return JSON.stringify({
    type: 'assistant/message',
    data: { turn, message: { content: [{ type: 'reasoning', text: reasoning }] } },
  });
}

function turnStart(turn) {
  return JSON.stringify({ type: 'turn/start', data: { turn } });
}

/** 写一个会话文件；frame 是若干段文本，每段压成一帧（模拟流式追加）。 */
function writeSession(id, frames) {
  const dir = path.join(HOME, 'sessions', WS, id);
  fs.mkdirSync(dir, { recursive: true });
  const buf = Buffer.concat(frames.map((t) => zlib.zstdCompressSync(Buffer.from(t, 'utf8'))));
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), buf);
  return dir;
}

/** 追加一帧到已有会话文件末尾。 */
function appendFrame(id, text) {
  const file = path.join(HOME, 'sessions', WS, id, 'session.v4.jsonl.zstd');
  fs.appendFileSync(file, zlib.zstdCompressSync(Buffer.from(text, 'utf8')));
}

const bodyA = turnStart(1) + '\n' + turnLine(1, 3) + '\n';
const bodyB = turnStart(1) + '\n' + turnLine(1, 2) + '\n';

test('夹具：首扫 2 → 热扫 0 → 追加后 1，且轮数真的变多', () => {
  writeSession('sess-a', [bodyA]);
  writeSession('sess-b', [bodyB]);
  const files = new Map();

  const r1 = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files });
  assert.equal(r1.scanned, 2, '两份夹具都应被扫到');
  assert.equal(r1.changed, 2, '首扫两份都要解压');
  assert.ok(r1.sessions.length === 2, '应返回两个会话');
  assert.ok(r1.sessions.every((s) => s.turns >= 1), '每个会话至少一轮');

  const r2 = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files });
  assert.equal(r2.changed, 0, '文件没长应零解压');
  assert.equal(r2.sessions.length, 2, '热扫仍要看得到两个会话');

  // 追加第二轮：这份会话的轮数应该从 1 变 2，另一份不动
  appendFrame('sess-a', turnStart(2) + '\n' + turnLine(2, 2) + '\n');
  const r3 = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files });
  assert.equal(r3.changed, 1, '只有增长的那一份要解压');
  const a = r3.sessions.find((s) => s.id === 'sess-a');
  const b = r3.sessions.find((s) => s.id === 'sess-b');
  assert.equal(a.turns, 2, '追加后轮数应变 2（证明是从旧偏移续解，不是重头丢数据）');
  assert.equal(b.turns, 1, '未增长的会话轮数不变');
});

test('夹具：工作线程结果与同步逐字段一致（非空）', async () => {
  const a = createWorkerScanner({ log: () => {} });
  try {
    const viaWorker = await a.scan({ home: HOME, maxAgeDays: 3, limit: 10 });
    assert.ok(viaWorker, '工作线程应返回结果');
    const viaSync = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files: new Map() });
    assert.equal(viaWorker.scanned, 2, '夹具非空，不能靠 0 === 0 过关');
    assert.equal(viaWorker.changed, 2, '首扫线程也应解压两份');
    assert.equal(viaWorker.sessions.length, viaSync.sessions.length);
    const key = (s) => JSON.stringify([s.id, s.turns, s.level]);
    assert.deepEqual(viaWorker.sessions.map(key).sort(), viaSync.sessions.map(key).sort());
  } finally {
    a.dispose();
  }
});

test('夹具：线程内增量状态跨两轮保持（第二轮零解压）', async () => {
  const a = createWorkerScanner({ log: () => {} });
  try {
    const r1 = await a.scan({ home: HOME, maxAgeDays: 3, limit: 10 });
    assert.equal(r1.changed, 2, '首轮线程要解压两份');
    const r2 = await a.scan({ home: HOME, maxAgeDays: 3, limit: 10 });
    assert.equal(r2.changed, 0, '夹具不再增长，第二轮必须零解压（这才是跨轮保持的证据）');
    assert.equal(r2.sessions.length, 2);
  } finally {
    a.dispose();
  }
});

test('lastScan 诊断：同步记 sync、线程记 async、scanId 递增、generation 稳定', async () => {
  const engine = createSessionHealth({ wsDir: path.join(HOME, 'cache-a'), home: HOME, log: () => {} });
  try {
    const syncResult = engine.scan();
    const s1 = engine.lastScan();
    assert.equal(s1.via, 'sync', '主线程同步扫必须记 sync');
    assert.equal(s1.scanId, 1, '第一次扫描 scanId 应为 1');
    assert.equal(s1.ok, true);
    assert.equal(s1.at, syncResult.at, 'lastScan.at 要与快照 at 对得上');
    assert.equal(s1.scanned, syncResult.scanned, '诊断里的 scanned 不能另算一套');

    const asyncResult = await engine.scanAsync();
    assert.ok(asyncResult, '工作线程应返回结果');
    const s2 = engine.lastScan();
    assert.equal(s2.via, 'async', '工作线程扫描必须记 async —— 这是 0.3.2 之前读不出来的信息');
    assert.equal(s2.scanId, 2, 'scanId 应递增');
    assert.equal(s2.at, asyncResult.at);

    assert.equal(engine.generation(), s1.generation, '同一实例的 generation 不能变');
    assert.ok(engine.generation() && engine.generation().length >= 3, 'generation 应非空');
  } finally {
    engine.dispose();
  }
});

test('同步和 Worker 发布的快照都保留会话坏帧诊断', async (t) => {
  const dir = writeSession('sess-damaged', [bodyA]);
  const badFrame = Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(24, 0x5a)]);
  fs.appendFileSync(path.join(dir, 'session.v4.jsonl.zstd'), badFrame);
  appendFrame('sess-damaged', turnStart(2) + '\n' + turnLine(2, 2) + '\n');

  const engine = createSessionHealth({ cacheDir: path.join(HOME, 'cache-damaged'), home: HOME });
  t.after(() => engine.dispose());
  const sync = engine.scan();
  const async = await engine.scanAsync();

  for (const snapshot of [sync, async]) {
    const row = snapshot.sessions.find((s) => s.id === 'sess-damaged');
    assert.equal(row.turns, 2);
    assert.equal(row.diagState, 'partial');
    assert.equal(row.skippedFrames, 1);
  }
  assert.deepEqual(async.sessions, sync.sessions);
  assert.deepEqual(async.summary, sync.summary);
  assert.deepEqual(async.diagnostics, sync.diagnostics);
  assert.deepEqual(JSON.parse(fs.readFileSync(engine.statePath, 'utf8')), async);
});

// 2026-11-28 审计 D4：原来用 test('cleanup') 当 after —— 那是「多一个用例」不是「跑完清理」，
// 用例顺序或 --test-only 一变就漏删临时目录。改成真正的 after 钩子。
test.after(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
});
