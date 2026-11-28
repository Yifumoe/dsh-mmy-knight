/**
 * 0.3.5.3 回归 · 卸载时序两例（team knight-0353 / t2）。
 *
 * 覆盖 Codex 第一条「卸载闸」的两个时序窗口：
 *   A. 首轮 tick 卡在 sessions 标题查询（listSessions 挂起）时卸载，再放行。
 *      期望：不建工作线程、不写快照。
 *      以前卸载闸只挂在 webServer 那条路上（httpCtx.effect 里调 engine.dispose），
 *      宿主没有 webServer 能力时永远不调 —— 线程与状态文件在卸载后照样活着（lib/health.js:1560）。
 *   B. 工作线程已经返回成功结果、尚未提交（写快照 / lastResult 赋值）时卸载。
 *      期望：不写快照、lastResult 不变、scanId 不前进。
 *      以前 dispose 只置标记，挡不住已经在飞的这一轮（lib/health.js:1107 / :1173 / :1231）。
 *
 * 为什么 B 用注入：真扫全盘 25 秒；而「结果已在手、尚未提交」这个窗口在真线程路径上
 * 没有可控插入点（主线程 await 回来后是同步拼装 + 写盘）。impl.scanAsync 是 lib 自己留的
 * 测试注入点（见 lib/health.js:948-951 的注释），不是绕过实现。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSessionHealth, registerSessionHealth } from '../lib/health.js';

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('webServer 重绑只注销旧路由，插件清理才关闭引擎', async (t) => {
  const cache = tmp('knight-route-rebind-');
  let pluginCleanup;
  let bindRoute;
  let registered = 0;
  let unregistered = 0;
  const ctx = {
    effect(setup) { pluginCleanup = setup(); },
    inject(_services, setup) {
      setup({
        effect(effectSetup) { bindRoute = effectSetup; },
        webServer: {
          register() {
            registered += 1;
            return () => { unregistered += 1; };
          },
        },
      });
    },
  };

  const engine = registerSessionHealth(ctx, { sessionHealthEnabled: 0 }, cache, cache);
  t.after(() => {
    pluginCleanup();
    fs.rmSync(cache, { recursive: true, force: true });
  });
  const unbindFirst = bindRoute();
  unbindFirst();
  const unbindSecond = bindRoute();
  t.after(unbindSecond);
  assert.equal(registered, 2);
  assert.equal(unregistered, 1);
  assert.equal(engine.refreshStats().disposed, false);
  pluginCleanup();
  assert.equal((await engine.refresh('tick')).via, 'cancelled');
});

/** 造一份最小可写快照（引擎只 JSON.stringify，不校验字段）。 */
function snapshot(at) {
  return {
    ok: true,
    at,
    tookMs: 1,
    scanned: 0,
    changed: 0,
    failed: [],
    diagnostics: [],
    frames: [],
    summary: { total: 0, warn: 0, watch: 0, ok: 0 },
    sessions: [],
  };
}

