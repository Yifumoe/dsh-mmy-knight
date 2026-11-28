/**
 * 0.3.5.4 回归 · 单项超容量上限时不得连坐清空缓存（Codex 第五封信）。
 *
 * 缺陷形态：trimCache 的 LRU 循环只判「条目数」与「总容量」，
 * 不判单项自身是否已经放不下。一个 cost > CACHE_MAX_UNITS 的会话入选时，
 * 循环会按最久未入选顺序把本来可以共存的小项一个个删掉，
 * 减完仍然超限，最后它自己也留不下 —— retained 归零。
 *
 * 判据：大项被剔除出增量缓存，但小项必须原样保留（当轮结果不受影响）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { trimCache, cacheCost, CACHE_MAX_UNITS } from '../lib/health.js';

/** 造一个指定 units 的会话缓存条目：cost = 1 + 轮数 + 各轮 cnt.size 之和 */
function makeEntry(units, lastSeenRound) {
  const turns = new Map();
  // 一次轮固定 1+1=2 个单位，其余塞进这一轮的 cnt
  const filler = Math.max(0, units - 2);
  turns.set(1, { lines: 1, short: 0, total: 1, cnt: new Map([['a', 1]]) });
  const cnt = new Map();
  for (let i = 0; i < filler; i += 1) cnt.set('w' + i, 1);
  turns.set(2, { lines: 1, short: 0, total: 1, cnt });
  return { stat: { turns }, lastSeenRound };
}

test('trimCache：单项超上限的会话被剔除，但不得连带删掉可以共存的小项', () => {
  const round = 9;
  const files = new Map();
  const small = makeEntry(4, 1);
  files.set('small-old', small);
  const huge = makeEntry(CACHE_MAX_UNITS + 4, round);
  files.set('huge-new', huge);

  assert.ok(cacheCost(huge) > CACHE_MAX_UNITS, '夹具必须真的单项超上限，否则这条用例证明不了什么');
  assert.ok(cacheCost(small) < CACHE_MAX_UNITS, '小项必须本身放得下');

  trimCache(files, round);

  assert.equal(files.has('huge-new'), false, '单项超上限必须被剔除出增量缓存');
  assert.equal(files.has('small-old'), true, '不能为了给放不下的大项腾位置而删掉小项');
  assert.equal(files.size, 1);
});

test('trimCache：多个小项与大项共存时全部保留', () => {
  const round = 9;
  const files = new Map();
  for (let i = 0; i < 5; i += 1) files.set('s-' + i, makeEntry(4, round - 5 + i));
  files.set('huge', makeEntry(CACHE_MAX_UNITS + 1, round));

  trimCache(files, round);

  assert.equal(files.has('huge'), false);
  for (let i = 0; i < 5; i += 1) assert.equal(files.has('s-' + i), true, '小项 s-' + i + ' 不该被连坐');
  assert.equal(files.size, 5);
});

test('trimCache：大项剔除后如果小项总和仍超限，照常按 LRU 淘汰', () => {
  const round = 9;
  const files = new Map();
  // 每项 0.6 倍上限，两项合计 1.2 倍就超（按常量算，别写死绝对数字，否则调上限会牵连测试）
  const each = Math.floor(CACHE_MAX_UNITS * 0.6);
  files.set('big-a', makeEntry(each, 1));
  files.set('big-b', makeEntry(each, 2));

  trimCache(files, round);

  assert.equal(files.size, 1, '剔除单项超限的条目后，余下的仍要受总容量约束');
  assert.equal(files.has('big-a'), false, '最久未入选的先走');
  assert.equal(files.has('big-b'), true);
});
