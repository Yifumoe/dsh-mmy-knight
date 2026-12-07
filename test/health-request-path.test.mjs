import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createHealthRequestHandler,
  healthFallbackMs,
  healthIntervalMs,
  healthStaleMs,
  HEALTH_FALLBACK_MS,
  HEALTH_STALE_MS,
  readGuardHits,
} from '../lib/health.js';
import { GUARD_LOG_NAME, readGuardRows } from '../lib/repeat.js';

/**
 * 会话健康 HTTP 请求路径的测试（2026-11-28，0.3.0 第四条修复）。
 *
 * 病灶（旧代码 health.js 里）：
 *   let result = engine.build();
 *   if (enabled() && (!result || Date.now() - Number(result.at || 0) > 60_000)) result = engine.scan();
 * 前端每 60000ms 轮询一次 → 每次都判过期 → 每次都在请求线程里同步扫盘。
 * 实测（.cache/probe-knight-scan.mjs，51 会话）：首次 scan 6331ms、二次 37ms，build() 0ms。
 *
 * 新约定：请求路径只读快照；过期就排一次后台刷新（并发合并），立即返回；
 * 只有「有快照但老于 10 分钟且当前没在扫」才同步补扫一次（可配置开关关掉）。
 *
 * 这里用「可手动 flush 的 defer 队列」当注入点：defer 回调还没跑就说明后台扫描没开始，
 * 于是「handler 已经 resolve 但 scan 计数仍是 0」就是「请求路径没同步扫盘」的直接证据。
 */

/** 假 engine：build() 返回可控快照，scan() 只计数并更新快照（不碰磁盘）。 */
function fakeEngine(initial, { scanMs = 0, scanResult } = {}) {
  const state = { result: initial, scans: 0, buildCalls: 0 };
  return {
    state,
    build() {
      state.buildCalls += 1;
      return state.result;
    },
    scan() {
      state.scans += 1;
      // M-03：可注入「这一轮没扫出快照」的返回值（如卸载后的 {cancelled:true}）。
      if (scanResult !== undefined) return scanResult;
      // scanMs 只是让人看得懂「这一步本来是同步阻塞的」，测试里不真睡
      void scanMs;
      state.result = {
        at: Date.now(),
        summary: { total: 1, warn: 0, watch: 0, ok: 1, recentWarn: 0, recentWatch: 0, recentOk: 1 },
        sessions: [
          {
            id: 'session-a',
            title: '测试会话',
            turns: 12,
            level: 'ok',
            recentLevel: 'ok',
            mtime: Date.now(),
            toolHits: 2,
            guardTruncated: 1,
            guardFusedTruncated: 0,
            guardPassed: 3,
            guardUnknown: 0,
          },
        ],
        scanned: 1,
        changed: 1,
        tookMs: 1,
      };
      return state.result;
    },
  };
}

/** 可控 defer：回调先排队，测试显式 flush 才执行（模拟 setImmediate/setTimeout）。 */
function deferredQueue() {
  const q = [];
  return {
    q,
    defer(fn) {
      q.push(fn);
    },
    flush() {
      const jobs = q.splice(0, q.length);
      for (const fn of jobs) fn();
      return jobs.length;
    },
  };
}

/** 假 http：把 writeHead/end 收进 res 对象，拿到状态码与已解析的 body。 */
function fakeRes() {
  const res = {
    code: 0,
    headers: null,
    body: null,
    raw: '',
    ended: false,
    writeHead(code, headers) {
      res.code = code;
      res.headers = headers;
      return res;
    },
    end(chunk) {
      res.raw = chunk === undefined ? '' : String(chunk);
      res.ended = true;
      try {
        res.body = JSON.parse(res.raw);
      } catch {
        res.body = null;
      }
      return res;
    },
  };
  return res;
}

function snapshot(ageMs, extra = {}) {
  return {
    ok: true,
    at: Date.now() - ageMs,
    summary: { total: 1, warn: 0, watch: 0, ok: 1, recentWarn: 0, recentWatch: 0, recentOk: 1 },
    sessions: [
      {
        id: 'session-a',
        title: '测试会话',
        turns: 12,
        level: 'ok',
        recentLevel: 'ok',
        mtime: Date.now(),
        toolHits: 2,
        guardTruncated: 1,
        guardFusedTruncated: 0,
        guardPassed: 3,
        guardUnknown: 0,
      },
    ],
    scanned: 1,
    changed: 0,
    tookMs: 0,
    ...extra,
  };
}

