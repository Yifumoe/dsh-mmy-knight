/**
 * 0.3.5.2 两条口径的回归测试（team knight-0352 / t2）。
 *
 * ① 尾停判据从「同尾偏移连续两轮」改成「首见时间绑到『文件身份 ino + 尾偏移』，
 *    熬过一个实际巡检周期（默认 300 秒）才判 tail_stalled」。
 *    起因：宿主启动后立刻扫一次、10 秒后再补一次，两轮之间只隔 10 秒；
 *    按轮数判会把「刚发现半帧」当场判成停滞——这是 Codex 指出的误判。
 *    所以这里必须能推进时钟：真睡 300 秒不现实，now() 可注入。
 *
 * ② 帧级解压计数：frames[] 给「这一轮每个文件实际解压/跳过了多少帧」。
 *    累计值（decodedFrames/decodedTotal）分不清「只扫了一个文件」和「从头重解了一遍」；
 *    纯追加一帧时本轮值必须恰好 1，文件没动必须恰好 0，全量重扫必须等于总帧数。
 *
 * 夹具沿用 fixes-20261128-0351.test.mjs 的写法（独立 HOME，避免用例互相污染）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { scanSessions, DEFAULT_TAIL_STALL_MS } from '../lib/health.js';
import { createWorkerScanner } from '../lib/health-worker-pool.js';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-0352-'));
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
    data: { turn, message: { content: [{ type: 'reasoning', text: '这一轮写点正常内容，用来验证尾停与帧计数。' }] } },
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

/** 一个「魔数 + 垃圾」的坏帧：解压必失败，长度不变时就是永久坏尾。 */
function badFrame(fill = 0x5a) {
  return Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(24, fill)]);
}

/** 可控时钟：now() 给扫描用，advance() 推进。 */
function clock(start = 1_700_000_000_000) {
  const c = { t: start };
  c.now = () => c.t;
  c.advance = (ms) => {
    c.t += ms;
    return c.t;
  };
  return c;
}

/** 取出某个会话这一轮的帧级账（先断言存在，别让 undefined 静默通过）。 */
function framesOf(out, id) {
  const row = (out.frames || []).find((f) => f.id === id);
  assert.ok(row, 'frames 里必须有这个文件的本轮账');
  return row;
}

// ---------- ① 启动连扫两轮（只隔 10 秒）不许判停滞 ----------

test('启动后 10 秒补扫不应判停滞；熬满一个巡检周期才判 tail_stalled', () => {
  const id = 'tail-two-rounds';
  writeFrames(id, [frame(1)]);
  appendBuf(id, badFrame());

  const files = new Map();
  const c = clock();
  const r1 = scanSessions({ home: HOME, files, now: c.now });
  const d1 = r1.diagnostics.find((d) => d.id === id);
  assert.ok(d1, '坏尾必须报出来');
  assert.equal(d1.reasonCode, 'incompleteTail');
  assert.equal(d1.tailFirstSeenAt, c.t, '首见时间就是这一轮的时刻');
  assert.equal(d1.tailAgeMs, 0, '首见那一轮等候时长必须是 0');
  assert.equal(d1.tailStallMs, DEFAULT_TAIL_STALL_MS, '默认观察窗 = 300 秒');

  // 宿主节奏：启动扫一次，10 秒后再补一次。这一轮只隔 10 秒，按轮数是「第二轮」，但绝不算停滞。
  c.advance(10_000);
  const r2 = scanSessions({ home: HOME, files, now: c.now });
  const d2 = r2.diagnostics.find((d) => d.id === id);
  assert.equal(d2.reasonCode, 'incompleteTail', '两轮只隔 10 秒不能判停滞（旧口径在这里就会误判）');
  assert.equal(d2.tailAgeMs, 10_000);
  assert.equal(d2.tailFirstSeenAt, d1.tailFirstSeenAt, '同一尾偏移 → 首见时间保持不动');
  assert.equal(d2.tailKey, d1.tailKey, '绑定键 = 文件身份 + 尾偏移，没变就不该变');
  assert.equal(d2.tailRounds, 2, '轮数仍然照记（只是不再拿它当判据）');

  // 熬满 300 秒：这才是「同一尾偏移持续超过一个巡检周期」。
  c.advance(290_000);
  const r3 = scanSessions({ home: HOME, files, now: c.now });
  const d3 = r3.diagnostics.find((d) => d.id === id);
  assert.equal(d3.reasonCode, 'tail_stalled');
  assert.equal(d3.tailAgeMs, DEFAULT_TAIL_STALL_MS);
  assert.equal(d3.tailFirstSeenAt, d1.tailFirstSeenAt, '判停用的还是同一个首见时间');
});