test('卸载时序 A：首轮 tick 卡在标题查询时卸载 → 不建 Worker、不写快照', async () => {
  const home = tmp('knight-0353-unload-a-home-');
  const cache = tmp('knight-0353-unload-a-cache-');
  let releaseTitles = null;
  const titlesGate = new Promise((res) => {
    releaseTitles = res;
  });
  const cleanups = [];
  let titleCalls = 0;
  const ctx = {
    get(name) {
      if (name === 'sessionQuery') {
        return {
          listSessions: async () => {
            titleCalls += 1;
            await titlesGate;
            return [];
          },
        };
      }
      if (name === 'sessionProjectionCache') return { cachedSnapshot: () => null };
      return undefined;
    },
    // 宿主没有 webServer 能力：inject 存在但不回调。
    // 这样唯一会调 engine.dispose() 的就是 effect 清理函数那条收口 —— 正是 0.3.5.3 补的。
    inject() {},
    effect(fn) {
      cleanups.push(fn);
    },
  };

  const engine = registerSessionHealth(ctx, { sessionHealthEnabled: 1, sessionHealthMinutes: 5 }, home, cache);
  try {
    for (let i = 0; i < 100 && titleCalls === 0; i += 1) await sleep(2);
    assert.equal(titleCalls, 1, '首轮 tick 必须走到 sessions 标题查询');
    assert.equal(engine.refreshStats().worker.spawns, 0, '卡在标题查询时还没建工作线程');

    // 此刻卸载：只走 ctx.effect 的清理函数，不走 webServer 那条。
    assert.equal(cleanups.length, 1, '定时器与引擎清理必须挂在 ctx.effect 上');
    const dispose = cleanups[0]();
    assert.equal(typeof dispose, 'function', 'effect 回调要返回清理函数');
    dispose();
    assert.equal(engine.refreshStats().disposed, true, '清理函数必须真的把引擎置成已卸载');

    // 再放行被挂起的标题查询。
    releaseTitles([]);
    await sleep(50);

    assert.equal(engine.build(), null, '卸载后不得提交任何快照');
    assert.equal(fs.existsSync(engine.statePath), false, '卸载后不得写状态文件');
    assert.equal(engine.refreshStats().worker.spawns, 0, '放行后也不许再创建工作线程');
    assert.equal(engine.refreshStats().count, 0, '一次扫描都不该起（refresh 入口就该短路）');
  } finally {
    try {
      engine.dispose();
    } catch {
      /* 收尾 */
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cache, { recursive: true, force: true });
  }
});

test('卸载时序 B：结果已在手、尚未提交时卸载 → 不写快照、lastResult 不变', async () => {
  const home = tmp('knight-0353-unload-b-home-');
  const cache = tmp('knight-0353-unload-b-cache-');
  const second = snapshot(2222);
  let release = null;
  const gate = new Promise((res) => {
    release = res;
  });
  let calls = 0;
  const engine = createSessionHealth({
    wsDir: home,
    home,
    cacheDir: cache,
    log: () => {},
    loadTitles: async () => new Map(),
    impl: {
      // 第二轮起才走注入：模拟「工作线程已返回成功结果」，但先把结果压在手里，
      // 让测试有机会在这段窗口里卸载（真线程路径上这一段就是 await 回来的那一刻）。
      scanAsync: async () => {
        calls += 1;
        await gate;
        return second;
      },
    },
  });
  try {
    // 第一轮走真同步 scan()：只有它会把 lastResult 与磁盘快照落地
    // （注入的 impl.scanAsync 取代的是闭包里的 scanAsync，不负责提交）。
    const first = engine.scan();
    assert.equal(engine.build(), first, '第一轮快照应落地');
    const statePath = engine.statePath;
    assert.equal(fs.existsSync(statePath), true, '第一轮应写状态文件');
    const scanId1 = engine.lastScan().scanId;

    const p = engine.refresh('tick');
    for (let i = 0; i < 200 && calls < 1; i += 1) await sleep(2);
    assert.equal(calls, 1, '注入的第二轮扫描已经起来（第一轮走真 scan，不经 scanAsync）');
    engine.dispose();
    release();
    const r2 = await p;

    assert.equal(r2.via, 'cancelled', '卸载后这一轮必须报 cancelled');
    assert.equal(r2.result, null);
    assert.equal(engine.build(), first, 'lastResult 必须还是第一轮那份');
    assert.equal(engine.build().at, first.at);
    assert.equal(engine.lastScan().scanId, scanId1, 'lastScan 不得前进');
    const disk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(disk.at, first.at, '磁盘快照不能被第二轮覆盖');
    assert.notEqual(second.at, first.at);
  } finally {
    try {
      engine.dispose();
    } catch {
      /* 收尾 */
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cache, { recursive: true, force: true });
  }
});