async function get(handler, url = '/api/mmy-knight/session-health') {
  const res = fakeRes();
  await handler({ method: 'GET', url }, res);
  return res;
}

test('请求路径不再同步扫盘：快照新鲜时反复 GET 一次 scan 都不触发', async () => {
  const engine = fakeEngine(snapshot(0));
  const dq = deferredQueue();
  const handler = createHealthRequestHandler({ engine, defer: dq.defer });

  for (let i = 0; i < 10; i++) {
    const res = await get(handler);
    assert.equal(res.code, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.pending, false);
    assert.equal(res.body.stale, false);
    assert.equal(res.body.sessions.length, 1);
  }
  assert.equal(engine.state.scans, 0, '快照新鲜时请求路径不许调 scan');
  assert.equal(dq.q.length, 0, '也不该排后台刷新');
  assert.equal(handler.stats.requests, 10);
  assert.equal(handler.stats.background, 0);
  assert.equal(handler.stats.sync, 0);
});

test('快照过期：立即返回旧快照 + 排一次后台刷新，返回不等扫描', async () => {
  const engine = fakeEngine(snapshot(HEALTH_STALE_MS + 5000));
  const dq = deferredQueue();
  const handler = createHealthRequestHandler({ engine, defer: dq.defer });

  const res = await get(handler);
  assert.equal(res.code, 200);
  // 关键断言：handler 已经返回，scan 还没被调用 —— 说明扫描被推到响应之后
  assert.equal(engine.state.scans, 0, '过期时应排后台刷新，而不是在请求里同步扫');
  assert.equal(dq.q.length, 1, '应排一次后台刷新');
  assert.equal(res.body.stale, true, '过期要标出来，前端才能提示"可能不是最新"');
  assert.equal(res.body.pending, false, '有旧快照就不算"首次加载中"');
  assert.equal(res.body.sessions.length, 1, '过期也要先把旧快照给出去，不能返回空');
  // scanning 表示"后台刷新已排队/在跑"（这一刻 scan 本身还没执行，engine.state.scans 仍是 0）
  assert.equal(res.body.scanning, true, '后台刷新已排队');

  dq.flush();
  await handler.whenIdle();
  assert.equal(engine.state.scans, 1, '后台刷新最终执行了一次');
  assert.equal(handler.stats.background, 1);
  assert.equal(handler.stats.sync, 0, '过期但未超兜底阈值：不许走同步分支');
});

test('并发请求合并：同时打进来只起一次扫描，其余复用同一个 inflight', async () => {
  const engine = fakeEngine(snapshot(HEALTH_STALE_MS + 5000));
  const dq = deferredQueue();
  const handler = createHealthRequestHandler({ engine, defer: dq.defer });

  const results = await Promise.all([get(handler), get(handler), get(handler), get(handler), get(handler)]);
  for (const r of results) {
    assert.equal(r.code, 200);
    assert.equal(r.body.sessions.length, 1);
  }
  assert.equal(dq.q.length, 1, '5 个请求只能排 1 次扫描');
  assert.equal(engine.state.scans, 0);

  dq.flush();
  await handler.whenIdle();
  assert.equal(engine.state.scans, 1, '并发请求只触发一次 scan');
  assert.equal(handler.stats.background, 1);
  assert.equal(handler.stats.coalesced, 4, '另外 4 个请求合并到同一个 inflight');
});

test('兜底开关关闭：快照再旧也绝不同步扫（只排后台刷新）', async () => {
  const engine = fakeEngine(snapshot(HEALTH_FALLBACK_MS + 30 * 60_000));
  const dq = deferredQueue();
  const handler = createHealthRequestHandler({
    engine,
    defer: dq.defer,
    fallbackEnabled: () => false,
  });

  const res = await get(handler);
  assert.equal(engine.state.scans, 0, '开关关闭时请求路径永远不许同步 scan');
  assert.equal(res.body.syncScanned, false);
  assert.equal(dq.q.length, 1, '仍然排后台刷新，不能就这么放着不更新');
  assert.equal(handler.stats.sync, 0);

  dq.flush();
  await handler.whenIdle();
  assert.equal(engine.state.scans, 1, '关掉兜底只是不同步扫，后台刷新照常');
});

