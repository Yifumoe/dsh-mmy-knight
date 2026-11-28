/**
 * 0.3.5.7 回归：Codex 复核 0.3.5.6 提的三条。
 *
 * ① 播报名字被削：bareNarratorName 以前对点号和 `` 统一 cut+2，
 *    `vendor.mmy_say` 会还原成 `my_say`（清单里根本没有这个名字）。
 * ② pre-step 只赌 agent 一个位置：宿主若把本轮清单挂在 payload 外层，
 *    resolveNarrator(agent ?? ctx) 会判 unknown 而退回纯文字。
 * ③ 巡检单查只回 session：会话不在列表里时「不存在」与「格式不认识」回同一个 null。
 *
 * 行尾：本文件纯 LF（lib/progress.js / lib/thinking.js 也是 LF；lib/health.js 是 CRLF）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveNarrator, buildNudges, NARRATOR_UNKNOWN, NARRATOR_AVAILABLE } from '../lib/progress.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 只有清单、没有任何其它能力的探测对象。 */
function onlyList(names) {
  return { availableTools: names };
}

test('① 第三方命名空间名字不被削：提示里写的必须是清单里真有的名字', () => {
  const n = resolveNarrator(onlyList(['vendor.mmy_say']), {});
  assert.equal(n.state, NARRATOR_AVAILABLE, 'vendor.mmy_say 应判为有播报能力');
  assert.equal(n.tool, 'vendor.mmy_say', '点号只占一个字符，不能像双下划线那样跳两个');

  const n2 = resolveNarrator(onlyList(['pkg__mmy_say']), {});
  assert.equal(n2.tool, 'mmy_say', '双下划线前缀是内置约定，仍还原成裸名');

  const nudges = buildNudges(n);
  assert.ok(nudges.some((t) => t.includes('vendor.mmy_say')), '话术里应点完整可调用名');
  assert.ok(!nudges.some((t) => /(?<![.\w])my_say\b/.test(t.replace(/vendor\.mmy_say/g, ''))), '不该出现被削短的 my_say');
});

test('①b 别名走同一口径：点在提示里的就是别名本身', () => {
  const n = resolveNarrator(onlyList(['local.my_tts']), { narratorTools: ['my_tts'] });
  assert.equal(n.state, NARRATOR_AVAILABLE);
  assert.equal(n.tool, 'local.my_tts', '别名匹配上以后仍要写完整可调用名');
});

test('② pre-step 把 payload 传进去：外层清单也能判 available，缺清单仍判 unknown', async () => {
  const { styleReminder } = await import('../lib/thinking.js');
  const payload = { agent: { session: { id: 's-1' } }, availableTools: ['mmy_say'], step: 2 };
  const fromPayload = resolveNarrator(payload, {});
  assert.equal(fromPayload.state, NARRATOR_AVAILABLE, '外层 payload 的清单必须认');
  assert.ok(styleReminder(fromPayload).includes('mmy_say'), '有名字就该点名');

  const noList = { agent: { session: { id: 's-1' } }, step: 2 };
  const unknown = resolveNarrator(noList, {});
  assert.equal(unknown.state, NARRATOR_UNKNOWN, '两个位置都没有清单 → unknown');
  const text = styleReminder(unknown);
  for (const hard of ['mmy_say', 'qq_send_voice', 'mmy_restart', 'sticker_send']) {
    assert.ok(!text.includes(hard), 'unknown 时不该出现写死的工具名：' + hard);
  }
});