// ---------- ② 尾偏移推进 → 首见时间重记（按轮数会在这一刻误判） ----------

test('尾偏移一变就重记首见时间，不能沿用旧首见时间判停', () => {
  const id = 'tail-moves';
  writeFrames(id, [frame(1), badFrame(), badFrame()]);
  const files = new Map();
  const c = clock();

  const r1 = scanSessions({ home: HOME, files, now: c.now });
  const d1 = r1.diagnostics.find((d) => d.id === id);
  assert.equal(d1.state, 'incompleteTail');
  const offset1 = d1.tailOffset;

  // 静置 200 秒：同尾偏移，仍在观察窗内。
  c.advance(200_000);
  const r2 = scanSessions({ home: HOME, files, now: c.now });
  const d2 = r2.diagnostics.find((d) => d.id === id);
  assert.equal(d2.reasonCode, 'incompleteTail');
  assert.equal(d2.tailAgeMs, 200_000);

  // 再追加一个坏帧尾巴：文件长了，尾偏移前移 → 这是一个**新的**尾巴，观察窗必须重新计时。
  appendBuf(id, badFrame(0x6b));
  const r3 = scanSessions({ home: HOME, files, now: c.now });
  const d3 = r3.diagnostics.find((d) => d.id === id);
  assert.equal(d3.state, 'incompleteTail');
  assert.notEqual(d3.tailOffset, offset1, '夹具前提：追加坏帧后尾偏移必须前移');
  assert.notEqual(d3.tailKey, d2.tailKey, '尾偏移变了 → 绑定键必须变');
  assert.equal(d3.tailFirstSeenAt, c.t, '新尾巴的首见时间 = 这一轮');
  assert.equal(d3.tailAgeMs, 0, '新尾巴刚出现，等候时长归零');
  assert.equal(d3.reasonCode, 'incompleteTail', '刚变过的尾巴绝不许当场判停滞');

  // 从重记起再过 150 秒：累计早就超过 300 秒，但这个尾巴只等了 150 秒。
  c.advance(150_000);
  const r4 = scanSessions({ home: HOME, files, now: c.now });
  const d4 = r4.diagnostics.find((d) => d.id === id);
  assert.equal(d4.tailFirstSeenAt, d3.tailFirstSeenAt, '没再变就继续沿用');
  assert.equal(d4.tailAgeMs, 150_000);
  assert.equal(d4.reasonCode, 'incompleteTail', '按轮数会在这里误判停滞；按首见时间还差 150 秒');

  // 补满 300 秒才判停。
  c.advance(150_000);
  const r5 = scanSessions({ home: HOME, files, now: c.now });
  assert.equal(r5.diagnostics.find((d) => d.id === id).reasonCode, 'tail_stalled');
});

// ---------- ③ 文件身份变了（重建文件 → 新 inode）→ 首见时间重记 ----------