test('兜底开关打开：快照超过兜底阈值（10 分钟）且没在扫 → 请求内同步补扫一次', async () => {
  const engine = fakeEngine(snapshot(HEALTH_FALLBACK_MS + 60_000));
  const dq = deferredQueue();
  const handler = createHealthRequestHandler({ engine, defer: dq.defer, fallbackEnabled: () => true });

  const res = await get(handler);
  assert.equal(engine.state.scans, 1, '超兜底阈值且空闲时应同步补扫');
  assert.equal(res.body.syncScanned, true);
  assert.equal(res.body.stale, false, '补扫后立刻拿到新快照');
  assert.equal(res.body.at, engine.state.result.at);
  assert.equal(dq.q.length, 0, '已同步扫过就不用再排后台');
  assert.equal(handler.stats.sync, 1);
});

test('兜底不抢正在跑的后台刷新：已有 inflight 时不同步扫', async () => {
  const engine = fakeEngine(snapshot(HEALTH_FALLBACK_MS + 60_000));
  const dq = deferredQueue();
  const handler = createHealthRequestHandler({ engine, defer: dq.defer, fallbackEnabled: () => true });

  // 先排一个后台刷新（此刻它还没跑，inflight 已置位）
  handler.refreshInBackground();
  assert.equal(dq.q.length, 1);
  const res = await get(handler);
  assert.equal(engine.state.scans, 0, '正在扫的情况下不许再来一次同步扫');
  assert.equal(res.body.scanning, true);
  assert.equal(handler.stats.coalesced, 1);

  dq.flush();
  await handler.whenIdle();
  assert.equal(engine.state.scans, 1);
});

test('无快照（首次启动）：返回 pending:true 而不是空表，且不阻塞等同步扫描', async () => {
  const engine = fakeEngine(null);
  const dq = deferredQueue();
  const handler = createHealthRequestHandler({ engine, defer: dq.defer });

  const res = await get(handler);
  assert.equal(res.code, 200);
  assert.equal(res.body.pending, true, '首次加载要能跟"0 个会话"区分开');
  assert.equal(res.body.at, 0);
  assert.deepEqual(res.body.sessions, []);
  assert.equal(engine.state.scans, 0, '首次也不在请求里同步扫（注册时已有 void tick() 先扫一次）');
  assert.equal(dq.q.length, 1);

  dq.flush();
  await handler.whenIdle();
  const after = await get(handler);
  assert.equal(after.body.pending, false);
  assert.equal(after.body.sessions.length, 1);
});

test('总开关关闭：不扫、不排刷新，只把已有快照给出去', async () => {
  const engine = fakeEngine(snapshot(HEALTH_FALLBACK_MS * 3));
  const dq = deferredQueue();
  const handler = createHealthRequestHandler({ engine, defer: dq.defer, enabled: () => false });

  const res = await get(handler);
  assert.equal(res.code, 200);
  assert.equal(engine.state.scans, 0);
  assert.equal(dq.q.length, 0, '关掉巡检就不该有任何扫描动作');
  assert.equal(res.body.sessions.length, 1);

  // 关掉巡检且没有快照 → 是「没有数据」，不是「加载中」，前端要显示 — 而不是转圈
  const empty = createHealthRequestHandler({ engine: fakeEngine(null), defer: dq.defer, enabled: () => false });
  const r2 = await get(empty);
  assert.equal(r2.body.pending, false, '巡检关闭不许报"加载中"');
  assert.deepEqual(r2.body.sessions, []);
});

test('返回结构保持前端字段：sessions 里的 toolHits / guard* 原样透传，sessionId 查询只回单条', async () => {
  const engine = fakeEngine(snapshot(0));
  const dq = deferredQueue();
  const handler = createHealthRequestHandler({ engine, defer: dq.defer });

  const all = await get(handler);
  const row = all.body.sessions[0];
  for (const key of ['toolHits', 'guardTruncated', 'guardFusedTruncated', 'guardPassed', 'guardUnknown']) {
    assert.equal(row[key] !== undefined, true, '前端消费的字段 ' + key + ' 不能丢');
  }
  assert.equal(row.guardTruncated, 1);
  assert.equal(row.guardPassed, 3);

  const one = await get(handler, '/api/mmy-knight/session-health?sessionId=session-a');
  assert.equal(one.body.session.id, 'session-a');
  assert.equal(one.body.session.guardPassed, 3);

  const miss = await get(handler, '/api/mmy-knight/session-health?sessionId=nope');
  assert.equal(miss.body.session, null);
});

