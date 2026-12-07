import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  createHealthLog,
  createHealthRequestHandler,
  createSessionHealth,
  decodeFrames,
  listSessionFiles,
  loadSessionTitles,
  readSessionFile,
} from '../lib/health.js';

/**
 * 第三轮审查（2026-12-06）会话巡检的回归测试：t2 报告 F1/F2/F3/F4/F5/F6/F8/F9。
 *
 * 这些点以前都没有测试覆盖：
 *   F1 worker 路径的日志根本没回主线程（函数不能跨线程克隆，传进去的 log 是 undefined）；
 *   F2 归档名单读失败时返回空 Set，归档会话重新占 limit 名额；
 *   F3 MAX_SESSION_BYTES 只写在注释里；F4 见魔数就切帧；F5 tick 告警只 console.log；
 *   F6 注释称 60 秒缓存但实现每次重扫；F8 maxAgeDays=0 被 ||3 抬成 3；
 *   F9 卸载后 handler 仍返回 pending:true。
 */

function mkHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'knight-r3-'));
}

/** 造一个会话目录 + 空的 v4 文件（listSessionFiles 只 stat，不读内容）。 */
function mkSession(home, ws, sid, mtimeMs) {
  const dir = path.join(home, 'sessions', ws, 'session-' + sid);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(file, '');
  if (mtimeMs) fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

test('F1：worker 路径的日志随回包回放（坏归档名单不再静默）', async () => {
  const home = mkHome();
  const cacheDir = path.join(home, '.cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  mkSession(home, 'ws-a', 'x', Date.now());
  // 归档名单坏掉：worker 内 readArchivedSessionIds 会 log 一条告警。
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true });
  fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), '{ not json');

  const logs = [];
  const engine = createSessionHealth({
    home,
    wsDir: home,
    cacheDir,
    log: (m) => logs.push(String(m)),
    loadTitles: async () => new Map(),
  });
  try {
    const out = await engine.refresh('test');
    assert.equal(out.via, 'async', '真的走了 worker 线程，不是降级');
    assert.ok(
      logs.some((l) => l.includes('归档名单')),
      'worker 里的告警必须回放到主线程 log，实际拿到：' + JSON.stringify(logs),
    );
  } finally {
    engine.dispose();
  }
});

test('F2：归档名单坏 JSON 时沿用上一份成功名单，归档会话不占 limit 名额', () => {
  const home = mkHome();
  const now = Date.now();
  // a 最新（未过滤时会挤掉 c）、b 次之、c 最旧。
  mkSession(home, 'ws-a', 'a', now);
  mkSession(home, 'ws-a', 'b', now - 1000);
  mkSession(home, 'ws-a', 'c', now - 2000);
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true });
  const listPath = path.join(home, 'storages', 'workspace.json');
  fs.writeFileSync(listPath, JSON.stringify({ global: { archivedSessionIds: ['a'] } }));

  const first = listSessionFiles(home, { maxAgeDays: 3, limit: 2 });
  assert.deepEqual(first.map((x) => x.id).sort(), ['session-b', 'session-c']);
  assert.equal(first.archivedReadFailed, false);
  assert.equal(first.limitedSessions, 0);

  // 名单在宿主写盘的一瞬坏掉：必须沿用缓存，而不是「全部未归档」。
  fs.writeFileSync(listPath, '{"global":{oops');
  const second = listSessionFiles(home, { maxAgeDays: 3, limit: 2 });
  assert.equal(second.archivedReadFailed, true, '失败事实要能被调用方看见');
  assert.equal(second.archivedCacheUsed, true, '用的是上一份成功名单');
  assert.deepEqual(second.map((x) => x.id).sort(), ['session-b', 'session-c'], '归档的 a 不能挤回来');
  assert.equal(second.limitedSessions, 0, '既然归档仍被过滤，就不该报「超上限」');
});

test('F3：超过 maxBytes 只读一段并标 partialRead，下一轮从 offset 续读', () => {
  const home = mkHome();
  const file = path.join(home, 'session.v4.jsonl.zstd');
  const payload = Buffer.alloc(30, 7);
  fs.writeFileSync(file, payload);

  const first = readSessionFile(file, { maxBytes: 10 });
  assert.equal(first.buf.length, 10);
  assert.equal(first.partialRead, true, '只读了 10/30，必须标截断');

  const second = readSessionFile(file, {
    maxBytes: 10,
    resume: () => ({ from: 10, prefixCrc: zlib.crc32(payload.subarray(0, 10)) }),
  });
  assert.equal(second.from, 10);
  assert.equal(second.buf.length, 10);
  assert.equal(second.partialRead, true);

  const third = readSessionFile(file, {
    maxBytes: 10,
    resume: () => ({ from: 20, prefixCrc: zlib.crc32(payload.subarray(0, 20)) }),
  });
  assert.equal(third.from, 20);
  assert.equal(third.buf.length, 10);
  assert.equal(third.partialRead, false, '20+10 正好到文件尾，不再算截断');
  assert.deepEqual(Buffer.concat([first.buf, second.buf, third.buf]), payload);
});

