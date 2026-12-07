/**
 * 0.3.7：熔断交接文案的能力探测（三态 + 裸名优先 + 命名空间消歧）。
 *
 * 判据来源：Codex 2026-11-29 回信——「确认本轮有工具才点名，缺失或未知时只给文字交接」；
 * 裸名与命名空间名同时出现优先裸名；多个命名空间候选无法消歧时也走手动。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handoffNotice } from '../lib/repeat.js';
import { findToolInList, probeToolNames } from '../lib/tool-probe.js';

function payloadWithTools(tools) {
  return { agent: { toolNames: tools } };
}

test('①本轮清单里有 mmy_new_chat → 点名真名', () => {
  const text = handoffNotice(payloadWithTools(['ops_bash', 'mmy_new_chat']));
  assert.match(text, /mmy_new_chat/);
  assert.match(text, /新建会话/);
  assert.doesNotMatch(text, /自行新开会话/);
});

test('②明确空清单 → 不点名，改成请主人自行新开会话', () => {
  const text = handoffNotice(payloadWithTools([]));
  assert.doesNotMatch(text, /mmy_new_chat/);
  assert.match(text, /自行新开会话/);
  assert.match(text, /memory\/交接\.md/);
});

test('③拿不到清单（getter 抛错 / 形状不对 / 什么都没给）→ 同样降级', () => {
  const throwing = {
    get agent() {
      throw new Error('宿主拒绝访问');
    },
  };
  for (const payload of [undefined, null, {}, throwing]) {
    const text = handoffNotice(payload);
    assert.doesNotMatch(text, /mmy_new_chat/, 'unknown 时绝不能点名');
    assert.match(text, /自行新开会话/);
  }
});

test('④清单里只有命名空间形态且唯一 → 用清单里那个完整名字', () => {
  const text = handoffNotice(payloadWithTools(['pkg__mmy_new_chat']));
  assert.match(text, /pkg__mmy_new_chat/);
  assert.doesNotMatch(text, /自行新开会话/);
});

test('⑤裸名与命名空间同时出现 → 优先裸名', () => {
  const listed = new Set(['vendor.mmy_new_chat', 'mmy_new_chat']);
  assert.equal(findToolInList(listed, 'mmy_new_chat'), 'mmy_new_chat');
});

test('⑥多个命名空间候选无法消歧 → 不点名（宁可手动）', () => {
  const listed = new Set(['vendor.mmy_new_chat', 'other.mmy_new_chat']);
  assert.equal(findToolInList(listed, 'mmy_new_chat'), null);
  const text = handoffNotice({ agent: { toolNames: listed } });
  assert.doesNotMatch(text, /vendor\.mmy_new_chat|other\.mmy_new_chat/);
  assert.match(text, /自行新开会话/);
});

test('⑦探测本身：空清单继续往后面的来源找，不判成「确认没有」', () => {
  // 2026-12-01 改口径：读到空集合只说明「这一层没告诉我」，不代表确认没有。
  // 原实现在第一个非 null 就 return，空数组会把后面真有清单的字段整个盖掉
  // ——第三方复查称的白降级，实测 7 种形状里 5 种中招。
  const listed = probeToolNames({
    toolNames: [],
    tools: { available: ['mmy_new_chat'] },
  });
  assert.ok(listed instanceof Set);
  assert.equal(listed.size, 1, '前面空、后面有，就该拿到后面的（不是空 Set）');
  assert.ok(listed.has('mmy_new_chat'));
});

test('⑦b 所有来源都空 → null（unknown），调用方不猜', () => {
  assert.equal(probeToolNames({ toolNames: [], tools: { available: [] } }), null);
  assert.equal(probeToolNames({}), null);
});

test('⑧播报那套剥前缀规则不适用于开会话：命名空间名原样保留', () => {
  assert.equal(findToolInList(new Set(['vendor.mmy_new_chat']), 'mmy_new_chat'), 'vendor.mmy_new_chat');
});
