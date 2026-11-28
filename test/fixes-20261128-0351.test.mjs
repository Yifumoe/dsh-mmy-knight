import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { scanSessions, decodeFrames } from '../lib/health.js';
import { createWorkerScanner } from '../lib/health-worker-pool.js';

// 2026-11-28 0.3.5.1：decodeFrames 分层诊断。
// 起因：以前中间坏帧被静默跳过、末帧坏了就停住，扫描层拿到的永远是「两轮、一切正常」。
// Codex 给的口径是「错误发生在哪里」+「还有没有可用数据」，不是「连续 N 帧失败就判坏」——
// 后者会把后面能解的帧一起丢掉。四个夹具：
//   ①追加半帧后补齐      → incompleteTail 消失、轮数补上
//   ②永久坏尾            → incompleteTail 保持，判定为 tail_stalled
//   ③坏中间帧后接好帧    → partial，好帧留下、坏帧计数
//   ④不可读文件旁有正常会话 → unreadable 进失败摘要，正常会话照跑

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-0351-'));
const WS = '--fixture--';

test.after(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
});

function turnStart(turn) {
  return JSON.stringify({ type: 'turn/start', data: { turn } });
}

function turnLine(turn) {
  return JSON.stringify({
    type: 'assistant/message',
    data: { turn, message: { content: [{ type: 'reasoning', text: '这一轮写点正常内容，用来验证坏帧不影响后面的轮次。' }] } },
  });
}

function frame(turn) {
  return zlib.zstdCompressSync(Buffer.from(turnStart(turn) + '\n' + turnLine(turn) + '\n', 'utf8'));
}

function sessionFile(id) {
  return path.join(HOME, 'sessions', WS, id, 'session.v4.jsonl.zstd');
}

function writeFrames(id, frames) {
  const dir = path.join(HOME, 'sessions', WS, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(sessionFile(id), Buffer.concat(frames));
}

function appendBuf(id, buf) {
  fs.appendFileSync(sessionFile(id), buf);
}

// 2026-11-28 0.3.5.2：尾停判据从「第几轮」改成「首见时间熬过一个巡检周期」，
// 所以测试必须能推进时钟——真睡 300 秒不现实。clock() 给一个可控 now()。
const STALL_MS = 300_000;

function clock(start = 1_700_000_000_000) {
  const c = { t: start };
  c.now = () => c.t;
  c.advance = (ms) => {
    c.t += ms;
    return c.t;
  };
  return c;
}

// ---------- ① 追加半帧后补齐 ----------

test('half-written tail is incompleteTail, not corrupt;补齐后轮数补上', () => {
  const id = 'sess-half';
  const f1 = frame(1);
  const f2 = frame(2);
  writeFrames(id, [f1, f2]);
  // 只写第三帧的前半截（含完整魔数，但解压必然报 EOF）
  const half = frame(3).subarray(0, 12);
  appendBuf(id, half);

  const files = new Map();
  const first = scanSessions({ home: HOME, files });
  const row1 = first.sessions.find((s) => s.id === id);
  assert.equal(row1.turns, 2, '前两轮能解出来');
  const d1 = first.diagnostics.find((d) => d.id === id);
  assert.ok(d1, '半帧必须出现在诊断里，不能被吞掉');
  assert.equal(d1.state, 'incompleteTail');
  assert.equal(d1.skippedFrames, 0, '尾部未完成不算坏帧');
  assert.equal(first.failed.length, 0, '半帧不是读失败');

  // 补齐这一帧：正常追加，不该有任何残留诊断
  appendBuf(id, frame(3).subarray(12));
  const second = scanSessions({ home: HOME, files });
  const row2 = second.sessions.find((s) => s.id === id);
  assert.equal(row2.turns, 3, '补齐后第三轮出现');
  assert.equal(second.diagnostics.filter((d) => d.id === id).length, 0, '补齐后诊断清空');
});

// ---------- ② 永久坏尾 → tail_stalled ----------

test('permanently broken tail keeps incompleteTail and turns into tail_stalled', () => {
  const id = 'sess-stall';
  writeFrames(id, [frame(1)]);
  // 一个完整魔数 + 垃圾：解压必失败，且长度不再增长
  const bad = Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(24, 0x41)]);
  appendBuf(id, bad);

  const files = new Map();
  const c = clock();
  const r1 = scanSessions({ home: HOME, files, now: c.now });
  const d1 = r1.diagnostics.find((d) => d.id === id);
  assert.ok(d1, '坏尾必须报出来');
  assert.equal(d1.state, 'incompleteTail');
  assert.equal(d1.tailAgeMs, 0, '首见那一轮等候时长必须是 0');

  // 宿主实际节奏：启动立刻扫一次、10 秒后再补一次。两轮只隔 10 秒，不许当成停滞。
  c.advance(10_000);
  const r2 = scanSessions({ home: HOME, files, now: c.now });
  const d2 = r2.diagnostics.find((d) => d.id === id);
  assert.ok(d2, '诊断不能因为 metadata 没变就凭空消失');
  assert.equal(d2.reasonCode, 'incompleteTail', '两轮之间只隔 10 秒，不能判停滞');
  assert.equal(d2.tailAgeMs, 10_000);
  assert.equal(d2.tailKey, d1.tailKey, '同一文件身份 + 同一尾偏移 → 绑定键不变');
  assert.equal(d2.tailFirstSeenAt, d1.tailFirstSeenAt, '首见时间必须保持不动');

  // 熬满一个巡检周期（默认 300 秒）才升级：这才是「真的停滞」。
  c.advance(290_000);
  const r3 = scanSessions({ home: HOME, files, now: c.now });
  const d3 = r3.diagnostics.find((d) => d.id === id);
  assert.equal(d3.reasonCode, 'tail_stalled');
  assert.equal(d3.tailAgeMs, STALL_MS);
  assert.equal(d3.tailStallMs, STALL_MS);
  assert.equal(r3.sessions.find((s) => s.id === id).turns, 1, '已经解出的轮次不受影响');
});

