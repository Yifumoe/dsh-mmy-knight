import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { scanSessions } from '../lib/health.js';
import { createWorkerScanner, BACKOFF_BASE_MS } from '../lib/health-worker-pool.js';
import { stripCodeTail, pruneMap, stripCode, analyzeRepeat, THOUGHT_MIN_CHARS } from '../lib/repeat.js';

// 2026-11-28 0.3.4.2（五路审计剩余四条）：
//   A2/A3 增量复用判据：只看 size 会漏掉「同尺寸改写」与「原地变长重写」。
//   退避闸门：活线程上一轮失败后仍能立刻再投，退避形同虚设。
//   B3 未闭合围栏：切点回退到围栏开头 → 退化全文剥离（O(n²) 回来）。
//   F5 剪枝：按插入序淘汰先删长期在用的老会话，熔断额度跟着清零。

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-0342-'));
const WS = '--fix--';

function turnLine(turn, shorts) {
  const reasoning = Array.from({ length: shorts }, () => '好。').join('\n');
  return JSON.stringify({ type: 'assistant/message', data: { turn, message: { content: [{ type: 'reasoning', text: reasoning }] } } });
}
function turnLineText(turn, unit, n) {
  const reasoning = Array.from({ length: n }, () => unit).join('\n');
  return JSON.stringify({ type: 'assistant/message', data: { turn, message: { content: [{ type: 'reasoning', text: reasoning }] } } });
}
function turnStart(turn) {
  return JSON.stringify({ type: 'turn/start', data: { turn } });
}
function sessionFile(id) {
  return path.join(HOME, 'sessions', WS, id, 'session.v4.jsonl.zstd');
}
function writeSession(id, text) {
  const dir = path.join(HOME, 'sessions', WS, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(text, 'utf8')));
}

test('A2 增量：大小相同但时间戳不同，必须重扫（只看 size 会复用旧结果）', () => {
  const id = 'same-size';
  writeSession(id, turnStart(1) + '\n' + turnLine(1, 2) + '\n');
  const files = new Map();
  const r1 = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files });
  assert.equal(r1.changed, 1, '首扫要解压');
  const prev = files.get(id);
  assert.ok(prev, 'files 里应记下这份会话');
  // 不真改文件：直接把缓存记录改成「大小一样、时间早 5 秒」，等价于「上次记的是旧版本」。
  // 这样测的就是第一道关——若判据只比 size，这一轮会被误判成没动而复用旧结果。
  const real = fs.statSync(sessionFile(id));
  files.set(id, { ...prev, size: real.size, mtimeMs: real.mtimeMs - 5000, ino: real.ino });
  const r2 = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files });
  assert.equal(r2.changed, 1, '大小相同但 mtime 不同 → 必须重扫');
  const after = files.get(id);
  assert.equal(after.size, real.size, '夹具前提：两轮大小一致（正是只看 size 抓不到的场景）');
  assert.equal(after.mtimeMs, real.mtimeMs, '重扫后应记下真实时间戳');
});


test('A3 增量：原地变长重写必须从头解，不能从旧偏移续解', () => {
  const id = 'grow-rewrite';
  writeSession(id, turnStart(1) + '\n' + turnLine(1, 1) + '\n');
  const files = new Map();
  scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files });
  const old = files.get(id);
  // 整体重写成 3 轮（不是追加）：总长变了，但前缀已不是原来那份字节流。
  const rewritten = [1, 2, 3].map((n) => turnStart(n) + '\n' + turnLine(n, 3) + '\n').join('');
  writeSession(id, rewritten);
  const r2 = scanSessions({ home: HOME, maxAgeDays: 3, limit: 10, files });
  const row = r2.sessions.find((s) => s.id === id);
  assert.equal(r2.changed, 1, '变长重写必须重解');
  assert.equal(row.turns, 3, '重写后应读到 3 轮（从旧偏移续解会错帧丢轮）');
  assert.ok(old && old.size < fs.statSync(sessionFile(id)).size, '夹具前提：新文件更大');
});

test('退避闸门：活线程一轮失败后，退避期内不再投递', async () => {
  const made = [];
  const clock = (() => { let t = 1_000_000; return { now: () => t, advance: (ms) => (t += ms) }; })();
  const scanner = createWorkerScanner({
    now: clock.now,
    createWorker: () => {
      const handlers = { message: [], error: [], exit: [] };
      const w = {
        posted: [],
        unref() {},
        on(evt, fn) { handlers[evt].push(fn); return this; },
        postMessage(msg) { this.posted.push(msg); },
        terminate() {},
        emit(evt, arg) { for (const fn of handlers[evt]) fn(arg); },
      };
      made.push(w);
      return w;
    },
  });
  const p1 = scanner.scan({ home: HOME, maxAgeDays: 3, limit: 5 });
  assert.equal(made.length, 1, '首轮应建一个线程');
  made[0].emit('message', { id: made[0].posted[0].id, ok: false, error: 'boom' });
  assert.equal(await p1, null, '失败那轮返回 null');
  const p2 = scanner.scan({ home: HOME, maxAgeDays: 3, limit: 5 });
  assert.equal(await p2, null, '退避期内直接返回 null');
  assert.equal(made[0].posted.length, 1, '退避期内不得再投递（以前活线程会绕过闸门再投一次）');
  clock.advance(BACKOFF_BASE_MS + 1);
  const p3 = scanner.scan({ home: HOME, maxAgeDays: 3, limit: 5 });
  assert.equal(made[0].posted.length, 2, '退避到期后恢复投递');
  made[0].emit('message', { id: made[0].posted[1].id, ok: true, scanned: 0, changed: 0, sessions: [] });
  assert.deepEqual(await p3, { id: made[0].posted[1].id, ok: true, scanned: 0, changed: 0, sessions: [] });
  scanner.dispose();
});