test('非 GET 一律 405，且不触发扫描', async () => {
  const engine = fakeEngine(snapshot(0));
  const dq = deferredQueue();
  const handler = createHealthRequestHandler({ engine, defer: dq.defer });
  const res = fakeRes();
  await handler({ method: 'POST', url: '/api/mmy-knight/session-health' }, res);
  assert.equal(res.code, 405);
  assert.equal(engine.state.scans, 0);
  assert.equal(dq.q.length, 0);
});

test('兜底阈值取 10 分钟：配置可覆盖，下限 60 秒', () => {
  assert.equal(HEALTH_FALLBACK_MS, 10 * 60_000, '默认兜底阈值 = 两个默认巡检周期（5 分钟）');
  // 0.3.1：HEALTH_STALE_MS 降级为兜底常量，真正的过期阈值跟随巡检周期（healthStaleMs）。
  assert.equal(HEALTH_STALE_MS, 60_000, '兜底常量仍是 60 秒（拿不到配置时才用）');
  assert.equal(healthFallbackMs({}), 600_000);
  assert.equal(healthFallbackMs({ sessionHealthFallbackMinutes: 30 }), 30 * 60_000);
  assert.equal(healthFallbackMs({ sessionHealthFallbackMinutes: 0 }), 60_000, '0 是合法值：进 clamp 后落 60 秒下限');
  assert.equal(healthFallbackMs({ sessionHealthFallbackMinutes: 0.1 }), 60_000, '下限 60 秒');
});

test('M-03：engine 已卸载导致 scan 返回 cancelled 时，不落 500、列表仍带 sessions+summary', async () => {
  // 快照老于兜底阈值 → 请求路径会走同步兜底分支，而 engine.scan() 此时返回 {cancelled:true}
  const engine = fakeEngine(snapshot(HEALTH_FALLBACK_MS + 60_000), { scanResult: { cancelled: true } });
  const handler = createHealthRequestHandler({ engine, defer: (fn) => fn(), fallbackEnabled: () => true });

  const list = await get(handler);
  assert.equal(list.code, 200, '取消不是错误，列表不许落 500');
  assert.ok(Array.isArray(list.body.sessions), '列表必须仍带 sessions 数组');
  assert.equal(list.body.sessions.length, 0, 'cancelled 不是快照，按空结果处理');
  assert.ok(list.body.summary, '摘要不能缺');

  const one = await get(handler, '?sessionId=session-a');
  assert.equal(one.code, 200, '单查也不许落 500');
  assert.equal(one.body.session, undefined, '无快照时单查走空结果分支，不带 session 字段');
});

