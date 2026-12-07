// T10 客户端冒烟：Node 下 import client.js 不抛、设置字段与 config.js 对齐（含 min/max）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CLIENT = fileURLToPath(new URL('../lib/client.js', import.meta.url));
const CONFIG = fileURLToPath(new URL('../lib/config.js', import.meta.url));
const src = readFileSync(CLIENT, 'utf8');

const fieldsStart = src.indexOf('const FIELDS = [');
const fieldsEnd = src.indexOf('];', fieldsStart);
const fieldsSrc = src.slice(fieldsStart, fieldsEnd);
const fieldLine = (key) => fieldsSrc.split('\n').find((line) => line.includes(`key: '${key}'`));
const fieldKeys = [...fieldsSrc.matchAll(/key: '([A-Za-z][A-Za-z0-9]*)'/g)].map((m) => m[1]);

test('Node 下 import client.js 不抛，apply/inject 契约完整', async () => {
  let captured = null;
  globalThis.window = { __ModuleLoader__: { load: (def) => { captured = def; } } };
  try {
    await import('../lib/client.js');
  } finally {
    delete globalThis.window;
  }
  assert.ok(captured && typeof captured.factory === 'function', '应当向 __ModuleLoader__ 注册 factory');
  // 最小 React 替身：只定义组件、不渲染，不应抛。
  const fakeReact = { createElement: () => null };
  const mod = captured.factory((name) => (name === 'react' ? fakeReact : undefined));
  assert.deepEqual(mod.inject, ['slots']);
  assert.equal(typeof mod.apply, 'function');
});

test('FIELDS 覆盖 config.js 全部字段', () => {
  const configSrc = readFileSync(CONFIG, 'utf8');
  const configKeys = [...configSrc.matchAll(/^ {2}([A-Za-z][A-Za-z0-9]*):\s*(?:Schema|switchLike)/gm)].map((m) => m[1]);
  assert.equal(fieldKeys.length, 41, 'FIELDS 应有 41 项（R3-13 补 sessionHealthLimit）');
  assert.deepEqual([...fieldKeys].sort(), [...configKeys].sort(), 'FIELDS 与 config.js 字段必须一一对应');
});

test('数字项带 min/max/step，文案与实现口径一致', () => {
  for (const key of ['sessionHealthFallbackMinutes', 'sessionHealthMinutes', 'sessionHealthLimit', 'scheduleRetryIntervalSec', 'repeatGuardSentMin', 'progressNudgeSteps']) {
    assert.ok(fieldLine(key), 'FIELDS 缺少字段 ' + key);
  }
  assert.match(fieldLine('sessionHealthFallbackMinutes'), /min: 0/);
  assert.match(fieldLine('sessionHealthFallbackMinutes'), /max: 1440/);
  assert.match(fieldLine('sessionHealthFallbackMinutes'), /step: 1/);
  assert.match(fieldLine('sessionHealthMinutes'), /min: 1/);
  assert.match(fieldLine('sessionHealthMinutes'), /max: 35791/);
  // T4-02，2026-12-06：设置页下限改 0（0 也按 5 秒跑），与 README 一致。
  assert.match(fieldLine('scheduleRetryIntervalSec'), /min: 0/);
  // R3-13，2026-12-06：幽灵字段补进 FIELDS，至少 1 个会话。
  assert.match(fieldLine('sessionHealthLimit'), /min: 1/);
  assert.match(fieldLine('sessionHealthLimit'), /def: 60/);
  assert.match(fieldLine('scheduleRetryIntervalSec'), /max: 2147483/);
  // T4-F3：repeat.js SENT_WINDOW = 40
  assert.match(fieldLine('repeatGuardSentMin'), /最近 40 句/);
  assert.doesNotMatch(fieldLine('repeatGuardSentMin'), /最近 20 句/);
  // T4-F6 / T4-F7：分区名与分组名
  assert.match(src, /设置 → 插件 → 小伊的守护骑士/);
  assert.match(src, /group: '调度器重试'/);
  assert.doesNotMatch(src, /group: '调度重试'/);
  // T3-04：过程纪律不写死语音播报
  assert.doesNotMatch(fieldLine('progressNudgeSteps'), /mmy_say/);
});

test('T4 low：主题走变量、getScope 有限次、健康轮询指数退避', () => {
  // ① 深色主题：关键容器不再硬编码浅色底/深色字，统一走 [data-knight-root] 变量。
  assert.doesNotMatch(src, /background: '#F7FBFD'/);
  assert.doesNotMatch(src, /color: '#1B3A47'/);
  assert.match(src, /--knight-text:#1B3A47/);
  assert.match(src, /\[data-ds-dark-theme\] \[data-knight-root\]\{--knight-line-rgb/);
  assert.match(src, /warn: \{ text: '危险', color: 'rgba\(var\(--knight-danger-rgb\)/);
  assert.match(src, /'data-knight-root': '1'/);
  // ② getScope：有限次（12 次）+ 退避后停止，不再永久 5 秒轮询。
  assert.match(src, /const MAX_TRIES = 12;/);
  assert.match(src, /if \(tries >= MAX_TRIES\)/);
  // ③ 健康轮询：失败指数退避 5s→…→60s 封顶，成功复位。
  assert.match(src, /failures \+= 1;/);
  assert.match(src, /Math\.min\(5000 \* 2 \*\* \(failures - 1\), 60000\)/);
  assert.match(src, /failures = 0;/);
});
