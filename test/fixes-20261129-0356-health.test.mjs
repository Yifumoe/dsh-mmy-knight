/**
 * 0.3.5.6 回归 · health.js 的 stat 错误码分档 + 会话文件候选格式诊断（team knight-0353 / t10）。
 *
 * 覆盖 Codex 第四条：listSessionFiles 里 `catch { continue; }` 不分错误码，
 *   · ENOENT（宿主把 session.v4 换成 v5）—— 静默消失，面板永远「一切正常」；
 *   · EACCES/EPERM/EBUSY（有文件但读不了）—— 同样静默消失，跟「这个会话还没写盘」长得一样。
 *
 * 断言口径：
 *   ① 只有 v4 → 无诊断、正常入列（回归：别把正常路径也报一遍）；
 *   ② 只有 v5 → 一条 unsupportedFormat，带实际文件名；不进 sessions；
 *   ③ 只有 .tmp / 备份 → 不报候选（白名单只认 session.v<数字>.jsonl.zstd，放宽成 *.jsonl* 就多挂几例）；
 *   ④ stat 抛 EACCES（用只读代理注入，Windows 上改 ACL 不可靠）→ 一条 readError，不静默跳过；
 *   ⑤ 补充：fileIssues 是「文件级」的，绝不能混进帧级 diagnostics。
 *
 * 夹具写法沿用 fixes-20261128-0353-tail-cache.test.mjs：独立 HOME、真 zstd 帧。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { scanSessions, listSessionFiles, findFormatCandidate, SESSION_FILE_VERSION } from '../lib/health.js';

const WS = '--fixture--';

let homeSeq = 0;
function freshHome() {
  homeSeq += 1;
  return fs.mkdtempSync(path.join(os.tmpdir(), 'knight-0356-' + homeSeq + '-'));
}

function turnStart(turn) {
  return JSON.stringify({ type: 'turn/start', data: { turn } });
}

function turnLine(turn) {
  return JSON.stringify({
    type: 'assistant/message',
    data: { turn, message: { content: [{ type: 'reasoning', text: '这一轮写点正常内容，用来验证文件级诊断与正常入列。' }] } },
  });
}

function frame(turn) {
  return zlib.zstdCompressSync(Buffer.from(turnStart(turn) + '\n' + turnLine(turn) + '\n', 'utf8'));
}

function sessionDir(home, id) {
  return path.join(home, 'sessions', WS, id);
}

/** 在会话目录里写一个文件（名字自己给，用来造 v5 / .tmp / 备份）。 */
function putFile(home, id, name, buf) {
  const dir = sessionDir(home, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), buf);
  return path.join(dir, name);
}

function diagOf(out, id) {
  return (out.diagnostics || []).find((d) => d.id === id) || null;
}

function issuesOf(out) {
  return out.fileIssues || [];
}

function issueFor(out, id) {
  return issuesOf(out).find((x) => x.id === id) || null;
}

/** stat 注入：只把指定路径的 statSync 换成抛指定错误码，其余原样转发真 fs。
 *  为什么不用改文件权限：Windows 上 ACL 改动不可靠（还可能要提权），注入才能稳定造 EACCES。 */
function statSyncFailing(target, code) {
  return (p, ...rest) => {
    if (String(p) === String(target)) {
      const err = new Error(code + ': injected by test');
      err.code = code;
      throw err;
    }
    return fs.statSync(p, ...rest);
  };
}

test('① 只有 v4 文件 → 无文件级诊断，正常入列', () => {
  const home = freshHome();
  const id = 'sess-v4';
  putFile(home, id, 'session.v4.jsonl.zstd', frame(1));
  const out = scanSessions({ home, files: new Map(), now: () => Date.now() });
  assert.deepEqual(issuesOf(out), [], '只有当前版本文件时不许有任何文件级诊断');
  assert.ok(out.sessions.find((s) => s.id === id), 'v4 会话必须正常入列');
  assert.equal(out.scannedDirs, 1, '分母应记到 1 个当前版本会话目录');
  fs.rmSync(home, { recursive: true, force: true });
});

test('② 只有 v5 文件 → 一条 unsupportedFormat（带实际文件名），不进 sessions', () => {
  const home = freshHome();
  const id = 'sess-v5';
  putFile(home, id, 'session.v5.jsonl.zstd', frame(1));
  const out = scanSessions({ home, files: new Map(), now: () => Date.now() });
  const issue = issueFor(out, id);
  assert.ok(issue, '换了格式必须留下诊断，不能静默消失');
  assert.equal(issue.kind, 'unsupportedFormat');
  assert.equal(issue.reasonCode, 'unsupportedFormat');
  assert.equal(issue.name, 'session.v5.jsonl.zstd', '诊断里要带实际文件名，否则不知道宿主换成了啥');
  assert.equal(issue.version, 5);
  assert.equal(issue.expected, 'session.v4.jsonl.zstd');
  assert.equal(out.sessions.find((s) => s.id === id), undefined, '格式不认识就不该进 sessions');
  assert.equal(out.scannedDirs, 0, '格式不认识的不算「有当前版本文件」');
  assert.equal(diagOf(out, id), null, '文件级问题不许混进帧级 diagnostics');
  fs.rmSync(home, { recursive: true, force: true });
});

