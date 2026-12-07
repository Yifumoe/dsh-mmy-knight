import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyThinking, stripCodeForLang } from '../lib/thinking.js';

// 2026-11-28 五路审计 H-1：流式过程中围栏必然未闭合，剥代码的正则匹配不到，
// 于是代码里每个字母都算 latin，中文散文 + 一段 JS 被误判成英文思考，strict 下真的打断生成。
// 这些用例锁住「围栏打开时只判围栏前的自然语言」这条口径，防止再退化。
const BT = String.fromCharCode(96);
const FENCE = BT + BT + BT;
const prose = '我先看一下这个文件的实现，然后再决定怎么改。'.repeat(20);
const js = 'const value = compute(input); function helper(a) { return a * 2; }\n'.repeat(20);

// 2026-12-06 T3-03：cutOpenFence 已删除，未闭合围栏口径由 stripCodeForLang 承担。
test('stripCodeForLang：未闭合围栏只留围栏前的自然语言', () => {
  const open = prose + FENCE + 'js\n' + js;
  assert.equal(stripCodeForLang(open), prose);
});

test('stripCodeForLang：支持 ~~~ 围栏与非行首开标记', () => {
  const tilde = prose + '\n  ~~~js\n' + js;
  assert.equal(stripCodeForLang(tilde).trim(), prose);
  const inline = prose + FENCE + 'js\n' + js;
  assert.equal(stripCodeForLang(inline), prose);
});

test('stripCodeForLang：闭合围栏保留围栏外正文', () => {
  const closed = prose + FENCE + 'js\n' + js + FENCE + '后面的中文';
  assert.equal(stripCodeForLang(closed), prose + '\n后面的中文');
});

test('中文散文 + 未闭合代码块：不判英文', () => {
  const v = classifyThinking(prose + FENCE + 'js\n' + js);
  assert.equal(v.english, false);
  assert.equal(v.latin, 0);
});

test('纯英文：仍然检出（不能因为修误判而漏判）', () => {
  const v = classifyThinking('x'.repeat(400) + ' this is an english sentence. '.repeat(10));
  assert.equal(v.english, true);
});

test('英文说明段 + 闭合代码块：仍检出', () => {
  const s = 'I need to inspect the implementation first and then decide. '.repeat(15);
  const v = classifyThinking(s + FENCE + 'js\n' + js + FENCE);
  assert.equal(v.english, true);
});

test('短中文 + 长代码块：不判英文', () => {
  const v = classifyThinking('看看这个。\n' + FENCE + 'js\n' + js.repeat(3));
  assert.equal(v.english, false);
});

test('行内成对三反引号不算未闭合围栏', () => {
  const t = prose + ' ' + FENCE + 'js\nconst a = 1;\n' + FENCE + ' 后面还是中文散文继续写。';
  const v = classifyThinking(t);
  assert.equal(v.english, false);
});