import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { createHealthRequestHandler, createSessionHealth } from '../lib/health.js';

function fixture(t, impl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-session-root-'));
  const home = path.join(dir, 'home');
  const root = path.join(home, 'sessions');
  const engine = createSessionHealth({ home, cacheDir: path.join(dir, 'cache'), impl });
  t.after(() => {
    engine.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { home, root, engine };
}

function writeSession(root) {
  const dir = path.join(root, 'workspace', 'fixture');
  fs.mkdirSync(dir, { recursive: true });
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'reasoning', text: '正常内容。' }] } } },
  ];
  const frame = zlib.zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n'));
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), frame);
}

async function get(handler, query = '') {
  let status;
  let body;
  await handler({ method: 'GET', url: '/api/mmy-knight/session-health' + query }, {
    writeHead(code) { status = code; },
    end(text) { body = JSON.parse(text); },
  });
  assert.equal(status, 200);
  return body;
}

test('根目录正常可读时，Worker 发布快照，列表和单查都标记为 ok', async (t) => {
  const { root, engine } = fixture(t);
  writeSession(root);
  const scan = await engine.refresh('tick');
  assert.equal(scan.via, 'async');
  assert.equal(scan.result.rootState, 'ok');
  assert.equal(scan.result.summary.total, 1);
  const handler = createHealthRequestHandler({ engine });
  const list = await get(handler);
  assert.equal(list.rootState, 'ok');
  assert.equal(list.sessions[0].id, 'fixture');
  const one = await get(handler, '?sessionId=fixture');
  assert.equal(one.rootState, 'ok');
  assert.equal(one.session.id, 'fixture');
});

test('EACCES 保留有效快照和时间戳，恢复读权限后清除故障并复用增量缓存', async (t) => {
  let denied = false;
  const { root, engine } = fixture(t, {
    readdirSync(dir) {
      if (dir === root && denied) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return fs.readdirSync(dir);
    },
  });
  writeSession(root);
  const saved = engine.scan();
  const disk = fs.readFileSync(engine.statePath, 'utf8');
  denied = true;
  // 用过期请求触发同步兜底，校验失败发生在请求处理中也能返回有效快照。
  const fallback = createHealthRequestHandler({ engine, now: () => saved.at + 10_000, staleMs: 1, fallbackMs: 1, fallbackEnabled: () => true });
  const current = await get(fallback);
  assert.equal(current.syncScanned, true);
  assert.equal(current.rootState, 'sessionRootUnreadable');
  assert.equal(current.fileIssues[0].code, 'EACCES');
  assert.equal(current.fileIssues[0].reasonCode, 'sessionRootUnreadable');
  assert.equal(current.stale, true);
  assert.equal(current.pending, false);
  assert.equal(current.at, saved.at);
  assert.deepEqual(current.sessions, saved.sessions);
  assert.deepEqual(current.summary, saved.summary);
  assert.equal(engine.build(), saved);
  assert.equal(engine.lastScan().ok, false);
  assert.equal(fs.readFileSync(engine.statePath, 'utf8'), disk);

  const hit = await get(fallback, '?sessionId=fixture');
  assert.equal(hit.session.id, 'fixture');
  assert.equal(hit.at, saved.at);
  assert.equal(hit.rootState, 'sessionRootUnreadable');
  assert.equal(hit.syncScanned, false, '已知故障时不为每个请求同步重试');
  assert.equal((await get(fallback, '?sessionId=unknown')).missing, 'sessionRootUnreadable');

  denied = false;
  const recovered = engine.scan();
  assert.equal(recovered.rootState, 'ok');
  assert.equal(recovered.changed, 0);
  assert.deepEqual(recovered.sessions, saved.sessions);
  const healthy = await get(createHealthRequestHandler({ engine }));
  assert.equal(healthy.rootState, 'ok');
  assert.equal(healthy.stale, false);
  assert.deepEqual(healthy.fileIssues, []);
  assert.equal(JSON.parse(fs.readFileSync(engine.statePath, 'utf8')).rootState, 'ok');
});

test('首次根目录不存在时，Worker 发布正常空快照', async (t) => {
  const { engine } = fixture(t);
  const scan = await engine.refresh('tick');
  assert.equal(scan.via, 'async');
  assert.equal(scan.result.rootState, 'empty');
  const response = await get(createHealthRequestHandler({ engine }));
  assert.equal(response.rootState, 'empty');
  assert.equal(response.pending, false);
  assert.equal(response.stale, false);
  assert.deepEqual(response.sessions, []);
  assert.deepEqual(response.fileIssues, []);
});

test('根路径是普通文件时，Worker 报降级，恢复后可用同一线程扫描', async (t) => {
  const { home, root, engine } = fixture(t);
  fs.mkdirSync(home);
  fs.writeFileSync(root, 'not a directory');
  const failed = await engine.refresh('tick');
  assert.equal(failed.via, 'degraded');
  assert.equal(failed.reasonCode, 'sessionRootUnreadable');
  assert.equal(engine.refreshStats().last.ok, false);
  assert.equal(engine.refreshStats().worker.failures, 0);
  assert.equal(engine.build(), null);
  assert.equal(fs.existsSync(engine.statePath), false);
  const handler = createHealthRequestHandler({ engine });
  const response = await get(handler);
  assert.equal(response.rootState, 'sessionRootUnreadable');
  assert.equal(response.fileIssues[0].code, 'ENOTDIR');
  assert.equal(response.pending, false);
  assert.equal(response.stale, true);
  assert.equal(response.at, 0);
  assert.equal((await get(handler, '?sessionId=fixture')).missing, 'sessionRootUnreadable');

  fs.unlinkSync(root);
  writeSession(root);
  const recovered = await engine.refresh('tick');
  assert.equal(recovered.result.rootState, 'ok');
  assert.equal(engine.refreshStats().worker.spawns, 1);
  assert.equal(engine.refreshStats().last.ok, true);
  assert.equal((await get(handler)).rootState, 'ok');

  const savedRoot = path.join(home, 'saved-sessions');
  fs.renameSync(root, savedRoot);
  fs.writeFileSync(root, 'not a directory');
  assert.equal((await engine.refresh('tick')).reasonCode, 'sessionRootUnreadable');
  const previous = await get(handler);
  assert.equal(previous.at, recovered.result.at);
  assert.equal(previous.sessions[0].id, 'fixture');
  assert.equal(previous.stale, true);
  assert.equal(JSON.parse(fs.readFileSync(engine.statePath, 'utf8')).rootState, 'ok');

  fs.unlinkSync(root);
  fs.renameSync(savedRoot, root);
  const restored = await engine.refresh('tick');
  assert.equal(restored.result.rootState, 'ok');
  assert.equal(restored.result.changed, 0);
  assert.equal(engine.refreshStats().worker.spawns, 1);
});
