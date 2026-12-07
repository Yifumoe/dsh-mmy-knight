/**
 * 0.3.8 回归：审查 H1/H2 —— 两个定时器间隔的上限。
 *
 * 病灶（2026-11-30 五路审查确认，队长复现）：
 *   sessionHealthMinutes=35792 → healthIntervalMs 回 2147520000 → setInterval
 *   打印 TimeoutOverflowWarning 并把延迟强制截成 1 毫秒（实测 effective delay = 1）。
 *   scheduleRetryIntervalSec 同源：只有 Math.max(5, ...) 没有上限。
 *   存量配置不经设置页与 schema 校验，所以两边都要有运行时兜底。
 *
 * 本文件只测边界口径，不跑真定时器（真定时器要等 24 天）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_INTERVAL_MS,
  MAX_HEALTH_MINUTES,
  MAX_SCHEDULE_SECONDS,
  MIN_HEALTH_INTERVAL_MS,
  MIN_SCHEDULE_INTERVAL_MS,
  clampIntervalMs,
} from '../lib/intervals.js';
import { healthIntervalMs, healthFallbackMs, healthStaleMs } from '../lib/health.js';
import { scheduleRetryIntervalMs } from '../lib/schedule-retry.js';
import { Config } from '../lib/config.js';

/** 解析配置；越界应抛错。volatile 字段是 ref，读值要先解引用。 */
function parseCfg(patch) {
  return Config(patch);
}

/** 取字段真值（volatile 字段在 schema 上是 { get } 包装）。 */
function valueOf(section, key) {
  const f = section[key];
  return f !== null && typeof f === 'object' && typeof f.get === 'function' ? f.get() : f;
}

test('① 位宽常量自洽：两个单位上限乘回去都不超过 2^31-1', () => {
  assert.equal(MAX_INTERVAL_MS, 2_147_483_647);
  assert.equal(MAX_HEALTH_MINUTES, 35791);
  assert.equal(MAX_SCHEDULE_SECONDS, 2147483);
  assert.ok(MAX_HEALTH_MINUTES * 60_000 <= MAX_INTERVAL_MS, '分钟上限换算成毫秒不能越界');
  assert.ok(MAX_SCHEDULE_SECONDS * 1_000 <= MAX_INTERVAL_MS, '秒上限换算成毫秒不能越界');
  assert.ok((MAX_HEALTH_MINUTES + 1) * 60_000 > MAX_INTERVAL_MS, '再多 1 分钟就必须越界');
  assert.ok((MAX_SCHEDULE_SECONDS + 1) * 1_000 > MAX_INTERVAL_MS, '再多 1 秒就必须越界');
});

test('② 设置层：两个字段的合法边界与被拒的越界值', () => {
  // 合法上边界
  assert.equal(valueOf(parseCfg({ sessionHealthMinutes: MAX_HEALTH_MINUTES }), 'sessionHealthMinutes'), MAX_HEALTH_MINUTES);
  assert.equal(valueOf(parseCfg({ scheduleRetryIntervalSec: MAX_SCHEDULE_SECONDS }), 'scheduleRetryIntervalSec'), MAX_SCHEDULE_SECONDS);

  // 刚超上限 → 拒
  assert.throws(() => parseCfg({ sessionHealthMinutes: MAX_HEALTH_MINUTES + 1 }), /<=\s*35791/);
  assert.throws(() => parseCfg({ scheduleRetryIntervalSec: MAX_SCHEDULE_SECONDS + 1 }), /<=\s*2147483/);

  // 下限**故意不加**到 schema 里：存量配置里可能存着 0 或 4，一旦 schema 要求 >= 5，
  // 插件在加载配置阶段就抛错、整个插件报废（比"间隔不对"严重得多）。下限交给运行时收敛。
  assert.equal(valueOf(parseCfg({ sessionHealthMinutes: 0 }), 'sessionHealthMinutes'), 0, '0 仍可被解析');
  assert.equal(valueOf(parseCfg({ scheduleRetryIntervalSec: 0 }), 'scheduleRetryIntervalSec'), 0, '0 仍可被解析');
  assert.equal(valueOf(parseCfg({ scheduleRetryIntervalSec: 4 }), 'scheduleRetryIntervalSec'), 4, '4 仍可被解析');
  assert.equal(healthIntervalMs({ sessionHealthMinutes: 0 }), 300_000, '运行时不跑成 1ms');
  assert.equal(scheduleRetryIntervalMs({ scheduleRetryIntervalSec: 0 }), MIN_SCHEDULE_INTERVAL_MS, '0 收敛到下限 5 秒，不再吞成默认 60 秒');
  assert.equal(scheduleRetryIntervalMs({ scheduleRetryIntervalSec: 4 }), MIN_SCHEDULE_INTERVAL_MS);

  // 非整数（旧字段是 natural，小数本来就拒）
  assert.throws(() => parseCfg({ sessionHealthMinutes: 1.5 }), /multiple of 1/);

  // 默认值不变
  assert.equal(valueOf(parseCfg({}), 'sessionHealthMinutes'), 5);
  assert.equal(valueOf(parseCfg({}), 'scheduleRetryIntervalSec'), 60);
});

