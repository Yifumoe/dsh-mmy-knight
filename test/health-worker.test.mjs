import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { createWorkerScanner } from '../lib/health-worker-pool.js';
import { scanSessions } from '../lib/health.js';

// 2026-11-28 0.4.0（五路审计 D-1/D-2）：这四例以前不传 home，直读真实 ~/.dsh。
// 后果：本机会话在长、或换台机器，就变成「同一个文件 4 过 / 3 过 1 红」——
// 审计连续跑三次拿到 164/163/162 三个结果，红的个数每次都不同。
// 现在一律用临时 HOME + 自造 zstd 会话，断言全是硬值，空环境也会红而不是静默通过。

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-worker-'));
const WS = '--worker--';
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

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
function writeSession(id, frames) {
  const dir = path.join(HOME, 'sessions', WS, id);
  fs.mkdirSync(dir, { recursive: true });
  const buf = Buffer.concat(frames.map((t) => zlib.zstdCompressSync(Buffer.from(t, 'utf8'))));
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), buf);
}

writeSession('worker-a', [turnStart(1) + '\n' + turnLine(1, 4) + '\n']);
writeSession('worker-b', [turnStart(1) + '\n' + turnLine(1, 2) + '\n']);

test('工作线程扫描：与同步 scanSessions 逐字段一致', async () => {
  const a = createWorkerScanner({ log: () => {} });
  try {
    const viaWorker = await a.scan({ home: HOME, maxAgeDays: 3, limit: 10 });
    assert.ok(viaWorker, '工作线程应返回结果');
    assert.equal(viaWorker.scanned, 2, '两份夹具都应被扫到（空环境必须红，不能 0===0 静默通过）');
    const viaSync = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files: new Map() });
    assert.equal(viaWorker.scanned, viaSync.scanned);
    assert.equal(viaWorker.changed, viaSync.changed);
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
  const r = await a.scan({ home: HOME, maxAgeDays: 3, limit: 60 });
  assert.deepEqual(r, { cancelled: true });
});

test('连续两次 scan 共用同一个线程：第二轮零解压', async () => {
  const a = createWorkerScanner({ log: () => {} });
  try {
    const r1 = await a.scan({ home: HOME, maxAgeDays: 3, limit: 10 });
    const r2 = await a.scan({ home: HOME, maxAgeDays: 3, limit: 10 });
    assert.equal(r1.scanned, 2);
    assert.equal(r2.scanned, 2);
    // 硬断言：夹具这一轮没被写过，所以第二轮必须零解压。
    // 以前写 r2.changed <= 1，在 0 的情况下也成立，是空断言。
    assert.equal(r2.changed, 0, '第二轮应零解压，实际 ' + r2.changed);
    assert.equal(r1.sessions.length, r2.sessions.length);
  } finally {
    a.dispose();
  }
});

test('本机不存在的 home：扫到 0 个会话且不抛', async () => {
  const a = createWorkerScanner({ log: () => {} });
  try {
    const r = await a.scan({ home: 'D:/__no_such_home__', maxAgeDays: 1, limit: 5 });
    assert.ok(r, '线程应正常回包，不是 null');
    assert.equal(r.scanned, 0, '不存在的 home 必须扫到 0 个会话');
    assert.deepEqual(r.sessions, []);
  } finally {
    a.dispose();
  }
});