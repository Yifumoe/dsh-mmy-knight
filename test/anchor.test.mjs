import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTION_REMINDER, registerThinkingLang, tzReminder } from '../lib/thinking.js';

/** 最小 ctx：只收集事件回调。 */
function makeCtx() {
  const handlers = new Map();
  return {
    handlers,
    on(name, fn) {
      handlers.set(name, fn);
    },
  };
}

async function runPreStep(ctx, sessionId, turn) {
  const handler = ctx.handlers.get('agent/pre-step');
  const payload = { agent: { session: { id: sessionId } }, turn };
  const decision = { kind: 'enter', messages: [] };
  return handler(payload, async () => decision);
}

test('每轮注入行动锚：默认开启，语言 + 时区 + 交流 + 行动合成一条', async () => {
  const ctx = makeCtx();
  registerThinkingLang(ctx, { thinkingLangGuard: 1, thinkingLangStyle: 1, actionAnchor: 1 });
  const out = await runPreStep(ctx, 'anchor-s1', 1);
  const text = out.messages.map((m) => m.content?.[0]?.text ?? '').join('\n');
  assert.ok(text.includes(ACTION_REMINDER), '应注入行动锚原文');
  assert.ok(ACTION_REMINDER.startsWith('［每轮重申·行动］'));
  assert.ok(text.includes('［每轮重申·时区］'), '应注入时区基准');
  assert.ok(text.includes('UTC+8'), '时区段应写明 UTC+8');
  assert.equal(out.messages.length, 1, '合并成一条 user message');
});

test('行动锚可单独关闭：关掉后不再出现行动段', async () => {
  const ctx = makeCtx();
  registerThinkingLang(ctx, { thinkingLangGuard: 1, thinkingLangStyle: 1, actionAnchor: 0 });
  const out = await runPreStep(ctx, 'anchor-s2', 1);
  const text = out.messages.map((m) => m.content?.[0]?.text ?? '').join('\n');
  assert.equal(text.includes('每轮重申·行动'), false);
  assert.ok(text.includes('［每轮重申·语言］') && text.includes('［每轮重申·交流］'));
});

test('时区段可单独关闭', async () => {
  const ctx = makeCtx();
  registerThinkingLang(ctx, { thinkingLangGuard: 1, thinkingLangStyle: 1, actionAnchor: 1, timeZoneHint: 0 });
  const out = await runPreStep(ctx, 'anchor-s3', 1);
  const text = out.messages.map((m) => m.content?.[0]?.text ?? '').join('\n');
  assert.equal(text.includes('每轮重申·时区'), false);
});

test('时区段内容：UTC+8、带现算时间、按上海时区格式化', () => {
  const t = tzReminder(new Date('2026-11-26T01:37:00+08:00'));
  assert.ok(t.includes('UTC+8'));
  assert.ok(t.includes('2026-11-26 01:37'), '应带注入时刻（Asia/Shanghai）');
  // 跨日校验：UTC 17:37 = 北京次日 01:37
  const t2 = tzReminder(new Date('2026-11-25T17:37:00Z'));
  assert.ok(t2.includes('2026-11-26 01:37'), 'UTC 时间要换算成北京时间');
});

test('行动锚不含复读原词（防 priming）', () => {
  for (const word of ['继续', '让我', '先念']) {
    assert.equal(ACTION_REMINDER.includes(word), false, `不该出现：${word}`);
  }
});
