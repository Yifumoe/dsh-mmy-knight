/**
 * FIND-1 / FIND-2 行为锁定测试（2026-11-28，0.3.1 之后）。
 *
 * 这两条是复审时记下的既有检测债，语义暂不改，但先把「现在到底是什么行为」锁住，
 * 免得以后动判据时悄悄变了却没人发现。
 *
 * FIND-1 中途转英文（2026-12-06 M-04 已修）：旧判据用全文比例
 *   chars >= MIN_CHARS(200) && latin >= MIN_LATIN(150) && cjk / chars < MAX_CJK_RATIO(0.05)
 * 中段写英文、后面又切回中文时会被稀释，永远过不了 5% 阈值；中文越多越检不出。
 * 现在改为尾部窗口判定（最近 3000 字符，末 800 字符再看一次），下面锁住新口径。
 *
 * FIND-2 未闭合围栏内代码不剥：stripCode 的 /```[\s\S]*?```/g 要求围栏配对，
 * 流到一半还没闭合时，围栏里的代码会整段进复读判据。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { guardStream } from '../lib/thinking.js';
import { stripCodeTail } from '../lib/repeat.js';

const ZH = '这是一个中文句子用来凑长度测试语言守卫的检出行为我们继续写更多的中文内容让比例达到阈值';
const EN = 'This is an English sentence used to inflate the latin character count so that the ratio drops below the threshold. ';
const zh = (n) => { let s = ''; while (s.length < n) s += ZH; return s.slice(0, n); };
const en = (n) => { let s = ''; while (s.length < n) s += EN; return s.slice(0, n); };

function newState() {
  return { turn: new Map(), flagged: new Map(), lastSteer: new Map() };
}

async function* deltas(text, size) {
  for (let i = 0; i < text.length; i += size) {
    yield { type: 'reasoning-delta', text: text.slice(i, i + size) };
  }
}

/** 跑真实 guardStream，返回是否被判为英文思考。 */
async function detected(text, { deltaSize = 200 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'knight-find-'));
  const state = newState();
  const opts = { cacheDir: dir };
  try {
    for await (const _ of guardStream(deltas(text, deltaSize), 'sess-find', opts, state)) {
      /* 只关心副作用，不关心流本身 */
    }
    return state.flagged.get('sess-find') === true;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('FIND-1：纯英文能被检出（判据本身没坏）', async () => {
  assert.equal(await detected(en(4000)), true);
});

test('FIND-1：中文前缀 3000 后再接英文 40000 —— 尾部窗口能检出', async () => {
  assert.equal(await detected(zh(3000) + en(40000)), true);
});

test('FIND-1：中文 200 字 + 英文 800 字 —— 整体比例仍偏中文，但尾部判英文', async () => {
  assert.equal(await detected(zh(200) + en(800)), true);
});

test('FIND-1：中段写 2000 字英文再切回中文 —— 英文段当时就会被检出', async () => {
  assert.equal(await detected(zh(3000) + en(2000) + zh(20000)), true);
});

test('FIND-1：中文 20000 后再接英文 40000 —— 中文占比 33%，但尾部仍是英文', async () => {
  assert.equal(await detected(zh(20000) + en(40000)), true);
});

test('FIND-1：不同 delta 切分下结论一致', async () => {
  const text = zh(3000) + en(40000);
  const a = await detected(text, { deltaSize: 200 });
  const b = await detected(text, { deltaSize: 1000 });
  const c = await detected(text, { deltaSize: 7777 });
  const d = await detected(text, { deltaSize: text.length });
  assert.deepEqual([a, b, c, d], [true, true, true, true]);
});

test('FIND-2：闭合围栏内的代码被剥掉', () => {
  const text = 'before\n```js\nconst a = 1;\nconst b = 2;\n```\nafter';
  const out = stripCodeTail(text).replace(/\s+/g, ' ').trim();
  assert.equal(out, 'before after');
});

test('FIND-2：未闭合围栏内的代码不进入复读判据', () => {
  const text = 'before\n```js\nsecret code line here';
  const out = stripCodeTail(text);
  assert.equal(out.trim(), 'before');
});

test('FIND-2：围栏闭合标记横跨 delta 时，终态与整段一致', () => {
  const closed = 'before\n```js\nconst a = 1;\nconst b = 2;\n```\nafter';
  const whole = stripCodeTail(closed).replace(/\s+/g, ' ').trim();
  for (const size of [5, 7, 11, 20, 40]) {
    let last = '';
    for (let i = 0; i < closed.length; i += size) {
      last = stripCodeTail(closed.slice(0, Math.min(closed.length, i + size)));
    }
    assert.equal(String(last).replace(/\s+/g, ' ').trim(), whole, 'delta=' + size);
  }
});