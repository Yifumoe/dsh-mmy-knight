import test from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply, Config, liveConfig, name } from '../lib/index.js';

// 2026-11-28 0.4.0（五路审计 D-4）：这三处装配测试以前不传 cacheDir，
// index.js:24 的 cacheDirOf 于是回落到真实缓存目录，每跑一次 test 就往
// C:/Users/yifu/.dsh/cache/mmy-knight.log 追加 9 行（审计实测 2162 行 / 184070 B）。
// 现在统一指到临时目录，跑测试不再污染运行日志。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-apply-'));

test('插件导出 name 与 Config', () => {
  assert.equal(name, 'dsh-mmy-knight');
  assert.equal(typeof Config, 'function');
});

test('apply 会挂上三个钩子并启动重试心跳', () => {
  const hooked = [];
  const ctx = {
    on: (evt) => hooked.push(evt),
    effect: (fn) => fn(),
    root: { get: () => undefined },
    tools: { register: () => {} },
  };
  // sessionHealthEnabled: 0 —— 装配走的是真引擎，开着就会真去扫全盘（25 秒），测试只验钩子。
  apply(ctx, { scheduleRetryIntervalSec: 5, sessionHealthEnabled: 0, cacheDir: TMP });
  assert.ok(hooked.includes('llm/stream'), '应挂 llm/stream');
  assert.ok(hooked.includes('agent/turn-stopping'), '应挂 agent/turn-stopping');
  assert.ok(hooked.includes('agent/pre-step'), '应挂 agent/pre-step');
});

test('scheduleRetryEnabled=0 时不装重试心跳', () => {
  const effects = [];
  const ctx = {
    on: () => {},
    effect: (fn, desc) => { effects.push(String(desc ?? '')); return fn(); },
    root: { get: () => undefined },
    tools: { register: () => {} },
  };
  apply(ctx, { scheduleRetryEnabled: 0, sessionHealthEnabled: 0, cacheDir: TMP });
  assert.equal(effects.filter((d) => d.includes('retry timer')).length, 0);
});

test('默认装重试心跳', () => {
  const effects = [];
  const ctx = {
    on: () => {},
    effect: (fn, desc) => { effects.push(String(desc ?? '')); return fn(); },
    root: { get: () => undefined },
    tools: { register: () => {} },
  };
  apply(ctx, { scheduleRetryIntervalSec: 5, sessionHealthEnabled: 0, cacheDir: TMP });
  assert.equal(effects.filter((d) => d.includes('retry timer')).length, 1);
});

test('liveConfig：改原配置字段后读到新值（设置页立即生效）', () => {
  const raw = { repeatGuardEchoMin: 2 };
  const cfg = liveConfig(raw);
  assert.equal(cfg.repeatGuardEchoMin, 2);
  raw.repeatGuardEchoMin = 5;
  assert.equal(cfg.repeatGuardEchoMin, 5);
});