test('③ .tmp / 备份 / 任意 *.jsonl* → 不报候选（白名单只认 session.v<数字>.jsonl.zstd）', () => {
  const home = freshHome();
  const id = 'sess-junk';
  // 任何一种都不该被当成「宿主换版本了」：
  putFile(home, id, 'session.v4.jsonl.zstd.tmp', frame(1));
  putFile(home, id, 'session.v4.jsonl.zstd.bak', frame(1));
  putFile(home, id, 'session.jsonl.zstd', frame(1));
  putFile(home, id, 'session.v4.jsonl', frame(1));
  putFile(home, id, 'copy-of-session.v9.jsonl.zstd', frame(1));
  const out = scanSessions({ home, files: new Map(), now: () => Date.now() });
  assert.deepEqual(issuesOf(out), [], '临时文件/备份不算候选，放宽白名单就会在这里多挂一条');
  assert.equal(out.sessions.length, 0, '这些都不是当前版本文件，不该入列');
  assert.equal(out.scannedDirs, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test('④ stat 抛 EACCES → 一条 readError 诊断，不静默跳过', () => {
  const home = freshHome();
  const id = 'sess-eacces';
  const file = putFile(home, id, 'session.v4.jsonl.zstd', frame(1));
  const out = scanSessions({ home, files: new Map(), now: () => Date.now(), statSync: statSyncFailing(file, 'EACCES') });
  const issue = issueFor(out, id);
  assert.ok(issue, 'EACCES 不许静默跳过');
  assert.equal(issue.kind, 'readError');
  assert.equal(issue.reasonCode, 'readError');
  assert.equal(issue.code, 'EACCES');
  assert.ok(String(issue.message).length > 0, '要带上原始错误信息才查得动');
  assert.equal(diagOf(out, id), null, '读不了是文件级问题，不许塞进帧级 diagnostics');
  fs.rmSync(home, { recursive: true, force: true });
});

test('⑤ listSessionFiles 直接调用：fileIssues 非枚举、不改数组既有语义', () => {
  const home = freshHome();
  putFile(home, 'ok-v4', 'session.v4.jsonl.zstd', frame(1));
  putFile(home, 'bad-v9', 'session.v9.jsonl.zstd', frame(1));
  const list = listSessionFiles(home, {});
  assert.equal(list.length, 1, '数组本身只装能读的当前版本文件');
  assert.equal(list[0].id, 'ok-v4');
  assert.deepEqual(Object.keys(list), ['0'], 'fileIssues 必须非枚举，Object.keys/逐字段 deepEqual 不受影响');
  assert.equal(list.scannedDirs, 1);
  assert.equal(list.fileIssues.length, 1);
  assert.equal(list.fileIssues[0].id, 'bad-v9');
  // 显式传收集数组时，同一个数组既能被写入也能被读回。
  const sink = [];
  const list2 = listSessionFiles(home, { diagnostics: sink });
  assert.equal(sink.length, 1, '传进来的收集数组要拿到问题');
  assert.equal(list2.fileIssues, sink, '返回的属性与传入的是同一份');
  fs.rmSync(home, { recursive: true, force: true });
});

test('⑥ findFormatCandidate：只认版本号形状，排除当前版本，按版本升序取第一个', () => {
  const home = freshHome();
  const id = 'sess-cand';
  putFile(home, id, 'session.v4.jsonl.zstd', frame(1));
  putFile(home, id, 'session.v7.jsonl.zstd', frame(1));
  putFile(home, id, 'session.v6.jsonl.zstd', frame(1));
  putFile(home, id, 'session.vX.jsonl.zstd', frame(1));
  putFile(home, id, 'session.v6.jsonl.zstd.tmp', frame(1));
  const dir = sessionDir(home, id);
  const cand = findFormatCandidate(dir);
  assert.equal(cand.name, 'session.v6.jsonl.zstd', '按版本号升序，vX 与 .tmp 都不认');
  assert.equal(cand.version, 6);
  assert.equal(findFormatCandidate(dir, { version: 6 }).name, 'session.v4.jsonl.zstd', '当前版本换成 6 时，v4 也是候选');
  assert.equal(findFormatCandidate(path.join(home, 'nope'), {}), null, '目录读不了返回 null，不许编诊断');
  assert.equal(SESSION_FILE_VERSION, 4, '当前认 v4');
  fs.rmSync(home, { recursive: true, force: true });
});
