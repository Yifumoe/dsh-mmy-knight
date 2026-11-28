/**
 * 0.3.5.3 回归 · 尾帧三态 + 帧分类 + 有界缓存（team knight-0353 / t2）。
 *
 * 覆盖 Codex 第二、三、四条：
 *   ② 缓存只增不减（tests 用 limit=1 轮转 15 个会话就留 15 项，且每项随轮数线性增长）；
 *   ③ 尾帧在慢慢长的时候 tailOffset 不动、首见时间不重记，熬到观察窗就误报 tail_stalled；
 *   ④ 非空却一个魔数都没有的文件（diag.state 仍是 'ok'）既不进 sessions 也不进 diagnostics，
 *      整份文件静默消失。
 *
 * 夹具写法沿用 fixes-20261128-0352.test.mjs：独立 HOME、真 zstd 帧、now() 可注入。
 * 关键前提（踩过）：轮次计数挂在 files Map 实例属性 __round 上，所以「保留 N 轮」必须
 * **同一个 Map 连续调用**；每轮新建 Map 等于把轮次重置成 1。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  scanSessions,
  trimCache,
  cacheCost,
  CACHE_KEEP_ROUNDS,
  CACHE_MAX_ENTRIES,
  CACHE_MAX_UNITS,
} from '../lib/health.js';

const WS = '--fixture--';
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

let homeSeq = 0;
function freshHome() {
  homeSeq += 1;
  return fs.mkdtempSync(path.join(os.tmpdir(), 'knight-0353-tc-' + homeSeq + '-'));
}

function turnStart(turn) {
  return JSON.stringify({ type: 'turn/start', data: { turn } });
}

function turnLine(turn) {
  return JSON.stringify({
    type: 'assistant/message',
    data: { turn, message: { content: [{ type: 'reasoning', text: '这一轮写点正常内容，用来验证尾帧与缓存。' }] } },
  });
}

function frame(turn) {
  return zlib.zstdCompressSync(Buffer.from(turnStart(turn) + '\n' + turnLine(turn) + '\n', 'utf8'));
}

function sessionFile(home, id) {
  return path.join(home, 'sessions', WS, id, 'session.v4.jsonl.zstd');
}

function writeBuf(home, id, buf) {
  const dir = path.join(home, 'sessions', WS, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(sessionFile(home, id), buf);
}

function appendBuf(home, id, buf) {
  fs.appendFileSync(sessionFile(home, id), buf);
}

/** 「魔数 + 垃圾」的坏尾：长度固定时就是永久坏尾，追加字节时就是「还在写」。 */
function badTail(n) {
  return Buffer.concat([MAGIC, Buffer.alloc(n, 0x5a)]);
}

/** 取出某个会话这一轮的帧级账（先断言存在，别让 undefined 静默通过）。 */
function framesOf(out, id) {
  const row = (out.frames || []).find((f) => f.id === id);
  assert.ok(row, 'frames 里必须有 ' + id + ' 的本轮账');
  return row;
}

function diagOf(out, id) {
  return (out.diagnostics || []).find((d) => d.id === id) || null;
}

function clock(start = 1_700_000_000_000) {
  const c = { t: start };
  c.now = () => c.t;
  c.advance = (ms) => {
    c.t += ms;
    return c.t;
  };
  return c;
}

// ---------- ③ 尾帧三态 ----------

