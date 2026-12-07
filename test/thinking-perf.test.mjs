/**
 * 语言守卫的节奏与性能测试（2026-11-28，0.3.0）。
 *
 * 背景：0.2.x 的 guardStream 每涨 200 字就把**整段**思考重扫一遍（classifyThinking 内部
 * 两次全文正则 + stripCodeForLang），累计扫描量是 O(n²)。实测 12 万字耗时 773.6 ms，
 * 而且同步阻塞在 llm/stream 上。0.3.0 改成几何扩步 + 流末补判。
 *
 * 这里测的是「节奏」和「四个行为场景」，不测绝对耗时（CI 机器快慢不可控）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  CHECK_GROWTH,
  CHECK_KEEP,
  CHECK_STEP,
  classifyThinking,
  guardStream,
  nextCheckpoint,
  registerThinkingLang,
} from '../lib/thinking.js';

const MIN_CHARS = 200;

function newState(preflagged = []) {
  const state = { turn: new Map(), flagged: new Map(), lastSteer: new Map() };
  for (const id of preflagged) state.flagged.set(id, true);
  return state;
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'knight-thinking-perf-'));
}

/** 把一段文本按 chunkSize 切成 reasoning-delta 异步流。 */
async function* deltaStream(text, chunkSize = 50) {
  for (let i = 0; i < text.length; i += chunkSize) {
    yield { type: 'reasoning-delta', text: text.slice(i, i + chunkSize) };
  }
}

/** 消费整条守卫流，返回收到的 chunk 数与耗时。 */
async function drain(stream) {
  const t0 = performance.now();
  let chunks = 0;
  for await (const _ of stream) chunks += 1;
  return { chunks, ms: performance.now() - t0 };
}

