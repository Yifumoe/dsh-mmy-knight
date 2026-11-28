import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUILTIN_NARRATOR_NAMES,
  NARRATOR_AVAILABLE,
  NARRATOR_UNAVAILABLE,
  NARRATOR_UNKNOWN,
  buildNudges,
  lastStepWasSilent,
  matchesNarratorName,
  pickProgressNudge,
  registerProgressNudge,
  resolveNarrator,
} from '../lib/progress.js';
import { styleReminder } from '../lib/thinking.js';

/** 造一个「宿主给了本轮可用工具清单」的作用域。 */
function ctxWithTools(names) {
  return { toolNames: names };
}

/** 造一个「宿主没给清单」的作用域。 */
function ctxWithoutTools() {
  return { on() {} };
}

test('①清单里含 mmy_say → 三态 available', () => {
  const n = resolveNarrator(ctxWithTools(['ops_bash', 'mmy_say', 'sticker_send']), {});
  assert.equal(n.state, NARRATOR_AVAILABLE);
  assert.equal(n.available, true);
  assert.equal(n.known, 'yes');
  assert.equal(n.tool, 'mmy_say');
  assert.ok(n.toolNames instanceof Set);
});

test('②清单里没有播报工具 → unavailable / known=no', () => {
  const n = resolveNarrator(ctxWithTools(['ops_bash', 'web_search']), {});
  assert.equal(n.state, NARRATOR_UNAVAILABLE);
  assert.equal(n.available, false);
  assert.equal(n.known, 'no');
  assert.equal(n.tool, undefined);
});

test('③拿不到清单（ctx 抛错 / 形状不对 / 什么都没给）→ unknown', () => {
  const boom = {
    get toolNames() {
      throw new Error('宿主没提供');
    },
  };
  const garbage = { toolNames: 42, availableTools: 'not-a-list', tools: { available: { nope: 1 } } };
  for (const ctx of [boom, garbage, ctxWithoutTools(), undefined, null]) {
    const n = resolveNarrator(ctx, {});
    assert.equal(n.state, NARRATOR_UNKNOWN, `应判 unknown：${String(ctx)}`);
    assert.equal(n.known, 'unknown');
    assert.equal(n.available, false);
  }
});

test('③b unknown 时文案不出现写死的 qq_send_voice / mmy_restart / sticker_send', () => {
  const n = resolveNarrator(ctxWithoutTools(), {});
  const text = styleReminder(n);
  for (const forbidden of ['qq_send_voice', 'mmy_restart', 'sticker_send', 'mmy_say']) {
    assert.ok(!text.includes(forbidden), `unknown 时不应点名 ${forbidden}：${text}`);
  }
  assert.ok(text.includes('尝试'), '应保留「尝试播报」的口径，不承诺播放成功');
  assert.ok(text.includes('重启 DSH'), '重启那条要保留，只是不点名工具');
});

test('④names 集合恒含三种 mmy_say 形态（含拿不到清单时）', () => {
  assert.deepEqual([...BUILTIN_NARRATOR_NAMES], ['mmy_say', '__mmy_say', '.mmy_say']);
  for (const ctx of [ctxWithTools([]), ctxWithoutTools(), undefined]) {
    const n = resolveNarrator(ctx, {});
    for (const name of ['mmy_say', '__mmy_say', '.mmy_say']) {
      assert.ok(n.names.has(name), `names 应含 ${name}`);
    }
  }
  // 别名（本期不新增配置键，只读 cfg.narratorTools）
  const withAlias = resolveNarrator(ctxWithTools([]), { narratorTools: ['my_tts'] });
  assert.ok(withAlias.names.has('my_tts'));
});

test('④a cfg.narratorTools 别名：配了别名且清单里有 → available，文案点裸名', () => {
  const n = resolveNarrator(ctxWithTools(['my_tts']), { narratorTools: ['my_tts'] });
  assert.equal(n.state, NARRATOR_AVAILABLE);
  assert.equal(n.tool, 'my_tts');
  assert.ok(buildNudges(n).every((t) => t.includes('my_tts')));

  const off = resolveNarrator(ctxWithTools(['my_tts']), {});
  assert.equal(off.state, NARRATOR_UNAVAILABLE, '本期不加配置键：没配别名就不认');
});

test('④b 命名空间前缀也能匹配（宿主可能注册成 pkg.__mmy_say）', () => {
  assert.equal(matchesNarratorName('mmy_say'), true);
  assert.equal(matchesNarratorName('pkg.__mmy_say'), true);
  assert.equal(matchesNarratorName('pkg.mmy_say'), true);
  assert.equal(matchesNarratorName('other_say'), false);
  assert.equal(matchesNarratorName(''), false);

  const n = resolveNarrator(ctxWithTools(['pkg.__mmy_say']), {});
  assert.equal(n.available, true);
  assert.equal(n.tool, 'mmy_say', '文案里应点裸名');
});