test('尾帧三态：尾巴还在长但未成帧 → tail_progressing；停住熬满周期 → tail_stalled', () => {
  const home = freshHome();
  const id = 'tail-grow';
  writeBuf(home, id, Buffer.concat([frame(1), badTail(24)]));
  const files = new Map();
  const c = clock();
  const stallMs = 1000;

  const r1 = scanSessions({ home, files, now: c.now, stallMs });
  const d1 = diagOf(r1, id);
  assert.ok(d1, '半帧必须进 diagnostics');
  assert.equal(d1.reasonCode, 'incompleteTail', '首见那一轮只是半帧，不是停滞');
  const len1 = d1.tailLen;
  assert.equal(len1, 28, '尾部未完成区 = 魔数 4 字节 + 24 字节垃圾');

  // 尾巴继续写，但还没成帧：尾部字节变长 → 有进展，不许报停滞。
  appendBuf(home, id, Buffer.alloc(8, 0x5a));
  c.advance(500);
  const r2 = scanSessions({ home, files, now: c.now, stallMs });
  const d2 = diagOf(r2, id);
  assert.equal(d2.reasonCode, 'tail_progressing', '尾巴还在长就不能判 tail_stalled（旧口径在这里误报）');
  assert.ok(d2.tailLen > len1, 'tailLen 必须随字节增长变大 —— 这是「还在长」的唯一证据');
  assert.equal(d2.tailFirstSeenAt, c.t, '有进展要把观察窗从当前时刻重算');
  assert.equal(d2.tailProgressMs, 0);
  assert.equal(framesOf(r2, id).framesDecoded, 0, '尾巴没解出帧，本轮 0 帧');

  // 增长停止：同一时刻再扫一轮，还没熬满一个周期 → 退回 incompleteTail（不是 progressing）。
  const r3 = scanSessions({ home, files, now: c.now, stallMs });
  const d3 = diagOf(r3, id);
  assert.equal(d3.reasonCode, 'incompleteTail', '停止增长但未到观察窗 → 只是半帧');
  assert.equal(d3.tailProgressMs, 0, '刚有进展的那一轮 progressAge 归零');

  // 熬满一个巡检周期 → tail_stalled。
  c.advance(stallMs);
  const r4 = scanSessions({ home, files, now: c.now, stallMs });
  const d4 = diagOf(r4, id);
  assert.equal(d4.reasonCode, 'tail_stalled');
  assert.equal(d4.tailProgressMs, stallMs);
  assert.equal(d4.tailFirstSeenAt, d2.tailFirstSeenAt, '判停用的是最后一次进展的时刻');
  assert.equal(framesOf(r4, id).framesDecoded, 0, '全程没有新帧');
});

test('尾帧三态：一直没进展就从首见那一刻计时，熬满一个周期判 tail_stalled', () => {
  const home = freshHome();
  const id = 'tail-flat';
  writeBuf(home, id, Buffer.concat([frame(1), badTail(24)]));
  const files = new Map();
  const c = clock();
  const stallMs = 1000;

  const r1 = scanSessions({ home, files, now: c.now, stallMs });
  const d1 = diagOf(r1, id);
  assert.equal(d1.reasonCode, 'incompleteTail');
  assert.equal(d1.tailFirstSeenAt, c.t, '首见时间就是这一轮的时刻');

  c.advance(stallMs - 1);
  const r2 = scanSessions({ home, files, now: c.now, stallMs });
  assert.equal(diagOf(r2, id).reasonCode, 'incompleteTail', '差 1 毫秒还没到观察窗，不许判停');

  c.advance(1);
  const r3 = scanSessions({ home, files, now: c.now, stallMs });
  const d3 = diagOf(r3, id);
  assert.equal(d3.reasonCode, 'tail_stalled');
  assert.equal(d3.tailFirstSeenAt, d1.tailFirstSeenAt, '没进展 → 首见时间不许重记');
  assert.equal(d3.tailAgeMs, stallMs);
});

// ---------- ④ 帧分类：空文件 / 魔数前缀 / 非空无魔数 ----------

test('空文件 → ok；魔数 1~3 字节前缀 → incompleteTail；非空无魔数 → noFrames + corrupt', () => {
  const home = freshHome();
  const empty = 'f-empty';
  writeBuf(home, empty, Buffer.alloc(0));
  for (const n of [1, 2, 3]) writeBuf(home, 'f-prefix-' + n, MAGIC.subarray(0, n));
  writeBuf(home, 'f-junk', Buffer.alloc(64, 0x5a));

  const files = new Map();
  const r1 = scanSessions({ home, files });

  assert.equal(diagOf(r1, empty), null, '空文件是「新建还没写」，不是坏文件，不许进 diagnostics');
  assert.equal(r1.failed.find((f) => f.id === empty), undefined);
  assert.equal(framesOf(r1, empty).framesDecoded, 0);
  assert.equal(r1.sessions.find((s) => s.id === empty), undefined, '空文件没有轮次，不进行列表');

  for (const n of [1, 2, 3]) {
    const d = diagOf(r1, 'f-prefix-' + n);
    assert.ok(d, '魔数前缀 ' + n + ' 字节不能被静默丢掉');
    assert.equal(d.reasonCode, 'incompleteTail');
    assert.equal(d.state, 'incompleteTail');
    assert.equal(d.tailBytes, n);
  }

  const junk = diagOf(r1, 'f-junk');
  assert.ok(junk, '非空无魔数必须进 diagnostics（0.3.5.3 之前这里整份文件静默消失）');
  assert.equal(junk.state, 'noFrames');
  assert.equal(junk.reasonCode, 'corrupt');
  assert.equal(r1.sessions.find((s) => s.id === 'f-junk'), undefined);
  assert.equal(r1.failed.find((f) => f.id === 'f-junk'), undefined, '不是读不了，是解不出帧');

  // 第二轮（文件没动，走缓存复用分支）也不许把这两类事实吞掉。
  const r2 = scanSessions({ home, files });
  assert.equal(diagOf(r2, 'f-junk').state, 'noFrames');
  assert.equal(diagOf(r2, 'f-junk').reasonCode, 'corrupt');
  assert.equal(diagOf(r2, 'f-prefix-3').reasonCode, 'incompleteTail');
  assert.equal(diagOf(r2, empty), null);
});

