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

test('⑦探测本身：明确空清单返回空 Set，不继续往更宽的来源找', () => {
  const listed = probeToolNames({
    toolNames: [],
    tools: { available: ['mmy_new_chat'] },
  });
  assert.ok(listed instanceof Set);
  assert.equal(listed.size, 0, '明确空清单就到此为止，别退到全局注册表');
});

test('⑧播报那套剥前缀规则不适用于开会话：命名空间名原样保留', () => {
  assert.equal(findToolInList(new Set(['vendor.mmy_new_chat']), 'mmy_new_chat'), 'vendor.mmy_new_chat');
});
