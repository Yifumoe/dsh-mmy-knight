/**
 * 0.3.5.2 低危四条（审计 F6/F8/F9/F10）的回归测试（team knight-0352）。
 *
 * 文件名刻意与 fixes-20261128-0352.test.mjs 分开：后者是 t2 巡检的尾停/帧计数用例，
 * 曾经把同名的 t1 用例整份覆盖，导致下面四条一度完全没有回归保护。
 *
 * F8：state.toolNoticed 满了以前整表 clear()，把所有会话「已提醒过」的状态一起丢掉；
 * F9：折叠/预扫对全文 stripCode，三十万字的思考会退化成二次方，应走 stripCodeTail 尾窗；
 * F10：无 sessionId 的辅助流共用 'no-session' 一把熔断 key，一条进冷却另一条跟着放行；
 * F6：折叠/预扫自身出错写的 fold:'error' / fold:'sweep-error' 被归进「折叠」，冒充正常折叠。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  analyzeRepeat,
  classifyRepeatRow,
  findDegenerateReasoning,
  guardStream,
  readGuardRows,
  repeatGuardStats,
  STRIP_TAIL_FACTOR,
  stripCode,
  sweepDegenerate,
  sweepToolLoop,
  tallyRepeatRows,
  WINDOW_CHARS,
} from '../lib/repeat.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'knight-0352-fix-'));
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

/** 造一个「每步都在用同一组参数调 read」的会话。 */
function toolSession(id, seqs) {
  const events = new Map();
  for (const seq of seqs) events.set(seq, { type: 'assistant/message' });
  const session = {
    id,
    appended: [],
    events,
    surface: { nodes: [...seqs] },
    eventAt: (seq) => session.events.get(seq),
    deriveEventMessage: () => ({ content: [{ type: 'tool-call', name: 'read', arguments: '{"a":1}' }] }),
    append: (...args) => session.appended.push(args),
  };
  return session;
}

// ── F8：toolNoticed 满了不能整表清空 ───────────────────────────────────────

