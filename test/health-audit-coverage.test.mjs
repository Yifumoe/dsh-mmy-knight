import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  blankStat, cacheCost, createSessionHealth, ingest, MAX_JSONL_LINE_CHARS,
  readGuardHits, readSessionFile, scanSessions, summarize,
} from '../lib/health.js';

const repetitive = '跑。\n'.repeat(120);
const normal = '本轮写点正常内容，用来验证近期口径。';

function line(turn, type, text) {
  return JSON.stringify({ type: 'assistant/message', data: { turn, message: { content: [{ type, text }] } } }) + '\n';
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-health-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSession(home, id, text) {
  const folder = path.join(home, 'sessions', 'ws', id);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(text)));
}

test('正文独立定档，正文独占会话也出现在巡检快照里', (t) => {
  const home = fixture(t);
  writeSession(home, 'body-only', line(1, 'text', repetitive));
  const engine = createSessionHealth({ home, cacheDir: path.join(home, 'cache') });
  t.after(() => engine.dispose());
  const snapshot = engine.scan();
  const session = snapshot.sessions.find((row) => row.id === 'body-only');
  assert.equal(session.turns, 0);
  assert.equal(session.recentLevel, 'ok');
  assert.equal(session.body.turns, 1);
  assert.equal(session.body.recentLevel, 'warn');
  assert.equal(snapshot.summary.recentWarn, 0);
  assert.equal(snapshot.summary.bodyRecentWarn, 1);
});

test('近期恢复后仍保留历史定档；正文和思考各算自己的近期窗口', () => {
  const stat = blankStat();
  ingest(line(1, 'reasoning', repetitive) + line(1, 'text', normal), stat);
  for (let turn = 2; turn <= 12; turn++) ingest(line(turn, 'reasoning', normal), stat);
  ingest(line(12, 'text', repetitive), stat);
  const result = summarize(stat);
  assert.equal(result.level, 'warn');
  assert.equal(result.recent.level, 'ok');
  assert.equal(result.body.recent.level, 'warn');
  assert.equal(result.recent.turns, 10);
  assert.equal(result.body.recent.turns, 2);
});

test('半行计入预算，超限整行丢弃并在下一换行恢复', () => {
  const stat = blankStat();
  ingest('x'.repeat(MAX_JSONL_LINE_CHARS), stat);
  assert.equal(stat.tail.length, MAX_JSONL_LINE_CHARS);
  assert.equal(cacheCost({ stat }), 1 + MAX_JSONL_LINE_CHARS);
  ingest('x'.repeat(2 * MAX_JSONL_LINE_CHARS), stat);
  assert.equal(stat.tail, '');
  assert.equal(stat.jsonlOversizeLines, 1);
  assert.equal(stat.droppingLine, true);
  ingest(line(1, 'reasoning', repetitive) + line(2, 'reasoning', normal), stat);
  assert.equal(stat.droppingLine, false);
  assert.deepEqual([...stat.turns.keys()], [2]);
  assert.equal(stat.jsonlOversizeLines, 1);
});

test('追加的读取保留尾部，前缀任意位置改写则回到全量读', (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'session.bin');
  const prefix = Buffer.alloc(2 * 1024 * 1024, 0x61);
  const tail = Buffer.from('appended');
  fs.writeFileSync(file, Buffer.concat([prefix, tail]));
  const opts = { resume: () => ({ from: prefix.length, prefixCrc: zlib.crc32(prefix) }) };
  const resumed = readSessionFile(file, opts);
  assert.equal(resumed.from, prefix.length);
  assert.equal(resumed.size, prefix.length + tail.length);
  assert.deepEqual(resumed.buf, tail);
  const fd = fs.openSync(file, 'r+');
  try { fs.writeSync(fd, Buffer.from('z'), 0, 1, prefix.length / 2); } finally { fs.closeSync(fd); }
  const restarted = readSessionFile(file, opts);
  assert.equal(restarted.from, 0);
  assert.equal(restarted.buf.length, resumed.size);
  assert.equal(restarted.buf[prefix.length / 2], 0x7a);
});

test('会话数上限显式报告本轮未选择的合格文件数', (t) => {
  const home = fixture(t);
  for (const id of ['one', 'two', 'three']) writeSession(home, id, line(1, 'text', normal));
  const out = scanSessions({ home, limit: 1, files: new Map() });
  assert.equal(out.scanned, 1);
  assert.equal(out.scannedDirs, 3);
  assert.equal(out.limitedSessions, 2);
  const engine = createSessionHealth({ home, limit: 1, cacheDir: path.join(home, 'cache') });
  t.after(() => engine.dispose());
  assert.equal(engine.scan().limitedSessions, 2);
});

test('读不到的复读台账与不存在、部分可读、正常空台账可区分', (t) => {
  const dir = fixture(t);
  assert.equal(readGuardHits(dir).ledger.state, 'missing');
  const active = path.join(dir, 'repeat-guard.jsonl');
  fs.mkdirSync(active);
  const unreadable = readGuardHits(dir).ledger;
  assert.equal(unreadable.state, 'unreadable');
  assert.equal(unreadable.readErrors[0].volume, 'repeat-guard.jsonl');
  const rotated = active + '.1';
  fs.writeFileSync(rotated, JSON.stringify({ at: new Date().toISOString(), sessionId: 'fixture', kind: 'loop' }) + '\n');
  const partial = readGuardHits(dir);
  assert.equal(partial.ledger.state, 'partial');
  assert.equal(partial.get('fixture').loop, 1);
  fs.rmdirSync(active);
  fs.writeFileSync(active, '');
  fs.writeFileSync(rotated, '');
  const empty = readGuardHits(dir);
  assert.equal(empty.ledger.state, 'ok');
  assert.equal(empty.size, 0);
});