// ---------- ② 增量：短暂落榜后重新入选 ----------

test('短暂落榜后重新入选仍走增量：framesDecoded = 新增帧数，不是全量重解', () => {
  const home = freshHome();
  for (const id of ['m-a', 'm-b', 'm-c']) writeBuf(home, id, frame(1));
  const files = new Map();

  const r1 = scanSessions({ home, files, limit: 3 });
  assert.equal(r1.scanned, 3);
  for (const id of ['m-a', 'm-b', 'm-c']) assert.equal(framesOf(r1, id).framesDecoded, 1, id + ' 首扫应解 1 帧');

  // 第二轮 limit=1：只让 m-c 入选（把 a/b 的 mtime 压旧），a、b 落榜但增量状态必须保留。
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(sessionFile(home, 'm-a'), old, old);
  fs.utimesSync(sessionFile(home, 'm-b'), old, old);
  const r2 = scanSessions({ home, files, limit: 1 });
  assert.equal(r2.scanned, 1, 'limit=1 只该扫一份');
  assert.equal(r2.changed, 0, 'm-c 没长 → 零解压');
  assert.equal(framesOf(r2, 'm-c').framesDecoded, 0);
  assert.equal(files.has('m-a'), true, '落榜不等于淘汰（20 轮内要留着增量状态）');
  assert.equal(files.get('m-a').lastSeenRound, 1, '落榜项保留首轮记录');

  // 第三轮：a、b 各追加一帧后重新入选 → 都只解新增的 1 帧（全量重解会是 2）。
  appendBuf(home, 'm-a', frame(2));
  appendBuf(home, 'm-b', frame(2));
  const r3 = scanSessions({ home, files, limit: 3 });
  for (const id of ['m-a', 'm-b']) {
    const f = framesOf(r3, id);
    assert.equal(f.framesDecoded, 1, id + ' 重新入选只能解新增的 1 帧（全量重解会是 2）');
    assert.equal(f.decodedTotal, 2, id + ' 累计应是 2 帧');
    assert.equal(r3.sessions.find((s) => s.id === id).turns, 2, id + ' 轮数必须是 2：续解没丢首轮');
  }
  assert.equal(framesOf(r3, 'm-c').framesDecoded, 0, '没动过的会话零解压');
  assert.equal(framesOf(r3, 'm-c').decodedTotal, 1);
});

// ---------- ② 有界缓存 ----------

test('长期离榜被淘汰：第 21 轮还在，第 22 轮删掉（CACHE_KEEP_ROUNDS=20）', () => {
  const home = freshHome();
  writeBuf(home, 'e-stay', frame(1));
  writeBuf(home, 'e-drop', frame(1));
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(sessionFile(home, 'e-drop'), old, old);
  const files = new Map();

  // 第 1 轮：两份都入选。
  const r1 = scanSessions({ home, files, limit: 2 });
  assert.equal(r1.scanned, 2);
  assert.equal(files.get('e-drop').lastSeenRound, 1);

  // 第 2..22 轮：每轮给 e-stay 追加一帧并只让它入选，e-drop 一直离榜。
  let sawAt21 = null;
  let sawAt22 = null;
  for (let round = 2; round <= 22; round += 1) {
    appendBuf(home, 'e-stay', frame(round));
    const out = scanSessions({ home, files, limit: 1 });
    assert.equal(out.scanned, 1);
    assert.equal(framesOf(out, 'e-stay').framesDecoded, 1, '常驻项每轮都该是增量 1 帧');
    if (round === 21) sawAt21 = files.has('e-drop');
    if (round === 22) sawAt22 = files.has('e-drop');
  }
  assert.equal(sawAt21, true, 'round - seen = 21 - 1 = 20，不大于上限，必须在');
  assert.equal(sawAt22, false, 'round - seen = 22 - 1 = 21 > 20，必须淘汰');
  assert.equal(files.has('e-stay'), true, '常驻项不能被误删');
  assert.equal(files.size, 1);
  assert.equal(CACHE_KEEP_ROUNDS, 20);
});

