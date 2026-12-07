/**
 * R3-02/R3-03/R3-05 与 t3-F4/F5/F6/F7 的回归用例（2026-12-06 第三轮审查）。
 *
 * 锁住三件事：
 *   1. 中文 + 已闭合围栏代码 + 中文：离线与流式都必须判中文（R3-02/R3-03）；
 *   2. 累计 >10000 触发尾部裁切后，结论仍与离线一致（R3-05）；
 *   3. 同轮已有 repeat steer 时 thinking 不再发第二条，纠正延到下一轮 pre-step（t3-F4）；
 *      steer 抛错要回滚冷却，下一次 turn-stopping 仍会重试（t3-F5）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  COMPLETE_REMINDER,
  classifyThinking,
  fenceRanges,
  guardStream,
  registerThinkingLang,
  styleReminder,
} from '../lib/thinking.js';

const BT = String.fromCharCode(96);
const FENCE = BT + BT + BT;
const ZH = '这是一段中文推理，说明我为什么要先看实现再决定怎么改，边界情况都要算清楚。';
const JS_UNIT = 'const value = compute(input); function helper(a) { return a * 2; }\n';

function zh(chars) {
  return ZH.repeat(Math.ceil(chars / ZH.length)).slice(0, chars);
}
function code(chars) {
  return JS_UNIT.repeat(Math.ceil(chars / JS_UNIT.length)).slice(0, chars);
}
/** 围栏块：开标记 + 代码 + 闭标记，块本身约 chars + 8 字符。 */
function block(chars) {
  return '\n' + FENCE + 'js\n' + code(chars) + '\n' + FENCE + '\n';
}