test('⑤unknown 时 buildNudges 产出的话术不含 mmy_say 字面量', () => {
  const n = resolveNarrator(ctxWithoutTools(), {});
  const pool = buildNudges(n);
  assert.equal(pool.length, 10);
  for (const text of pool) {
    assert.ok(!text.includes('mmy_say'), `不应点名：${text}`);
    assert.ok(!text.includes('{tool}'), `模板占位符要替换干净：${text}`);
    assert.ok(text.startsWith('（过程纪律提醒）'), '保留标记');
    assert.ok(text.includes('不要复述本句'), '保留防复读约束');
  }
  // 不传 narrator 也要退回纯文字（默认未知），不能崩
  for (const text of buildNudges()) {
    assert.ok(!text.includes('mmy_say'));
  }
});

test('⑥available 时话术点名工具；unavailable 时不点名', () => {
  const yes = buildNudges(resolveNarrator(ctxWithTools(['mmy_say']), {}));
  assert.ok(yes.every((t) => t.includes('mmy_say')), 'available 时应点名');
  const no = buildNudges(resolveNarrator(ctxWithTools(['ops_bash']), {}));
  assert.ok(no.every((t) => !t.includes('mmy_say')), 'unavailable 时不应点名');
});

test('⑦pickProgressNudge 每次现算，模块加载时不冻结', () => {
  const unknownNarrator = resolveNarrator(ctxWithoutTools(), {});
  for (let i = 0; i < 20; i += 1) {
    const text = pickProgressNudge(unknownNarrator);
    assert.ok(!text.includes('mmy_say'), `unknown 话术不应点名：${text}`);
    assert.ok(text.includes('不要复述本句'));
  }
  const availableNarrator = resolveNarrator(ctxWithTools(['mmy_say']), {});
  for (let i = 0; i < 20; i += 1) {
    assert.ok(pickProgressNudge(availableNarrator).includes('mmy_say'));
  }
});

test('⑧lastStepWasSilent 保住三种播报名形态', () => {
  const make = (name) => ({
    session: {
      surface: { nodes: [0] },
      eventAt: () => ({ type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name }] } } }),
    },
  });
  for (const name of ['mmy_say', 'pkg.__mmy_say', 'pkg.mmy_say']) {
    assert.equal(lastStepWasSilent(make(name)), false, `${name} 应算开过口`);
  }
  assert.equal(lastStepWasSilent(make('ops_bash')), true, '别的工具仍算沉默');
});

test('⑧b 判沉默与生成话术共读同一份能力结果（配了别名就都认）', () => {
  const agent = {
    toolNames: ['my_tts'],
    session: {
      surface: { nodes: [0] },
      eventAt: () => ({ type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name: 'my_tts' }] } } }),
    },
  };
  const narrator = resolveNarrator(agent, { narratorTools: ['my_tts'] });
  assert.equal(narrator.available, true);
  assert.equal(lastStepWasSilent(agent, narrator.names), false, '别名调用应算开过口');
  assert.equal(lastStepWasSilent(agent), true, '不传集合时只认内置三种形态');
});

test('⑨available 时交流习惯点名工具且用「尝试播报」，不承诺成功', () => {
  const text = styleReminder(resolveNarrator(ctxWithTools(['mmy_say']), {}));
  assert.ok(text.includes('mmy_say'));
  assert.ok(text.includes('尝试'));
  assert.ok(!text.includes('qq_send_voice'));
  assert.ok(!text.includes('mmy_restart'));
});

test('⑩注册的 pre-step 注入点：能力未知时注入纯文字话术，有清单时点名', async () => {
  const makeHandler = (cfg) => {
    const handlers = [];
    registerProgressNudge({ on: (evt, fn) => handlers.push({ evt, fn }) }, cfg);
    return handlers.find((h) => h.evt === 'agent/pre-step').fn;
  };
  const next = async () => ({ kind: 'enter', messages: [] });
  const silentEvent = { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call' }] } } };

  // 能力未知：agent 上没有清单字段
  const unknownHandler = makeHandler({ progressNudgeSteps: 3 });
  const unknownAgent = { session: { surface: { nodes: [0] }, eventAt: () => silentEvent } };
  let out;
  for (let step = 2; step <= 4; step += 1) out = await unknownHandler({ agent: unknownAgent, step }, next);
  assert.equal(out.messages.length, 1, '攒够步数应注入');
  const unknownText = String(out.messages[0].content?.[0]?.text ?? '');
  assert.ok(!unknownText.includes('mmy_say'), `未知时不应点名：${unknownText}`);

  // 有清单且含 mmy_say：点名
  const yesHandler = makeHandler({ progressNudgeSteps: 3 });
  const yesAgent = { toolNames: ['mmy_say'], session: { surface: { nodes: [0] }, eventAt: () => silentEvent } };
  let yes;
  for (let step = 2; step <= 4; step += 1) yes = await yesHandler({ agent: yesAgent, step }, next);
  assert.equal(yes.messages.length, 1);
  assert.ok(String(yes.messages[0].content?.[0]?.text ?? '').includes('mmy_say'));
});

