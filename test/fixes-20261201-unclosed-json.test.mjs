/**
 * 未闭合 JSON 的回归测试（2026-12-01，0.3.8）。
 *
 * 背景：stripDiagnostics 原先对「形似 JSON 开头但没有闭合」的文本没有早退，
 * 每一行这种开头都要再往后扫整段剩余文本找闭合位置。单块时无所谓，
 * 块数一多就是 O(n^2)：实测 400 块 113 ms，而早退版 0.8 ms。
 *
 * 这里锁两件事：①早退不能把后面该参与判定的中文/英文丢掉；②不随块数平方增长。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { classifyThinking, stripCodeForLang } from '../lib/thinking.js';

const cn = '这是中文推理内容，应该被算进语言判定里。';
const en = 'This is English reasoning text that should be counted in the latin ratio.';

test('未闭合 JSON 之后的中文仍参与判定（早退不能丢内容）', () => {
  const v = classifyThinking('{"a":1\n' + cn.repeat(10));
  assert.equal(v.english, false);
  assert.ok(v.cjk >= 100, `中文应被统计，实际 cjk=${v.cjk}`);
});

test('未闭合 JSON 之后的英文仍能检出（早退不能变成漏判）', () => {
  const v = classifyThinking('{"a":1\n' + en.repeat(10));
  assert.equal(v.english, true);
  assert.ok(v.latin >= 200, `英文应被统计，实际 latin=${v.latin}`);
});

test('未闭合数组与未闭合对象走同一条早退路径', () => {
  assert.equal(classifyThinking('[1,2,3\n' + cn.repeat(8)).english, false);
  assert.equal(classifyThinking('[1,2,3\n' + en.repeat(8)).english, true);
  assert.equal(classifyThinking('{"a":1\n' + en.repeat(8)).english, true);
});

test('合法的独立 JSON 仍整块排除，前后的自然语言照常计入', () => {
  const json = JSON.stringify({ error: 'a nested and lengthy error detail about a broken file' }, null, 2);
  const v = classifyThinking(cn.repeat(5) + '\n' + json + '\n' + cn.repeat(5));
  assert.equal(v.english, false);
  assert.equal(v.latin, 0, '整块 JSON 的 key/value 不该算进 latin');
});

test('stripCodeForLang 不因早退丢掉尾部原文', () => {
  const out = stripCodeForLang('{"a":1\n' + cn);
  assert.ok(out.includes('这是中文推理内容'), '尾部中文必须保留');
});

test('多块未闭合 JSON 不随块数平方增长（400 块 ≲ 50 块的 8 倍）', () => {
  // 每块都形似 JSON 开头、都没有闭合：这是早退路径唯一会反复触发的形态。
  const block = (i) => '{"k":' + i + '\n第' + i + '行中文推理内容在这里继续展开说明一下。';
  const mk = (n) => Array.from({ length: n }, (_, i) => block(i)).join('\n');
  const time = (text) => {
    // 取三次最小值，抵消首次 JIT 预热和偶发 GC
    let best = Infinity;
    for (let i = 0; i < 3; i += 1) {
      const t0 = performance.now();
      classifyThinking(text);
      best = Math.min(best, performance.now() - t0);
    }
    return best;
  };
  // 2026-12-06 T5-F1：先各跑一次预热（JIT + 首次分配），再计时；系数放宽到 8 倍。
  // 真实退化（O(n^2)）实测在 22 倍以上，8 倍仍有区分度，但 CPU 争抢时不至于误红。
  classifyThinking(mk(50));
  classifyThinking(mk(400));
  const ratioOk = (s, l) => l < Math.max(s, 0.05) * 8;
  let small = time(mk(50));
  let large = time(mk(400));
  // 首次不过时重测一次（重新取两个规模），仍不过才判失败。
  if (!ratioOk(small, large)) {
    small = time(mk(50));
    large = time(mk(400));
  }
  // 块数 ×8。修复后两者接近（倍数 ≈1），修复前是 22 倍以上。
  assert.ok(
    ratioOk(small, large),
    `400 块耗时 ${large.toFixed(2)}ms 不应超过 50 块 ${small.toFixed(2)}ms 的 8 倍（疑似退化为 O(n^2)）`,
  );
});
