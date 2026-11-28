/**
 * 2026-11-28 0.3.5.2 审计 P4 / P2 的回归用例。
 *
 * P4（F6 只做了一半）：repeat.js 已经把「折叠/预扫自身出错」（fold:'error' / 'sweep-error'）
 *   单列成 foldError 一档，统计文本也会报「折叠出错 N」，但 lib/health.js 的 readGuardHits
 *   只映射了 folded，健康面板上这些故障行仍被算成「折叠成功」——F6 要消掉的「拿故障冒充
 *   正常」在面板侧没消掉。这里锁三处：readGuardHits 的输出、两条扫描路径的行字段、前端提示。
 *
 * P2（行尾）：lib/health.js 是 CRLF 文件，但曾经有 1 行是 LF-only，导致「纯 CRLF」的自述
 *   不成立、也说明有人拿 LF 拼接改过这个文件。这条用例直接读字节数行尾，改坏必红。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { createSessionHealth, readGuardHits } from '../lib/health.js';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const HEALTH_JS = path.join(HERE, '..', 'lib', 'health.js');
const CLIENT_JS = path.join(HERE, '..', 'lib', 'client.js');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-p4-'));
const WS = '--p4--';

/** 造一行 assistant/message，reasoning 里带若干短行（让 ingest 有东西可数）。 */
function turnLine(turn, shorts) {
  const reasoning = Array.from({ length: shorts }, () => '好。').join('\n');
  return JSON.stringify({
    type: 'assistant/message',
    data: { turn, message: { content: [{ type: 'reasoning', text: reasoning }] } },
  });
}

function turnStart(turn) {
  return JSON.stringify({ type: 'turn/start', data: { turn } });
}

/** 写一份真实 zstd 会话，返回会话目录。 */
function writeSession(id, text) {
  const dir = path.join(HOME, 'sessions', WS, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(text, 'utf8')));
  return dir;
}

/** 写台账；rows 是对象数组。 */
function writeGuardLog(cacheDir, rows) {
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'repeat-guard.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

/** 造一个缓存目录，里面既有台账也有一个可扫的会话。 */
function makeFixture(rows) {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-p4-cache-'));
  writeGuardLog(cacheDir, rows);
  writeSession('sess-p4', turnStart(1) + '\n' + turnLine(1, 3) + '\n');
  return cacheDir;
}

const AT = new Date().toISOString();
// 正常折叠 2 条 + 折叠自己出错 2 条（error / sweep-error 各一）。
const MIXED = [
  { at: AT, sessionId: 'sess-p4', fold: 1 },
  { at: AT, sessionId: 'sess-p4', fold: 1 },
  { at: AT, sessionId: 'sess-p4', fold: 'error' },
  { at: AT, sessionId: 'sess-p4', fold: 'sweep-error' },
];

test('P4：readGuardHits 输出 foldError，且不把故障行并进 folded', () => {
  const cacheDir = makeFixture(MIXED);
  const hits = readGuardHits(cacheDir, { days: 1 }).get('sess-p4');
  assert.ok(hits, '台账里有该会话，必须产出一行');
  assert.equal(hits.folded, 2, 'folded 只能数正常折叠（fold:1）');
  assert.equal(hits.foldError, 2, 'fold:error / fold:sweep-error 必须单列成 foldError');
  assert.equal(hits.total, 4, '总数不受分档影响');
  fs.rmSync(cacheDir, { recursive: true, force: true });
});

test('P4：面板行（同步扫描）带 guardFoldError，前端才有数可显示', () => {
  const cacheDir = makeFixture(MIXED);
  const engine = createSessionHealth({ wsDir: cacheDir, home: HOME, cacheDir, log: () => {} });
  try {
    const r = engine.scan();
    const row = r.sessions.find((s) => s.id === 'sess-p4');
    assert.ok(row, '会话应出现在结果里');
    assert.equal(row.guardFoldError, 2, '面板行必须带折叠出错计数');
  } finally {
    engine.dispose();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('P4：面板行（工作线程扫描）同样带 guardFoldError', async () => {
  const cacheDir = makeFixture(MIXED);
  const engine = createSessionHealth({ wsDir: cacheDir, home: HOME, cacheDir, log: () => {} });
  try {
    const r = await engine.scanAsync();
    assert.ok(r, '工作线程应返回结果（返回 null 说明走了降级路径）');
    const row = r.sessions.find((s) => s.id === 'sess-p4');
    assert.ok(row, '会话应出现在结果里');
    assert.equal(row.guardFoldError, 2, '线程路径的行字段不能漏');
  } finally {
    engine.dispose();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('P4：无折叠出错时面板行给 0（前端按真值判断，不会多一句「折叠出错 0」）', () => {
  const cacheDir = makeFixture([{ at: AT, sessionId: 'sess-p4', fold: 1 }]);
  const engine = createSessionHealth({ wsDir: cacheDir, home: HOME, cacheDir, log: () => {} });
  try {
    const row = engine.scan().sessions.find((s) => s.id === 'sess-p4');
    assert.ok(row, '会话应出现在结果里');
    assert.equal(typeof row.guardFoldError, 'number', '必须是数字 0，不能是 undefined');
    assert.equal(row.guardFoldError, 0);
  } finally {
    engine.dispose();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('P4：前端提示渲染 guardFoldError，且按真值判断（0 不显示）', () => {
  const src = fs.readFileSync(CLIENT_JS, 'utf8');
  const idx = src.indexOf('row.guardFoldError');
  assert.ok(idx >= 0, 'client.js 必须读这个字段，否则后端补了也看不见');
  assert.ok(src.includes('折叠出错'), '提示文案要能被人看懂');
  const around = src.slice(idx, idx + 60);
  assert.ok(around.includes('?'), '必须写成真值判断 row.guardFoldError ? ... : ...，0 时才不显示');
});

test('P2：lib/health.js 每一行都以 CRLF 结尾（历史上有 1 行 LF-only）', () => {
  const buf = fs.readFileSync(HEALTH_JS);
  assert.ok(buf.length > 0, '文件不能是空的');
  const parts = buf.toString('utf8').split('\n');
  // split 后最后一段若是空串，说明文件以换行结尾，那个空串不算一行。
  const rows = parts[parts.length - 1] === '' ? parts.slice(0, -1) : parts;
  assert.ok(rows.length > 100, '行数太少，可能读错文件');
  const lfOnly = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (!rows[i].endsWith('\r')) lfOnly.push({ line: i + 1, text: rows[i].slice(0, 40) });
  }
  assert.deepEqual(lfOnly, [], '这些行只有 LF，必须统一成 CRLF：' + JSON.stringify(lfOnly) + '（共 ' + rows.length + ' 行）');
});
