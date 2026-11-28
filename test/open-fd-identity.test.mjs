/**
 * 0.3.5.2 审计 F10 / F8 的回归测试（team knight-0352 / t5）。
 *
 * ① 身份与字节必须同源：以前 scanSessions 先 statSync 取尺寸、再 readFileSync 读内容，
 *    是两个操作。活跃会话若在两者之间被替换或截短，就会存下互不匹配的 size/offset，
 *    下一轮从错位置续解，数字错了还不报错。
 *    现在只认一个 fd：openSync → fstatSync → readFileSync(fd) → 复核 → closeSync。
 *
 * ② ctimeMs 进 unchanged 判据：同 inode + 同 size + mtime 被精确恢复的覆写，
 *    只比 size/mtime 会漏掉整次改写。实测（.cache/probe-ctime.md）这种覆写后 ctimeMs 仍前进。
 *
 * 夹具沿用 fixes-20261128-0352.test.mjs 的写法（独立 HOME，避免用例互相污染）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { scanSessions, readSessionFile, isUnchanged } from '../lib/health.js';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'knight-t5-'));
const WS = '--fixture--';

test.after(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
});

function turnStart(turn) {
  return JSON.stringify({ type: 'turn/start', data: { turn } });
}

function turnLine(turn, text = '这一轮写点正常内容，用来验证身份绑定与帧计数。') {
  return JSON.stringify({
    type: 'assistant/message',
    data: { turn, message: { content: [{ type: 'reasoning', text }] } },
  });
}

function frame(turn, text) {
  return zlib.zstdCompressSync(Buffer.from(turnStart(turn) + '\n' + turnLine(turn, text) + '\n', 'utf8'));
}

function sessionFile(id) {
  return path.join(HOME, 'sessions', WS, id, 'session.v4.jsonl.zstd');
}

function writeFrames(id, frames) {
  const dir = path.join(HOME, 'sessions', WS, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(sessionFile(id), Buffer.concat(frames));
}

function appendBuf(id, buf) {
  fs.appendFileSync(sessionFile(id), buf);
}

/**
 * 把 mtime 钉到一个整秒时间戳上。
 *
 * 为什么不「读出来再恢复到原值」：mtimeMs 是带小数的浮点（如 1795831768423.7026），
 * 经 sec + nsec/1e9 往返会丢最后几位，恢复后差 0.0002ms，测试就永远不精确。
 * 钉一个整秒值（nsec 恒为 0）则往返无损，两次设出来的 mtimeMs 严格相等，
 * 这样「size / ino / mtime 全同、只有 ctime 变了」才是真的被构造出来。
 */
function setMtime(file, ms) {
  const sec = Math.floor(ms / 1000);
  fs.utimesSync(file, sec, sec);
}

/** 取出某个会话这一轮的帧级账（先断言存在，别让 undefined 静默通过）。 */
function framesOf(out, id) {
  const row = (out.frames || []).find((f) => f.id === id);
  assert.ok(row, 'frames 里必须有这个文件的本轮账');
  return row;
}

// ---------- ① isUnchanged：四个字段各自都要能触发「变了」 ----------

test('isUnchanged 四个字段各自触发重扫；ctime 缺值时跳过该字段', () => {
  const base = { ino: 11, size: 100, mtimeMs: 1000, ctimeMs: 2000 };
  assert.equal(isUnchanged(base, { ...base }), true, '四字段全同 → 可复用');
  assert.equal(isUnchanged(base, { ...base, ino: 12 }), false, '换了文件身份（ino）→ 必须重扫');
  assert.equal(isUnchanged(base, { ...base, size: 101 }), false, '长度变了 → 必须重扫');
  assert.equal(isUnchanged(base, { ...base, mtimeMs: 1001 }), false, 'mtime 变了 → 必须重扫');
  // ctime 补的是「同 inode + 同 size + mtime 被精确恢复」的覆写缺口。
  assert.equal(isUnchanged(base, { ...base, ctimeMs: 2001 }), false, 'ctime 变了 → 必须重扫');
  // 升级后首轮 / 老快照没有 ctimeMs：这时不参与比较，否则会把一切判成变了而全量重解。
  assert.equal(isUnchanged({ ino: 11, size: 100, mtimeMs: 1000 }, { ...base }), true, '旧状态无 ctimeMs 时跳过该字段');
  assert.equal(isUnchanged(null, base), false, '没有上一轮状态 → 不算没变');
});