test('F4：帧内部出现魔数时不误切（假阳性不丢帧）', () => {
  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  // 手写一个合法的 zstd raw 帧：内容里就带着魔数 + 一个非法帧头字节（FHD 的 bit4/bit3 非 0）。
  // 这才是真实的假阳性场景 —— 旧实现见魔数就切，会把这一帧拦腰截断。
  const content = Buffer.concat([Buffer.from('AAA'), MAGIC, Buffer.from([0x18]), Buffer.from('BBB')]);
  const n = content.length;
  const raw = Buffer.concat([
    MAGIC,
    Buffer.from([0x20]), // FHD：单段帧，Frame_Content_Size 1 字节
    Buffer.from([n]),
    Buffer.from([(1 | (n << 3)) & 0xff, (n >> 5) & 0xff, (n >> 13) & 0xff]), // raw block, last
    content,
  ]);
  assert.deepEqual(zlib.zstdDecompressSync(raw), content, '手工帧本身必须合法');
  const tail = zlib.zstdCompressSync(Buffer.from('{"id":2}\n'));
  const buf = Buffer.concat([raw, tail]);

  const out = decodeFrames(buf, 0, { hasPrefix: false });
  assert.equal(out.diag.decodedFrames, 2, '假魔数所在帧与后一帧都要解出来：' + JSON.stringify(out.diag));
  assert.equal(out.diag.skippedFrames, 0, '帧内部魔数不算坏帧');
  assert.ok(out.text.includes('AAA') && out.text.includes('BBB'), '被假魔数隔开的两段内容都得留下');
  assert.ok(out.text.includes('"id":2'), '后一帧不能丢');
});

test('F5：tick 级别的告警真的落盘，且主文件超过 2MB 会轮转', () => {
  const dir = mkHome();
  const file = path.join(dir, 'mmy-knight.log');
  fs.writeFileSync(file, 'x'.repeat(2 * 1024 * 1024 + 16));
  const log = createHealthLog(dir, dir);
  log('超上限告警');
  assert.ok(fs.existsSync(file + '.1'), '超过 2MB 应轮转成 .1');
  assert.ok(fs.statSync(file).size < 4096, '轮转后主文件要重新变小');
  assert.ok(fs.readFileSync(file, 'utf8').includes('超上限告警'), '新日志要落在主文件');
});

test('F6：loadSessionTitles 60 秒内命中缓存，不再重扫 listSessions', async () => {
  const home = mkHome();
  let calls = 0;
  const ctx = {
    get(name) {
      if (name !== 'sessionQuery') return undefined;
      return {
        async listSessions() {
          calls += 1;
          return [{ header: { id: 'session-a', title: '测试会话' } }];
        },
      };
    },
  };
  const t0 = 1_000_000;
  const a = await loadSessionTitles(ctx, home, { ttlMs: 60_000, now: () => t0 });
  const b = await loadSessionTitles(ctx, home, { ttlMs: 60_000, now: () => t0 + 59_000 });
  assert.equal(calls, 1, 'TTL 内第二次必须直接吃缓存');
  assert.equal(a.get('session-a'), '测试会话');
  assert.equal(b.get('session-a'), '测试会话');
  // 缓存返回的是副本：调用方改自己的那份不能污染缓存。
  b.set('session-a', '被改了');
  const c = await loadSessionTitles(ctx, home, { ttlMs: 60_000, now: () => t0 + 58_000 });
  assert.equal(c.get('session-a'), '测试会话', '缓存本体不能被交出去');
  await loadSessionTitles(ctx, home, { ttlMs: 60_000, now: () => t0 + 61_000 });
  assert.equal(calls, 2, '超过 TTL 必须重新查');
});

test('F8：maxAgeDays=0 表示不限天龄，不能把历史会话全滤掉', () => {
  const home = mkHome();
  const old = Date.now() - 365 * 86400000;
  mkSession(home, 'ws-a', 'old', old);
  mkSession(home, 'ws-a', 'fresh', Date.now());

  const all = listSessionFiles(home, { maxAgeDays: 0, limit: 60 });
  assert.deepEqual(all.map((x) => x.id).sort(), ['session-fresh', 'session-old']);

  const recent = listSessionFiles(home, { maxAgeDays: 1, limit: 60 });
  assert.deepEqual(recent.map((x) => x.id), ['session-fresh']);
});

test('F9：引擎卸载后 handler 直接返回终态，不再报 pending:true', async () => {
  let buildCalls = 0;
  const engine = {
    build() {
      buildCalls += 1;
      return null;
    },
    refreshStats: () => ({ disposed: true, inflight: false }),
  };
  const handler = createHealthRequestHandler({ engine, enabled: () => true });
  const res = {
    code: 0,
    body: null,
    writeHead(code) {
      res.code = code;
      return res;
    },
    end(chunk) {
      res.body = JSON.parse(String(chunk));
      return res;
    },
  };
  await handler({ method: 'GET', url: '/api/mmy-knight/session-health' }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.disposed, true);
  assert.equal(res.body.pending, false, '卸载是终态，不是「首轮还没扫完」');
  assert.equal(res.body.missing, 'disposed');
  assert.equal(buildCalls, 0, '短路发生在 build 之前，连旧快照都不读');
});