function newState() {
  return { turn: new Map(), flagged: new Map(), lastSteer: new Map() };
}
function tempDir() {
  return mkdtempSync(join(tmpdir(), 'knight-r3-thinking-'));
}
function logLines(dir) {
  const file = join(dir, 'thinking-lang.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
async function* deltaStream(text, size = 200) {
  for (let i = 0; i < text.length; i += size) {
    yield { type: 'reasoning-delta', text: text.slice(i, i + size) };
  }
}
async function drain(stream) {
  let chunks = 0;
  for await (const _ of stream) chunks += 1;
  return chunks;
}
function makeCtx() {
  const handlers = new Map();
  return { handlers, on(name, fn) { handlers.set(name, fn); } };
}

// 构造按 t3 报告实测口径：A = 中文800 + 围栏代码1500 + 中文2000。
const A = zh(800) + block(1500) + zh(2000);
// G5 = 中文150 + 围栏代码8000 + 中文150（流式曾提前判 true）。
const G5 = zh(150) + block(8000) + zh(150);
// G4 = 中文2000 + 围栏8000 + 中文100（离线曾判 true）。
const G4 = zh(2000) + block(8000) + zh(100);
// LONG = 10800 字符，累计超过 10000，会触发尾部裁切。
const LONG = zh(800) + block(8000) + zh(2000);
const EN = 'the model keeps writing its reasoning in english while reading logs and code. '.repeat(200);

test('R3-02：中文 + 已闭合围栏代码 + 中文，离线判中文（切点落在围栏内也不剥尾巴中文）', () => {
  const v = classifyThinking(A);
  assert.equal(v.english, false);
  assert.ok(v.cjk > 1000, '围栏后的中文不能被整段剥掉，cjk=' + v.cjk);
  assert.ok(v.latin < 100, '围栏里的代码不应计入 latin，latin=' + v.latin);
});

test('R3-02：围栏更长（B 组 3000 字符）同样判中文', () => {
  const text = zh(800) + block(3000) + zh(2000);
  assert.equal(classifyThinking(text).english, false);
});

test('R3-02：未闭合围栏开在窗口之前（C 组）也不判英文', () => {
  const text = zh(200) + '\n' + FENCE + 'js\n' + code(6000);
  const v = classifyThinking(text);
  assert.equal(v.english, false);
  assert.equal(v.latin, 0);
});

test('fenceRanges：闭合区间与未闭合开标记位置可用', () => {
  const closed = fenceRanges(A);
  assert.equal(closed.closed.length, 1);
  assert.equal(closed.end, A.length);
  const open = fenceRanges(zh(100) + '\n' + FENCE + 'js\n' + code(500));
  assert.equal(open.closed.length, 0);
  assert.ok(open.end < zh(100).length + 10, 'end 应指向未闭合开标记');
});

test('R3-03：G5（8310 字符）流式不再提前判 true，与离线一致', async () => {
  const dir = tempDir();
  try {
    assert.equal(classifyThinking(G5).english, false, '离线必须先判中文');
    const state = newState();
    await drain(guardStream(deltaStream(G5), 's-g5', { cacheDir: dir }, state));
    assert.equal(state.flagged.has('s-g5'), false, '流式不得提前标记');
    assert.deepEqual(logLines(dir), [], '不该写 detected 日志');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-03：A/G4 流式结论与离线一致（都判中文）', async () => {
  for (const [id, text] of [['a', A], ['g4', G4]]) {
    const dir = tempDir();
    try {
      assert.equal(classifyThinking(text).english, false, id + ' 离线应判中文');
      const state = newState();
      await drain(guardStream(deltaStream(text), 's-' + id, { cacheDir: dir }, state));
      assert.equal(state.flagged.has('s-' + id), false, id + ' 流式应判中文');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('R3-05：累计 >10000 触发裁切后，长流仍判中文', async () => {
  assert.ok(LONG.length > 10000, '构造必须超过裁切阈值');
  assert.equal(classifyThinking(LONG).english, false);
  const dir = tempDir();
  try {
    const state = newState();
    await drain(guardStream(deltaStream(LONG), 's-long', { cacheDir: dir }, state));
    assert.equal(state.flagged.has('s-long'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('纯英文流仍能检出（修误伤不能漏判）', async () => {
  assert.equal(classifyThinking(EN).english, true);
  const dir = tempDir();
  try {
    const state = newState();
    await drain(guardStream(deltaStream(EN), 's-en', { cacheDir: dir }, state));
    assert.equal(state.flagged.get('s-en'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('t3-F4：同轮已有 repeat steer 时不发第二条，纠正延到下一轮 pre-step', async () => {
  const ctx = makeCtx();
  const dir = tempDir();
  try {
    registerThinkingLang(ctx, { thinkingLangGuard: 1, thinkingLangStrict: 1, cacheDir: dir });
    const stream = ctx.handlers.get('llm/stream')(
      { sessionId: 's4', purpose: null },
      () => deltaStream(EN),
    );
    await drain(stream);
    const steers = [];
    const agent = {
      session: { id: 's4' },
      inbox: { nextStep: [{ source: { kind: 'plugin:repeat-guard' } }] },
      steer: (message) => steers.push(message),
    };
    ctx.handlers.get('agent/turn-stopping')({ agent });
    assert.equal(steers.length, 0, '本轮已有 repeat steer，不能再发一条');
    const decision = { kind: 'enter', messages: [] };
    const out = await ctx.handlers.get('agent/pre-step')({ agent, turn: 1 }, async () => decision);
    const text = out.messages.map((m) => m.content?.[0]?.text ?? '').join('\n');
    assert.ok(text.includes('［语言纠正］'), '下一轮 pre-step 必须补上纠正');
    const again = await ctx.handlers.get('agent/pre-step')({ agent, turn: 1 }, async () => decision);
    const againText = again.messages.map((m) => m.content?.[0]?.text ?? '').join('\n');
    assert.equal(againText.includes('［语言纠正］'), false, '同一轮不能重复注入');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('t3-F5：steer 失败回滚冷却，下一次 turn-stopping 仍会重试', async () => {
  const ctx = makeCtx();
  const dir = tempDir();
  try {
    registerThinkingLang(ctx, { thinkingLangGuard: 1, thinkingLangStrict: 1, cacheDir: dir });
    const stream = ctx.handlers.get('llm/stream')({ sessionId: 's5', purpose: null }, () => deltaStream(EN));
    await drain(stream);
    let attempts = 0;
    const agent = {
      session: { id: 's5' },
      steer: () => {
        attempts += 1;
        if (attempts === 1) throw new Error('boom');
      },
    };
    ctx.handlers.get('agent/turn-stopping')({ agent });
    assert.equal(attempts, 1);
    ctx.handlers.get('agent/turn-stopping')({ agent });
    assert.equal(attempts, 2, '冷却必须回滚，否则第二次被 10 分钟限流吃掉');
    assert.ok(logLines(dir).some((line) => line.action === 'steer-error'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('t3-F6/F7：完整度提醒写明与过程提醒的优先级，语音条补回动作对象', () => {
  assert.ok(COMPLETE_REMINDER.includes('过程提醒要求简短时'));
  const text = styleReminder(undefined);
  assert.ok(text.includes('别再用播报工具重念'));
});
