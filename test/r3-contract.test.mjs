// r3-contract：第三轮审查 r4 修复的契约测试（R3-13 / T4-02..08，2026-12-06）。
// 覆盖：41↔41 字段/默认值一致、min/max 与 README / 设置页口径一致、无 ctx.effect 时 exit 监听幂等。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Config } from '../lib/config.js';
import {
  scheduleRetryIntervalMs,
  registerScheduleRetry,
  resetExitFallbackForTest,
} from '../lib/schedule-retry.js';
import { clampIntervalMs } from '../lib/intervals.js';

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const README = read('../README.md');
const CLIENT_SRC = read('../lib/client.js');
const HEALTH_SRC = read('../lib/health.js');
const pkg = JSON.parse(read('../package.json'));

/** config.js 的字段名（与 client-smoke 同口径）。 */
const configKeys = [...read('../lib/config.js').matchAll(/^ {2}([A-Za-z][A-Za-z0-9]*):\s*(?:Schema|switchLike)/gm)].map((m) => m[1]);

/** client.js FIELDS 的解析结果：key / def 文本 / min / max。 */
const fieldsStart = CLIENT_SRC.indexOf('const FIELDS = [');
const fieldsEnd = CLIENT_SRC.indexOf('\n    ];', fieldsStart);
const fieldsSrc = CLIENT_SRC.slice(fieldsStart, fieldsEnd);
const FIELDS = [...fieldsSrc.matchAll(/\{ group: '([^']+)', key: '([^']+)', label: '([^']+)', type: '([^']+)', def: ([^,}]+)([^}]*)\}/g)].map((m) => {
  const tail = m[6];
  const min = tail.match(/min: (-?\d+)/);
  const max = tail.match(/max: (-?\d+)/);
  return { group: m[1], key: m[2], type: m[4], defText: m[5].trim(), min: min ? Number(min[1]) : undefined, max: max ? Number(max[1]) : undefined };
});
const fieldByKey = new Map(FIELDS.map((f) => [f.key, f]));
const defValue = (text) => (text === "''" ? '' : Number(text));

test('R3-13：config 41 字段 ↔ FIELDS 41 项，键与默认值零差异', () => {
  assert.equal(configKeys.length, 41, 'config.js 应有 41 个配置字段（原 40 + sessionHealthLimit）');
  assert.equal(FIELDS.length, 41, 'FIELDS 应有 41 项（原 40 + sessionHealthLimit）');
  assert.deepEqual([...configKeys].sort(), [...FIELDS.map((f) => f.key)].sort(), '字段名必须一一对应');

  // volatile 字段在 Config() 里是 { get() } 引用（宿主装配时由 liveConfig Proxy 解引用），
  // 测试里统一用 get() 读实际值。
  const val = (o, key) => (o[key] && typeof o[key].get === 'function' ? o[key].get() : o[key]);
  const cfg = Config({});
  const defMismatch = FIELDS.filter((f) => val(cfg, f.key) !== defValue(f.defText)).map((f) => ({
    key: f.key,
    config: val(cfg, f.key),
    fields: defValue(f.defText),
  }));
  assert.deepEqual(defMismatch, [], 'config 默认值必须与 FIELDS.def 一致');
  assert.equal(val(cfg, 'sessionHealthLimit'), 60);
});

