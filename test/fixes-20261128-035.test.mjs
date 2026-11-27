import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { scanSessions } from '../lib/health.js';

// 0.3.5：续解前缀指纹从「头 1 KiB + 接缝 64 字节」两段抽样，改成整段已解前缀的 crc32。
// 起因：Codex 构造出反例——80 个等长帧里覆写**中间**某一帧、同时追加一帧，
// 两段抽样指纹都不变，于是从旧 offset 续解，中间那帧的改动被永久漏掉（增量 81 轮 / 全量 80 轮那种不一致）。
// 本文件锁的就是这条：任何「前缀被改过」的变长文件，增量结果必须与新 Map 全量重扫逐字段相等。

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-035-'));
const WS = '--fixture--';

test.after(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
});

function turnStart(turn) {
  return JSON.stringify({ type: 'turn/start', data: { turn } });
}

function turnLine(turn, unit, n) {
  const reasoning = Array.from({ length: n }, () => unit).join('\n');
  return JSON.stringify({
    type: 'assistant/message',
    data: { turn, message: { content: [{ type: 'reasoning', text: reasoning }] } },
  });
}

function frame(turn, unit = '这一轮写点正常的内容，用来做增量对比') {
  return zlib.zstdCompressSync(Buffer.from(turnStart(turn) + '\n' + turnLine(turn, unit, 2) + '\n', 'utf8'));
}

function sessionFile(id) {
  return path.join(HOME, 'sessions', WS, id, 'session.v4.jsonl.zstd');
}

function writeFrames(id, frames) {
  const dir = path.join(HOME, 'sessions', WS, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(sessionFile(id), Buffer.concat(frames));
}

/** 找一个「文本不同、压缩后长度相同」的帧对，模拟同尺寸原地覆写。 */
function equalLengthPair(turn, from = 1, to = 600) {
  const seen = new Map();
  for (let k = from; k <= to; k += 1) {
    const text = turnStart(turn) + '\n' + turnLine(turn, '不同长度的填充' + 'x'.repeat(k), 2) + '\n';
    const buf = zlib.zstdCompressSync(Buffer.from(text, 'utf8'));
    const prev = seen.get(buf.length);
    if (prev && prev.text !== text) return { a: prev, b: { text, buf } };
    seen.set(buf.length, { text, buf });
  }
  throw new Error('没找到等长对，夹具假设不成立');
}

test('0.3.5 中间帧等长覆写 + 追加：必须从头解，增量结果与全量逐字段相等', () => {
  const id = 'mid-frame-overwrite';
  const before = [];
  for (let turn = 1; turn <= 80; turn += 1) before.push(frame(turn));
  writeFrames(id, before);

  const files = new Map();
  const r1 = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files });
  assert.equal(r1.changed, 1, '首扫必须解压');
  const first = files.get(id);
  assert.ok(first && first.offset > 0, 'files 里应记下已解偏移');
  assert.equal(typeof first.prefixCrc, 'number', '0.3.5 起记整段前缀 crc32');
  assert.equal(first.headCrc, undefined, '抽样指纹 headCrc 应已移除');
  assert.equal(first.seamCrc, undefined, '抽样指纹 seamCrc 应已移除');

  // 第 40 帧换成等长的另一段内容，其余帧原样，最后追加第 81 帧。
  const pair = equalLengthPair(40);
  assert.equal(pair.a.buf.length, pair.b.buf.length, '夹具前提：两帧压缩后等长');
  const after = before.slice();
  after[39] = pair.b.buf;
  after.push(frame(81));
  writeFrames(id, after);

  const sizeBefore = first.size;
  const sizeAfter = fs.statSync(sessionFile(id)).size;
  assert.ok(sizeAfter > sizeBefore, '夹具前提：文件变长（会进入续解分支）');

  const reused = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files });
  const rowReused = reused.sessions.find((s) => s.id === id);
  assert.equal(reused.changed, 1, '前缀变了就必须重解');

  const fresh = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files: new Map() });
  const rowFresh = fresh.sessions.find((s) => s.id === id);

  // 关键断言：增量（复用 Map）与全量（新 Map）必须完全一致。
  // 抽样指纹方案在这里会给出不同的轮次/文本统计，因为中间那帧改动被跳过了。
  assert.deepEqual(rowReused, rowFresh, '增量结果必须与全量重扫逐字段相等');
  assert.ok(rowReused.turns >= 80, '应读到至少 80 轮（含被覆写那帧与追加帧）');
});

test('0.3.5 纯追加（前缀未动）：仍走增量，结果同样与全量一致', () => {
  const id = 'append-only';
  const frames = [frame(1), frame(2)];
  writeFrames(id, frames);

  const files = new Map();
  scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files });
  const first = files.get(id);

  frames.push(frame(3));
  writeFrames(id, frames);

  const reused = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files });
  const rowReused = reused.sessions.find((s) => s.id === id);
  const fresh = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files: new Map() });
  const rowFresh = fresh.sessions.find((s) => s.id === id);

  assert.equal(reused.changed, 1, '追加一帧应重解这一帧');
  assert.deepEqual(rowReused, rowFresh, '纯追加的增量结果也要与全量一致');
  const now = files.get(id);
  assert.ok(now.offset > first.offset, '偏移应前进');
});

test('0.3.5 旧状态没有 prefixCrc：升级后首轮一律从头解，不套用旧偏移', () => {
  const id = 'legacy-state';
  writeFrames(id, [frame(1), frame(2)]);

  const files = new Map();
  scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files });
  // 伪造 0.3.4.x 的旧缓存记录：只有 headCrc/seamCrc，没有 prefixCrc。
  const prev = files.get(id);
  files.set(id, {
    size: prev.size,
    offset: prev.offset,
    stat: prev.stat,
    mtimeMs: prev.mtimeMs,
    ino: prev.ino,
    headLen: 1024,
    headCrc: 0,
    seamCrc: 0,
  });

  const frames = [frame(1), frame(2), frame(3)];
  writeFrames(id, frames);
  const reused = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files });
  const rowReused = reused.sessions.find((s) => s.id === id);
  const fresh = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files: new Map() });
  const rowFresh = fresh.sessions.find((s) => s.id === id);

  assert.deepEqual(rowReused, rowFresh, '旧状态必须全量重解，结果与全量一致');
  assert.equal(typeof files.get(id).prefixCrc, 'number', '重解后应补上 prefixCrc');
});