test('B3 未闭合围栏：切点不得退到围栏开头（否则退化成全文剥离）', () => {
  const prose = '我先看一下这个文件的实现，然后再决定怎么改。'.repeat(40);
  const js = 'const value = 12345;\n'.repeat(2000);
  const text = prose + '\n```js\n' + js;
  const trace = {};
  const out = stripCodeTail(text, { trace });
  assert.ok(trace.start > 0, '应只剥尾部窗口，start 必须 > 0（退化成 0 就是全文剥离）');
  assert.ok(text.length - trace.start < text.length / 2, '窗口应远小于全文');
  assert.ok(stripCode(text).endsWith(out), '剥离结果仍然是全文剥离的后缀（判据等价）');
});

test('B3 闭合围栏：仍要回退到围栏开头，保住等价性', () => {
  const prose = '我先看一下这个文件的实现，然后再决定怎么改。'.repeat(40);
  const js = 'const value = 12345;\n'.repeat(2000);
  const text = prose + '\n```js\n' + js + '\n```\n' + prose;
  const out = stripCodeTail(text);
  assert.ok(stripCode(text).endsWith(out), '闭合围栏也要保持后缀性质');
  assert.equal(stripCode(text).slice(-6000), out.slice(-6000), '尾窗逐字符一致');
});

test('F5 剪枝：按最近活动时间淘汰，而不是插入顺序', () => {
  const map = new Map();
  // 老会话 busy 最早插入、但一直活跃；newcomer 最后插入却再没动过。
  map.set('busy', { lastAt: 900 });
  map.set('mid', { lastAt: 500 });
  map.set('idle', { lastAt: 100 });
  map.set('newcomer', { lastAt: 200 });
  pruneMap(map, 3, (v) => v.lastAt);
  assert.deepEqual([...map.keys()].sort(), ['busy', 'mid', 'newcomer'], '被淘汰的应是最久没动的 idle');
  assert.ok(map.has('busy'), '最活跃的老会话不能被删（旧实现会先删它）');
});

test('F5 剪枝：取不到时间时退回插入顺序，不抛错', () => {
  const map = new Map([['a', 1], ['b', 2], ['c', 3]]);
  pruneMap(map, 2, () => Number.NaN);
  assert.equal(map.size, 2, '仍要收到上限');
  const plain = new Map([['x', 1], ['y', 2], ['z', 3]]);
  pruneMap(plain, 2);
  assert.deepEqual([...plain.keys()], ['y', 'z'], '不传 getTs 时保持旧语义');
});

// ---------------------------------------------------------------- F1 思考段 600 字门槛（审计 F1）

test('F1 门槛：短思考（89 字 30 行「写。」）判据本身能命中，但被 THOUGHT_MIN_CHARS 挡住', () => {
  // 门槛是流式通道门外那道 if，不在 analyzeRepeat 里 —— 所以两件事要分开断言，
  // 否则下次把门槛调小、判据没生效也看不出来。
  const text = Array.from({ length: 30 }, () => '写。').join('\n');
  assert.ok(text.length < THOUGHT_MIN_CHARS, `样本必须短于门槛，实际 ${text.length}`);

  const hit = analyzeRepeat(stripCodeTail(text), { echoMin: 2, paraMin: 3, sentMin: 5, loopMin: 4, shortRepeatMin: 8, maxRunMin: 10, nudgeRun: 3 });
  assert.ok(hit, '判据本身应该在 89 字上命中（否则这条测的就不是门槛）');
  assert.equal(hit.kind, 'echo');
  assert.ok(hit.count >= 3);

  // 门槛语义：不到门槛不判 = 整段放行
  const wouldJudge = text.length >= THOUGHT_MIN_CHARS;
  assert.equal(wouldJudge, false, '门槛应挡住这段短思考');
});

test('F1 门槛：过门槛后同一段文本会被判据接住（数字不被随手改小）', () => {
  assert.equal(THOUGHT_MIN_CHARS, 600, '门槛数字被改必须同步改文档与这条断言');
  const text = Array.from({ length: 240 }, () => '写。').join('\n');
  assert.ok(text.length >= THOUGHT_MIN_CHARS, `样本必须过门槛，实际 ${text.length}`);
  const hit = analyzeRepeat(stripCodeTail(text), { echoMin: 2, paraMin: 3, sentMin: 5, loopMin: 4, shortRepeatMin: 8, maxRunMin: 10, nudgeRun: 3 });
  assert.ok(hit && hit.count >= 3, '过门槛后必须命中');
});

