import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyThinking, guardStream, registerThinkingLang, TAIL_WINDOW_CHARS } from '../lib/thinking.js';

// 2026-12-01（Codex 复核 0.3.8 提出）：未闭合 JSON 之后紧跟多行 [ERROR] 日志 / 堆栈时，
// 旧版把未闭合块剩下的行**整段原样拼回**，日志里的字母全部计入 latin——
// 28 字中文思考 + 20 行格式化日志 = latin 2015，被判成英文思考，strict 模式下真的推
// 「用中文重来」。这里既锁判定结果，也锁「到底有没有发出纠正指令」这条真实路径。
const ZH = '我先确认一下这个报错是从哪里抛出来的，然后决定下一步怎么修。';

const JSON_UNCLOSED = [
  '{',
  '  "step": 3,',
  '  "tool": "ops_bash",',
  '  "args": {',
  '    "command": "node tools/session-boot.mjs"',
].join('\n');

/** 标准格式日志：时间戳 + [ERROR] 前缀，后面跟 at 堆栈行。 */
function logFormatted(n) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    out.push('[ERROR] 2026-12-01T00:00:00.000Z Error: failed to read configuration entry ' + i
      + ' expected string but received number');
    out.push('    at readConfig (/app/src/server/config-loader.js:' + (100 + i) + ':23)');
    out.push('    at async loadAll (/app/src/server/bootstrap.js:' + (200 + i) + ':11)');
  }
  return out.join('\n');
}

/** 没有日志格式的长英文（对照组：本来就该算自然语言，不该被剥掉）。 */
function logUnformatted(n) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    out.push('failed to read configuration entry ' + i + ' expected string but received number');
    out.push('this line appears in the middle of a sentence so it stays natural language');
  }
  return out.join('\n');
}

test('未闭合 JSON + 短中文 + 格式化长日志：不该判成英文思考', () => {
  const withJson = classifyThinking(ZH + '\n' + JSON_UNCLOSED + '\n' + logFormatted(20));
  assert.equal(withJson.english, false, '窗口内日志应被剥掉，剩余内容不足以判英文');
  assert.ok(withJson.latin < 100, '剩余 latin 应远低于 MIN_LATIN(150)，实测 ' + withJson.latin);
  // 2026-12-06 T3-01：判定只看尾部 TAIL_WINDOW_CHARS(3000) 字窗口。ZH 在输入头部、
  // 日志把总长顶到 3000 以上后 ZH 落在窗口外，不再计入 cjk——这是新语义，不是中文丢失。
  assert.equal(withJson.cjk, 0, '窗口外的中文不应计入，实测 ' + withJson.cjk);
  assert.ok(withJson.chars <= TAIL_WINDOW_CHARS, '统计只覆盖尾部窗口，实测 ' + withJson.chars);
});

test('中文落在尾部窗口内时仍完整计入（新窗口语义的正向覆盖）', () => {
  const v = classifyThinking(JSON_UNCLOSED + '\n' + logFormatted(20) + '\n' + ZH);
  assert.ok(v.cjk >= 28, '窗口内中文必须完整保留，实测 ' + v.cjk);
  assert.equal(v.english, false);
});

test('对照组：同样的中文与日志、但没有未闭合 JSON，判定一致', () => {
  const plain = classifyThinking(ZH + '\n' + logFormatted(20));
  const witJson = classifyThinking(ZH + '\n' + JSON_UNCLOSED + '\n' + logFormatted(20));
  assert.equal(plain.english, false);
  assert.equal(witJson.english, plain.english, '有没有未闭合 JSON 不该改变判定');
});

test('对照组：无格式长英文仍然判为英文思考（剥日志不能剥掉自然语言）', () => {
  const plain = classifyThinking(ZH + '\n' + logUnformatted(20));
  assert.equal(plain.english, true, '无格式英文属于自然语言，必须仍判英文');
  const withJson = classifyThinking(ZH + '\n' + JSON_UNCLOSED + '\n' + logUnformatted(20));
  assert.equal(withJson.english, true, '未闭合块里的自然语言也要保留');
});

test('合法 JSON 整块排除（既有设计不变）', () => {
  const inside = ['{', '  "note": "这一步先看日志再决定改哪里",', '  "level": 2', '}'].join('\n');
  assert.equal(classifyThinking(inside).cjk, 0, '合法 JSON 是机器输出，整块不计入语言判定');
});

test('未闭合块里的中文说明保留，日志行仍被剥', () => {
  const inside = [
    '{',
    '  "note": "这一步先看日志再决定改哪里，不要急着动手",',
    '[ERROR] 2026-12-01T00:00:00.000Z Error: boom',
    '    at fn (/app/src/a.js:1:2)',
  ].join('\n');
  const v = classifyThinking(inside);
  assert.ok(v.cjk >= 15, '未闭合块内的中文属于自然语言，必须保留，实测 ' + v.cjk);
  // 剩下的 latin 只有 JSON 键名（"note" 4 个字母），日志与堆栈已被剥干净。
  assert.ok(v.latin <= 10, '块内的格式化日志与堆栈仍要剥掉，实测 latin=' + v.latin);
});

/** 最小宿主：记录事件回调，steer 时把消息收进 steered 数组。 */
function makeCtx() {
  const handlers = new Map();
  return {
    handlers,
    on(name, fn) { handlers.set(name, fn); },
  };
}

async function feedStream(handler, sessionId, text, cfg) {
  const chunks = [{ type: 'reasoning-delta', text }];
  async function* upstream() { for (const c of chunks) yield c; }
  const gen = handler({ sessionId }, () => upstream());
  for await (const _ of gen) { /* 消费完流 */ }
  return cfg;
}

async function runStrict(ctx, sessionId, text) {
  const streamHandler = ctx.handlers.get('llm/stream');
  await feedStream(streamHandler, sessionId, text);
  const agent = { session: { id: sessionId }, steered: [], steer(msg) { this.steered.push(msg); } };
  ctx.handlers.get('agent/turn-stopping')({ agent });
  return agent.steered.length;
}

test('strict 纠正路径：未闭合 JSON 后接格式化长日志时，不再真的发出用语纠正', async () => {
  const ctx = makeCtx();
  registerThinkingLang(ctx, {
    thinkingLangGuard: 1, thinkingLangStyle: 0, thinkingLangStrict: 1, actionAnchor: 0,
    outputCompleteness: 0, timeZoneHint: 0, cacheDir: '',
  });
  const steered = await runStrict(ctx, 'json-log-a', ZH + '\n' + JSON_UNCLOSED + '\n' + logFormatted(20));
  assert.equal(steered, 0, '误判已修，不该再推「用中文重来」');
});

test('strict 纠正路径对照：同样内容换成无格式长英文，纠正必须真的发出', async () => {
  const ctx = makeCtx();
  registerThinkingLang(ctx, {
    thinkingLangGuard: 1, thinkingLangStyle: 0, thinkingLangStrict: 1, actionAnchor: 0,
    outputCompleteness: 0, timeZoneHint: 0, cacheDir: '',
  });
  const steered = await runStrict(ctx, 'json-log-b', ZH + '\n' + JSON_UNCLOSED + '\n' + logUnformatted(20));
  assert.equal(steered, 1, '真的英文思考仍要被纠正，证明上一例不是因为纠正通道坏了才 0');
});