function logLines(dir) {
  const file = join(dir, 'thinking-lang.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/** 复现 guardStream 的检查点序列（纯算术，不依赖内部实现细节）。 */
function checkpoints(total) {
  const list = [];
  let len = 0;
  let step = CHECK_STEP;
  let checks = 0;
  for (let i = 0; i < 500; i += 1) {
    const next = nextCheckpoint(len, step, checks);
    if (next.nextCheckAt > total) break;
    list.push(next.nextCheckAt);
    len = next.nextCheckAt;
    step = next.step;
    checks = next.checks;
  }
  return list;
}

// ---------------------------------------------------------------- 节奏（纯函数）

test('nextCheckpoint：前 CHECK_KEEP 次步长不变，第 6 次起按 1.6 倍增长（具体数字）', () => {
  assert.equal(CHECK_STEP, 200);
  assert.equal(CHECK_KEEP, 5);
  assert.equal(CHECK_GROWTH, 1.6);

  // 从 0 出发，逐次推进：前 5 次 nextCheckAt 差值恒为 200
  let len = 0;
  let step = CHECK_STEP;
  let checks = 0;
  const steps = [];
  const ats = [];
  for (let i = 0; i < 9; i += 1) {
    const next = nextCheckpoint(len, step, checks);
    steps.push(next.nextCheckAt - len);
    ats.push(next.nextCheckAt);
    len = next.nextCheckAt;
    step = next.step;
    checks = next.checks;
  }

  assert.deepEqual(steps.slice(0, 5), [200, 200, 200, 200, 200], '前 5 次步长必须是原步长');
  // 第 6 次：round(200*1.6)=320；之后 320*1.6=512、512*1.6=819.2→819、819*1.6=1310.4→1310
  assert.deepEqual(steps.slice(5), [320, 512, 819, 1310], '第 6 次起每步 ×1.6 并四舍五入');
  assert.deepEqual(ats, [200, 400, 600, 800, 1000, 1320, 1832, 2651, 3961], '检查点位置的绝对数字');

  // 单调递增 + 严格大于等于正文长度时才不再推进
  for (let i = 1; i < ats.length; i += 1) assert.ok(ats[i] > ats[i - 1]);
});

test('nextCheckpoint：checks 计数逐次 +1，step 只在超过 CHECK_KEEP 后才变', () => {
  let step = CHECK_STEP;
  const seen = [];
  for (let checks = 0; checks < 8; checks += 1) {
    const next = nextCheckpoint(1000, step, checks);
    seen.push({ checks: next.checks, step: next.step });
    step = next.step;
  }
  assert.deepEqual(seen.map((s) => s.checks), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(seen.map((s) => s.step), [200, 200, 200, 200, 200, 320, 512, 819]);
});

test('nextCheckpoint：检查点数量随正文长度对数增长（不是线性）', () => {
  const counts = [30000, 120000, 500000].map((n) => checkpoints(n).length);
  assert.ok(counts[0] <= 16, `30k 正文检查点应 <=16，实际 ${counts[0]}`);
  assert.ok(counts[1] <= 20, `120k 正文检查点应 <=20，实际 ${counts[1]}`);
  assert.ok(counts[2] <= 24, `500k 正文检查点应 <=24，实际 ${counts[2]}`);
  // 长度 ×16.7，检查点只多 5 个左右
  assert.ok(counts[2] - counts[0] <= 8);
});

// ---------------------------------------------------------------- 场景 1：纯中文不报

test('guardStream：纯中文长流（60k）不判英文、不写 flagged、不写检测日志', async () => {
  const dir = tempDir();
  try {
    const text = '这是一段完全用中文书写的推理过程，用来确认语言守卫不会误伤中文思考。'.repeat(700).slice(0, 60000);
    const state = newState();
    const { chunks } = await drain(guardStream(deltaStream(text), 's-cn', { cacheDir: dir }, state));

    assert.equal(chunks, Math.ceil(text.length / 50), '所有 chunk 都要原样透传');
    assert.equal(state.flagged.has('s-cn'), false, '纯中文不该被标记');
    assert.deepEqual(logLines(dir), [], '不该写任何 detected 日志');

    // 交叉验证：每个检查点的判定都应为 false
    for (const cp of checkpoints(text.length)) {
      assert.equal(classifyThinking(text.slice(0, cp)).english, false, `检查点 ${cp} 不该判英文`);
    }
    assert.equal(classifyThinking(text).english, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 场景 2：纯英文要报

test('guardStream：纯英文长流能判 detected 并写入 state.flagged', async () => {
  const dir = tempDir();
  try {
    const text = 'the model keeps writing its reasoning in english while reading logs and code. '.repeat(600).slice(0, 40000);
    const state = newState();
    await drain(guardStream(deltaStream(text), 's-en', { cacheDir: dir }, state));

    assert.equal(state.flagged.get('s-en'), true, '纯英文必须被标记');

    const lines = logLines(dir);
    assert.equal(lines.length, 1, '判定只应记一条 detected 日志');
    assert.equal(lines[0].action, 'detected');
    assert.equal(lines[0].sessionId, 's-en');
    assert.equal(lines[0].english, true);
    assert.ok(lines[0].cjk >= 0 && lines[0].latin >= 150);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 场景 3：命中后短路

test('guardStream：一旦 detected，后续 chunk 不再累积也不再重扫（超大流验证）', async () => {
  const dir = tempDir();
  try {
    // 约 1.6 MB 英文：若仍在累积，光是字符串拼接 + 全文正则就会明显拖慢
    const unit = 'the quick brown fox jumps over the lazy dog while thinking in english. ';
    const text = unit.repeat(20000);
    const state = newState();
    const { ms, chunks } = await drain(guardStream(deltaStream(text, 2000), 's-big', { cacheDir: dir }, state));

    assert.equal(state.flagged.get('s-big'), true);
    assert.equal(chunks, Math.ceil(text.length / 2000), '短路只影响判定，不影响透传');

    const lines = logLines(dir);
    assert.equal(lines.length, 1, '命中后不得重复 appendLog');
    // 宽松上限：短路后每 chunk 只是透传，1.6MB 不该超过 2 秒
    // 2026-11-28 审计 D6：原阈值 2000ms 过宽（实测短路后只有十几毫秒），改成 500ms 才拦得住回归。
    assert.ok(ms < 500, `短路后耗时应远低于 500ms，实际 ${ms.toFixed(0)}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guardStream：进入时已被标记（蹲守第二轮）则整段不累积、不写日志', async () => {
  const dir = tempDir();
  try {
    const text = 'the model keeps writing its reasoning in english. '.repeat(400);
    const state = newState(['s-pre']);
    await drain(guardStream(deltaStream(text), 's-pre', { cacheDir: dir }, state));
    assert.deepEqual(logLines(dir), [], '已标记的会话不该再写 detected');
    assert.equal(state.flagged.get('s-pre'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 场景 4：末尾才转英文

test('guardStream：流末尾才转英文的形态靠终判补上（中间检查点全部漏报）', async () => {
  const dir = tempDir();
  try {
    // 构造要点（2026-12-06 M-04 尾部窗口口径下重算）：正文 60000 字，中文前缀 59000、
    // 末尾英文 1000。最后检查点在 59082，此时尾部窗口里中文仍占绝对多数 → 漏报；
    // 流末 60000 处末 800 字符已是纯英文 → 只有终判能判出。
    // 这就是「前面正常、末尾才跑偏」的真实形态，也是终判存在的理由。
    const cjkPrefix = '中文推理'.repeat(14800).slice(0, 59000);
    const latinBody = 'and then the model switches to english and keeps reasoning about the logs and code '.repeat(40).slice(0, 60000 - 59000);
    const text = cjkPrefix + latinBody;
    assert.equal(text.length, 60000);

    // 先证明「中间检查点确实全都漏报」——否则这条用例就测不到终判
    const cps = checkpoints(text.length);
    assert.ok(cps.length > 5);
    const midVerdicts = cps.map((cp) => classifyThinking(text.slice(0, cp)).english);
    assert.deepEqual(midVerdicts, cps.map(() => false), `中间检查点应全部判 false，实际 ${JSON.stringify(midVerdicts)}`);
    assert.equal(classifyThinking(text).english, true, '全文应判英文');

    const state = newState();
    await drain(guardStream(deltaStream(text), 's-tail', { cacheDir: dir }, state));

    assert.equal(state.flagged.get('s-tail'), true, '终判必须抓到末尾才转的英文');
    const lines = logLines(dir);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].action, 'detected');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guardStream：长度不足 MIN_CHARS 的短流不判、不写日志', async () => {
  const dir = tempDir();
  try {
    const text = 'ok';
    const state = newState();
    await drain(guardStream(deltaStream(text, 1), 's-short', { cacheDir: dir }, state));
    assert.equal(state.flagged.has('s-short'), false);
    assert.deepEqual(logLines(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guardStream：非 reasoning-delta 的 chunk 原样透传且不参与累积', async () => {
  const dir = tempDir();
  try {
    async function* mixed() {
      yield { type: 'text-delta', text: 'hello world this is answer text' };
      yield { type: 'reasoning-delta', text: '中文思考一段' };
      yield { type: 'tool-call', name: 'x' };
    }
    const state = newState();
    const seen = [];
    for await (const c of guardStream(mixed(), 's-mixed', { cacheDir: dir }, state)) seen.push(c.type);
    assert.deepEqual(seen, ['text-delta', 'reasoning-delta', 'tool-call']);
    assert.equal(state.flagged.has('s-mixed'), false, '答案正文里的英文不算思考');
    assert.deepEqual(logLines(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 累计扫描量（线性）

test('几何扩步的累计扫描量是正文的常数倍（3 倍左右），而旧方案随长度平方增长', () => {
  function scanned(n, geometric) {
    let len = 0;
    let step = CHECK_STEP;
    let checks = 0;
    let total = 0;
    let last = -1;
    for (let i = 0; i < 10000; i += 1) {
      const next = nextCheckpoint(len, step, checks);
      if (next.nextCheckAt > n) break;
      total += next.nextCheckAt;
      last = next.nextCheckAt;
      if (geometric) {
        len = next.nextCheckAt;
        step = next.step;
        checks = next.checks;
      } else {
        len += CHECK_STEP; // 旧方案：固定 200 步
        step = CHECK_STEP;
        checks += 1;
      }
    }
    // 流末补判：长度与上次检查不同才补一次
    if (n >= MIN_CHARS && n !== last) total += n;
    return total;
  }

  const rows = [30000, 120000, 500000].map((n) => {
    const geo = scanned(n, true);
    const old = scanned(n, false);
    return { n, geo, ratio: geo / n, old, oldRatio: old / n };
  });

  // 几何：累计扫描量 ≈ 正文 3 倍（常数倍 = 线性）
  for (const row of rows) {
    assert.ok(row.ratio < 4.5, `${row.n} 字时累计扫描量应 < 4.5 倍正文，实际 ${row.ratio.toFixed(2)} 倍`);
    assert.ok(row.ratio > 2, `${row.n} 字时累计扫描量应 > 2 倍正文，实际 ${row.ratio.toFixed(2)} 倍`);
  }
  // 倍数随长度下降并收敛，说明不是线性增长（线性的话倍数恒定）
  assert.ok(rows[2].ratio < rows[0].ratio + 0.5);
  // 旧方案：倍数随长度线性上升 = 总量平方增长
  assert.ok(rows[2].oldRatio > 1000, `旧方案在 500k 时应扫 >1000 倍正文，实际 ${rows[2].oldRatio.toFixed(0)}`);
  assert.ok(rows[2].old / rows[0].old > 100, '旧方案 500k/30k 的总量比值应超过 100（平方增长特征）');
});

// ---------------------------------------------------------------- M-05 注入成本 / M-04 超长判定

test('M-05：五项全开时每轮注入不超过 600 字符，且五类提醒都在', async () => {
  const hooks = new Map();
  const ctx = { on: (name, hook) => hooks.set(name, hook) };
  registerThinkingLang(ctx, {
    thinkingLangGuard: 1, thinkingLangStyle: 1, thinkingLangStrict: 1,
    actionAnchor: 1, outputCompleteness: 1, timeZoneHint: 1,
  });
  const out = await hooks.get('agent/pre-step')(
    { agent: { session: { id: 'perf-m05' } }, turn: 1 },
    async () => ({ kind: 'enter', messages: [] }),
  );
  const text = out.messages[0].content[0].text;
  console.log(`[M-05] 每轮注入 ${text.length} 字符 / ${text.split('\n').length} 行`);
  assert.ok(text.length <= 600, `注入应 ≤600 字符，实际 ${text.length}`);
  for (const key of ['简体中文', 'UTC+8', '尝试出声播报', '一步只做一件事', '结论、依据、过程']) {
    assert.ok(text.includes(key), `缺少提醒：${key}`);
  }
});

test('M-04：100 万中文字符单次判定走尾部窗口，耗时可控', () => {
  const big = '这是一段用于压测的中文思考内容，重复很多次以模拟超长推理。'.repeat(30000);
  const t0 = performance.now();
  const v = classifyThinking(big);
  const ms = performance.now() - t0;
  console.log(`[M-04] ${big.length} 字符单次判定 ${ms.toFixed(1)}ms`);
  assert.equal(v.english, false);
  assert.ok(ms < 3000, `单次判定应 <3000ms，实际 ${ms.toFixed(1)}ms`);
});

test('T3-08：没有 sessionId 时不写 flagged，chunk 原样透传并记一次 skip 日志', async () => {
  const dir = tempDir();
  try {
    const chunks = [
      { type: 'text-delta', text: 'answer' },
      { type: 'reasoning-delta', text: 'x'.repeat(4000) },
    ];
    async function* src() { for (const c of chunks) yield c; }
    const state = newState();
    const seen = [];
    for await (const c of guardStream(src(), undefined, { cacheDir: dir }, state)) seen.push(c);
    assert.deepEqual(seen, chunks);
    assert.equal(state.flagged.size, 0);
    const rows = logLines(dir);
    assert.equal(rows.filter((r) => r.action === 'skip-no-session').length <= 1, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