test('F8：toolNoticed 超过上限时按最近活动淘汰，不整表清空', () => {
  const cfg = fullCfg({ toolLoopMin: 2 });
  const state = newState();
  const base = 1_700_000_000_000;
  // 250 个历史会话，at 递增：c0 最久没动，c249 最近才动过。
  for (let i = 0; i < 250; i += 1) {
    state.toolNoticed.set(`c${i}`, { at: base + i, seen: new Map([['read\u0000{"a":1}', base + i]]) });
  }
  const session = toolSession('c250', [1, 2]);
  sweepToolLoop(session, cfg, state);

  assert.equal(session.appended.length, 1, '新会话应提示一次');
  // 整表 clear() 会把 size 变成 1；按时间淘汰则稳定停在 max+1（200 + 新加的这个）。
  assert.equal(state.toolNoticed.size, 201, `淘汰后应保留 200 条再加新会话，实际 ${state.toolNoticed.size}`);
  // 淘汰的是「最久没活动」的那一批：250 → 200 正好删掉 c0..c49。
  assert.ok(!state.toolNoticed.has('c0'), '最久没活动的 c0 应被淘汰');
  assert.ok(!state.toolNoticed.has('c49'), '第 50 旧的 c49 也应在被淘汰之列');
  assert.ok(state.toolNoticed.has('c50'), '刚进保留区的 c50 不该被淘汰');
  assert.ok(state.toolNoticed.has('c249'), '最新的历史会话 c249 不应被淘汰');
  const noticed = state.toolNoticed.get('c250');
  assert.ok(noticed && noticed.seen instanceof Map, '新会话的值应形如 { at, seen: Map }');
  assert.equal(noticed.seen.size, 1, '提示后应把该工具指纹的提示时刻记进 seen');

  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('F8：同一会话同一工具指纹在冷却期内只提示一次', () => {
  const cfg = fullCfg({ toolLoopMin: 2 });
  const state = newState();
  const session = toolSession('s1', [1, 2]);
  sweepToolLoop(session, cfg, state);
  assert.equal(session.appended.length, 1, '第一次应提示');

  // 尾部再落一步同参数调用：seq 变了，toolSeen 那道「同尾只算一次」不拦，会重新检查。
  session.surface.nodes.push(3);
  session.events.set(3, { type: 'assistant/message' });
  sweepToolLoop(session, cfg, state);

  assert.equal(session.appended.length, 1, '冷却期内不应重复提示');
  const noticed = state.toolNoticed.get('s1');
  assert.equal(noticed.seen.size, 1, 'seen 里仍只该有这一个指纹');

  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

// ── F9：折叠预扫走尾窗剥离，且判定等价 ─────────────────────────────────────

test('F9：大思考只剥尾部窗口（trace.start > 0），不再全文 stripCode', () => {
  const cfg = fullCfg({ foldMinChars: 100 });
  // 头部塞满围栏代码（全文剥离会一路删到很前面），中间是正常长文，尾部才是复读诱饵。
  const code = '```js\nconst a = 1;\n```\n'.repeat(400);
  const plain = '这一句是正常思考，内容没有重复。\n'.repeat(600);
  const repeat = '写。\n'.repeat(300);
  const text = code + plain + repeat;
  assert.ok(text.length > 20000, `样本要明显超过尾窗初值（18000），实际 ${text.length}`);

  const trace = {};
  const hit = findDegenerateReasoning([{ type: 'reasoning', text }], cfg, { trace });

  assert.ok(hit, '尾部复读应命中');
  assert.ok(trace.start > 0, `应只剥尾部一截，实际 start=${trace.start}`);
  // 尾窗是常数级：起点必须落在「长度 - span」上，且 span 有与长度无关的上界。
  // 全文 stripCode 那条路径里根本没有 span（start 恒为 0），所以这组数就是新旧路径的分界。
  assert.equal(trace.start, text.length - trace.span, '起点与 span 应自洽');
  const cap = WINDOW_CHARS * STRIP_TAIL_FACTOR * 2;
  assert.ok(trace.span <= cap, `剥离窗口应是常数级（≤${cap}），实际 ${trace.span}`);

  // 长度翻三倍，窗口不该跟着长：这正是「不随思考长度退化成二次方」的可观测证据。
  const longer = code.repeat(3) + plain.repeat(3) + repeat;
  const trace2 = {};
  const hit2 = findDegenerateReasoning([{ type: 'reasoning', text: longer }], cfg, { trace: trace2 });
  assert.ok(hit2, '长样本的尾部复读同样应命中');
  assert.ok(trace2.start > 0, `长样本也应只剥尾部，实际 start=${trace2.start}`);
  assert.ok(trace2.span <= cap, `样本长 3 倍后窗口仍应是常数级，实际 ${trace2.span}`);
});

test('F9：尾窗剥离与全文 stripCode 的判定结果完全一致', () => {
  const cfg = fullCfg({ foldMinChars: 10 });
  const thresholds = {
    echoMin: cfg.echoMin,
    paraMin: cfg.paraMin,
    sentMin: cfg.sentMin,
    loopMin: cfg.loopMin,
    shortRepeatMin: cfg.shortRepeatMin,
    maxRunMin: cfg.maxRunMin,
    nudgeRun: cfg.nudgeRun,
  };
  const samples = [
    '写。\n'.repeat(200),
    '```js\nconst a = 1;\n```\n' + '收到。\n收到。\n收到。\n',
    '这一句是正常内容，没有任何重复。\n'.repeat(50),
    '好。\n'.repeat(30) + '中间插一段正常的话，不重复。\n' + '好。\n'.repeat(30),
  ];

  for (const [index, text] of samples.entries()) {
    const oldHit = analyzeRepeat(stripCode(text), thresholds);
    const newHit = findDegenerateReasoning([{ type: 'reasoning', text }], cfg);
    const label = `样本 #${index}`;
    if (oldHit === null) {
      assert.equal(newHit, null, `${label}：旧路径没命中，新路径也不该命中`);
      continue;
    }
    assert.ok(newHit, `${label}：旧路径命中了，新路径不该漏`);
    assert.equal(newHit.kind, oldHit.kind, `${label}：kind 应一致`);
    assert.equal(newHit.evidence, oldHit.evidence, `${label}：evidence 应一致`);
    assert.equal(newHit.count, oldHit.count, `${label}：count 应一致`);
    assert.equal(newHit.chars, text.length, `${label}：chars 应是全文长度`);
  }
});

test('F9：短文本一轮就覆盖全文（trace.start === 0）', () => {
  const cfg = fullCfg({ foldMinChars: 10 });
  const text = '写。\n'.repeat(40);
  const trace = {};
  findDegenerateReasoning([{ type: 'reasoning', text }], cfg, { trace });

  assert.equal(trace.start, 0, '短于尾窗初值时不该有截断点');
  assert.equal(trace.rounds, 1, '第一轮就该收工');
  assert.equal(trace.span, text.length, 'span 应是全文长度');
});

// ── F10：无 sessionId 的辅助流各用一把熔断 key ─────────────────────────────

test('F10：两条无 sessionId 的辅助流不共用熔断额度，也不写 pending', async () => {
  const cfg = fullCfg({ fuse: 1, fuseWindowMin: 15, cooldownMin: 10 });
  const state = newState();
  const big = '写。\n'.repeat(300); // 900 字，过 600 字检测门槛

  const drain = async () => {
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
    return out;
  };

  const first = await drain();
  const second = await drain();
  assert.ok(first.some((c) => c.type === 'finish' && c.reason?.kind === 'stop'), '第一条辅助流应被截断');
  assert.ok(second.some((c) => c.type === 'finish' && c.reason?.kind === 'stop'), '第二条辅助流也应被截断');

  const keys = [...state.fuse.keys()].map(String);
  assert.equal(keys.length, 2, `两条辅助流应各记一把 key，实际 ${JSON.stringify(keys)}`);
  for (const key of keys) {
    assert.ok(key.startsWith('anon-stream:'), `key 应是 anon-stream: 前缀，实际 ${key}`);
  }
  assert.ok(!keys.includes('no-session'), '不应再共用 no-session 这把 key');
  // 2026-11-28 F10 的边界：pending 的 key 会被 turn-stopping 拿去 steer 到会话上，
  // 辅助流没有可续跑的对象，所以仍然一条都不该写。
  assert.equal(state.pending.size, 0, '无 sessionId 的调用不写 pending');

  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

// ── F6：折叠/预扫自身出错单列一档 ──────────────────────────────────────────

test('F6：fold:error / fold:sweep-error 归 foldError，正常折叠仍归 fold', () => {
  assert.equal(classifyRepeatRow({ fold: 'error', seq: 1 }), 'foldError');
  assert.equal(classifyRepeatRow({ fold: 'sweep-error' }), 'foldError');
  assert.equal(classifyRepeatRow({ fold: 'applied', seq: 1 }), 'fold');
  assert.equal(classifyRepeatRow({ fold: 'dry-run', seq: 1 }), 'fold');

  const tally = tallyRepeatRows([{ fold: 'error' }, { fold: 'applied' }]);
  assert.equal(tally.counts.foldError, 1, '出错行应计入 foldError');
  assert.equal(tally.counts.fold, 1, '正常折叠仍计入 fold');
});

test('F6：折叠失败落 fold:error 行，统计读作「折叠出错」而不是「折叠」', () => {
  const cfg = fullCfg({ fold: true, foldDryRun: false, foldMinChars: 100 });
  const state = newState();
  const seq = 1;
  const reasoning = '写。\n'.repeat(200);
  const session = {
    id: 'fold-boom',
    surface: { nodes: [seq] },
    eventAt: () => ({ type: 'assistant/message', surfaceOp: 'append' }),
    deriveEventMessage: () => ({ content: [{ type: 'reasoning', text: reasoning }] }),
    append: () => {
      throw new Error('boom');
    },
  };

  sweepDegenerate(session, cfg, state);

  const rows = readGuardRows(cfg.cacheDir, { days: 1 });
  assert.equal(rows.length, 1, '出错应留下一条台账');
  assert.equal(rows[0].fold, 'error', '台账里 fold 应是 error');
  assert.ok(String(rows[0].error).includes('boom'), '台账应带错误摘要');

  const tally = tallyRepeatRows(rows);
  assert.equal(tally.counts.foldError, 1, '应计入 foldError 一档');
  assert.equal(tally.counts.fold, 0, '不能冒充正常折叠');

  const out = repeatGuardStats({ cacheDir: cfg.cacheDir }, { days: 1 });
  assert.ok(out.includes('折叠出错 1'), `统计文案应单列「折叠出错 1」，实际：${out}`);
  assert.ok(!out.includes('折叠 1'), `统计文案不该出现「折叠 1」，实际：${out}`);

  rmSync(cfg.cacheDir, { recursive: true, force: true });
});
