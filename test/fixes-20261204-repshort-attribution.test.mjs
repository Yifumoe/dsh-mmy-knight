/**
 * 2026-12-04 退化审查 v2 · t2：repShort 归因修正（health.js judgeRows）。
 *
 * 背景：4d「短词高频重复」判据（≥50 次 / 2–6 字纯中文）把「执行」「出声」这类
 * 仪式句也判成口癖型退化（warn）。实测这类命中是流程冗余（每步前先念一遍），
 * 不是复读，应该降为 watch 并单独归因。
 *
 * 断言口径：
 *   ① 仪式词命中（执行/出声/一步/plan/压缩/摘要）→ level=watch，repShort.kind='ritual'；
 *   ② 非仪式词命中 → level=warn，repShort.kind='phrase'；
 *   ③ RITUAL_WORDS 导出、isRitualWord() 包含匹配（「下一步」也算）；
 *   ④ 阈值不动：49 次不命中；7 字词不命中（长度上限仍是 6）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { judgeRows, RITUAL_WORDS, isRitualWord } from '../lib/health.js';

/** 造一行「只有 repShort 命中」的轮次行：短行占比 0、无整句复读、无单字行、无空答复。 */
function row(word, count, turn = 1) {
  return {
    turn,
    ratio: 0,
    lines: 20,
    short: 0,
    tiny: 0,
    empty: 0,
    segs: 40,
    dedup: 1,
    maxRepeat: count,
    maxRepeatLen: word.length,
    maxRepeatWord: word,
  };
}

// 注意：repShort 判据只认纯中文（/^[\u4e00-\u9fa5]+$/），所以 'plan' 只可能作为
// RITUAL_WORDS 成员存在（isRitualWord 认得它），不会经由 4d 判据命中——单独在常量用例里测。
const RITUAL_CJK = ['执行', '出声', '一步', '压缩', '摘要'];

test('仪式词命中降为 watch，repShort.kind = ritual', () => {
  for (const w of RITUAL_CJK) {
    const r = judgeRows([row(w, 60)]);
    assert.ok(r.repShort, w + ' 应命中 repShort 判据');
    assert.equal(r.repShort.kind, 'ritual', w + ' 应归因为仪式词');
    assert.equal(r.level, 'watch', w + ' 只应判 watch，不参与 warn');
    assert.equal(r.repShort.word, w);
    assert.equal(r.repShort.count, 60);
  }
});

test('非仪式词命中仍判 warn，repShort.kind = phrase', () => {
  const r = judgeRows([row('好呀', 60)]);
  assert.ok(r.repShort);
  assert.equal(r.repShort.kind, 'phrase');
  assert.equal(r.level, 'warn');
});

// 2026-12-04 修 M5：多轮混合。以前 repShort 只取第一个命中轮，仪式词轮在前时
// 后面的真口癖轮会被一并按 ritual 降敏成 watch——这正是单轮用例漏网的形态。
test('多轮：仪式词轮在前 + 真口癖轮在后 → 仍判 warn（不被首轮降敏）', () => {
  const r = judgeRows([row('执行', 60, 1), row('好呀', 80, 2)]);
  assert.ok(r.repShort, 'T2 真口癖轮应命中');
  assert.equal(r.repShort.turn, 2, '归因应指向真口癖轮');
  assert.equal(r.repShort.word, '好呀');
  assert.equal(r.repShort.kind, 'phrase');
  assert.equal(r.level, 'warn', '仪式词在前不能把后面的真口癖降成 watch');
});

test('多轮：真口癖轮在前 + 仪式词轮在后 → 仍判 warn', () => {
  const r = judgeRows([row('好呀', 80, 1), row('执行', 60, 2)]);
  assert.ok(r.repShort);
  assert.equal(r.repShort.turn, 1);
  assert.equal(r.repShort.kind, 'phrase');
  assert.equal(r.level, 'warn');
});

test('多轮：所有命中轮都是仪式词 → 仍只判 watch', () => {
  const r = judgeRows([row('执行', 60, 1), row('出声', 70, 2)]);
  assert.equal(r.repShort.kind, 'ritual');
  assert.equal(r.level, 'watch');
});

test('阈值不变：49 次不算命中', () => {
  const r = judgeRows([row('执行', 49)]);
  assert.equal(r.repShort, null);
  assert.equal(r.level, 'ok');
});

test('长度上下限不变：单字与 7 字都不进 repShort', () => {
  assert.equal(judgeRows([row('好', 60)]).repShort, null, '单字不算短词口癖');
  assert.equal(judgeRows([row('一二三四五六七', 60)]).repShort, null, '7 字超过 maxRepeatLen<=6');
});

test('RITUAL_WORDS 导出且包含必备词；isRitualWord 覆盖包含匹配', () => {
  assert.ok(Array.isArray(RITUAL_WORDS) || Array.isArray([...RITUAL_WORDS]));
  for (const w of ['执行', '出声', '一步', 'plan', '压缩', '摘要']) {
    assert.ok(RITUAL_WORDS.includes(w), 'RITUAL_WORDS 应含 ' + w);
    assert.equal(isRitualWord(w), true);
  }
  assert.equal(isRitualWord('下一步'), true, '词内包含也算仪式词');
  assert.equal(isRitualWord('好呀'), false);
  assert.equal(isRitualWord(''), false);
  assert.equal(isRitualWord(null), false);
});
