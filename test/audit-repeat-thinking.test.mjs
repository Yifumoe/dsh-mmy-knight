import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  analyzeRepeat, bodyThresholds, createFenceCursor, GUARD_LOG_NAME, readGuardRows,
  repeatGuardStats, stripCode, stripCodeTail, trimRepeated,
} from '../lib/repeat.js';
import { classifyThinking, registerThinkingLang } from '../lib/thinking.js';

const ticks = String.fromCharCode(96).repeat(3);

test('修剪只移除命中证据对应的重复行，无法定位时保留原文', () => {
  const unique = Array.from({ length: 33 }, (_, i) => '这是一段保留事实与操作上下文的完整正常文本，第 ' + i + ' 条内容。').join('\n');
  assert.equal(trimRepeated(unique, { kind: 'loop', evidence: '最长连续 20 句' }), unique);
  const long = '发现了可定位的重复句。';
  const prefix = '一二\n一二\n一二\n' + ticks + '\n' + [long, long, long].join('\n') + '\n' + ticks + '\n';
  assert.equal(trimRepeated(prefix + [long, long, long].join('\n'), { kind: 'para', evidence: long }), prefix + long);
});

test('5-7 字短句连续 5 次命中 para，3 次不误伤；长重复仍命中', () => {
  const short = Array(8).fill('好的我知道了').join('\n');
  const line = '这一段需要保留，因为它是经过定位的复读文本。';
  const body = bodyThresholds({ paraMin: 3 });
  // 2026-12-06 T7：5-7 字短句并入 para（need=max(paraMin+2,5)=5），8 连必须命中；
  // 旧断言「短常用句永不触发 para」已被该修复推翻，这里锁新语义。
  const hit = analyzeRepeat(short, { paraMin: 3 });
  assert.equal(hit?.kind, 'para');
  assert.equal(hit?.count, 5);
  assert.equal(analyzeRepeat(Array(3).fill(line).join('\n'), body), null);
  assert.equal(analyzeRepeat(Array(6).fill(line).join('\n'), body)?.kind, 'para');
  assert.equal(bodyThresholds({ paraMin: 0 }).paraMin, 0);
});

test('长结论与短说明的交替不触发 sent/loop，保留纯短真正的交替检测', () => {
  const config = { echoMin: 2, paraMin: 3, sentMin: 5, loopMin: 4, shortRepeatMin: 8 };
  const long = '这一段的结论是把缓存目录改成绝对路径，否则日志会落进安装目录。';
  const text = Array.from({ length: 20 }, () => [long, '就这样吧。']).flat().join('\n');
  assert.equal(analyzeRepeat(text, config), null);
  assert.equal(analyzeRepeat(Array(8).fill(long).join(''), config)?.kind, 'sent');
  assert.equal(analyzeRepeat('甲。\n乙。\n甲。\n乙。\n甲。\n乙。', config)?.kind, 'loop');
});

test('未闭合代码块与字节边界不进入复读判据，行内三反引号不会吞散文', () => {
  const prefix = '已经输出正常文本。\n';
  const open = prefix + ticks + 'js\n' + 'const a = 1;\n'.repeat(2000);
  const tail = '这里是围栏后的文本。';
  const cursor = createFenceCursor();
  assert.equal(stripCodeTail(open, { cursor }).trim(), prefix.trim());
  for (let n = 1; n < ticks.length; n += 1) {
    assert.equal(stripCodeTail(open + ticks.slice(0, n), { cursor }).trim(), prefix.trim());
  }
  assert.equal(stripCodeTail(open + ticks + '\n' + tail, { cursor }).trim().split(/\n+/).join(' '), prefix.trim() + ' ' + tail);
  const inline = '原样保留 ' + ticks + ' 两个标记之间的散文 ' + ticks + ' 尾部';
  assert.equal(stripCode(inline), inline);
});

test('开头围栏、显式日志、堆栈与 JSON 不误判，英文散文仍可检出', () => {
  const code = 'const variableName = computeResultFromInput(config);\n'.repeat(12);
  assert.equal(classifyThinking(ticks + 'js\n' + code).latin, 0);
  assert.equal(classifyThinking('~~~js\n' + code + '~~~').latin, 0);
  const diagnostics = [
    '确认原因。',
    ...Array.from({ length: 4 }, () => 'ERROR Failed to initialize the connection pool and load configuration'),
    'TypeError: Cannot read properties of undefined',
    '    at runner (file:///opt/worker.mjs:129:4)',
    JSON.stringify({ error: 'a nested and lengthy error detail about a broken file', nested: { code: 'failure and validation cannot proceed' } }, null, 4),
  ];
  assert.equal(classifyThinking(diagnostics.join('\n')).english, false);
  assert.equal(classifyThinking(diagnostics.join('\n')).latin, 0);
  assert.equal(classifyThinking(diagnostics.join('\n') + '\nI will verify the next candidate independently. '.repeat(12)).english, true);
});

test('合并重申增加一次仅供行动的提示', async () => {
  const hooks = new Map();
  const ctx = { on: (name, hook) => hooks.set(name, hook) };
  registerThinkingLang(ctx, { thinkingLangGuard: 1, thinkingLangStyle: 1, actionAnchor: 1 });
  const result = await hooks.get('agent/pre-step')(
    { agent: { session: { id: 'nudge-test' } }, turn: 1 },
    async () => ({ kind: 'enter', messages: [] }),
  );
  const text = result.messages[0].content[0].text;
  assert.equal(text.split('无需复述这些提醒').length - 1, 1);
});

test('坏台账卷与无台账可区分，其他完整卷仍可使用', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'knight-guard-errors-'));
  try {
    assert.deepEqual(readGuardRows(dir).readErrors, []);
    fs.mkdirSync(join(dir, GUARD_LOG_NAME));
    assert.match(repeatGuardStats({ cacheDir: dir }), /台账读取失败/);
    fs.writeFileSync(join(dir, GUARD_LOG_NAME + '.1'), JSON.stringify({ kind: 'sent' }) + '\n');
    const rows = readGuardRows(dir);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows.readErrors.map(({ volume, code }) => ({ volume, code })), [{ volume: GUARD_LOG_NAME, code: 'EISDIR' }]);
    assert.match(repeatGuardStats({ cacheDir: dir }), /台账读取不完整/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