test('文件被重建（新 inode）时首见时间重记，不继承旧文件的等待时长', () => {
  const id = 'tail-newino';
  const bytes = Buffer.concat([frame(1), badFrame()]);
  writeFrames(id, [bytes]);
  const files = new Map();
  const c = clock();

  const r1 = scanSessions({ home: HOME, files, now: c.now });
  const d1 = r1.diagnostics.find((d) => d.id === id);
  assert.equal(d1.state, 'incompleteTail');
  const key1 = d1.tailKey;
  const seen1 = d1.tailFirstSeenAt;

  // 熬 290 秒，差一点就到观察窗。
  c.advance(290_000);

  // 把同一个文件删掉、按字节原样重写：内容与长度一模一样，只有 inode 变了。
  // 这正是「复制/替换」在磁盘上的样子——旧绑定的等待时长不能顺延到新文件上。
  //
  // ⚠ 跨平台前提（复核 P7）：本用例依赖「删掉再写会产生新 inode」，NTFS/ext4 上成立；
  // 复用 inode 的实现（部分 CoW 文件系统）上可能不成立，那时 tailKey 不变、断言会红。
  // 仓库 CI 只跑 Windows/Linux，暂不需要跳过逻辑；换到别的文件系统先看这里。
  const file = sessionFile(id);
  const raw = fs.readFileSync(file);
  fs.unlinkSync(file);
  fs.writeFileSync(file, raw);

  const r2 = scanSessions({ home: HOME, files, now: c.now });
  const d2 = r2.diagnostics.find((d) => d.id === id);
  assert.equal(d2.state, 'incompleteTail');
  assert.notEqual(d2.tailKey, key1, '文件身份变了 → 绑定键必须变');
  assert.notEqual(d2.tailFirstSeenAt, seen1, '首见时间必须重记，不许沿用旧文件的');
  assert.equal(d2.tailAgeMs, 0);
  assert.equal(d2.reasonCode, 'incompleteTail', '换了文件身份不许立刻判停');

  c.advance(10_000);
  const r3 = scanSessions({ home: HOME, files, now: c.now });
  const d3 = r3.diagnostics.find((d) => d.id === id);
  assert.equal(d3.reasonCode, 'incompleteTail', '累计 300 秒了，但新文件只等了 10 秒');
  assert.equal(d3.tailAgeMs, 10_000);
});

// ---------- ④ 观察窗可注入：短周期配置也能判停（周期只有一个来源） ----------

test('stallMs 由调用方给（= 实际巡检周期），不是写死 300 秒', () => {
  const id = 'tail-shortwin';
  writeFrames(id, [frame(1)]);
  appendBuf(id, badFrame());
  const files = new Map();
  const c = clock();

  scanSessions({ home: HOME, files, now: c.now, stallMs: 1_000 });
  c.advance(999);
  const r2 = scanSessions({ home: HOME, files, now: c.now, stallMs: 1_000 });
  const d2 = r2.diagnostics.find((d) => d.id === id);
  assert.equal(d2.reasonCode, 'incompleteTail', '差 1 毫秒还没到窗口');
  assert.equal(d2.tailStallMs, 1_000, '诊断里必须回显实际用的窗口');

  c.advance(1);
  const r3 = scanSessions({ home: HOME, files, now: c.now, stallMs: 1_000 });
  assert.equal(r3.diagnostics.find((d) => d.id === id).reasonCode, 'tail_stalled', '周期改成 1 秒时要按 1 秒判');
});

// ---------- ⑤ 帧级计数：纯追加恰好解 1 帧 ----------

test('纯追加一帧：本轮成功解压帧数恰好 1（累计值不许冒充本轮值）', () => {
  const id = 'frames-append';
  writeFrames(id, [frame(1), frame(2), frame(3)]);
  const files = new Map();

  const first = scanSessions({ home: HOME, files });
  const f0 = framesOf(first, id);
  assert.equal(f0.framesDecoded, 3, '首轮没有缓存 → 三帧都得解');
  assert.equal(f0.decodedTotal, 3);

  // 纯追加第 4 帧：这一轮只该解这 1 帧。
  appendBuf(id, frame(4));
  const second = scanSessions({ home: HOME, files });
  const f1 = framesOf(second, id);
  assert.equal(second.changed, 1, '夹具前提：确实只重解一个文件');
  assert.equal(f1.framesDecoded, 1, '纯追加一帧 → 本轮解压帧数必须是 1（全量重解会给出 4）');
  assert.equal(f1.framesSkipped, 0);
  assert.equal(f1.decodedTotal, 4, '累计值同步涨到 4');
  assert.equal(second.sessions.find((s) => s.id === id).turns, 4);
});

