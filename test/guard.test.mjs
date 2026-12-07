import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  analyzeRepeat,
  checkFuse,
  createStreamGuard,
  createTurnStoppingGuard,
  decideFuseAction,
  fingerprint,
  guardStream,
  logHit,
  dedupFingerprint,
  probeWithTimeout,
  RECOVERY_NUDGES,
  repeatGuardStats,
  stripCode,
  sweepDegenerate,
  sweepToolLoop,
} from '../lib/repeat.js';
import { registerScheduleRetry } from '../lib/schedule-retry.js';

const BASE = { echoMin: 2, paraMin: 3, sentMin: 3, loopMin: 4, shortRepeatMin: 5 };

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'knight-test-'));
}

function fullCfg(overrides = {}) {
  return {
    enabled: true,
    echoMin: 2,
    paraMin: 3,
    sentMin: 3,
    loopMin: 4,
    shortRepeatMin: 5,
    fuse: 3,
    fuseWindowMin: 15,
    cooldownMin: 10,
    maxRecoveries: 1,
    handoffOnFuse: false,
    bodyGuard: false,
    fold: false,
    foldDryRun: true,
    foldMinChars: 300,
    toolLoopMin: 3,
    toolWindow: 20,
    dedup: true,
    dedupWindowMin: 10,
    dedupMaxPasses: 2,
    dedupText: false,
    cacheDir: tempDir(),
    ...overrides,
  };
}

function newState() {
  return {
    pending: new Map(),
    fuse: new Map(),
    lastSteerAt: new Map(),
    recovery: new Map(),
    escalated: new Map(),
    foldSeen: new WeakMap(),
    toolSeen: new WeakMap(),
    toolNoticed: new Map(),
  };
}

async function* fromList(list) {
  for (const item of list) yield item;
}

test('checkFuse：窗口内超过 fuse 次进入冷却，冷却结束重新给满额', () => {
  const state = { fuse: new Map() };
  const cfg = { fuse: 2, fuseWindowMin: 15, cooldownMin: 10 };
  const t0 = 1_000_000;
  assert.equal(checkFuse(state, 's1', cfg, t0).action, 'block');
  assert.equal(checkFuse(state, 's1', cfg, t0 + 1000).action, 'block');
  const third = checkFuse(state, 's1', cfg, t0 + 2000);
  assert.equal(third.action, 'pass');
  assert.equal(third.reason, 'fuse');
  assert.equal(checkFuse(state, 's1', cfg, t0 + 3000).reason, 'cooldown');
  // 冷却结束后 count 归零，重新可以拦（冷却从第三次命中时刻起算）。
  assert.equal(checkFuse(state, 's1', cfg, t0 + 2000 + 10 * 60000 + 1).action, 'block');
});

test('decideFuseAction：恢复 → 交接 → 耗尽，冷却期只冷却', () => {
  const state = { recovery: new Map() };
  const cfg = { maxRecoveries: 1, handoffOnFuse: true };
  const hit = { kind: 'echo', evidence: '写。', count: 2 };
  assert.equal(decideFuseAction(state, 's1', cfg, hit, { reason: 'fuse' }).mode, 'recovery');
  assert.equal(decideFuseAction(state, 's1', cfg, hit, { reason: 'fuse' }).mode, 'handoff');
  assert.equal(decideFuseAction(state, 's1', cfg, hit, { reason: 'fuse' }).mode, 'exhausted');
  assert.equal(decideFuseAction(state, 's1', cfg, hit, { reason: 'cooldown' }).mode, 'cooldown');
});