// ---------- ③ 坏中间帧后接好帧 → partial ----------

test('broken middle frame followed by a good one is partial, good frames survive', () => {
  const id = 'sess-partial';
  const bad = Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(40, 0x42)]);
  writeFrames(id, [frame(1), bad, frame(2)]);

  const files = new Map();
  const r = scanSessions({ home: HOME, files });
  const row = r.sessions.find((s) => s.id === id);
  assert.equal(row.turns, 2, '坏帧前后的两轮都要留下');
  assert.equal(row.diagState, 'partial');
  assert.equal(row.skippedFrames, 1);
  const d = r.diagnostics.find((x) => x.id === id);
  assert.equal(d.state, 'partial');
  assert.equal(d.reasonCode, 'partial');
  assert.equal(d.decodedFrames, 2);
});

// ---------- ③b 全是坏帧 → corrupt ----------

test('no usable frame at all: incompleteTail first round, corrupt after it stops growing', () => {
  const id = 'sess-dead';
  writeFrames(id, [Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(30, 0x43)])]);

  // 单次解码分不开「还在写」与「坏了」——错误码一样，所以不许在解码函数里定罪。
  const single = decodeFrames(fs.readFileSync(sessionFile(id)), 0).diag;
  assert.equal(single.state, 'incompleteTail', '单次只敢说尾部未完成');
  assert.equal(single.decodedFrames, 0);

  // 上层等一个巡检周期：同一尾偏移没增长、又没有一帧能解，才升级成 corrupt。
  const files = new Map();
  const c = clock();
  const r1 = scanSessions({ home: HOME, files, now: c.now });
  assert.equal(r1.diagnostics.find((d) => d.id === id).reasonCode, 'incompleteTail');
  c.advance(10_000);
  const r2 = scanSessions({ home: HOME, files, now: c.now });
  assert.equal(r2.diagnostics.find((d) => d.id === id).reasonCode, 'incompleteTail', '只隔 10 秒不算停滞');
  c.advance(290_000);
  const r3 = scanSessions({ home: HOME, files, now: c.now });
  const d3 = r3.diagnostics.find((d) => d.id === id);
  assert.equal(d3.reasonCode, 'corrupt');
  assert.equal(d3.decodedFrames, 0);
  assert.equal(r3.sessions.find((s) => s.id === id), undefined, '一帧都解不出来时不产出会话行');
});

// ---------- ④ 不可读文件旁仍有正常会话 ----------

