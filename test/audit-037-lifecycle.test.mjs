import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { apply } from '../lib/index.js';

test('卸载清理统计工具，重载只注册一份；日志随实时配置切换目录', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-audit-lifecycle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setInterval'] });
  let cacheDir = path.join(dir, 'first');
  const nextDir = path.join(dir, 'second');
  const registered = new Map();
  const disposers = [];
  const ctx = {
    on() {},
    effect(start) {
      const dispose = start();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    root: { get: () => ({ runtime: { requestDrive() {} } }) },
    tools: {
      register(tool) {
        assert.equal(registered.has(tool.name), false);
        registered.set(tool.name, tool);
        return () => { registered.delete(tool.name); };
      },
    },
  };
  const config = { cacheDir: { get: () => cacheDir }, sessionHealthEnabled: 0, scheduleRetryIntervalSec: 5 };
  apply(ctx, config);
  assert.deepEqual([...registered.keys()], ['knight_repeat_stats']);
  const oldLog = path.join(cacheDir, 'mmy-knight.log');
  assert.match(fs.readFileSync(oldLog, 'utf8'), /apply 进入/);
  cacheDir = nextDir;
  t.mock.timers.tick(5000);
  assert.match(fs.readFileSync(path.join(nextDir, 'mmy-knight.log'), 'utf8'), /requestDrive=function/);
  assert.doesNotMatch(fs.readFileSync(oldLog, 'utf8'), /requestDrive=function/);
  for (const dispose of disposers.splice(0)) dispose();
  assert.equal(registered.size, 0);
  apply(ctx, config);
  assert.equal(registered.size, 1);
  for (const dispose of disposers.splice(0)) dispose();
});

// 通过真实 slot 注册入口取组件；只用最小 hook 与计时器替身以验证交互和清理。
function clientFixture(config = {}) {
  const timers = new Map();
  const intervals = new Map();
  const slots = new Map();
  const state = [];
  const effects = [];
  let cursor = 0;
  let sequence = 0;
  const makeTimer = (container) => (run, ms) => {
    const id = ++sequence;
    container.set(id, { run, ms });
    return id;
  };
  const clearTimer = (container) => (id) => container.delete(id);
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], (next) => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
    },
    useEffect: (fn) => effects.push(fn),
    useRef: (current) => ({ current }),
    useCallback: (fn) => fn,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  };
  const window = { addEventListener() {}, removeEventListener() {} };
  window.__ModuleLoader__ = {
    load({ factory }) {
      factory(() => React).apply({
        get: config.get,
        slots: {
          inject: (_name, register) => register(),
          register: (meta, render) => { slots.set(meta.name, render); },
        },
      });
    },
  };
  vm.runInNewContext(fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window, setTimeout: makeTimer(timers), clearTimeout: clearTimer(timers),
    setInterval: makeTimer(intervals), clearInterval: clearTimer(intervals), console,
    fetch: async () => ({ json: async () => null }), AbortSignal,
  });
  return {
    slots, timers, intervals, state,
    render({ type, props }) { cursor = 0; effects.length = 0; return type(props); },
    mountEffects() { return effects.map((effect) => effect()); },
  };
}

function find(node, predicate) {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = find(child, predicate);
      if (match) return match;
    }
  } else if (typeof node === 'object') {
    if (predicate(node)) return node;
    return find(node.props?.children, predicate) || find(node.children, predicate);
  }
}

test('设置晚到时持续退避查找；开关以数字写入，非法数字保留并提示部分成功', async () => {
  let scope;
  const values = [];
  const f = clientFixture({ get: () => ({ get: () => scope }) });
  const component = f.slots.get('settings.section')({});
  f.render(component);
  const cleanup = f.mountEffects()[0];
  // 2026-12-06 T4 low：getScope 改成最多 12 次退避后停止，这里只跑 10 轮（仍在重试窗口内）。
  for (let i = 0; i < 10; i++) {
    const [id, timer] = f.timers.entries().next().value;
    assert.ok(timer.ms <= 5000);
    f.timers.delete(id);
    timer.run();
  }
  scope = {
    getSnapshot: () => ({ value: {}, user: {} }),
    set: async (...args) => { values.push(args); },
    unset: async () => {},
  };
  const [id, timer] = f.timers.entries().next().value;
  f.timers.delete(id);
  timer.run();
  cleanup();
  const style = f.render(component);
  const enabled = find(style, (node) => node.props?.['data-knight-switch'] === '0');
  const interval = find(style, (node) => node.props?.max === '35791');
  assert.ok(enabled);
  interval.props.onChange({ target: { value: '-1' } });
  enabled.props.onClick();
  const dirty = f.render(component);
  await find(dirty, (node) => node.props?.key === 'save').props.onClick();
  const result = f.render(component);
  assert.deepEqual(values, [['repeatGuardEnabled', 1]]);
  const error = find(result, (node) => node.props?.key === 'err');
  assert.match(error.children.join(''), /已保存 1 项，1 项保存失败/);
  assert.match(error.children.join(''), /请输入非负整数/);
  assert.equal(find(result, (node) => node.props?.max === '35791').props.value, '-1');
});

test('只在健康面板打开时轮询归档，展示独立正文和巡检覆盖诊断', () => {
  let reads = 0;
  const f = clientFixture({
    get: () => ({ list: { getSnapshot: () => { reads++; return {}; } } }),
  });
  const badge = f.slots.get('conversation.input.right')({});
  badge.props.sessionId = 'test-session';
  f.state[0] = {
    at: Date.now(),
    sessions: [{ id: 'test-session', turns: 0, level: 'na', body: { turns: 3, recentLevel: 'warn', recentPeak: 0.9 }, jsonlOversizeLines: 1 }],
    limitedSessions: 2,
    guardLedger: { state: 'partial' },
  };
  const closed = f.render(badge);
  assert.equal(find(closed, (node) => node.props?.key === 'panel'), undefined);
  assert.equal(reads, 0);
  assert.equal(f.intervals.size, 0);
  f.state[1] = true;
  const panel = find(f.render(badge), (node) => node.props?.key === 'panel');
  f.state.length = 0;
  const shown = f.render(panel);
  const cleanup = f.mountEffects();
  assert.equal(reads, 2);
  assert.equal([...f.intervals.values()][0].ms, 5000);
  assert.equal(find(shown, (node) => node.props?.key === 'body').children[0], '正文危险');
  assert.equal(find(shown, (node) => node.props?.key === 'oversize').children[0], '超长事件 1');
  assert.match(find(shown, (node) => node.props?.key === 'coverage').children[0], /未扫描 2 个.+台账读取不完整/);
  for (const dispose of cleanup) dispose?.();
  assert.equal(f.intervals.size, 0);
});
