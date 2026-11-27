import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readGuardRows, tallyRepeatRows, repeatGuardStats, NON_HIT_CLASSES } from '../lib/repeat.js';
import { readGuardHits } from '../lib/health.js';

// 2026-11-28 五路审计 H-4：以前「命中」有三套口径——统计工具自己算净命中、
// 面板按 kind 数 loop/sent、徽章取两者之和。折叠记录只要带 kind 就被算成命中，
// 三条台账实测出 2 / 2 / 1 三个数。现在净命中由 tallyRepeatRows 统一算，三处都读它。
function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'h4-'));
}
function writeRows(dir, rows) {
  fs.writeFileSync(path.join(dir, 'repeat-guard.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

test('三处命中数一致：统计工具 / 面板汇总 / 分类器', () => {
  const dir = tmpDir();
  const now = Date.now();
  const at = (n) => new Date(now - n * 1000).toISOString();
  writeRows(dir, [
    { at: at(1), sessionId: 'session-aaa', fused: false, used: 1, kind: 'loop' },
    { at: at(2), sessionId: 'session-aaa', fold: { at: 1 }, kind: 'sent' },
    { at: at(3), sessionId: 'session-aaa', recover: 'cooldown-pass', kind: 'loop' },
    { at: at(4), sessionId: 'session-aaa', tool: 'hit', name: 'x' },
    { at: at(5), sessionId: 'session-bbb', fused: false, used: 0, where: 'text' },
  ]);
  const tally = tallyRepeatRows(readGuardRows(dir, { days: 1 }));
  const stats = repeatGuardStats({ cacheDir: dir }, { days: 1 });
  const hits = readGuardHits(dir, { days: 1 });
  const statsHits = Number((stats.match(/命中 (\d+)/) || [])[1]);
  const panelSum = [...hits.values()].reduce((n, h) => n + (h.hits || 0), 0);
  assert.equal(tally.hits, 2, '分类器：两条普通拦截算命中');
  assert.equal(statsHits, 2, '统计工具文案');
  assert.equal(panelSum, 2, '面板汇总');
  // 旧口径会把折叠（带 kind）算进去，这里是 3——证明这个断言真能抓住回归。
  const legacy = [...hits.values()].reduce((n, h) => n + (h.loop + h.sent), 0);
  assert.equal(legacy, 3, 'loop+sent 旧口径仍是 3，与 hits 不同');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('NON_HIT_CLASSES 覆盖全部非命中档', () => {
  const must = ['fold', 'suppressed', 'toolHit', 'toolSuppressed', 'dedupPass', 'cooldownPass', 'fusedTruncated', 'passed', 'unknownFuse'];
  for (const k of must) assert.ok(NON_HIT_CLASSES.includes(k), k + ' 必须在非命中档里');
  // 普通拦截截断是命中，绝不能进这张表——放进去会把对外数字吃光（0.2.9 实测 133 → 0）。
  assert.ok(!NON_HIT_CLASSES.includes('truncated'), 'truncated 属命中');
});

test('hits 与 total/counts 自洽', () => {
  const dir = tmpDir();
  writeRows(dir, [
    { at: new Date().toISOString(), fused: false, used: 2, where: 'reasoning' },
    { at: new Date().toISOString(), outcome: 'dedup-pass' },
  ]);
  const t = tallyRepeatRows(readGuardRows(dir, { days: 1 }));
  const nonHit = NON_HIT_CLASSES.reduce((n, k) => n + (t.counts[k] ?? 0), 0);
  assert.equal(t.hits, t.total - nonHit, 'hits 必须等于 总数 - 非命中档之和');
  assert.equal(t.hits, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});