test('②b 真钩子级：清单只挂在外层 payload 上，注入的话术仍要点名', async () => {
  const { registerProgressNudge } = await import('../lib/progress.js');
  const handlers = [];
  registerProgressNudge({ on: (evt, fn) => handlers.push({ evt, fn }) }, { progressNudgeSteps: 3 });
  const fn = handlers.find((h) => h.evt === 'agent/pre-step').fn;
  assert.ok(fn, 'pre-step 钩子必须注册');

  const next = async () => ({ kind: 'enter', messages: [] });
  const silent = { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call' }] } } };
  // agent 身上一个清单字段都没有，清单只在外层 payload——宿主完全可能这么给。
  const bareAgent = { session: { surface: { nodes: [0] }, eventAt: () => silent } };
  let out;
  for (let step = 2; step <= 4; step += 1) {
    out = await fn({ agent: bareAgent, availableTools: ['mmy_say'], step }, next);
  }
  assert.equal(out.messages.length, 1, '攒够步数应注入');
  const text = String(out.messages[0].content?.[0]?.text ?? '');
  assert.ok(text.includes('mmy_say'), '清单在外层 payload 时也必须点名，不能退回纯文字：' + text);
});

test('③c 读文件阶段失败的会话也要说清楚：failed 摘要同样参与 missing', async () => {
  const { createHealthRequestHandler } = await import('../lib/health.js');
  // 读阶段失败进的是 failed 摘要（unreadable），不是 fileIssues——单查不能只看一处。
  const snapshot = {
    at: 1000,
    summary: { total: 0, warn: 0, watch: 0, ok: 0 },
    sessions: [],
    fileIssues: [],
    failed: [{ id: 'session-locked', ws: 'w', reasonCode: 'unreadable', message: 'EACCES: permission denied' }],
    scannedDirs: 1,
  };
  const engine = { build: () => snapshot, scan: () => snapshot, refresh: () => {}, refreshStats: () => ({ inflight: false }), titleCount: () => 0, lastScan: () => null, generation: () => 'g', dispose: () => {} };
  const handler = createHealthRequestHandler({ engine, enabled: () => false, defer: (fn) => fn() });
  let out = null;
  await handler({ method: 'GET', url: '/api/mmy-knight/session-health?sessionId=session-locked' }, { writeHead() {}, end(b) { out = JSON.parse(b); } });
  assert.equal(out.session, null);
  assert.equal(out.missing, 'unreadable', '读不了不等于不存在，不能回 notFound');
});

test('③b 两条读法都要暴露诊断：列表路径也带 fileIssues', async () => {
  const { createHealthRequestHandler } = await import('../lib/health.js');
  const snapshot = {
    at: 1000,
    summary: { total: 0, warn: 0, watch: 0, ok: 0 },
    sessions: [{ id: 'session-ok' }],
    fileIssues: [
      { id: 'session-fmt', ws: 'w', file: 'session.v5.jsonl.zstd', kind: 'unsupportedFormat', reasonCode: 'host-format', version: 5 },
      { id: 'session-bad', ws: 'w', file: 'session.v4.jsonl.zstd', kind: 'readError', reasonCode: 'read-error', code: 'EACCES' },
    ],
    scannedDirs: 3,
  };
  const engine = { build: () => snapshot, scan: () => snapshot, refresh: () => {}, refreshStats: () => ({ inflight: false }), titleCount: () => 0, lastScan: () => null, generation: () => 'g', dispose: () => {} };
  const handler = createHealthRequestHandler({ engine, enabled: () => false, defer: (fn) => fn() });
  let out = null;
  await handler({ method: 'GET', url: '/api/mmy-knight/session-health' }, { writeHead() {}, end(b) { out = JSON.parse(b); } });
  assert.equal(out.fileIssues.length, 2, '列表路径必须带全部文件级诊断');
  assert.equal(out.scannedDirs, 3, '分母也要带，否则用户看不出是几条里有两条坏');
  assert.equal(out.missing, undefined, '列表路径没有单查语义，不该出现 missing');
});

test('③ 巡检单查带出该会话的文件级诊断，并区分不存在与格式不支持', async () => {
  const { createHealthRequestHandler } = await import('../lib/health.js');
  const snapshot = {
    at: 1000,
    summary: { total: 0, warn: 0, watch: 0, ok: 0 },
    sessions: [],
    fileIssues: [
      { id: 'session-fmt', ws: 'w', file: 'session.v5.jsonl.zstd', kind: 'unsupportedFormat', reasonCode: 'host-format', name: 'session.v5.jsonl.zstd', version: 5, expected: 4 },
    ],
    scannedDirs: 1,
  };
  const engine = { build: () => snapshot, scan: () => snapshot, refresh: () => {}, refreshStats: () => ({ inflight: false }), titleCount: () => 0, lastScan: () => null, generation: () => 'g', dispose: () => {} };
  const handler = createHealthRequestHandler({ engine, enabled: () => false, defer: (fn) => fn() });

  const call = async (url) => {
    let out = null;
    const res = { writeHead() {}, end(body) { out = JSON.parse(body); } };
    await handler({ method: 'GET', url }, res);
    return out;
  };

  const fmt = await call('/api/mmy-knight/session-health?sessionId=session-fmt');
  assert.equal(fmt.session, null);
  assert.equal(fmt.missing, 'unsupportedFormat', '格式不支持要说清楚，不能只是一个 null');
  assert.equal(fmt.fileIssues.length, 1, '单查要把这条会话的文件级诊断带出来');
  assert.equal(fmt.fileIssues[0].version, 5);

  const absent = await call('/api/mmy-knight/session-health?sessionId=session-nope');
  assert.equal(absent.session, null);
  assert.equal(absent.missing, 'notFound', '完全没有这个会话 → notFound');
  assert.equal(absent.fileIssues.length, 0);
});