// ---------- ② readSessionFile：一个 fd 定身份、读字节、复核 ----------

test('readSessionFile 读到的字节与记下的尺寸出自同一个 fd', () => {
  const id = 'fd-basic';
  writeFrames(id, [frame(1), frame(2)]);
  const file = sessionFile(id);
  const disk = fs.readFileSync(file);

  const got = readSessionFile(file);
  assert.equal(got.buf.length, got.size, 'buf 长度必须等于记下的 size');
  assert.equal(got.size, disk.length, 'size 就是磁盘上的实际字节数');
  assert.deepEqual(got.buf, disk, '读到的就是完整内容');
  assert.equal(typeof got.ino, 'number');
  assert.equal(got.ino, fs.statSync(file).ino, '身份来自同一个 fd');
});

test('readSessionFile 的 wantBytes 返回 false 时只取身份，零字节 IO', () => {
  const id = 'fd-identity-only';
  writeFrames(id, [frame(1), frame(2)]);
  const file = sessionFile(id);
  const disk = fs.readFileSync(file);

  let asked = 0;
  const got = readSessionFile(file, {
    wantBytes: (st) => {
      asked += 1;
      assert.equal(st.size, disk.length, '回调拿到的就是 fstat 的身份');
      return false;
    },
  });
  assert.equal(asked, 1, '只问一次');
  assert.equal(got.buf, null, '不读字节时 buf 必须是 null（unchanged 分支靠这个判）');
  assert.equal(got.size, disk.length, '尺寸照样准确');
});

test('读到一半被追加：按首见尺寸截断，size 与字节仍然同源', () => {
  const id = 'fd-appended-mid';
  writeFrames(id, [frame(1), frame(2)]);
  const file = sessionFile(id);
  const before = fs.readFileSync(file);
  const sizeBefore = before.length;

  // 关键时序：wantBytes 在 fstat 之后、readFileSync 之前执行——正好模拟「活跃会话正在追加」。
  const got = readSessionFile(file, {
    wantBytes: () => {
      appendBuf(id, frame(3));
      return true;
    },
  });

  assert.equal(got.size, sizeBefore, '记下的尺寸是首见那一刻的尺寸');
  assert.equal(got.buf.length, sizeBefore, '字节也必须是首见尺寸，不能把后来的追加算进这一轮');
  assert.deepEqual(got.buf, before, '拿到的就是首见那一刻的前缀内容');
  assert.ok(fs.statSync(file).size > sizeBefore, '磁盘上确实变长了');
});

test('读到一半被截短：整份重读，最终 size 与字节仍出自同一个版本', () => {
  const id = 'fd-truncated-mid';
  writeFrames(id, [frame(1), frame(2), frame(3)]);
  const file = sessionFile(id);
  const keep = Buffer.concat([frame(1), frame(2)]);

  let call = 0;
  const got = readSessionFile(file, {
    wantBytes: () => {
      call += 1;
      // 第一次进回调时把文件截短：随后 readFileSync(fd) 读到的会短于首见尺寸。
      if (call === 1) fs.writeFileSync(file, keep);
      return true;
    },
  });

  assert.equal(call, 2, '发现被截短后必须重读一次');
  assert.equal(got.size, keep.length, '最终尺寸取的是重读那一版的 fstat');
  assert.equal(got.buf.length, got.size, '字节与尺寸必须同源');
  assert.deepEqual(got.buf, keep, '读到的是截短后的完整内容');
});

