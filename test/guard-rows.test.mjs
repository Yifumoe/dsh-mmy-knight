import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  GUARD_LOG_NAME,
  GUARD_VOLUME_MAX_BYTES,
  GUARD_VOLUME_TAIL_BYTES,
  readGuardRows,
  repeatGuardStats,
} from '../lib/repeat.js';

/**
 * 台账共用读取（readGuardRows）的测试（2026-11-28，0.3.0 口径修复）。
 *
 * 背景：logHit 在活跃卷超过 2 MiB 时把它 rename 成 repeat-guard.jsonl.1（只留一卷滚档），
 * 而 repeatGuardStats 与 health.js:readGuardHits 以前各自只读活跃卷——轮转那一刀切掉的
 * 2 MiB 从统计里凭空消失，两套读取逻辑还各自漂移。这里把读取统一成一个函数。
 *
 * 覆盖：①两卷都读到 ②时间窗过滤 ③按 at 排序 ④坏行跳过 ⑤跨轮转不丢记录
 * ⑥超阈值截尾要显式标注 ⑦缺 at 的行保留且排最旧 ⑧目录不存在不抛
 */

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'knight-guard-rows-'));
const VOL = path.join(GUARD_LOG_NAME);
const ROT = GUARD_LOG_NAME + '.1';

function writeRows(dir, name, rows) {
  const body = rows
    .map((r) => (typeof r === 'string' ? r : JSON.stringify(r)))
    .join('\n');
  fs.writeFileSync(path.join(dir, name), body + '\n', 'utf8');
}

const ago = (ms) => new Date(Date.now() - ms).toISOString();
const HOUR = 3600000;
const DAY = 86400000;

