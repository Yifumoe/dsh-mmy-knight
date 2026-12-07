import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTurnStoppingGuard, guardStream } from '../lib/repeat.js';

const LINE = '这是一句会被判复读的话。\n';

function fullCfg(overrides = {}) {
  return {
    enabled: true,
    echoMin: 2,
    paraMin: 3,
    sentMin: 3,
    loopMin: 4,
    shortRepeatMin: 5,
    tinyRepeatMin: 5,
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
    dedup: false,
    dedupWindowMin: 10,
    dedupMaxPasses: 2,
    dedupText: false,
    cacheDir: mkdtempSync(join(tmpdir(), 'knight-r3-')),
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
  for (const chunk of list) yield chunk;
}

function deltas(count) {
  return Array.from({ length: count }, () => ({ type: 'text-delta', text: LINE, index: 0 }));
}

test('R3-01：上游 return 永不 resolve 时，guardStream 仍在 2s+ε 内收尾', async () => {
  // 正常结束也走 finally；这里把 return() 做成永不 resolve，复现「清理路径自己成死锁点」。
  let calls = 0;
  const iterator = {
    next: () => {
      calls += 1;
      if (calls === 1) return Promise.resolve({ done: false, value: { type: 'text-delta', text: '收工。', index: 0 } });
      return Promise.resolve({ done: true, value: undefined });
    },
    return: () => new Promise(() => {}), // 上游 close 挂起
  };
  const cfg = fullCfg();
  const started = Date.now();
  const out = [];
  for await (const chunk of guardStream({ [Symbol.asyncIterator]: () => iterator }, 'r3-01', newState(), () => cfg)) {
    out.push(chunk);
  }
  const elapsed = Date.now() - started;
  assert.ok(out.length >= 1, '正常 chunk 应透传');
  assert.ok(elapsed < 3200, `finally 应 2s 内放弃等待（实际 ${elapsed}ms）`);
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('R3-04：截断路径不转发半截 tool-call-delta', async () => {
  const cfg = fullCfg({ bodyGuard: true });
  const out = [];
  for await (const chunk of guardStream(
    fromList([
      ...deltas(6),
      { type: 'tool-call-delta', index: 0, toolCallId: 't1', toolName: 'read', toolArgs: '{"det' },
    ]),
    'r3-04',
    newState(),
    () => cfg,
  )) {
    out.push(chunk);
  }
  assert.ok(out.some((c) => c.type === 'finish'), '应截断并收尾');
  assert.ok(!out.some((c) => c.type === 'tool-call-delta'), '半截 tool-call-delta 不应出现在下游');
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('R3-07：cooldown 放行的 steer 文案不得说「已被截断」', () => {
  const cfg = fullCfg();
  const state = newState();
  state.pending.set('r3-07', { kind: 'echo', evidence: 'x', count: 3, mode: 'cooldown' });
  let text = '';
  const agent = {
    session: { id: 'r3-07' },
    steer: (message) => { text = message?.content?.[0]?.text ?? ''; },
  };
  createTurnStoppingGuard(state, () => cfg)({ agent });
  assert.ok(text.includes('冷却期放行'), `文案应说明是放行（实际：${text}）`);
  assert.ok(!text.includes('已被截断'), `冷却放行不能说成截断（实际：${text}）`);
  rmSync(cfg.cacheDir, { recursive: true, force: true });
});

test('R3-06：dedup 放行时清掉遗留 pending', () => {
  const cfg = fullCfg({ dedup: true, dedupText: true, bodyGuard: true });
  const state = newState();
  // 手动预置「上一轮」pending，模拟遗留
  state.pending.set('r3-06', { kind: 'echo', evidence: 'x', count: 1 });
  assert.equal(state.pending.size, 1);
  // 直接验证守卫消费时不会拿到 cooldown 之外的默认文案——这里用纯 Map 行为断言：
  // guardStream 的 dedup 分支会 delete 同 key 的 pending；构造一次同指纹跨流放行。
  const hit = { kind: 'echo', evidence: '同一句', count: 2 };
  return (async () => {
    const first = [];
    for await (const c of guardStream(fromList(deltas(7)), 'r3-06', state, () => cfg)) first.push(c);
    // 第一流截断，留 pending
    assert.ok(state.pending.get('r3-06'), '第一流截断应写 pending');
    assert.equal(first.filter((c) => c.type === 'finish').length, 1, '第一流应截断');
    // 第二流同指纹：dedup 放行，pending 应被清
    const second = [];
    for await (const c of guardStream(fromList(deltas(7)), 'r3-06', state, () => cfg)) second.push(c);
    assert.equal(state.pending.get('r3-06'), undefined, 'dedup 放行后不得遗留 pending');
    assert.ok(!second.some((c) => c.type === 'finish' && c.reason?.kind === 'stop'), '第二流应完整放行');
    void hit;
    rmSync(cfg.cacheDir, { recursive: true, force: true });
  })();
});
