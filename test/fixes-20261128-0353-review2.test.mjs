/**
 * 0.3.5.3 回归 · 复核补洞（team knight-0353 / t5）。
 *
 * 复核报告 .cache/audit-0353/review.md 的 P1/P2 是**测试真空**，不是实现错：
 * 两条真修都在，但既有用例够不着。
 *
 *   P1（lib/health.js:1084）同步 scan() 的卸载闸：dispose() 之后再调同步 scan，
 *      必须在提交前短路成 {cancelled:true}，且不写状态文件。
 *      既有 unload 用例只走 impl.scanAsync（覆盖的是 runRefresh 那道闸 :1236），
 *      唯一那次真 scan() 发生在「未卸载」状态，所以把 :1084 改成 if (false) 也全绿。
 *
 *   P2（lib/health.js:225）noFrames 只对 from === 0 生效：增量续解（from > 0）时
 *      「这一段没有魔数」只是「还没等到新帧」，不是「整份文件没有帧」。
 *      既有用例只测了 from === 0（空文件 / 1~3 字节魔数前缀 / 整段无魔数），
 *      所以把 :225 改成 if (true) 也全绿。
 *
 * 夹具口径与 fixes-20261128-0353-tail-cache.test.mjs 一致：独立 HOME、真 zstd 帧。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { createSessionHealth, scanSessions, decodeFrames } from '../lib/health.js';

const WS = '--fixture-review2--';
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

let homeSeq = 0;
function freshHome() {
  homeSeq += 1;
  return fs.mkdtempSync(path.join(os.tmpdir(), 'knight-0353-r2-' + homeSeq + '-'));
}

function turnStart(turn) {
  return JSON.stringify({ type: 'turn/start', data: { turn } });
}

function turnLine(turn) {
  return JSON.stringify({
    type: 'assistant/message',
    data: { turn, message: { content: [{ type: 'reasoning', text: '复核补洞用的一轮正常内容。' }] } },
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

function diagOf(out, id) {
  return (out.diagnostics || []).find((d) => d.id === id) || null;
}

function framesOf(out, id) {
  const row = (out.frames || []).find((f) => f.id === id);
  assert.ok(row, 'frames 里必须有 ' + id + ' 的本轮账');
  return row;
}

/** 造引擎：独立 HOME + 独立 cacheDir，标题固定为空 Map（不碰宿主）。 */
function makeEngine(home) {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-0353-r2-cache-'));
  const engine = createSessionHealth({
    wsDir: home,
    home,
    cacheDir: cache,
    log: () => {},
    loadTitles: async () => new Map(),
  });
  return { engine, cache };
}

// ---------- P1：同步 scan() 的卸载闸（lib/health.js:1084） ----------

test('P1：dispose() 后直接调同步 scan() → cancelled，且一个字节都不写盘', () => {
  const home = freshHome();
  writeBuf(home, 'p1-sync', frame(1));
  const { engine, cache } = makeEngine(home);
  try {
    engine.dispose();
    const r = engine.scan();
    assert.equal(r.cancelled, true, '卸载后同步扫描必须在提交前短路（:1084）');
    assert.equal(r.ok, undefined, '不许把结果当成功返回');
    assert.equal(engine.build(), null, 'lastResult 不许落地');
    assert.equal(engine.lastScan(), null, 'lastScan 不许前进');
    assert.equal(fs.existsSync(engine.statePath), false, '卸载后一个状态文件都不许生成');

    // 再调一次也不许「第二次就写了」。
    const r2 = engine.scan();
    assert.equal(r2.cancelled, true);
    assert.equal(fs.existsSync(engine.statePath), false);
  } finally {
    try {
      engine.dispose();
    } catch {
      /* 收尾 */
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cache, { recursive: true, force: true });
  }
});

test('P1：先正常落地一份快照，卸载后再 scan —— 磁盘快照与 lastResult 逐字节不变', () => {
  const home = freshHome();
  writeBuf(home, 'p1-a', frame(1));
  const { engine, cache } = makeEngine(home);
  try {
    // 第一轮：未卸载，正常落地。
    const first = engine.scan();
    assert.equal(first.ok, true, '前提：未卸载时必须正常出结果');
    const statePath = engine.statePath;
    assert.equal(fs.existsSync(statePath), true, '前提：第一轮必须写状态文件');
    const before = fs.readFileSync(statePath);
    const scanId1 = engine.lastScan().scanId;

    // 让第二轮的结果必然不同（多一份会话），这样「有没有真提交」一眼可辨。
    writeBuf(home, 'p1-b', frame(2));

    engine.dispose();
    const r2 = engine.scan();
    assert.equal(r2.cancelled, true, '卸载后的同步扫描必须 cancelled');
    assert.equal(engine.build(), first, 'lastResult 必须还是第一轮那份');
    assert.equal(engine.build().at, first.at, 'at 不许变');
    assert.equal(engine.lastScan().scanId, scanId1, 'lastScan 不许前进');
    const after = fs.readFileSync(statePath);
    assert.equal(Buffer.compare(before, after), 0, '状态文件必须逐字节不变（含 scanned 等字段）');
    const disk = JSON.parse(after.toString('utf8'));
    assert.equal(disk.scanned, first.scanned, '磁盘快照不许被第二轮覆盖');
  } finally {
    try {
      engine.dispose();
    } catch {
      /* 收尾 */
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cache, { recursive: true, force: true });
  }
});