test('readGuardRows：活跃卷与 .1 轮转卷一起读，按 at 升序、按时间窗过滤', () => {
  const dir = tmp();
  try {
    // 轮转卷里放更早的记录，活跃卷放最近的；故意乱序写入，验证排序不依赖行序。
    writeRows(dir, ROT, [
      { at: ago(2 * DAY), id: 'rot-old', sessionId: 's1', kind: 'loop' },
      { at: ago(1 * HOUR), id: 'rot-new', sessionId: 's1', kind: 'loop' },
    ]);
    writeRows(dir, VOL, [
      { at: ago(3 * HOUR), id: 'cur-mid', sessionId: 's1', kind: 'loop' },
      { at: ago(1 * 60000), id: 'cur-new', sessionId: 's1', kind: 'loop' },
    ]);

    // 不传 days：两卷全读，4 条。
    const all = readGuardRows(dir);
    assert.equal(all.files.length, 2, '两卷都必须被读到：' + JSON.stringify(all.files));
    assert.ok(all.files.some((f) => f.endsWith(VOL)), '活跃卷');
    assert.ok(all.files.some((f) => f.endsWith(ROT)), '.1 轮转卷');
    assert.equal(all.length, 4);
    assert.deepEqual(
      all.map((r) => r.id),
      ['rot-old', 'cur-mid', 'rot-new', 'cur-new'],
      '按 at 升序，且跨卷合并',
    );

    // days:1：2 天前那条被过滤，其余 3 条留下。
    const day = readGuardRows(dir, { days: 1 });
    assert.equal(day.length, 3);
    assert.deepEqual(day.map((r) => r.id), ['cur-mid', 'rot-new', 'cur-new']);
    assert.ok(day.every((r) => r.id !== 'rot-old'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readGuardRows：坏行跳过、不抛（断电残行 / 非对象 / 空行）', () => {
  const dir = tmp();
  try {
    writeRows(dir, VOL, [
      JSON.stringify({ at: ago(1000), id: 'ok-1' }),
      'not-json-at-all',
      '{"at":"2026-11-28T00:00:00.000Z","id":"trunc', // 半行
      '[1,2,3]',                                       // 数组不是记录
      'null',
      '   ',
      JSON.stringify({ at: ago(2000), id: 'ok-2' }),
    ]);
    const rows = readGuardRows(dir);
    assert.deepEqual(rows.map((r) => r.id), ['ok-2', 'ok-1'], '只留两条合法对象行，且按时间升序');
    assert.equal(rows.truncated, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readGuardRows：轮转（rename 到 .1）前后同一天的记录不丢', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, VOL);
    // 模拟 logHit：先往活跃卷写 3 条，超过阈值时整体 rename 到 .1。
    writeRows(dir, VOL, [
      { at: ago(5 * HOUR), id: 'pre-1', sessionId: 's1', kind: 'loop', fused: true, recover: 'cooldown-pass' },
      { at: ago(4 * HOUR), id: 'pre-2', sessionId: 's1', kind: 'loop' },
      { at: ago(3 * HOUR), id: 'pre-3', sessionId: 's1', kind: 'loop' },
    ]);
    fs.renameSync(file, file + '.1');
    // 轮转之后继续追加 2 条。
    writeRows(dir, VOL, [
      { at: ago(2 * HOUR), id: 'post-1', sessionId: 's1', kind: 'loop' },
      { at: ago(1 * HOUR), id: 'post-2', sessionId: 's1', kind: 'loop' },
    ]);

    const rows = readGuardRows(dir, { days: 1 });
    assert.equal(rows.length, 5, '轮转卷 3 条 + 活跃卷 2 条，一条都不能丢');
    assert.deepEqual(rows.map((r) => r.id), ['pre-1', 'pre-2', 'pre-3', 'post-1', 'post-2']);

    // 统计工具同样把两卷算进去，并在文案里说明含轮转卷。
    const out = repeatGuardStats({ cacheDir: dir }, { days: 1 });
    assert.ok(out.includes('最近 1 天 5 条'), out);
    assert.ok(out.includes('含轮转卷 ' + ROT), '必须写明含轮转卷：' + out);
    assert.ok(!out.includes('截尾读取'), '没有超阈值时不该报截尾：' + out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readGuardRows：轮转卷里的记录计入分类计数（不只活跃卷）', () => {
  const dir = tmp();
  try {
    writeRows(dir, ROT, [
      { at: ago(2 * HOUR), sessionId: 's1', tool: 'fused', name: 'read', reason: 'fuse' },
      { at: ago(3 * HOUR), sessionId: 's1', tool: 'fused', name: 'read', reason: 'fuse' },
    ]);
    writeRows(dir, VOL, [{ at: ago(HOUR), sessionId: 's1', fold: 1 }]);

    const out = repeatGuardStats({ cacheDir: dir }, { days: 1 });
    assert.ok(out.includes('工具提醒被抑制 2'), '轮转卷的两条必须算进计数：' + out);
    assert.ok(out.includes('折叠 1'), '活跃卷那条也在：' + out);
    assert.ok(out.includes('最近 1 天 3 条'), out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readGuardRows：单卷超阈值时只读尾部，并显式标注截尾（不静默当完整台账）', () => {
  const dir = tmp();
  try {
    const rows = [];
    for (let i = 0; i < 300; i += 1) rows.push({ at: new Date(Date.now() - (300 - i) * 1000).toISOString(), id: 'r' + i });
    writeRows(dir, VOL, rows);
    const size = fs.statSync(path.join(dir, VOL)).size;

    // 用小阈值模拟 8 MiB/2 MiB：阈值为文件一半、尾部取 1/4。
    const small = { maxBytes: Math.floor(size / 2), tailBytes: Math.floor(size / 4) };
    const out = readGuardRows(dir, small);
    assert.equal(out.truncated, true, '必须标记截尾');
    assert.deepEqual(out.truncatedVolumes, [VOL], '截尾的是活跃卷');
    assert.ok(out.length > 0 && out.length < 300, '截尾后条数应少于全部：' + out.length);
    // 截尾切在半行上时第一段残行必须丢掉，剩下的每一行都是完整合法记录。
    assert.ok(out.every((r) => typeof r.id === 'string' && /^r\d+$/.test(r.id)), '不能读出残缺对象');
    // 尾部读到的应该是最后那批（最近的）记录。
    assert.equal(out[out.length - 1].id, 'r299');

    // 统计工具入口同样把「截尾」写进文案。
    const text = repeatGuardStats({ cacheDir: dir }, { days: 1, ...small });
    assert.ok(text.includes('截尾读取'), '统计工具必须明说截尾：' + text);
    assert.ok(text.includes('不是完整台账'), text);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 2026-11-28 0.4.0（五路审计）：三条以前没有覆盖的行为，逐条锁住。

test('readGuardRows：days=0 / 负数 当「不看时间」，不再被静默抬成 1 天', () => {
  const dir = tmp();
  try {
    // 一条今天、一条五天前：把 days=0 抬成 1 天的话，五天前那条会被滤掉。
    writeRows(dir, VOL, [
      { at: ago(5 * DAY), id: 'old' },
      { at: ago(HOUR), id: 'new' },
    ]);
    for (const d of [0, -1]) {
      const out = readGuardRows(dir, { days: d });
      assert.equal(out.length, 2, 'days=' + d + ' 应当不过滤时间窗，实际 ' + out.length);
      assert.equal(out.since, null, 'days=' + d + ' 的 since 必须是 null');
    }
    // 正数仍然正常开窗，别把「不过滤」修成「永远不过滤」。
    const one = readGuardRows(dir, { days: 1 });
    assert.equal(one.length, 1);
    assert.equal(one[0].id, 'new');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readGuardRows：截尾时第一行是完整记录就保留，只有残行才丢', () => {
  const dir = tmp();
  try {
    const rows = [];
    for (let i = 0; i < 200; i += 1) rows.push({ at: new Date(Date.now() - (200 - i) * 1000).toISOString(), id: 'r' + i });
    writeRows(dir, VOL, rows);
    const file = path.join(dir, VOL);
    const size = fs.statSync(file).size;
    // 手工把偏移量挪到某一行行首，模拟「截尾正好切在换行后」。
    const buf = fs.readFileSync(file);
    const target = buf.indexOf('\n', Math.floor(size / 2)) + 1;
    const tailLen = size - target;
    const out = readGuardRows(dir, { maxBytes: 1024, tailBytes: tailLen });
    assert.equal(out.truncated, true);
    // 切在行首 → 第一行是完整记录，必须保留；旧实现无条件丢第一行，会白丢一条。
    const expectedFirst = JSON.parse(buf.slice(target, buf.indexOf('\n', target)).toString('utf8'));
    assert.equal(out[0].id, expectedFirst.id, '切在行首时第一条完整记录不该被丢');
    assert.equal(out[out.length - 1].id, 'r199');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('读侧单卷上限必须与写侧轮转阈值对齐（差 4 倍的坑不许回来）', () => {
  // 写侧 logHit 在活跃卷超过 2 MiB 时 rename 成 .1（见 lib/repeat.js 的 logHit）。
  // 读侧上限若比它大，截尾分支在生产上永远走不到、README 也会写错——审计就是这么发现的。
  const ROTATE = 2 * 1024 * 1024;
  assert.equal(GUARD_VOLUME_MAX_BYTES, ROTATE, '读侧上限应与写侧轮转阈值相同');
  assert.ok(GUARD_VOLUME_TAIL_BYTES < GUARD_VOLUME_MAX_BYTES, '尾部读取量必须小于上限');
  assert.ok(GUARD_VOLUME_TAIL_BYTES > 0);
});

test('readGuardRows：缺 at 的记录不混进时间窗计数，只用 undatedCount 报条数', () => {
  // 2026-11-28 0.3.1（Codex 复核）：旧口径是「缺 at 的行保留在任何窗口里」，
  // 结果同一条记录同时计入今天、近三天、近七天——窗口越窄失真越大。
  // 新口径：不设时间窗时全量纳入；设了时间窗就剔除，并单独报 undatedCount。
  const dir = tmp();
  try {
    writeRows(dir, VOL, [
      { id: 'no-at', sessionId: 's1', kind: 'loop' },
      { id: 'bad-at', at: 'not-a-date', sessionId: 's1', kind: 'loop' },
      { at: ago(5 * DAY), id: 'very-old' },
      { at: ago(HOUR), id: 'recent' },
    ]);
    const rows = readGuardRows(dir, { days: 1 });
    assert.deepEqual(rows.map((r) => r.id), ['recent'], '时间窗内只剩真的在窗里的那条');
    assert.equal(rows.undatedCount, 2, '缺 at 与不可解析 at 都算时间未知，且不参与分类计数');
    // 不设时间窗（days 不传）时全量纳入，时间未知的行不能凭空消失。
    const all = readGuardRows(dir);
    assert.equal(all.length, 4, '不设时间窗：四条都纳入');
    assert.equal(all.undatedCount, 2, '全量口径也照实报时间未知条数');
    const undated = all.filter((r) => !Number.isFinite(Date.parse(r.at ?? ''))).map((r) => r.id);
    assert.deepEqual(undated.sort(), ['bad-at', 'no-at'], '时间未知的两条都在全量里，不会凭空消失');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repeatGuardStats：时间窗内剔掉无时间戳记录，并明确提示条数', () => {
  const dir = tmp();
  try {
    const T = Date.now();
    writeRows(dir, VOL, [
      { id: 'no-at', sessionId: 's1', kind: 'sent', count: 3 },
      { at: new Date(T - HOUR).toISOString(), id: 'fresh', sessionId: 's1', kind: 'sent', count: 3 },
    ]);
    const out = repeatGuardStats({ cacheDir: dir }, { days: 1 });
    assert.ok(out.includes('最近 1 天 1 条'), out);
    assert.ok(out.includes('另有 1 条无时间戳记录未计入时间窗'), out);
    // days 显式传 null = 全量台账：不该出现那句剔除提示，标题也不能出现 null。
    const all = repeatGuardStats({ cacheDir: dir }, { days: null });
    assert.ok(!all.includes('无时间戳记录未计入时间窗'), all);
    assert.ok(all.includes('全量台账 2 条'), all);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readGuardRows：目录不存在返回空数组、files 为空，不抛', () => {
  const dir = path.join(os.tmpdir(), 'knight-guard-rows-missing-' + Date.now());
  const rows = readGuardRows(dir, { days: 1 });
  assert.equal(rows.length, 0);
  assert.deepEqual(rows.files, []);
  assert.equal(rows.truncated, false);
  // 统计工具走「还没有拦截记录」分支，而不是崩掉。
  const out = repeatGuardStats({ cacheDir: dir }, { days: 1 });
  assert.ok(out.includes('还没有拦截记录'), out);
});

test('readGuardRows：logHit 的实际写入能被读回（活跃卷单卷路径不回归）', () => {
  const dir = tmp();
  try {
    // 直接按 logHit 的行格式写，确认读取端与写入端字段对得上。
    writeRows(dir, VOL, [
      { at: ago(2 * HOUR), sessionId: 's1', kind: 'sent', fused: false, used: 0, count: 3, evidence: '嗯。' },
    ]);
    const rows = readGuardRows(dir, { days: 1 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].evidence, '嗯。');
    const out = repeatGuardStats({ cacheDir: dir }, { days: 1, sessionId: 's1' });
    assert.ok(out.includes('普通拦截截断 1'), out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