// ---------- ⑥ 帧级计数：文件没动 = 零解压 ----------

test('文件没动的那一轮本轮帧数是 0，累计值也不许变（抓「悄悄全量重扫」）', () => {
  const id = 'frames-idle';
  writeFrames(id, [frame(1), frame(2)]);
  const files = new Map();

  const first = scanSessions({ home: HOME, files });
  const f0 = framesOf(first, id);
  assert.equal(f0.framesDecoded, 2);

  const second = scanSessions({ home: HOME, files });
  const f1 = framesOf(second, id);
  assert.equal(second.changed, 0, '文件没动不该有任何重解');
  assert.equal(f1.framesDecoded, 0, '本轮解压帧数必须是 0');
  assert.equal(f1.framesSkipped, 0);
  assert.equal(f1.decodedTotal, f0.decodedTotal, '累计值不许因为「又扫了一遍」而上涨');
});

// ---------- ⑦ 帧级计数：全量重扫时本轮值等于总帧数 ----------

test('换新 Map（等于是进程重启）时本轮帧数等于总帧数：两种情况必须分得开', () => {
  const id = 'frames-full';
  writeFrames(id, [frame(1), frame(2), frame(3)]);
  const files = new Map();
  scanSessions({ home: HOME, files });

  appendBuf(id, frame(4));
  const incremental = scanSessions({ home: HOME, files });
  assert.equal(framesOf(incremental, id).framesDecoded, 1);

  const fresh = scanSessions({ home: HOME, files: new Map() });
  const ff = framesOf(fresh, id);
  assert.equal(ff.framesDecoded, 4, '全量重扫要解 4 帧 —— 这正是累计值分不出来的那个区别');
  assert.equal(ff.decodedTotal, 4, '全量重扫时累计值以本次为准');
});

// ---------- ⑧ 帧级计数覆盖「一帧都解不出来」的文件 ----------

test('一帧都解不出来的文件也要出现在帧级账里（本轮 0 帧正是回归信号）', () => {
  const id = 'frames-dead';
  writeFrames(id, [badFrame(0x7c)]);
  const files = new Map();

  const out = scanSessions({ home: HOME, files });
  const row = framesOf(out, id);
  assert.equal(row.framesDecoded, 0);
  assert.equal(row.decodedTotal, 0);
  assert.equal(out.sessions.find((s) => s.id === id), undefined, '不产出会话行，但帧级账要在');
});
// ---------- ⑨ 工作线程那条路径也要透传观察窗与帧级账 ----------

test('worker 路径透传 stallMs 与 frames：判据只能有一份，周期只能有一个来源', async () => {
  const id = 'frames-worker';
  writeFrames(id, [frame(1), frame(2)]);
  appendBuf(id, badFrame(0x8d));

  const scanner = createWorkerScanner({ log: () => {} });
  try {
    // worker 里没法注入时钟（那一轮时间由线程自己取），所以只验「参数透传」与「帧级账出得来」。
    const out = await scanner.scan({ home: HOME, maxAgeDays: 3, limit: 60, stallMs: 1_000 });
    assert.ok(out, '线程必须能回结果');
    const f = (out.frames || []).find((x) => x.id === id);
    assert.ok(f, 'worker 也要回帧级账');
    assert.equal(typeof f.framesDecoded, 'number');
    assert.equal(f.decodedTotal, 2, '两帧好帧算出两轮');
    const d = (out.diagnostics || []).find((x) => x.id === id);
    assert.equal(d.state, 'incompleteTail');
    assert.equal(d.tailStallMs, 1_000, 'stallMs 必须原样传进线程（写死 300 秒的回归会被这里抓住）');
  } finally {
    scanner.dispose();
  }
});