test('readSessionFile 读不了时抛出，调用方好归到 unreadable', () => {
  const missing = path.join(HOME, 'sessions', WS, 'fd-missing', 'session.v4.jsonl.zstd');
  assert.throws(() => readSessionFile(missing), /ENOENT|no such file/i);
});

// ---------- ③ scanSessions：stat 之后、读之前换文件，必须按真实身份判 ----------

test('列文件之后被换成另一个文件（新 ino）：本轮必须全量重解，不能按旧身份续解', () => {
  const id = 'swap-after-stat';
  const twin = path.join(HOME, 'sessions', WS, id, 'session.v4.twin.zstd');

  // 第一轮：文件里两帧，缓存记下「两帧的偏移与前缀指纹」。
  writeFrames(id, [frame(1), frame(2)]);
  const files = new Map();
  const r1 = scanSessions({ home: HOME, files });
  assert.equal(framesOf(r1, id).framesDecoded, 2, '首轮全量解两帧');
  const prevIno = files.get(id).ino;
  const prevOffset = files.get(id).offset;

  // 第二轮开始前：原文件被追加一帧（list 的 stat 会看到更大的 size），
  // 同时另有一个「前缀相同、尾帧不同」的替身文件（不同 ino）——模拟 list 之后被整体替换。
  const third = frame(3, '这一轮换成另一份内容，长度与前缀都要对上，才能测出身份判据。');
  appendBuf(id, frame(3));
  fs.writeFileSync(twin, Buffer.concat([frame(1), frame(2), third]));
  const twinBuf = fs.readFileSync(twin);
  const twinIno = fs.statSync(twin).ino;
  assert.notEqual(twinIno, prevIno, '替身必须是另一个文件身份');

  // 注入读盘：对这个会话返回替身的字节与身份（真进程里同步代码之间没有插入点，只能靠注入造时序）。
  const readSession = (file, opts) => (file === sessionFile(id) ? readSessionFile(twin, opts) : readSessionFile(file, opts));
  const r2 = scanSessions({ home: HOME, files, readSession });

  // 身份变了 → 不能续解，必须从头解替身的全部三帧。
  // 反例（用 list 阶段的 item.ino 判 sameFile）会认为「还是同一个文件、长了」，
  // 前缀指纹又对得上（替身前缀就是原文件前两帧），于是从旧 offset 续解，本轮只解 1 帧。
  assert.equal(framesOf(r2, id).framesDecoded, 3, '换了文件身份必须全量重解（旧写法在这里只解 1 帧）');
  assert.equal(files.get(id).ino, twinIno, '缓存里存的必须是实际读到的那个身份');
  assert.equal(files.get(id).size, twinBuf.length, '缓存里的 size 必须是实际读到的字节数');
  assert.ok(files.get(id).offset > prevOffset, '新版本全部解完，偏移跟着前进');
});

// ---------- ④ ctime 补「同 inode + 同 size + mtime 恢复」的覆写 ----------

