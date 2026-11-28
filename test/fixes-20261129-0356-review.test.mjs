/**
 * 0.3.5.6 复核补充三例（team knight-0353 / t13 复核报的 medium 测试真空）。
 *
 * V1：repeatGuardEnabled 兜底 ?? 0 的回归。llm/stream 钩子**总是挂**（开关在流内现读，
 *     改配置不用重启），所以判据不是「挂不挂钩子」，而是空配置下流原样透传。
 *     注意样本必须拆两段：命中后要探下一格，只有上游还在继续才截断
 *     （lib/repeat.js:1466-1482），一次吐完的流开与关表现相同、测不出兜底。
 * V1b：repeatGuardBody 兜底 ?? 1 的回归。它现在是 1，与 lib/config.js:16 的
 *     Schema.natural().default(1) 一致（没写错），但此前没有用例守——改成 ?? 0 时
 *     线上正文拦截会静默失效而全量仍绿。
 * V2：宿主只给「全局工具注册表」形状、不给本轮清单时，不许拿注册表判 available。
 *
 * 钩子签名照 test/fixes-20261129-0356-repeat.test.mjs：handler(payload, next)，
 * 第二个参数是「取下游流」的函数。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { registerRepeatGuard } from '../lib/repeat.js';
import { resolveNarrator, NARRATOR_UNKNOWN } from '../lib/progress.js';

/**
 * 正文里放 5 行「跑。」、间隔 8 行正常内容。
 * 判据（lib/repeat.js:371-383 tinyFromLines）：LOOP_WINDOW=40 行窗口内 ≤2 字行
 * ≥ tinyRepeatMin（默认 5）且占窗口 ≥10%。40 行里 5 个 = 12.5%，刚好达标。
 */
function bodyTinySample() {
  const lines = [];
  for (let i = 0; i < 40; i += 1) {
    lines.push(i % 8 === 4 ? '跑。' : '这一行是正常长度的一句话，用来把两字行隔开，避免其它判据抢先命中。');
  }
  return lines.join('\n') + '\n';
}

/** 命中样本 +「后面还在继续」的第二段，供两条用例共用。 */
function twoChunkSample() {
  return [
    { type: 'text-delta', text: bodyTinySample() },
    { type: 'text-delta', text: '后面还有话，说明这不是正常收尾。\n跑。\n' },
  ];
}

/** 收集钩子：假 ctx 只提供 on / effect / logger。 */
function collectHooks() {
  const hooks = [];
  const ctx = {
    on(event, handler, opts) { hooks.push({ event, handler, opts }); },
    effect(fn) { if (typeof fn === 'function') fn(); },
    logger: { info() {}, warn() {} },
  };
  return { ctx, hooks };
}

/** 把 chunk 列表包装成合法的异步迭代流。 */
function fromList(chunks) {
  let i = 0;
  return {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      if (i < chunks.length) return { done: false, value: chunks[i++] };
      return { done: true, value: undefined };
    },
  };
}

/** 取出 llm/stream 包装器并把整条流跑完，返回下游看到的 chunk 列表。 */
async function runStream(hooks, chunks, payload = { sessionId: 'sess-0356-review' }) {
  const hook = hooks.find((h) => h.event === 'llm/stream');
  assert.ok(hook, 'registerRepeatGuard 必须挂上 llm/stream');
  const out = [];
  const stream = hook.handler(payload, () => fromList(chunks));
  for await (const chunk of stream) out.push(chunk);
  return out;
}

test('空配置下总开关兜底为 0（关）：两段复读样本都原样透传、不截断', async () => {
  const { ctx, hooks } = collectHooks();
  registerRepeatGuard(ctx, {});
  const chunks = twoChunkSample();
  const outputs = await runStream(hooks, chunks);
  const text = outputs.map((c) => c.text ?? '').join('');
  assert.equal(text, chunks.map((c) => c.text).join(''), '总开关关掉时一个字节都不许动');
  assert.ok(!outputs.some((c) => c.type === 'finish'), '关掉时不许补 finish（兜底写成 ?? 1 时此例必红）');
});

test('显式开总开关、正文总开关走兜底：正文两字行仍被拦（bodyGuard 兜底是 1）', async () => {
  const { ctx, hooks } = collectHooks();
  registerRepeatGuard(ctx, { repeatGuardEnabled: 1, repeatGuardTinyRepeat: 5 });
  const outputs = await runStream(hooks, twoChunkSample());
  const text = outputs.map((c) => c.text ?? '').join('');
  assert.ok(
    outputs.some((c) => c.type === 'finish'),
    'bodyGuard 兜底为 1 时两字行样本应被判复读并截断（出现 finish），不该原样透传',
  );
  assert.ok(!text.includes('后面还有话'), '命中后不该把后续正文也放出去');
});

test('只有全局注册表形状（工具名当键、无 available 字段）→ 判 unknown', () => {
  const registryOnly = {
    tools: { mmy_say: { name: 'mmy_say' }, ops_bash: { name: 'ops_bash' }, sticker_send: { name: 'sticker_send' } },
  };
  const n = resolveNarrator(registryOnly, {});
  assert.equal(n.state, NARRATOR_UNKNOWN, '全局注册表 ≠ 本轮可用，必须判 unknown');
  assert.equal(n.available, false);

  const messy = { ...registryOnly, toolNames: 42, availableTools: 'not-a-list', agent: 7, session: [] };
  assert.equal(resolveNarrator(messy, {}).state, NARRATOR_UNKNOWN, '形状不对的候选不算清单');
});
