/**
 * 0.3.5.6 回归 · 总开关兜底对齐 + 4d（两字行口癖）随 bodyGuard（team knight-0353 / t9）。
 *
 * 锁两条口径：
 *   ① lib/config.js:11 与设置页 / README 都声明 repeatGuardEnabled 默认 0（关），
 *      但 lib/repeat.js 的 readConfig 兜底曾经写 1（开），配置代理读不到值时会静默打开守卫。
 *   ② 4d 判据（两字行口癖）曾经绕开 bodyGuard 总开关单独跑——正文总开关关着仍在读正文，
 *      与设置页语义不符；现在 tiny 也要求 bodyGuard 为真。
 *
 * 每条都故意走「装配真入口 registerRepeatGuard + 假 ctx」的路径，断言的是**流的行为**
 * （透传 / 截断），不是内部字段；所以把兜底改回 ?? 1、或把 tiny 的 bodyGuard 条件去掉，
 * 对应用例必红（变异验证见提交报告）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { registerRepeatGuard } from '../lib/repeat.js';

/** 假 ctx：只收集钩子，不碰宿主。 */
function fakeCtx() {
  const hooks = [];
  const ctx = {
    on: (event, handler) => { hooks.push({ event, handler }); return () => {}; },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
  return { ctx, hooks };
}

/** 每条用例独立缓存目录：命中会写 repeat-guard.jsonl，别落到真实缓存里。 */
function tempCacheDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'knight-0356-repeat-'));
}

async function* fromList(list) {
  for (const item of list) yield item;
}

/** 取出 llm/stream 包装器并把整条流跑完，返回下游看到的 chunk 列表。 */
async function runStream(hooks, chunks, options = {}) {
  const hook = hooks.find((h) => h.event === 'llm/stream');
  assert.ok(hook, 'registerRepeatGuard 必须挂上 llm/stream');
  const out = [];
  const stream = hook.handler({ sessionId: 'sess-0356', ...options }, () => fromList(chunks));
  for await (const chunk of stream) out.push(chunk);
  return out;
}

/** 思考段复读样本：'写。' 连刷 300 行（900 字，过 THOUGHT_MIN_CHARS=600）。 */
const THOUGHT_LOOP = [
  { type: 'reasoning-delta', text: '写。\n'.repeat(300), index: 0 },
  { type: 'reasoning-delta', text: '写。继续。', index: 0 },
];

/**
 * 正文样本：只让 4d 能命中的形态。
 *   - 40 行窗口里「跑。」出现 5 行（5/40 = 12.5% >= TINY_SHARE 0.1，且 >= tinyRepeat 5）；
 *   - 其余 35 行是互不相同的长句（> LOOP_SHORT 12 字）：
 *     短行占比 5/40 远低于 4b 的 60%，同句出现次数远低于 sent 门槛，也没有连续相同行（para）；
 *   - 「跑。」间隔 8 行，不构成 4a 的 A/B 交替。
 * 所以只要 bodyGuard 为真且 tinyRepeatMin > 0，命中的必然是 4d。
 */
function bodyTinySample() {
  const tinyRows = new Set([3, 11, 19, 27, 35]);
  const rows = [];
  for (let i = 1; i <= 40; i += 1) {
    rows.push(tinyRows.has(i) ? '跑。' : '第 ' + i + ' 行写的是完全不同的正常正文内容，用来稀释短行占比。');
  }
  return rows.join('\n');
}

function bodyChunks() {
  return [
    { type: 'text-delta', text: bodyTinySample(), index: 0 },
    { type: 'text-delta', text: '后面还有一句正常正文。', index: 0 },
  ];
}

function truncated(out) {
  return out.some((c) => c.type === 'finish' && c.reason?.kind === 'stop');
}

test('① 空配置：总开关兜底是关的，复读样本也原样透传（兜底写 1 时此例必红）', async () => {
  const { ctx, hooks } = fakeCtx();
  const cacheDir = tempCacheDir();
  try {
    // 只给 cacheDir：repeatGuardEnabled 保持 undefined，走的正是 readConfig 的 ?? 兜底。
    registerRepeatGuard(ctx, { cacheDir });
    const out = await runStream(hooks, THOUGHT_LOOP);
    assert.equal(out.length, THOUGHT_LOOP.length, '总开关关着时不得改写流');
    assert.deepEqual(out, THOUGHT_LOOP, '每一格都必须原样透传');
    assert.equal(truncated(out), false, '总开关关着不得截断');
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('② 显式 repeatGuardEnabled: 1：守卫真挂上且思考段复读会被截断', async () => {
  const { ctx, hooks } = fakeCtx();
  const cacheDir = tempCacheDir();
  try {
    registerRepeatGuard(ctx, { repeatGuardEnabled: 1, cacheDir });
    const out = await runStream(hooks, THOUGHT_LOOP);
    assert.ok(truncated(out), '思考段 300 行「写。」必须命中并截断');
    assert.ok(
      out.some((c) => c.type === 'block-end' && c.block?.type === 'text'),
      '截断必须补一个 text 块，否则落库消息没有正文',
    );
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('③ bodyGuard=0 + tinyRepeat=5：两字行样本不截断，原样透传', async () => {
  const { ctx, hooks } = fakeCtx();
  const cacheDir = tempCacheDir();
  const chunks = bodyChunks();
  try {
    registerRepeatGuard(ctx, { repeatGuardEnabled: 1, repeatGuardBody: 0, repeatGuardTinyRepeat: 5, cacheDir });
    const out = await runStream(hooks, chunks);
    assert.deepEqual(out, chunks, '正文总开关关着时 4d 也不得插手');
    assert.equal(truncated(out), false, '不得截断');
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('④ bodyGuard=1：同一段两字行样本必须命中 4d 并截断', async () => {
  const { ctx, hooks } = fakeCtx();
  const cacheDir = tempCacheDir();
  try {
    registerRepeatGuard(ctx, { repeatGuardEnabled: 1, repeatGuardBody: 1, repeatGuardTinyRepeat: 5, cacheDir });
    const out = await runStream(hooks, bodyChunks());
    assert.ok(truncated(out), 'bodyGuard 开着时 4d 必须命中（样本只有它能命中）');
    const log = path.join(cacheDir, 'repeat-guard.jsonl');
    assert.ok(fs.existsSync(log), '命中必须落一条拦截日志');
    const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(rows.some((r) => r.kind === 'loop' && r.where === 'text'), '日志里应是正文通道的 loop 命中');
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});
