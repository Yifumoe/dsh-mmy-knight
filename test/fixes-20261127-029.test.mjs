import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  classifyRepeatRow,
  guardStream,
  repeatGuardStats,
  tallyRepeatRows,
} from '../lib/repeat.js';
import { readGuardHits } from '../lib/health.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'knight-029-'));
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
    cooldownMax: 8,
    recoveryMax: 2,
    handoffOnFuse: true,
    bodyGuard: true,
    nudgeRun: 0,
    maxRunMin: 0,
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
    dedup: new Map(),
  };
}

/** 前 1 格正常给，之后 next() 抛指定错误——复现「复读命中后探测下一块时上游失败」。 */
function streamThenThrow(first, err) {
  let i = 0;
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      if (i === 0) {
        i += 1;
        return { done: false, value: first };
      }
      throw err;
    },
  };
}

// ---------------------------------------------------------------------------
// 0.2.9 回归 1/2：探测时上游抛错必须原样抛给宿主，不能伪装成 finish(stop)
// （Codex 复审指出：以前 error 没人读，probe===null 恒真 → 判成「还在复读」→ 截断 + 写续跑标记）
// ---------------------------------------------------------------------------

test('0.2.9 guardStream：思考段探测抛错原样抛出、不合成 finish、不写 pending（Codex 复审点 1）', async () => {
  const cfg = fullCfg();
  const state = newState();
  const upstream = new Error('upstream boom: reasoning');
  const big = '写。\n'.repeat(300);
  const seen = [];
  let caught = null;
  try {
    for await (const chunk of guardStream(
      streamThenThrow({ type: 'reasoning-delta', text: big, index: 0 }, upstream),
      's1',
      state,
      () => cfg,
    )) {
      seen.push(chunk);
    }
  } catch (err) {
    caught = err;
  }
  assert.equal(caught, upstream, '必须抛出上游那个错误对象本身（同一引用），不是包装、也不是新错误');
  assert.ok(!seen.some((c) => c.type === 'finish'), '不能合成 finish(stop)');
  assert.equal(state.pending.size, 0, '不能留下续跑标记');
  assert.equal(state.fuse.size, 0, '探测失败时熔断计数不该被推进（checkFuse 在探测之后）');
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('0.2.9 guardStream：正文段探测抛错原样抛出、不合成 finish、不写 pending（Codex 复审点 1）', async () => {
  const cfg = fullCfg();
  const state = newState();
  const upstream = new Error('upstream boom: text');
  const line = '这一句是重复的正文内容，长度足够触发判据。\n';
  const seen = [];
  let caught = null;
  try {
    for await (const chunk of guardStream(
      streamThenThrow({ type: 'text-delta', text: line.repeat(40), index: 0 }, upstream),
      's1',
      state,
      () => cfg,
    )) {
      seen.push(chunk);
    }
  } catch (err) {
    caught = err;
  }
  assert.equal(caught, upstream, '必须抛出上游那个错误对象本身（同一引用）');
  assert.ok(!seen.some((c) => c.type === 'finish'), '不能合成 finish(stop)');
  assert.equal(state.pending.size, 0, '不能留下续跑标记');
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 0.2.9 回归 3：面板与统计工具必须是同一套口径（Codex 复审点 2）
// ---------------------------------------------------------------------------

test('0.2.9 台账口径：面板 readGuardHits 与统计工具 repeatGuardStats 逐项相等（混合台账）', () => {
  const cfg = fullCfg();
  const now = new Date().toISOString();
  const rows = [
    // 新行：显式 streamOutcome，分类器直接采信，不再推断。
    { at: now, sessionId: 's1', kind: 'loop', fused: true, streamOutcome: 'truncated', count: 1 },
    { at: now, sessionId: 's1', kind: 'loop', fused: true, streamOutcome: 'passed', count: 1 },
    // 旧行：冷却放行/冷却，recover 是明确终态。
    { at: now, sessionId: 's1', kind: 'loop', fused: true, recover: 'cooldown-pass' },
    { at: now, sessionId: 's1', kind: 'loop', fused: true, recover: 'cooldown' },
    // 旧行：冷却期放行预算用尽 → 真截断。
    { at: now, sessionId: 's1', kind: 'loop', fused: true, recover: 'cooldown-cap' },
    // 旧行：正文终处理，0.2.8 走 recovery 其实放行，但跨版本无版本号 → 结果未知。
    { at: now, sessionId: 's1', kind: 'loop', fused: true, recover: 'recovery', where: 'text' },
    // 旧行：缺 where 且无明确标记 → 也是结果未知，不能凭缺省判成思考段截断。
    { at: now, sessionId: 's1', kind: 'loop', fused: true, reason: 'fuse' },
    // 旧行：思考段终处理，能确认截断。
    { at: now, sessionId: 's1', kind: 'loop', fused: true, reason: 'fuse', where: 'reasoning' },
    // 工具事件两档。
    { at: now, sessionId: 's1', tool: 'hit', name: 'read', count: 3 },
    { at: now, sessionId: 's1', tool: 'fused', name: 'read', reason: 'fuse' },
    // 去重放行与折叠、限流暂存。
    { at: now, sessionId: 's1', kind: 'loop', fused: false, outcome: 'dedup-pass', where: 'reasoning' },
    { at: now, sessionId: 's1', fold: 1 },
    { at: now, sessionId: 's1', steer: 'suppressed' },
  ];
  writeFileSync(join(cfg.cacheDir, 'repeat-guard.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

  const panel = readGuardHits(cfg.cacheDir, { days: 1 }).get('s1');
  const tally = tallyRepeatRows(rows);
  const out = repeatGuardStats({ cacheDir: cfg.cacheDir }, { days: 1 });

  // 面板字段 ←→ 分类器档位，逐项对齐。
  assert.equal(panel.truncated, tally.counts.truncated, '普通拦截截断');
  assert.equal(panel.fusedTruncated, tally.counts.fusedTruncated, '熔断截断');
  assert.equal(panel.passed, tally.counts.passed, '放行');
  assert.equal(panel.unknownFuse, tally.counts.unknownFuse, '历史未知');
  assert.equal(panel.cooldownPass, tally.counts.cooldownPass, '冷却放行');
  assert.equal(panel.toolHits, tally.counts.toolHit, '工具循环提醒');
  assert.equal(panel.toolSuppressed, tally.counts.toolSuppressed, '工具提醒被抑制');
  assert.equal(panel.dedupPass, tally.counts.dedupPass, '去重放行');
  assert.equal(panel.folded, tally.counts.fold, '折叠');
  assert.equal(panel.suppressed, tally.counts.suppressed, '限流暂存');
  assert.equal(panel.total, rows.length, '总数');

  // 统计工具的字符串必须报出同样的数字——这条是「两套口径」唯一的锁。
  // 熔断截断 3 条：①streamOutcome:'truncated' 且 fused:true ②recover:'cooldown-cap'（放行预算用尽）
  // ③where:'reasoning' 的 fused 终处理。普通拦截截断（fused:false）这里是 0。
  assert.ok(out.includes('熔断截断 3'), out);
  assert.ok(out.includes('流式放行 1'), out);
  assert.ok(out.includes('历史熔断·结果未知 2'), out); // 正文 recovery + 缺 where
  assert.ok(out.includes('冷却放行 2'), out);
  assert.ok(out.includes('工具提醒被抑制 1'), out);
  assert.ok(out.includes('工具循环 1'), out);
  assert.ok(out.includes('去重放行 1'), out);
  assert.ok(out.includes('折叠 1'), out);
  assert.ok(out.includes('限流暂存 1'), out);
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('0.2.9 台账口径：tool:fused 不再混进「熔断截断」（Codex 复审点 2 的原始诉求）', () => {
  const dir = tempDir();
  const now = new Date().toISOString();
  writeFileSync(
    join(dir, 'repeat-guard.jsonl'),
    JSON.stringify({ at: now, sessionId: 's1', tool: 'fused', name: 'read', count: 3, reason: 'fuse' }) + '\n',
  );
  const out = repeatGuardStats({ cacheDir: dir }, { days: 1 });
  assert.ok(out.includes('工具提醒被抑制 1'), out);
  assert.ok(!out.includes('流式截断') && !out.includes('熔断截断'), '只有工具事件时不该出现截断那一档：' + out);
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 0.2.9 回归 4：正文放行不能被分类器算成截断（Codex 复审补充细节）
// ---------------------------------------------------------------------------

test('0.2.9 分类器：正文 recovery 旧行归「历史未知」，不冒充截断也不冒充放行', () => {
  // 0.2.8 正文分支走 recovery/handoff/exhausted 时只 yield 后 continue，从未截断，
  // 但照样写了 fused:true；更早版本行为不同且台账无版本号，所以只能保守归未知。
  assert.equal(classifyRepeatRow({ fused: true, recover: 'recovery', where: 'text' }), 'unknownFuse');
  assert.equal(classifyRepeatRow({ fused: true, recover: 'handoff', where: 'text' }), 'unknownFuse');
  assert.equal(classifyRepeatRow({ fused: true }), 'unknownFuse', '缺 where 的旧行不能凭缺省判成截断');
  // 能确认的两档仍然明确。
  // 熔断期的截断单列一档（fusedTruncated），不与普通拦截的截断混算。
  assert.equal(classifyRepeatRow({ fused: true, recover: 'cooldown-cap', where: 'text' }), 'fusedTruncated');
  assert.equal(classifyRepeatRow({ fused: true, recover: 'cooldown-pass' }), 'cooldownPass');
  assert.equal(classifyRepeatRow({ fused: true, reason: 'fuse', where: 'reasoning' }), 'fusedTruncated');
  // 新行优先采信 streamOutcome，不再看 fused/recover。
  assert.equal(classifyRepeatRow({ fused: true, recover: 'recovery', where: 'text', streamOutcome: 'passed' }), 'passed');
  assert.equal(classifyRepeatRow({ fused: true }, /* 无 streamOutcome */), 'unknownFuse');
  // 工具事件优先级最高，即使同时带 kind。
  assert.equal(classifyRepeatRow({ tool: 'hit', kind: 'loop' }), 'toolHit');
  assert.equal(classifyRepeatRow({ tool: 'fused', kind: 'loop' }), 'toolSuppressed');
});

// ---------------------------------------------------------------------------
// 0.2.9 回归 5：0.2.8「普通拦截」形状与冷却放行跨版本口径（Codex 复审 2026-11-27 第四封）
// ---------------------------------------------------------------------------

test('0.2.9 分类器：0.2.8 普通拦截（fused:false + where + used）算截断，不冒充历史熔断', () => {
  // 真台账实测形状（~/.dsh/cache/repeat-guard.jsonl，1645 行）：
  //   fused=false where=text recover=undefined  7 条
  //   fused=false where=reasoning outcome=dedup-pass  4 条
  // 前者是按阈值截断的「普通拦截」，后者是去重放行，两条完全不同。
  assert.equal(classifyRepeatRow({ kind: 'sent', fused: false, used: 2, where: 'text' }), 'truncated');
  assert.equal(classifyRepeatRow({ kind: 'sent', fused: false, used: 2, where: 'reasoning' }), 'truncated');
  // 去重放行仍优先认 outcome。
  assert.equal(classifyRepeatRow({ fused: false, outcome: 'dedup-pass', where: 'reasoning' }), 'dedupPass');
  // 缺 where 的 fused:false 无法确认段落，但「没熔断却记了行」只能是拦截，仍归截断。
  assert.equal(classifyRepeatRow({ fused: false }), 'unknown', '没有 where 也没有 used 时保持 unknown，不硬判');
});

test('0.2.9 分类器：冷却放行跨版本走同一档（新行带 streamOutcome:passed 也不能变成「熔断放行」）', () => {
  const oldRow = { kind: 'sent', fused: true, recover: 'cooldown-pass', where: 'reasoning' };
  const newRow = { kind: 'sent', fused: true, recover: 'cooldown-pass', where: 'reasoning', streamOutcome: 'passed' };
  assert.equal(classifyRepeatRow(oldRow), 'cooldownPass');
  assert.equal(classifyRepeatRow(newRow), 'cooldownPass', '同一种冷却放行不能因为版本不同被算进两档');
  // 面板与统计工具对这两行必须给同一个数。
  const tally = tallyRepeatRows([oldRow, newRow]);
  assert.equal(tally.counts.cooldownPass, 2);
  assert.equal(tally.counts.passed, 0, '冷却放行不该同时算进熔断放行');
});

test('0.2.9 分类器：0.2.5–0.2.8 思考段普通拦截（fused:false + used，无 where）算截断', () => {
  // 真台账原始形状（2026-11-07 起，跨 0.2.5–0.2.8 一致）：
  //   {"kind":"sent","fused":false,"used":0,"count":3,"evidence":"..."}
  // 旧分类器只认 where==='text'/'reasoning'，这类会全归「历史熔断·结果未知」。
  for (const used of [0, 1, 2]) {
    assert.equal(
      classifyRepeatRow({ kind: 'sent', fused: false, used, count: 3 }),
      'truncated',
      'used=' + used + ' 是 block 分支返回的剩余配额，属于可确认的普通截断',
    );
  }
  // 缺 used 缺 where 的仍不能被硬判。
  assert.equal(classifyRepeatRow({ kind: 'sent', fused: false, count: 3 }), 'unknown');
  // 去重放行仍优先（它有 outcome，不该被 used 抢走）。
  assert.equal(classifyRepeatRow({ fused: false, used: 0, outcome: 'dedup-pass', where: 'reasoning' }), 'dedupPass');
});

test('0.2.9 输出文案：普通截断不能叫「熔断截断」（fused 为假时也不该冒充熔断）', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'repeat-guard.jsonl');
    const rows = [
      { at: new Date().toISOString(), sessionId: 's1', kind: 'sent', fused: false, used: 0, where: 'text', count: 3 },
    ];
    writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const out = repeatGuardStats({ cacheDir: dir }, { days: 1 });
    assert.ok(out.includes('普通拦截截断 1'), out);
    assert.ok(!out.includes('熔断截断'), '普通拦截（fused:false）不该被叫成熔断截断：' + out);
    // 面板与统计工具同口径。
    const m = readGuardHits(dir, { days: 1 });
    assert.equal(m.get('s1')?.truncated, 1);
    assert.equal(m.get('s1')?.fusedTruncated, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