test('unreadable file goes to failed list, other sessions still scan', () => {
  const goodId = 'sess-good';
  writeFrames(goodId, [frame(1)]);
  // 造一个「是目录、不是文件」的 session.v4.jsonl.zstd：readFileSync 会抛 EISDIR
  const badId = 'sess-unreadable';
  const dir = path.join(HOME, 'sessions', WS, badId, 'session.v4.jsonl.zstd');
  fs.mkdirSync(dir, { recursive: true });

  const files = new Map();
  const r = scanSessions({ home: HOME, files });
  const f = r.failed.find((x) => x.id === badId);
  assert.ok(f, '读不了的文件必须进失败摘要，不能静默少一个会话');
  assert.equal(f.reasonCode, 'unreadable');
  assert.ok((r.sessions || []).some((s) => s.id === goodId), '旁边的正常会话照常扫');
  assert.equal(r.sessions.find((s) => s.id === goodId).turns, 1);
});

// ---------- ⑤ Worker 与同步两条路径状态一致 ----------

test('worker and sync produce the same diagnostics', async () => {
  const id = 'sess-both';
  const bad = Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(36, 0x44)]);
  writeFrames(id, [frame(1), bad, frame(2)]);

  const syncOut = scanSessions({ home: HOME, files: new Map() });
  const scanner = createWorkerScanner({ log: () => {} });
  try {
    const asyncOut = await scanner.scan({ home: HOME, maxAgeDays: 3, limit: 60 });
    assert.ok(asyncOut, '线程必须能回结果');
    const sd = syncOut.diagnostics.find((x) => x.id === id);
    const ad = (asyncOut.diagnostics || []).find((x) => x.id === id);
    assert.ok(sd && ad, '两条路径都要有诊断');
    assert.deepEqual(ad, sd, 'Worker 与同步的诊断必须逐字段一致');
  } finally {
    scanner.dispose();
  }
});
// ---------- ⑥ 有一轮好数据 + 坏尾：不能判 corrupt（Codex 第六条边界一） ----------

test('a session with usable turns plus a broken tail is tail_stalled, never corrupt', () => {
  const id = 'sess-tailwithdata';
  writeFrames(id, [frame(1)]);
  const files = new Map();
  const c = clock();
  const ok1 = scanSessions({ home: HOME, files, now: c.now });
  assert.equal(ok1.sessions.find((s) => s.id === id).turns, 1);
  assert.equal(ok1.diagnostics.filter((d) => d.id === id).length, 0, '只有好帧时不该有诊断');

  appendBuf(id, Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(24, 0x45)]));
  const r1 = scanSessions({ home: HOME, files, now: c.now });
  assert.equal(r1.diagnostics.find((d) => d.id === id).reasonCode, 'incompleteTail');

  c.advance(STALL_MS);
  const r2 = scanSessions({ home: HOME, files, now: c.now });
  const d2 = r2.diagnostics.find((d) => d.id === id);
  // 增量这一轮 decodedFrames 天然是 0；若只看它就会误判 corrupt。
  assert.equal(d2.reasonCode, 'tail_stalled', '有可用数据时不能判成 corrupt');
  assert.equal(d2.decodedFrames, 1, 'decodedFrames 是累计值');
  assert.equal(d2.framesDecoded, 0, '本轮零解压（文件没动）——本轮值与累计值必须分开');
  assert.equal(r2.sessions.find((s) => s.id === id).diagState, 'tail_stalled', '行标记必须与诊断同源');
});

// ---------- ⑦ 中间坏帧的账不能因为后来追加正常帧就消失（边界二） ----------

test('skipped middle frames stay reported after a later normal append', () => {
  const id = 'sess-keepskip';
  const bad = Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(40, 0x46)]);
  writeFrames(id, [frame(1), bad, frame(2)]);
  const files = new Map();
  const r1 = scanSessions({ home: HOME, files });
  assert.equal(r1.sessions.find((s) => s.id === id).diagState, 'partial');

  appendBuf(id, frame(3));
  const r2 = scanSessions({ home: HOME, files });
  const row2 = r2.sessions.find((s) => s.id === id);
  assert.equal(row2.turns, 3, '新追加的轮次要算进去');
  assert.equal(row2.diagState, 'partial', '增量这一轮解出 ok，也不能把中间坏帧的账抹掉');
  assert.equal(row2.skippedFrames, 1);

  const full = scanSessions({ home: HOME, files: new Map() });
  const rowF = full.sessions.find((s) => s.id === id);
  assert.equal(rowF.diagState, 'partial', '全量重扫结论一致');
  assert.equal(rowF.skippedFrames, 1);
  assert.equal(rowF.turns, 3);
});