test('一直在榜不会被误淘汰：连扫 21 轮内容不变，lastSeenRound 每轮都要刷', () => {
  // 与上一条互补：那条测「真离榜的会被删」，这条测「一直在榜的不许被删」。
  // 病灶（P1）：unchanged 分支以前只在「缺 tailKey/tailFirstSeenAt」时才 files.set 回写，
  // 安静会话（内容不变、没有未完成尾帧）的 lastSeenRound 永远停在首轮，
  // 于是 round - seen 涨到 21 就把它当「长期离榜」淘汰，下一轮回来只能全量重解。
  const home = freshHome();
  const id = 'stay-quiet';
  writeBuf(home, id, frame(1));
  const files = new Map();

  const r1 = scanSessions({ home, files, limit: 5 });
  assert.equal(framesOf(r1, id).framesDecoded, 1);
  assert.equal(files.get(id).lastSeenRound, 1);

  for (let round = 2; round <= 21; round += 1) {
    const out = scanSessions({ home, files, limit: 5 });
    assert.equal(framesOf(out, id).framesDecoded, 0, '文件没动，每轮都必须零解压（第 ' + round + ' 轮）');
    assert.equal(files.has(id), true, '第 ' + round + ' 轮不许把一直在榜的会话删掉');
    assert.equal(files.get(id).lastSeenRound, round, '第 ' + round + ' 轮必须刷新 lastSeenRound');
  }
  assert.equal(files.size, 1);

  // 第 22 轮：仍在榜，且依然零解压（没被误淘汰 → 不需要重扫）。
  const out22 = scanSessions({ home, files, limit: 5 });
  assert.equal(framesOf(out22, id).framesDecoded, 0, '没被误淘汰就不该走全量重解');
  assert.equal(files.get(id).lastSeenRound, 22);
});

test('trimCache：条目数超上限时淘汰最久没入选的', () => {
  const files = new Map();
  const round = 1;
  const n = CACHE_MAX_ENTRIES + 200;
  for (let i = 0; i < n; i += 1) {
    files.set('c-' + i, { stat: { turns: new Map() }, lastSeenRound: round });
  }
  const kept = trimCache(files, round);
  assert.equal(kept, CACHE_MAX_ENTRIES);
  assert.equal(files.size, CACHE_MAX_ENTRIES, '条目数必须降到上限内');
  assert.equal(files.has('c-0'), false, '同 lastSeenRound 时按插入顺序淘汰（最小的先走）');
  assert.equal(files.has('c-199'), false);
  assert.equal(files.has('c-200'), true);
  assert.equal(files.has('c-' + (n - 1)), true);
});

test('trimCache：容量按 turns/cnt 累加估算，超上限时淘汰最久没入选的', () => {
  function makeTurns(turnCount, wordsPerTurn) {
    const turns = new Map();
    for (let t = 1; t <= turnCount; t += 1) {
      const cnt = new Map();
      for (let w = 0; w < wordsPerTurn; w += 1) cnt.set('w' + t + '-' + w, 1);
      turns.set(t, { lines: 10, short: 1, total: 10, cnt });
    }
    return turns;
  }
  const files = new Map();
  const round = 20;
  // 每条 1（条目）+ 3（轮）+ 700×3（逐句计数）= 2104 单位。
  // 为什么每条造这么大：条数必须压到 CACHE_MAX_ENTRIES 以内，否则先被「条目数上限」删到 1000 条，
  // 容量早就低于上限，这条用例就测不到容量那道闸了（2026-11-28 调上限时当场撞到）。
  // 同时每条要够大：unit > CACHE_MAX_UNITS / (CACHE_MAX_ENTRIES/2) 才能用一半以内的条数超总量。
  const unit = 1 + 3 + 700 * 3;
  const n = Math.ceil((CACHE_MAX_UNITS * 1.1) / unit) + 1;
  assert.ok(n < CACHE_MAX_ENTRIES, '夹条数必须低于条目上限，否则测的是条目闸不是容量闸');
  for (let i = 0; i < n; i += 1) {
    files.set('u-' + i, { stat: { turns: makeTurns(3, 700) }, lastSeenRound: i });
  }
  assert.equal(cacheCost(files.get('u-0')), unit, '单条容量必须是预期值，夹具没造错');

  let before = 0;
  for (const e of files.values()) before += cacheCost(e);
  assert.ok(before > CACHE_MAX_UNITS, '夹具必须真的超容量上限，否则这条用例证明不了什么');

  trimCache(files, round);
  let after = 0;
  for (const e of files.values()) after += cacheCost(e);
  assert.ok(after <= CACHE_MAX_UNITS, '容量必须降到上限内');
  assert.ok(after > CACHE_MAX_UNITS - unit, '只该删到刚好不超，不能多删一整个单位');
  assert.equal(files.has('u-0'), false, '最久没入选的先走');
  assert.equal(files.has('u-' + (n - 1)), true, '最近入选的留着');
});