test('③ 运行时兜底：存量越界配置不经 schema 也收敛到上限内', () => {
  // 直接绕过 Config 校验，模拟旧配置文件里存着的越界值
  assert.equal(healthIntervalMs({ sessionHealthMinutes: 35792 }), MAX_INTERVAL_MS, '越界的分钟数夹到位宽上限');
  assert.equal(healthIntervalMs({ sessionHealthMinutes: 1e9 }), MAX_INTERVAL_MS);
  assert.equal(scheduleRetryIntervalMs({ scheduleRetryIntervalSec: 3_000_000 }), MAX_INTERVAL_MS, '越界的秒数夹到位宽上限');
  assert.equal(scheduleRetryIntervalMs({ scheduleRetryIntervalSec: 1e12 }), MAX_INTERVAL_MS);
});

test('④ 运行时兜底：默认值与合法值不被改动，下限仍然生效', () => {
  assert.equal(healthIntervalMs({}), MIN_HEALTH_INTERVAL_MS * 5, '缺省仍是 5 分钟');
  assert.equal(healthIntervalMs({ sessionHealthMinutes: 5 }), 300_000);
  assert.equal(healthIntervalMs({ sessionHealthMinutes: MAX_HEALTH_MINUTES }), MAX_HEALTH_MINUTES * 60_000);
  assert.equal(healthIntervalMs({ sessionHealthMinutes: 0.1 }), MIN_HEALTH_INTERVAL_MS, '下限 60 秒');
  assert.equal(healthIntervalMs({ sessionHealthMinutes: 0 }), 300_000, '0 走 || 5 的旧语义');

  assert.equal(scheduleRetryIntervalMs({}), 60_000, '缺省仍是 60 秒');
  assert.equal(scheduleRetryIntervalMs({ scheduleRetryIntervalSec: 5 }), MIN_SCHEDULE_INTERVAL_MS);
  assert.equal(scheduleRetryIntervalMs({ scheduleRetryIntervalSec: 1 }), MIN_SCHEDULE_INTERVAL_MS, '下限 5 秒');
  assert.equal(scheduleRetryIntervalMs({ scheduleRetryIntervalSec: MAX_SCHEDULE_SECONDS }), MAX_SCHEDULE_SECONDS * 1_000);
});

test('⑤ 所有输出都是有限整数且在 [下限, 2^31-1] 内（含脏配置）', () => {
  const dirty = [undefined, null, NaN, -1, 0, 1, 5, 60, 35791, 35792, 1e9, Infinity, -Infinity, 'abc', '120', {}];
  for (const v of dirty) {
    const h = healthIntervalMs({ sessionHealthMinutes: v });
    const s = scheduleRetryIntervalMs({ scheduleRetryIntervalSec: v });
    for (const [name, got, min] of [['health', h, MIN_HEALTH_INTERVAL_MS], ['schedule', s, MIN_SCHEDULE_INTERVAL_MS]]) {
      assert.ok(Number.isFinite(got), `${name} 对 ${String(v)} 必须回有限数，实际 ${got}`);
      assert.equal(got, Math.trunc(got), `${name} 对 ${String(v)} 必须是整数毫秒，实际 ${got}`);
      assert.ok(got >= min, `${name} 对 ${String(v)} 不得低于下限 ${min}，实际 ${got}`);
      assert.ok(got <= MAX_INTERVAL_MS, `${name} 对 ${String(v)} 不得超过 2^31-1，实际 ${got}`);
    }
  }
});

test('⑥ 派生阈值跟着收敛：stale 与 fallback 不会反超位宽', () => {
  assert.equal(healthStaleMs({ sessionHealthMinutes: 35792 }), MAX_INTERVAL_MS, '周期顶到上限时阈值也顶到上限');
  assert.ok(healthStaleMs({}) > healthIntervalMs({}), '默认口径不变：阈值仍大于周期');
  assert.equal(healthFallbackMs({ sessionHealthFallbackMinutes: 1e9 }), MAX_INTERVAL_MS);
  assert.equal(healthFallbackMs({}), 10 * 60_000, '默认仍是 10 分钟');
});

test('⑦ clampIntervalMs 的三类输入语义', () => {
  assert.equal(clampIntervalMs(120_000, 60_000), 120_000, '区间内原样返回');
  assert.equal(clampIntervalMs(1, 60_000), 60_000, '过小夹到下限');
  assert.equal(clampIntervalMs(MAX_INTERVAL_MS * 2, 60_000), MAX_INTERVAL_MS, '过大夹到上限');
  assert.equal(clampIntervalMs(NaN, 60_000, 300_000), 300_000, 'NaN 退默认');
  assert.equal(clampIntervalMs(Infinity, 60_000), MAX_INTERVAL_MS, '正无穷顶上限');
  assert.equal(clampIntervalMs(-Infinity, 60_000, 300_000), 300_000, '负无穷退默认');
  assert.equal(clampIntervalMs(-5, 60_000), 60_000, '负数夹到下限');
});
