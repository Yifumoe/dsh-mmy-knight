/** 2026-11-27 P1/P2 修复的隔离用例。
 * 每条只测一个修复点，配置里把其他判据全关掉，避免像之前那样被 para 判据先命中、
 * 测完以为覆盖了其实没覆盖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';

import { analyzeRepeat, bodyThresholds } from '../lib/repeat.js';
import { decodeFrames, healthIntervalMs, readGuardHits, MIN_LINES } from '../lib/health.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'knight-fix-'));
}

/** 只留 maxRun 一条判据，其余全关。 */
const ONLY_MAXRUN = {
  echoMin: 0,
  paraMin: 0,
  sentMin: 0,
  loopMin: 0,
  shortRepeatMin: 0,
  maxRunMin: 10,
};

const SENT = '把这一步的输出写进缓存文件里';

test('maxRun：一行内连续 12 句相同 → 命中 loop（其余判据全关时唯一命中源）', () => {
  const text = Array.from({ length: 12 }, () => SENT).join('。') + '。';
  const hit = analyzeRepeat(text, ONLY_MAXRUN);
  assert.ok(hit, '应命中最长连续句判据');
  assert.equal(hit.kind, 'loop');
  assert.equal(hit.count, 12);
});

test('maxRun：不传 maxRunMin 时同类文本不命中（复现接线前的状态）', () => {
  const text = Array.from({ length: 12 }, () => SENT).join('。') + '。';
  const { maxRunMin, ...without } = ONLY_MAXRUN;
  assert.equal(analyzeRepeat(text, without), null, '没有 maxRunMin 就不该命中');
});

test('maxRun：9 连仍不命中（阈值 10 的边界）', () => {
  const text = Array.from({ length: 9 }, () => SENT).join('。') + '。';
  assert.equal(analyzeRepeat(text, ONLY_MAXRUN), null);
});

test('maxRun：bodyThresholds 也带上了 maxRunMin（正文通道接线）', () => {
  const cfg = bodyThresholds({ paraMin: 3, sentMin: 3, loopMin: 4, shortRepeatMin: 5, tinyRepeatMin: 5, maxRunMin: 10, nudgeRun: 3 });
  assert.equal(cfg.maxRunMin, 10, '正文阈值必须转发 maxRunMin');
  // 用户明确关掉（0）时不能凭空补默认值
  const off = bodyThresholds({ paraMin: 3, sentMin: 3, loopMin: 4, shortRepeatMin: 5, tinyRepeatMin: 5, maxRunMin: 0, nudgeRun: 3 });
  assert.equal(off.maxRunMin, 0);
});

test('分帧：尾部只剩魔数前缀时不推进 next（否则整帧永久丢）', () => {
  const f1 = zlib.zstdCompressSync(Buffer.from('第一帧内容\n', 'utf8'));
  const f2 = zlib.zstdCompressSync(Buffer.from('第二帧内容\n', 'utf8'));
  // 只给第一帧 + 第二帧的前 2 字节（zstd 魔数 28 b5 2f fd 的前半）
  const partial = Buffer.concat([f1, f2.subarray(0, 2)]);
  const r1 = decodeFrames(partial, 0);
  assert.equal(r1.text, '第一帧内容\n', '只应解出第一帧');
  assert.equal(r1.next, f1.length, 'next 必须停在第二帧起点，不能推到末尾');

  // 补齐整帧后从 next 续读，第二帧要能完整解出来
  const full = Buffer.concat([f1, f2]);
  const r2 = decodeFrames(full, r1.next);
  assert.equal(r2.text, '第二帧内容\n');
  assert.equal(r2.next, full.length);
});

test('分帧：完整两帧一次解完', () => {
  const f1 = zlib.zstdCompressSync(Buffer.from('a段\n', 'utf8'));
  const f2 = zlib.zstdCompressSync(Buffer.from('b段\n', 'utf8'));
  const buf = Buffer.concat([f1, f2]);
  const r = decodeFrames(buf, 0);
  assert.equal(r.text, 'a段\nb段\n');
  assert.equal(r.next, buf.length);
});

test('巡检间隔：默认 5 分钟 = 300000ms（不是 60 分钟）', () => {
  assert.equal(healthIntervalMs({}), 300_000);
  assert.equal(healthIntervalMs({ sessionHealthMinutes: 5 }), 300_000);
  assert.equal(healthIntervalMs({ sessionHealthMinutes: 10 }), 600_000);
  // 下限 60 秒
  assert.equal(healthIntervalMs({ sessionHealthMinutes: 0.1 }), 60_000);
});

test('复读台账：从 cacheDir 读（不是 wsDir/.cache）', () => {
  const cache = tempDir();
  const ws = tempDir();
  const now = new Date().toISOString();
  writeFileSync(
    join(cache, 'repeat-guard.jsonl'),
    JSON.stringify({ at: now, sessionId: 'abc123', kind: 'loop', evidence: 'x', count: 3 }) + '\n',
  );
  const hits = readGuardHits(cache, { days: 1 });
  assert.ok(hits.has('abc123'), '应读到 cacheDir 下的台账');
  assert.equal(hits.get('abc123').loop, 1);
  // 传工作区目录读不到（旧行为），确认参数语义已改
  assert.equal(readGuardHits(ws, { days: 1 }).size, 0);
  rmSync(cache, { recursive: true, force: true });
  rmSync(ws, { recursive: true, force: true });
});

test('复读台账：工具循环计数（tool:hit / tool:fused）与流式熔断分开算', () => {
  const cache = tempDir();
  const now = new Date().toISOString();
  writeFileSync(
    join(cache, 'repeat-guard.jsonl'),
    [
      // 只有工具记录：流式两项必须仍为 0
      JSON.stringify({ at: now, sessionId: 's1', tool: 'hit', name: 'read', count: 3 }),
      JSON.stringify({ at: now, sessionId: 's1', tool: 'hit', name: 'read', count: 3 }),
      JSON.stringify({ at: now, sessionId: 's1', tool: 'fused', name: 'read', reason: 'fuse' }),
      // 流式熔断：fused:true 带 kind:'loop'，不是工具记录
      JSON.stringify({ at: now, sessionId: 's1', kind: 'loop', fused: true, count: 10 }),
      JSON.stringify({ at: now, sessionId: 's1', kind: 'loop', recover: 'cooldown-pass' }),
    ].join('\n') + '\n',
  );
  const h = readGuardHits(cache, { days: 1 }).get('s1');
  assert.equal(h.toolHits, 2, 'tool:hit 计 2 次');
  assert.equal(h.toolSuppressed, 1, 'tool:fused 计 1 次');
  assert.equal(h.loop, 2, '流式 kind:loop 仍计 2 次（含 fused:true 那条）');
  assert.equal(h.cooldownPass, 1);
  rmSync(cache, { recursive: true, force: true });
});