test('readGuardHits 走共用读取：轮转卷（.1）里的记录也能算进面板', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-health-guard-'));
  try {
    const fresh = new Date().toISOString();
    // 活跃卷只留一条，轮转卷放更早的两条：旧实现只读活跃卷 → 只看到 1 次；新实现两卷合读 → 3 次。
    fs.writeFileSync(
      path.join(dir, GUARD_LOG_NAME + '.1'),
      [
        JSON.stringify({ at: fresh, sessionId: 's1', kind: 'loop' }),
        JSON.stringify({ at: fresh, sessionId: 's1', kind: 'loop' }),
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, GUARD_LOG_NAME),
      JSON.stringify({ at: fresh, sessionId: 's1', kind: 'loop' }) + '\n',
      'utf8',
    );

    const hits = readGuardHits(dir, { days: 1 });
    const row = hits.get('s1');
    assert.ok(row, '应能按会话聚合出记录');
    assert.equal(row.loop, 3, '轮转卷里的 2 条也要算进来（证明走的是 readGuardRows 而非只读活跃卷）');
    assert.equal(row.total, 3);

    // 与共用读取函数的读数一致：口径只有一份。
    const rows = readGuardRows(dir, { days: 1 });
    assert.equal(rows.length, 3);
    assert.equal(rows.files.length, 2, '两卷都读到了');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readGuardHits：目录不存在 / 台账是坏行也不抛', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-health-guard-bad-'));
  try {
    const at = new Date().toISOString();
    fs.writeFileSync(
      path.join(dir, GUARD_LOG_NAME),
      `{坏行\n${JSON.stringify({ at, sessionId: 's2', kind: 'loop' })}\n${JSON.stringify({ sessionId: 's3', kind: 'loop' })}\n`,
      'utf8',
    );
    const hits = readGuardHits(path.join(dir, 'not-exist'), { days: 1 });
    assert.equal(hits.size, 0);
    const ok = readGuardHits(dir, { days: 1 });
    assert.equal(ok.get('s2').loop, 1, '坏行跳过、正常行保留');
    // 0.3.1：没有时间戳的行不进时间窗计数（只计入 undatedCount）。
    assert.equal(ok.has('s3'), false, '缺 at 的记录不混进按天统计');
    assert.equal(ok.undatedCount, 1, '但条数要报出来');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('0.3.1：过期阈值 = 一个巡检周期 + 迟到余量（必须 ≥ 周期）', () => {
  // Codex 复核：第一版取周期的 0.8 倍（225 秒），页面在第 240 秒就判过期、抢在 300 秒定时器前面
  // 触发后台 scan。阈值必须 ≥ 周期，否则「过期」不是「定时器没来」而是「还没到点」。
  assert.equal(healthIntervalMs({}), 5 * 60_000);
  assert.equal(healthStaleMs({}), 360_000, '5 分钟周期 → 360 秒（周期 + 60 秒余量）');
  assert.equal(healthStaleMs({ sessionHealthMinutes: 10 }), 660_000, '10 分钟周期 → 660 秒');
  assert.ok(healthStaleMs({}) > healthIntervalMs({}), '阈值必须大于周期，否则前端会抢跑');
  // 下限 45 秒：周期被配得极短时兜底。
  assert.equal(healthStaleMs({ sessionHealthMinutes: 1 }), 120_000, '1 分钟周期 → 120 秒');
  assert.equal(healthStaleMs({}, 30_000), 90_000, '周期 30 秒 → 90 秒');
});

test('0.3.1：handler 默认使用跟随周期的过期阈值（不是写死的 60 秒）', async () => {
  const dq = deferredQueue();
  // 快照 3 分钟前：落在「周期 300 秒」之内，不该判过期（旧写死 60 秒的版本会误判）。
  const engine = fakeEngine(snapshot(3 * 60_000));
  const seen = [];
  const handler = createHealthRequestHandler({
    engine,
    defer: dq.defer,
    enabled: () => true,
    // 照 registerSessionHealth 的生产接线：schema 没配过时也按 0 算（兜底默认关）。
    staleMs: () => healthStaleMs({}),
    debug: () => {
      const d = { staleMs: healthStaleMs({}), intervalMs: healthIntervalMs({}) };
      seen.push(d);
      return d;
    },
  });
  const res = fakeRes();
  await handler({ method: 'GET', url: '/api/mmy-knight/session-health' }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.stale, false, '3 分钟前的快照在一个巡检周期内仍算新鲜');
  assert.equal(engine.state.scans, 0);
  assert.equal(dq.q.length, 0, '不该排后台刷新');
  assert.equal(seen.at(-1).staleMs, 360_000);
});

test('0.3.1：同步兜底默认关闭（配置与 handler 都按关算）', async () => {
  const dq = deferredQueue();
  // 快照老于兜底阈值 10 分钟，但默认配置下不该同步补扫，只排后台刷新。
  const engine = fakeEngine(snapshot(30 * 60_000));
  const handler = createHealthRequestHandler({
    engine,
    defer: dq.defer,
    staleMs: () => healthStaleMs({}),
    // 生产接线的默认值就是 0（schema sessionHealthFallbackScan default 0）。
    fallbackEnabled: () => Number(0 ?? 0) !== 0,
  });
  const res = fakeRes();
  await handler({ method: 'GET', url: '/api/mmy-knight/session-health' }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.syncScanned, false, '默认关闭时绝不在请求内同步扫');
  assert.equal(engine.state.scans, 0);
  assert.equal(dq.q.length, 1, '改为排一次后台刷新');
  dq.flush();
  assert.equal(engine.state.scans, 1);
});

test('0.3.1：正常巡检周期内反复 GET 不额外触发 scan（阈值不得早于定时器）', async () => {
  // Codex 复核提出的场景：周期 300 秒，页面第 240 秒轮询。若阈值是 225 秒就会判过期、
  // 排一次后台 scan，等于前端抢在定时器前面刷新。阈值 = 周期 + 余量后，这一轮必须安静。
  const intervalMs = healthIntervalMs({});
  const staleMs = healthStaleMs({}, intervalMs);
  const engine = fakeEngine(snapshot(Math.floor(intervalMs - 60_000))); // 已过 240 秒
  const dq = deferredQueue();
  const handler = createHealthRequestHandler({
    engine,
    defer: dq.defer,
    enabled: () => true,
    staleMs: () => staleMs,
    fallbackEnabled: () => false,
  });
  for (let i = 0; i < 5; i += 1) {
    const res = fakeRes();
    await handler({ method: 'GET', url: '/api/mmy-knight/session-health' }, res);
    assert.equal(res.code, 200);
    assert.equal(res.body.stale, false, '周期内不算过期');
  }
  assert.equal(engine.state.scans, 0, '五次请求一次都没扫');
  assert.equal(dq.q.length, 0, '也没排后台刷新');
  assert.equal(handler.stats.background, 0);
  // 超过「周期 + 余量」才允许排一次，且只排一次（并发合并）。
  engine.state.result = snapshot(intervalMs + 120_000);
  for (let i = 0; i < 3; i += 1) {
    const res = fakeRes();
    await handler({ method: 'GET', url: '/api/mmy-knight/session-health' }, res);
    assert.equal(res.body.stale, true, '真迟到了才判过期');
  }
  assert.equal(dq.q.length, 1, '三次请求只排一次后台刷新');
  dq.flush();
  assert.equal(engine.state.scans, 1);
  assert.equal(handler.stats.coalesced, 2, '另外两次被合并');
});

/**
 * 2026-11-28 0.3.2：过期判定的**精确边界**（Codex 建议）。
 *
 * 前面的用例都用「相对多久之前」造快照，只能证明「明显没超」和「明显超了」；
 * 这一组把 now 注入成固定时刻，直接卡在阈值前后各 1 毫秒——
 * 边界差一毫秒就会让页面在定时器到达之前抢跑，正是 Codex 上一轮抓住的那个 bug 的形态。
 */
test('0.3.2：过期判定卡在阈值前后各 1 毫秒（固定时钟）', async () => {
  const NOW = 1_800_000_000_000; // 定死，别用 Date.now()——否则边界会被真实时间的流逝污染
  const intervalMs = healthIntervalMs({});
  const staleMs = healthStaleMs({}, intervalMs);
  assert.equal(staleMs, intervalMs + 60_000, '阈值 = 周期 + 60 秒余量');

  const run = async (ageMs) => {
    const dq = deferredQueue();
    const engine = fakeEngine({ ...snapshot(0), at: NOW - ageMs });
    const handler = createHealthRequestHandler({
      engine,
      defer: dq.defer,
      enabled: () => true,
      now: () => NOW,
      staleMs: () => staleMs,
      fallbackEnabled: () => false,
    });
    const res = fakeRes();
    await handler({ method: 'GET', url: '/api/mmy-knight/session-health' }, res);
    return { stale: res.body.stale, queued: dq.q.length, scans: engine.state.scans };
  };

  // 阈值 - 1ms：还差一毫秒才过期，必须判新鲜、不排刷新。
  const justInside = await run(staleMs - 1);
  assert.equal(justInside.stale, false, '阈值前一毫秒：仍算新鲜');
  assert.equal(justInside.queued, 0, '阈值前一毫秒：不排后台刷新');
  assert.equal(justInside.scans, 0);

  // 阈值 + 1ms：刚过期，必须判过期并排一次后台刷新（兜底关闭时不同步扫）。
  const justOutside = await run(staleMs + 1);
  assert.equal(justOutside.stale, true, '阈值后一毫秒：算过期');
  assert.equal(justOutside.queued, 1, '过期后排一次后台刷新');
  assert.equal(justOutside.scans, 0, '兜底关闭时不在请求内同步扫');
});

test('0.3.2：边界必须晚于定时器（阈值 > 周期，不可能抢跑）', () => {
  // 这条是防回归：一旦有人把余量去掉或改成小于周期的系数，这里立刻红。
  for (const minutes of [1, 3, 5, 10, 30, 60]) {
    const cfg = { sessionHealthMinutes: minutes };
    const intervalMs = healthIntervalMs(cfg);
    const staleMs = healthStaleMs(cfg, intervalMs);
    assert.ok(staleMs > intervalMs, minutes + ' 分钟周期：阈值必须严格大于周期');
    assert.equal(staleMs - intervalMs, 60_000, minutes + ' 分钟周期：余量应恒为 60 秒');
  }
});