test('R3-13：sessionHealthLimit 在 schema / 设置页 / README 三处都有，且 health.js 真的读它', () => {
  assert.ok(configKeys.includes('sessionHealthLimit'));
  const f = fieldByKey.get('sessionHealthLimit');
  assert.ok(f, 'FIELDS 缺少 sessionHealthLimit');
  assert.equal(f.group, '会话健康');
  assert.equal(f.min, 1, '至少 1 个会话');
  assert.equal(defValue(f.defText), 60);
  assert.match(README, /\| `sessionHealthLimit` \| 60 \|/, 'README 配置表缺 sessionHealthLimit 行');
  assert.match(HEALTH_SRC, /cfg\?\.sessionHealthLimit/, 'health.js 必须读取 sessionHealthLimit');
  // README 第 13 行与版本历史不再互相矛盾：两处都点了字段名。
  assert.match(README, /每轮最多 60 个（`sessionHealthLimit` 可调）/);
  assert.match(README, /limit` 走配置（`sessionHealthLimit`，默认 60）/);
});

test('T4-02：scheduleRetryIntervalSec 设置下限 0，运行时 0/1~4 秒按 5 秒跑', () => {
  const f = fieldByKey.get('scheduleRetryIntervalSec');
  assert.equal(f.min, 0, '设置页下限应为 0');
  assert.equal(f.max, 2_147_483);
  const parsedZero = Config({ scheduleRetryIntervalSec: 0 }).scheduleRetryIntervalSec;
  assert.equal(typeof parsedZero.get === 'function' ? parsedZero.get() : parsedZero, 0, 'schema 应接受 0');
  assert.equal(scheduleRetryIntervalMs({ scheduleRetryIntervalSec: 0 }), 5_000);
  assert.equal(scheduleRetryIntervalMs({ scheduleRetryIntervalSec: 4 }), 5_000);
  assert.equal(scheduleRetryIntervalMs({ scheduleRetryIntervalSec: 5 }), 5_000);
  assert.match(README, /设置范围 0~2,147,483 秒，运行时最短 5 秒/);
});

test('T4-05：sessionHealthFallbackMinutes schema 补 max(1440)，与 FIELDS / README 一致', () => {
  const f = fieldByKey.get('sessionHealthFallbackMinutes');
  assert.equal(f.min, 0);
  assert.equal(f.max, 1440);
  const parsedMax = Config({ sessionHealthFallbackMinutes: 1440 }).sessionHealthFallbackMinutes;
  assert.equal(typeof parsedMax.get === 'function' ? parsedMax.get() : parsedMax, 1440);
  assert.throws(() => Config({ sessionHealthFallbackMinutes: 1441 }), /1441|1440|max/i);
  assert.match(README, /兜底阈值（分钟，下限 60 秒、上限 1440 分钟）/);
});

test('T4-03 / T4-04：头注释如实描述 configForms、不再承诺回读校验，拒因文案不再只怪 volatile', () => {
  assert.match(CLIENT_SRC, /ctx\.get\('configForms'\)/);
  assert.doesNotMatch(CLIENT_SRC, /走 dsh 0\.2 的 settingsScope 服务/);
  assert.doesNotMatch(CLIENT_SRC, /回读校验/);
  assert.match(CLIENT_SRC, /并发修改 \/ 值不合法 \/ 字段只读/);
  assert.doesNotMatch(CLIENT_SRC, /字段不是 volatile，或值不合法/);
});

test('T4-06：clampIntervalMs 第三参是 fallback 语义，health.js 调用点不再传死参', () => {
  assert.equal(clampIntervalMs(NaN, 60_000, 300_000), 300_000, 'NaN 才命中第三参');
  assert.equal(clampIntervalMs(-Infinity, 60_000, 300_000), 300_000, '负无穷才命中第三参');
  assert.equal(clampIntervalMs(120_000, 60_000, 300_000), 120_000, '有限值不受第三参影响');
  const deadArgLines = HEALTH_SRC.split('\n').filter(
    (line) => line.includes('clampIntervalMs(') && /(300_000|360_000|600_000)/.test(line),
  );
  assert.deepEqual(deadArgLines, [], 'health.js 调用点不应再把上限意图塞进 fallback 参');
});

test('T4-07：无 ctx.effect 时 process exit 监听只注册一次（幂等）', () => {
  resetExitFallbackForTest();
  const before = process.listenerCount('exit');
  const ctx = { root: { get: () => undefined } };
  const timers = [];
  try {
    for (let i = 0; i < 3; i += 1) {
      timers.push(registerScheduleRetry(ctx, { scheduleRetryEnabled: 1, scheduleRetryIntervalSec: 60 }));
    }
    timers.push(registerScheduleRetry(ctx, { scheduleRetryEnabled: 1, scheduleRetryIntervalSec: 1 }));
    assert.equal(process.listenerCount('exit'), before + 1, '3 次 apply 后只应多一个 exit listener');
  } finally {
    for (const t of timers) if (t) clearInterval(t);
    resetExitFallbackForTest();
  }
  assert.equal(process.listenerCount('exit'), before, '清理后 listener 数应回到起点');
});

test('T4-08：README tarball 示例跟随 package.json 当前版本', () => {
  assert.ok(README.includes(`dsh-mmy-knight-${pkg.version}.tgz`), '安装示例文件名应等于当前版本');
  assert.doesNotMatch(README, /0\.3\.9\.tgz/);
});