test('同 inode、同 size、mtime 精确恢复的覆写，靠 ctime 抓出来', async () => {
  const id = 'overwrite-same-size';
  writeFrames(id, [frame(1), frame(2)]);
  const file = sessionFile(id);
  // mtime 先钉到一个整秒值（必须是最近时间，否则会被 maxAgeDays 过滤掉）。
  // 钉整秒是为了可复现：下面覆写后再钉回同一个值，两次 mtimeMs 才能严格相等。
  const pinned = Math.floor(Date.now() / 1000) * 1000;
  setMtime(file, pinned);
  const before = fs.statSync(file);
  const files = new Map();
  const r1 = scanSessions({ home: HOME, files });
  assert.equal(framesOf(r1, id).framesDecoded, 2);

  await new Promise((r) => setTimeout(r, 60));

  // 等长覆写：长度一模一样，mtime 改回原值——只看 size/mtime 会判成「没变」。
  const junk = Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(before.size - 4, 0x5a)]);
  assert.equal(junk.length, before.size, '覆写内容必须等长');
  fs.writeFileSync(file, junk);
  setMtime(file, pinned);
  const after = fs.statSync(file);

  assert.equal(after.size, before.size, '长度没变');
  assert.equal(after.ino, before.ino, '还是同一个 inode（截断写不换 inode）');
  assert.equal(after.mtimeMs, before.mtimeMs, 'mtime 已精确恢复');
  assert.notEqual(after.ctimeMs, before.ctimeMs, 'ctime 必须前进（内核记元数据改动，用户态改不回去）');

  const r2 = scanSessions({ home: HOME, files });
  // 反例（unchanged 不比 ctime）在这里会零解压、changed 保持 0，整个覆写被漏掉。
  assert.equal(r2.changed, 1, '同 inode 同 size 的覆写也必须被发现并重扫');
  const f2 = framesOf(r2, id);
  assert.equal(f2.framesDecoded, 0, '覆写成垃圾后一帧都解不出——本轮解压帧数就是 0');
  assert.equal(files.get(id).ctimeMs, after.ctimeMs, '缓存里的 ctime 跟着更新');
});

// ---------- ⑤ 纯追加仍走增量（别为保同源退回每轮全量） ----------

test('纯追加一帧仍只解新增的那一帧，不能退回全量重扫', () => {
  const id = 'append-still-incremental';
  writeFrames(id, [frame(1), frame(2)]);
  const files = new Map();
  const r1 = scanSessions({ home: HOME, files });
  assert.equal(framesOf(r1, id).framesDecoded, 2);

  appendBuf(id, frame(3));
  const r2 = scanSessions({ home: HOME, files });
  assert.equal(r2.changed, 1);
  assert.equal(framesOf(r2, id).framesDecoded, 1, '纯追加只解 1 帧');
  assert.equal(framesOf(r2, id).decodedTotal, 3, '累计值跟着涨到 3');
});

test('文件没动就零字节 IO：本轮解压 0 帧且缓存原样复用', () => {
  const id = 'unchanged-zero-frames';
  writeFrames(id, [frame(1), frame(2)]);
  const files = new Map();
  scanSessions({ home: HOME, files });
  const snap = { ...files.get(id) };

  const r2 = scanSessions({ home: HOME, files });
  assert.equal(r2.changed, 0, '没动就不该重解');
  assert.equal(framesOf(r2, id).framesDecoded, 0, '本轮零解压');
  assert.equal(files.get(id).offset, snap.offset, '偏移不动');
  assert.equal(files.get(id).prefixCrc, snap.prefixCrc, '前缀指纹必须原样保留（丢掉下轮就会白白全量重扫）');
  assert.equal(files.get(id).ctimeMs, snap.ctimeMs);
});

// ---------- ⑥ 读不了盘：仍未变更的旧状态不能被「同源改造」搞丢 ----------

test('读盘失败仍记 unreadable，且不去动缓存里的身份', () => {
  const id = 'unreadable-keeps-state';
  writeFrames(id, [frame(1), frame(2)]);
  const files = new Map();
  scanSessions({ home: HOME, files });
  const snap = { ...files.get(id) };

  // 注入读盘失败，模拟文件在 list 之后被删掉。
  const readSession = () => {
    const e = new Error('gone');
    e.code = 'ENOENT';
    throw e;
  };
  const r2 = scanSessions({ home: HOME, files, readSession });
  const bad = r2.failed.find((f) => f.id === id);
  assert.ok(bad, '读不了必须出现在失败摘要里');
  assert.equal(bad.reasonCode, 'unreadable');
  assert.equal(files.get(id).ino, snap.ino, '身份不能被失败的那一轮改掉');
  assert.equal(files.get(id).offset, snap.offset, '偏移也不能动');
});