test('guardStream：思考段复读会补 block-end + finish(stop)', async () => {
  const cfg = fullCfg();
  const state = newState();
  const big = '写。\n'.repeat(300); // 900 字，过 600 字检测门槛
  const out = [];
  for await (const chunk of guardStream(
    fromList([
      { type: 'reasoning-delta', text: big, index: 0 },
      { type: 'reasoning-delta', text: '继续。', index: 0 },
    ]),
    's1',
    state,
    () => cfg,
  )) {
    out.push(chunk);
  }
  assert.ok(out.some((c) => c.type === 'finish' && c.reason?.kind === 'stop'), '应截断');
  assert.ok(out.some((c) => c.type === 'block-end'), '应补 block-end');
  // 2026-11-10 回归：截断必须产出可见 text 块，否则落库消息没有正文（3b01e080 的「被截断」）。
  const textEnd = out.find((c) => c.type === 'block-end' && c.block?.type === 'text');
  assert.ok(textEnd, '截断时必须补一个 text 块');
  assert.ok(textEnd.block.text.includes('复读拦截'), 'text 块要说明原因');
  assert.ok(state.pending.has('s1'), '应留下续跑标记');
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('guardStream：没有 sessionId 时只截断、不写 pending（防串台）', async () => {
  const cfg = fullCfg();
  const state = newState();
  const big = '写。\n'.repeat(300);
  const out = [];
  for await (const chunk of guardStream(
    fromList([
      { type: 'reasoning-delta', text: big, index: 0 },
      { type: 'reasoning-delta', text: '继续。', index: 0 },
    ]),
    undefined,
    state,
    () => cfg,
  )) {
    out.push(chunk);
  }
  assert.ok(out.some((c) => c.type === 'finish'));
  assert.equal(state.pending.size, 0, '无 sessionId 不应写 pending');
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('guardStream：正文命中进入冷却后，后续文本与工具事件按顺序完整到达（GPT 审查）', async () => {
  const cfg = fullCfg({ bodyGuard: true });
  const state = newState();
  // 预置冷却：checkFuse 返回 pass/cooldown，走正文放行分支。
  state.fuse.set('s1', { count: 0, since: Date.now(), cooldownUntil: Date.now() + 600000 });
  const line = '这一句是重复的正文内容，长度足够触发判据。';
  const chunks = [
    ...Array.from({ length: 6 }, () => ({ type: 'text-delta', text: line, index: 0 })),
    { type: 'text-delta', text: '后续正文。', index: 0 },
    { type: 'tool-call', name: 'x', index: 0 },
  ];
  const out = [];
  for await (const chunk of guardStream(fromList(chunks), 's1', state, () => cfg)) {
    out.push(chunk);
  }
  assert.ok(!out.some((c) => c.type === 'finish'), '冷却期不应截断');
  assert.ok(
    out.some((c) => c.type === 'text-delta' && c.text === '后续正文。'),
    'probe 之后的正文应到达',
  );
  assert.ok(out.some((c) => c.type === 'tool-call' && c.name === 'x'), '工具事件应到达');
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('guardStream：思考段在冷却期放行，不再「拦→续跑→再拦」死循环（2026-11-10）', async () => {
  const cfg = fullCfg();
  const state = newState();
  // 预置冷却：checkFuse 返回 pass/cooldown。
  state.fuse.set('s1', { count: 0, since: Date.now(), cooldownUntil: Date.now() + 600000 });
  const out = [];
  for await (const chunk of guardStream(
    fromList([
      { type: 'reasoning-delta', text: '写。\n'.repeat(300), index: 0 },
      { type: 'reasoning-delta', text: '冷却期之后的正常推理。', index: 0 },
    ]),
    's1',
    state,
    () => cfg,
  )) {
    out.push(chunk);
  }
  assert.ok(!out.some((c) => c.type === 'finish'), '冷却期思考段不应提前收尾');
  assert.ok(
    !out.some((c) => c.type === 'text-delta' && String(c.text).includes('复读拦截')),
    '不应再产出截断提示（那会让整条回复变成一串「本条已截断」）',
  );
  assert.ok(
    out.some((c) => c.type === 'reasoning-delta' && String(c.text).includes('冷却期之后')),
    'probe 之后的思考应到达',
  );
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('decideFuseAction：冷却期放行预算耗尽后转 overBudget（2026-11-11 六修）', () => {
  const state = { recovery: new Map(), cooldownHits: new Map() };
  const cfg = { maxRecoveries: 1, handoffOnFuse: true, cooldownMax: 2 };
  const hit = { kind: 'echo', evidence: '跑。', count: 2 };
  const verdict = { reason: 'cooldown' };
  assert.equal(decideFuseAction(state, 's1', cfg, hit, verdict).overBudget, undefined);
  assert.equal(decideFuseAction(state, 's1', cfg, hit, verdict).overBudget, undefined);
  assert.equal(decideFuseAction(state, 's1', cfg, hit, verdict).overBudget, true);
});

test('guardStream：冷却期超过放行预算就截断终止，不再无限放行（2026-11-11 六修）', async () => {
  const cfg = fullCfg({ cooldownMax: 1 });
  const state = newState();
  // 预置冷却 + 已放行 1 次：下一次命中即超预算。
  state.fuse.set('s1', { count: 0, since: Date.now(), cooldownUntil: Date.now() + 600000 });
  state.cooldownHits = new Map([['s1', 1]]);
  const out = [];
  for await (const chunk of guardStream(
    fromList([
      { type: 'reasoning-delta', text: '跑。\n'.repeat(400), index: 0 },
      { type: 'reasoning-delta', text: '还在继续。', index: 0 },
    ]),
    's1',
    state,
    () => cfg,
  )) {
    out.push(chunk);
  }
  assert.ok(out.some((c) => c.type === 'finish' && c.reason?.kind === 'stop'), '超预算应终止');
  assert.ok(
    out.some((c) => c.type === 'block-end' && c.block?.type === 'text' && String(c.block.text).includes('放行预算')),
    '应给出终止提示',
  );
  assert.ok(
    !out.some((c) => c.type === 'reasoning-delta' && String(c.text).includes('还在继续')),
    '终止后不应继续转发',
  );
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('schedule-retry：心跳到点会调 requestDrive', () => {
  mock.timers.enable({ apis: ['setInterval'] });
  let calls = 0;
  const ctx = {
    root: { get: () => ({ runtime: { requestDrive: () => { calls += 1; } } }) },
    effect: () => {},
  };
  const timer = registerScheduleRetry(ctx, { scheduleRetryIntervalSec: 5 });
  mock.timers.tick(5000);
  assert.equal(calls, 1);
  clearInterval(timer);
  mock.timers.reset();
});

test('schedule-retry：服务不存在时不空转调用', () => {
  mock.timers.enable({ apis: ['setInterval'] });
  let calls = 0;
  const ctx = { root: { get: () => undefined }, effect: () => {} };
  const timer = registerScheduleRetry(ctx, { scheduleRetryIntervalSec: 5 });
  mock.timers.tick(5000);
  assert.equal(calls, 0);
  clearInterval(timer);
  mock.timers.reset();
});

test('折叠：命中退化思考时用 replace 遮蔽 assistant 步', () => {
  const cfg = fullCfg({ fold: true, foldDryRun: false });
  const state = newState();
  const seq = 1;
  const reasoning = '写。\n'.repeat(200);
  const event = { type: 'assistant/message', surfaceOp: 'append' };
  const message = { content: [{ type: 'reasoning', text: reasoning }] };
  const appended = [];
  const session = {
    id: 's1',
    surface: { nodes: [seq] },
    eventAt: (s) => (s === seq ? event : undefined),
    deriveEventMessage: () => message,
    append: (...args) => appended.push(args),
  };
  sweepDegenerate(session, cfg, state);
  assert.equal(appended.length, 1, '应折叠一次');
  const [type, , opts] = appended[0];
  assert.equal(type, 'user/message');
  assert.equal(opts.surfaceOp.op, 'replace');
  assert.deepEqual(opts.sourceEventSeqs, [seq]);
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('工具循环：同参数重复 3 次追加一条提示', () => {
  const cfg = fullCfg();
  const state = newState();
  const appended = [];
  const events = new Map();
  for (const seq of [1, 2, 3]) events.set(seq, { type: 'assistant/message' });
  const session = {
    id: 's1',
    surface: { nodes: [1, 2, 3] },
    eventAt: (s) => events.get(s),
    deriveEventMessage: () => ({ content: [{ type: 'tool-call', name: 'read', arguments: '{"a":1}' }] }),
    append: (...args) => appended.push(args),
  };
  sweepToolLoop(session, cfg, state);
  assert.equal(appended.length, 1, '应提示一次');
  assert.equal(appended[0][2].surfaceOp, 'append');
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('日志脱敏：evidence 里的密钥落盘前被抹掉', () => {
  const cfg = fullCfg();
  logHit(cfg, { sessionId: 's1', kind: 'echo', evidence: 'sk-abcdefgh12345678 Bearer abcdefgh12345678' });
  const text = readFileSync(join(cfg.cacheDir, 'repeat-guard.jsonl'), 'utf8');
  assert.ok(!text.includes('sk-abcdefgh12345678'), 'sk- 密钥应被抹掉');
  assert.ok(!text.includes('Bearer abcdefgh12345678'), 'Bearer token 应被抹掉');
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('stripCode：4 空格缩进的正常文本不再被整行删掉', () => {
  const text = '    写。\n    写。\n';
  assert.ok(stripCode(text).includes('写。'), '缩进文本应保留');
  assert.ok(stripCode('    const a = 1;\n').trim() === '', '缩进代码仍应剔除');
});

test('echo：不同短句连续出现不再累加', () => {
  assert.equal(analyzeRepeat('好。\n收到。\n好的。', BASE), null);
  assert.ok(analyzeRepeat('好。\n好。', BASE), '同一句连续仍应命中');
});

test('纯符号行：门槛放大 4 倍，重复 5 次不拦、12 次才拦', () => {
  const block = (n) => Array.from({ length: n }, () => '-   →').join('\n');
  assert.equal(analyzeRepeat(block(5), fullCfg()), null);
  const hit = analyzeRepeat(block(12), fullCfg());
  assert.ok(hit, '12 次纯符号重复应命中');
  assert.equal(hit.kind, 'para');
});

test('A/B 交替：6 行短窗口也能命中', () => {
  const hit = analyzeRepeat(['A。', 'B。', 'A。', 'B。', 'A。', 'B。'].join('\n'), BASE);
  assert.ok(hit, '应命中');
  assert.equal(hit.kind, 'loop');
});

test('turn-stopping：无 sessionId 直接返回，不消费 no-session 的 pending', () => {
  const state = newState();
  state.pending.set('no-session', { kind: 'echo', evidence: '写。', count: 2 });
  const guard = createTurnStoppingGuard(state, () => fullCfg());
  guard({ agent: {} });
  assert.ok(state.pending.has('no-session'), '不应消费共享 key');
});

test('repeatGuardStats：不传 sessionId 只给聚合，不列明细', () => {
  const dir = tempDir();
  const now = new Date().toISOString();
  writeFileSync(
    join(dir, 'repeat-guard.jsonl'),
    [
      JSON.stringify({ at: now, sessionId: 'sess-A', kind: 'echo', evidence: 'A 的片段', count: 2 }),
      JSON.stringify({ at: now, sessionId: 'sess-B', kind: 'echo', evidence: 'B 的片段', count: 3 }),
    ].join('\n') + '\n',
  );
  const out = repeatGuardStats({ cacheDir: dir }, { days: 1 });
  assert.ok(out.includes('未指定会话'), '应提示只给聚合');
  assert.ok(!out.includes('A 的片段') && !out.includes('B 的片段'), '不应出现任何会话明细');
  rmSync(dir, { recursive: true, force: true });
});

test('repeatGuardStats：传 sessionId 只统计该会话', () => {
  const dir = tempDir();
  const now = new Date().toISOString();
  writeFileSync(
    join(dir, 'repeat-guard.jsonl'),
    [
      JSON.stringify({ at: now, sessionId: 'sess-A', kind: 'echo', evidence: 'A 的片段', count: 2 }),
      JSON.stringify({ at: now, sessionId: 'sess-B', kind: 'echo', evidence: 'B 的片段', count: 3 }),
    ].join('\n') + '\n',
  );
  const out = repeatGuardStats({ cacheDir: dir }, { days: 1, sessionId: 'sess-A' });
  assert.ok(out.includes('A 的片段'), '应含 A 的明细');
  assert.ok(!out.includes('B 的片段'), '不应含 B 的明细');
  rmSync(dir, { recursive: true, force: true });
});

test('fingerprint：同参数稳定、不同参数不同', () => {
  assert.equal(fingerprint('{"a":1}'), fingerprint('{"a":1}'));
  assert.notEqual(fingerprint('{"a":1}'), fingerprint('{"a":2}'));
  assert.equal(fingerprint('{"a":1}').length, 12);
});

test('guardStream：正文截断时 probe 到的 tool-call 不丢（GPT 审查）', async () => {
  const cfg = fullCfg({ bodyGuard: true });
  const state = newState();
  const line = '这是一句会被判复读的话。\n';
  const out = [];
  for await (const chunk of guardStream(
    fromList([
      { type: 'text-delta', text: line, index: 0 },
      { type: 'text-delta', text: line, index: 0 },
      { type: 'text-delta', text: line, index: 0 },
      { type: 'text-delta', text: line, index: 0 },
      { type: 'text-delta', text: line, index: 0 },
      { type: 'text-delta', text: line, index: 0 },
      { type: 'tool-call', name: 'read', index: 0 },
    ]),
    's1',
    state,
    () => cfg,
  )) {
    out.push(chunk);
  }
  assert.ok(out.some((c) => c.type === 'finish' && c.reason?.kind === 'stop'), '应截断');
  assert.ok(out.some((c) => c.type === 'tool-call'), 'probe 到的 tool-call 应被转发，不能丢');
  assert.ok(out.some((c) => c.type === 'block-end' && c.block?.text?.includes('本条已截断')), '正文截断要有可见的解释');
  assert.ok(!out.some((c) => c.block?.text?.includes('正在续跑')), '截断不承诺续跑');
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('probeWithTimeout：超时后返回 pending，由调用方消费，不丢（GPT 审查）', async () => {
  const iterator = {
    next: () =>
      new Promise((resolve) =>
        setTimeout(() => resolve({ done: false, value: { type: 'text-delta', text: '迟到' } }), 60),
      ),
  };
  const result = await probeWithTimeout(iterator, 10);
  assert.equal(result.step, null, '超时应返回 step=null');
  assert.ok(result.pending, '超时应返回未完成的 pending');
  const late = await result.pending;
  assert.equal(late?.value?.text, '迟到', 'pending 应能拿到迟到的 step');
});

test('恢复话术池：10 条、≤60 字、统一前缀后缀、互不重复', () => {
  assert.equal(RECOVERY_NUDGES.length, 10);
  const seen = new Set();
  for (const line of RECOVERY_NUDGES) {
    assert.ok(line.startsWith('（恢复提示）'), line);
    assert.ok(line.endsWith('不要复述本句。'), line);
    assert.ok([...line].length <= 60, `超长：${line}`);
    assert.ok(!seen.has(line), `重复：${line}`);
    seen.add(line);
  }
});

test('turn-stopping：recovery 文本不回灌 evidence（2026-11-11）', () => {
  const state = newState();
  state.pending.set('sess-X', { kind: 'loop', evidence: '做。', count: 9, mode: 'recovery' });
  let captured = '';
  const guard = createTurnStoppingGuard(state, () => fullCfg());
  guard({
    agent: {
      session: { id: 'sess-X' },
      steer: (msg) => { captured = msg.content[0].text; },
    },
  });
  assert.ok(captured.includes('第 9 次'), captured);
  // 注意：恢复文案本身含「然后直接做。」，不能用 includes('做。') 粗判；
  // 要防的是 evidence 原词被拼进「证据：」——kindLabel 会把它换成「原地打转」。
  assert.ok(!/证据：\s*做/.test(captured), `不应把复读词喂回上下文：${captured}`);
  assert.ok(captured.includes('（恢复提示）'), captured);
});

test('turn-stopping：普通 block 文本不回灌 evidence（2026-11-11）', () => {
  const state = newState();
  state.pending.set('sess-Y', { kind: 'echo', evidence: '好。', count: 3, mode: 'block' });
  let captured = '';
  const guard = createTurnStoppingGuard(state, () => fullCfg());
  guard({
    agent: {
      session: { id: 'sess-Y' },
      steer: (msg) => { captured = msg.content[0].text; },
    },
  });
  assert.ok(captured.includes('第 3 次'), captured);
  assert.ok(!captured.includes('好。'), `不应把复读词喂回上下文：${captured}`);
});

test('dedupFingerprint：计数归一后同一指纹，kind 与证据区分（2026-11-11 改动 1）', () => {
  const a = dedupFingerprint({ kind: 'loop', evidence: '口头禅「做。」×2' });
  const b = dedupFingerprint({ kind: 'loop', evidence: '口头禅「做。」×9' });
  assert.equal(a, b, '计数不同应归一成同一指纹');
  assert.equal(
    dedupFingerprint({ kind: 'loop', evidence: '第 2 次' }),
    dedupFingerprint({ kind: 'loop', evidence: '第 9 次' }),
    '第 N 次应归一',
  );
  assert.notEqual(a, dedupFingerprint({ kind: 'echo', evidence: '口头禅「做。」×2' }), 'kind 不同应区分');
  assert.notEqual(a, dedupFingerprint({ kind: 'loop', evidence: '口头禅「写。」×2' }), '证据不同应区分');
});

test('guardStream：同指纹跨流第二次命中放行不重切（2026-11-11 改动 1）', async () => {
  const cfg = fullCfg({ fuse: 2 });
  const state = newState();
  const text = Array.from({ length: 220 }, () => '做。').join('\n');
  const run = async () => {
    const out = [];
    for await (const c of guardStream(
      fromList([
        { type: 'reasoning-delta', text, index: 0 },
        { type: 'reasoning-delta', text: '继续。', index: 0 },
      ]),
      'sess-D',
      state,
      () => cfg,
    )) out.push(c);
    return out;
  };
  const first = await run();
  assert.ok(first.some((c) => c.type === 'finish'), '第一次应截断');
  const second = await run();
  assert.ok(!second.some((c) => c.type === 'finish'), '第二次同指纹应放行（续跑不再被切）');
  // 2026-12-06 H-01：不能只查「有 reasoning-delta」——probe 的「继续。」被吞时首个大块仍能满足旧断言。
  const secondText = second.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join('');
  assert.equal(secondText, `${text}继续。`, '放行时 probe 那一格也必须到达（字符守恒）');
});

test('dedupFingerprint：maxRun 证据的 N 变化不影响指纹（M-01）', () => {
  const a = dedupFingerprint({ kind: 'loop', evidence: '最长连续 10 句', sample: '同一句。' });
  const b = dedupFingerprint({ kind: 'loop', evidence: '最长连续 17 句', sample: '同一句。' });
  assert.equal(a, b, 'N 变化必须命中同一指纹');
});

test('guardStream：思考段也跑 4d 两字行口癖（tinyRepeatMin 接线）', async () => {
  const cfg = fullCfg({
    bodyGuard: false,
    echoMin: 99,
    paraMin: 99,
    sentMin: 99,
    loopMin: 0,
    shortRepeatMin: 99,
    tinyRepeatMin: 5,
    maxRunMin: 0,
    nudgeRun: 99,
    fuse: 99,
    dedup: false,
  });
  const state = newState();
  const tiny = Array.from({ length: 9 }, () => '催');
  const lines = [];
  for (let i = 0; i < 72; i += 1) lines.push(`第 ${i} 步读了一个不同的文件，并写下一句足够长的说明文字。`);
  for (const t of tiny) lines.push(t);
  const thought = lines.join('\n');
  assert.ok(thought.length >= 600, '要过思考段 600 字门槛');
  const out = [];
  for await (const c of guardStream(
    fromList([
      { type: 'reasoning-delta', text: thought, index: 0 },
      { type: 'reasoning-delta', text: '继续。', index: 0 },
    ]),
    'sess-4d',
    state,
    () => cfg,
  )) out.push(c);
  assert.ok(out.some((c) => c.type === 'finish'), '4d 命中应截断');
  assert.ok(out.some((c) => c.type === 'block-end' && c.block?.type === 'reasoning'), '要补 reasoning block-end');
});

test('冷却期日志降频：10 次冷却命中只记首条与第 10 条', async () => {
  const dir = tempDir();
  const cfg = fullCfg({ cacheDir: dir, dedup: false, fuse: 2, cooldownMax: 99 });
  const state = newState();
  const big = Array.from({ length: 220 }, () => '做。').join('\n');
  const run = async () => {
    for await (const _c of guardStream(
      fromList([
        { type: 'reasoning-delta', text: big, index: 0 },
        { type: 'reasoning-delta', text: '继续。', index: 0 },
      ]),
      'sess-L',
      state,
      () => cfg,
    )) { /* drain */ }
  };
  for (let i = 0; i < 13; i += 1) await run();
  const rows = readFileSync(join(dir, 'repeat-guard.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const cooldown = rows.filter((r) => r.recover === 'cooldown-pass');
  assert.ok(cooldown.length >= 1, '冷却期至少要有一条日志');
  assert.ok(cooldown.length <= 2, `冷却期日志应降频，实际 ${cooldown.length} 条`);
});

test('repeatGuardStats：冷却放行不计入熔断截断（2026-11-11 口径修复 + 11-27 历史档）', () => {
  const dir = tempDir();
  const now = new Date().toISOString();
  writeFileSync(
    join(dir, 'repeat-guard.jsonl'),
    [
      // 2026-11-27 0.2.9：缺 where 的旧行不再硬判截断——缺省恰恰是最不可信的信号，
      // 归「历史熔断·结果未知」（Codex 复审定稿口径），所以这条不再算熔断截断。
      JSON.stringify({ at: now, sessionId: 's', kind: 'loop', evidence: 'x', count: 3, fused: true, reason: 'fuse', recover: 'recovery' }),
      // where:'reasoning' 的 fused 终处理确实截断（repeat.js 思考分支有 block-end + finish + return）。
      JSON.stringify({ at: now, sessionId: 's', kind: 'loop', evidence: 'x', count: 3, fused: true, reason: 'fuse', recover: 'recovery', where: 'reasoning' }),
      JSON.stringify({ at: now, sessionId: 's', kind: 'loop', evidence: 'x', count: 4, fused: true, reason: 'cooldown', recover: 'cooldown-pass' }),
      JSON.stringify({ at: now, sessionId: 's', kind: 'loop', evidence: 'x', count: 5, fused: true, reason: 'cooldown', recover: 'cooldown' }),
      JSON.stringify({ at: now, sessionId: 's', kind: 'echo', evidence: 'y', count: 2, fused: false }),
    ].join('\n') + '\n',
  );
  const out = repeatGuardStats({ cacheDir: dir }, { days: 1 });
  // 2026-11-27：11-11 改口径后输出不再带「次」，断言跟着口径走，别把格式变化当代码退步。
  // 同日二次复审又把截断拆成两档：这条是 fused:true 的熔断截断，归「熔断截断」。
  assert.ok(out.includes('熔断截断 1'), out);
  assert.ok(out.includes('冷却放行 2'), out);
  assert.ok(out.includes('历史熔断·结果未知 1'), out);
  rmSync(dir, { recursive: true, force: true });
});

test('R-14：delta 缺 text 时窗口不拼成 undefined（2026-12-06 补遗）', async () => {
  const cfg = fullCfg();
  const state = newState();
  const out = [];
  for await (const c of guardStream(
    fromList([
      { type: 'reasoning-delta', index: 0 },
      { type: 'reasoning-delta', text: '正常一句。', index: 0 },
    ]),
    'sess-R14',
    state,
    () => cfg,
  )) out.push(c);
  assert.ok(out.some((c) => c.type === 'reasoning-delta'), '缺 text 的块也要透传');
});

test('R-15：purpose:null 仍进守卫，purpose:"compress" 透传（2026-12-06 补遗）', async () => {
  const big = Array.from({ length: 220 }, () => '做。').join('\n');
  const run = async (purpose) => {
    const state = newState();
    const guard = createStreamGuard(state, () => fullCfg({ fuse: 2 }));
    const out = [];
    for await (const c of guard(
      { purpose, sessionId: 'sess-R15' },
      () => fromList([
        { type: 'reasoning-delta', text: big, index: 0 },
        { type: 'reasoning-delta', text: '继续。', index: 0 },
      ]),
    )) out.push(c);
    return out;
  };
  const withNull = await run(null);
  assert.ok(withNull.some((c) => c.type === 'finish'), 'purpose:null 要进守卫并被截断');
  const withAux = await run('compress');
  assert.ok(!withAux.some((c) => c.type === 'finish'), '辅助流原样透传');
});