// ---------- P2：noFrames 的 from > 0 守卫（lib/health.js:225） ----------

test('P2：两帧文件首扫 ok → 追加无魔数垃圾，from>0 的第二轮不许判 noFrames/corrupt', () => {
  const home = freshHome();
  const id = 'p2-grow';
  writeBuf(home, id, Buffer.concat([frame(1), frame(2)]));
  const files = new Map();

  const r1 = scanSessions({ home, files });
  assert.equal(diagOf(r1, id), null, '两份好帧首扫必须干净（不进 diagnostics）');
  assert.equal(framesOf(r1, id).framesDecoded, 2);
  assert.equal(r1.sessions.find((s) => s.id === id).turns, 2);

  // 追加 16 字节 0x5a：from > 0，且这一段确实一个魔数都没有 —— 正是 P2 的窗口。
  appendBuf(home, id, Buffer.alloc(16, 0x5a));
  const r2 = scanSessions({ home, files });
  assert.equal(
    diagOf(r2, id),
    null,
    'from>0 只是「还没等到新帧」，不许按「整份文件没帧」报（:225 的 from===0 守卫）',
  );
  assert.equal(framesOf(r2, id).framesDecoded, 0, '垃圾解不出帧');
  assert.equal(framesOf(r2, id).decodedTotal, 2, '累计帧数不许被清零');
  assert.ok(r2.sessions.find((s) => s.id === id), '已有两轮可用数据，必须留在 sessions 里');
  assert.equal(r2.failed.find((f) => f.id === id), undefined, '不是读不了盘');

  // 保持可解：随后补一帧真数据，仍从增量位置续解，只解新增这 1 帧。
  appendBuf(home, id, frame(3));
  const r3 = scanSessions({ home, files });
  assert.equal(diagOf(r3, id), null, '补上真帧后仍然干净');
  assert.equal(framesOf(r3, id).framesDecoded, 1, '只解新增的 1 帧');
  assert.equal(framesOf(r3, id).decodedTotal, 3, '累计 3 帧');
  assert.equal(r3.sessions.find((s) => s.id === id).turns, 3);
});

test('P2：decodeFrames 直测 —— from===0 无魔数才 noFrames；from>0 同样内容保持 ok；真半帧仍 incompleteTail', () => {
  const twoFrames = Buffer.concat([frame(1), frame(2)]);
  const junk = Buffer.alloc(16, 0x5a);

  // ① 整份文件（from=0）只有垃圾 → noFrames，这是该档唯一该触发的地方。
  const whole = decodeFrames(junk, 0);
  assert.equal(whole.diag.state, 'noFrames', 'from===0 且非空无魔数 → noFrames');
  assert.equal(whole.diag.tailLen, junk.length);

  // ② 同一段垃圾接在两份好帧后面，从两帧末尾（from>0）续解 → 保持 ok，不报 noFrames。
  const appended = Buffer.concat([twoFrames, junk]);
  const inc = decodeFrames(appended, twoFrames.length);
  assert.equal(inc.diag.state, 'ok', 'from>0 时「这段没魔数」不等于「整份文件没帧」');
  assert.equal(inc.text, '', '没解出新文本');
  assert.equal(inc.next, appended.length, '消费到文件末尾，等下一轮追加');
  assert.equal(inc.diag.decodedFrames, 0);

  // ③ 守卫不许误伤真半帧：from>0、尾部只落 1~3 字节魔数前缀 → 仍是 incompleteTail，下次拼齐。
  for (const n of [1, 2, 3]) {
    const half = Buffer.concat([twoFrames, MAGIC.subarray(0, n)]);
    const d = decodeFrames(half, twoFrames.length);
    assert.equal(d.diag.state, 'incompleteTail', '魔数前缀 ' + n + ' 字节必须留给下次拼接');
    assert.equal(d.diag.tailBytes, n);
    assert.equal(d.diag.tailOffset, twoFrames.length, '尾部起点就是前缀起点');
    assert.equal(d.next, twoFrames.length, 'next 必须退回到前缀起点，否则这半截帧头永久丢');
  }
});
