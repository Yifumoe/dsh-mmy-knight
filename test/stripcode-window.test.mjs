import test from 'node:test';
import assert from 'node:assert/strict';

import {
  analyzeRepeat,
  detectTinyLines,
  stripCode,
  stripCodeTail,
  createFenceCursor,
  STRIP_TAIL_FACTOR,
} from '../lib/repeat.js';

/**
 * 尾窗剥离（stripCodeTail）的等价性测试（2026-11-28，0.3.0 性能修复）。
 *
 * 旧路径：analyzeRepeat(stripCode(全文)) —— 剥离全文，再由 analyzeRepeat 内部 tailOf 切 6000 字尾窗。
 * 新路径：analyzeRepeat(stripCodeTail(全文)) —— 先截 STRIP_TAIL_FACTOR×6000 的尾窗
 * （对齐行首、切点落在围栏内则前移到围栏开头），再剥离；剥离后不足 6000 字就继续扩张。
 *
 * 断言两件事：① 剥离结果的尾窗与旧路径逐字符相同；② analyzeRepeat 判定结果完全一致。
 */

/** 与 lib/repeat.js 的 WINDOW_CHARS 同值（该常量未导出，改一处要同步另一处）。 */
const WINDOW = 6000;
const TAIL_SPAN = WINDOW * STRIP_TAIL_FACTOR;

const CFG = {
  echoMin: 2,
  paraMin: 3,
  sentMin: 3,
  loopMin: 4,
  shortRepeatMin: 5,
  maxRunMin: 40,
  nudgeRun: 3,
  tinyRepeatMin: 5,
};

const tail = (text) => (text.length > WINDOW ? text.slice(-WINDOW) : text);
const oldPath = (text, cfg = CFG) => analyzeRepeat(stripCode(text), cfg);
const newPath = (text, cfg = CFG) => analyzeRepeat(stripCodeTail(text), cfg);

/** 核心断言：尾窗一致 + 判定一致。 */
function assertEquivalent(text, label) {
  const legacy = stripCode(text);
  const next = stripCodeTail(text);
  // 更强的不变量：新的剥离结果必须是旧剥离结果的**后缀**（尾窗自然不会变）。
  assert.ok(
    legacy === next || legacy.endsWith(next),
    `${label}：剥离结果应是旧路径的后缀（旧 ${legacy.length} 字 / 新 ${next.length} 字）`,
  );
  assert.equal(
    tail(next),
    tail(legacy),
    `${label}：剥离后的尾窗应与旧路径逐字符一致（旧 ${legacy.length} 字 / 新 ${next.length} 字，原文 ${text.length} 字）`,
  );
  assert.deepEqual(newPath(text), oldPath(text), `${label}：analyzeRepeat 判定应与旧路径一致`);
}

const LINE = '这一段是完整的说明文字，长度足够不当作碎嘴短句，用来把文本撑长。';
const UNIT = '一段正文文字，用来把尾部撑到指定长度。';

/** 普通推理文本，n 行。 */
function filler(n, suffix = '') {
  // 每行整行唯一（同一句在窗口里反复出现会被 sent 判据命中，噪声大）。
  return Array.from({ length: n }, (_, i) => `第 ${i} 行：${LINE}${suffix}`).join('\n');
}

/** 精确 n 字的正文填充。 */
function pad(n) {
  if (n <= 0) return '';
  return UNIT.repeat(Math.ceil(n / UNIT.length) + 1).slice(0, n);
}

/** 闭合围栏块。 */
function fence(lines = 6, lang = 'js') {
  const body = Array.from({ length: lines }, (_, i) => `  const v${i} = compute(${i});`);
  return ['\`\`\`' + lang, ...body, '\`\`\`'].join('\n');
}

/** 未闭合围栏（流式截断时最常见）。 */
function openFence(lines = 6) {
  const body = Array.from({ length: lines }, (_, i) => `  const v${i} = compute(${i});`);
  return ['\`\`\`js', ...body].join('\n');
}

test('尾窗剥离：短文本与旧路径完全一致', () => {
  const texts = [
    '写。\n写。\n写。',
    `${filler(3)}\n${fence(4)}\n${filler(3)}`,
    '见 `lib/repeat.js` 与 `npm run build`，路径 D:/DSH-MMYMOE/dsh-mmy-knight/lib/repeat.js。',
    '',
  ];
  for (const [i, text] of texts.entries()) assertEquivalent(text, `短文本#${i}`);
});

test('尾窗剥离：长文本只在尾部剥离（不作用于全文）', () => {
  const text = filler(1600) + '\n' + fence(8) + '\n' + filler(400);
  const trace = {};
  const next = stripCodeTail(text, { trace });
  assert.ok(text.length > TAIL_SPAN, '样本应明显长于尾窗');
  assert.ok(
    trace.span < text.length / 2,
    `只应扫描尾窗附近（实际 ${trace.span} 字 / 全文 ${text.length} 字）`,
  );
  assert.equal(tail(next), tail(stripCode(text)));
  assert.deepEqual(newPath(text), oldPath(text));
});

test('尾窗剥离：截断点落在围栏内部时前移到围栏开头', () => {
  const block = fence(12);
  const head = filler(200);
  const offsets = [0, 1, 2, 40, Math.floor(block.length / 2), block.length - 2, block.length - 1, block.length];
  for (const offset of offsets) {
    // 让首次切点 cut = |head| + offset，正好落在围栏内部（或边界）。
    const tailLen = TAIL_SPAN - block.length + offset;
    const text = head + '\n' + block + '\n' + pad(tailLen);
    const trace = {};
    stripCodeTail(text, { trace });
    const fenceStart = head.length + 1;
    const fenceEnd = fenceStart + block.length;
    assert.ok(
      trace.firstStart > 0 && trace.firstStart <= fenceEnd + 1,
      `首轮切点应落在围栏起点之前或围栏内（firstStart=${trace.firstStart}，围栏区间 ${fenceStart}–${fenceEnd}）`,
    );
    // 切点原本落在围栏内部时，必须前移到围栏开头的行首，而不是从半截围栏开始剥。
    if (offset < block.length) {
      assert.equal(trace.firstStart, fenceStart, `切点应前移到围栏开头（${fenceStart}），实际 ${trace.firstStart}`);
    }
    assertEquivalent(text, `围栏内切点 offset=${offset}`);
  }
});

test('尾窗剥离：尾部未闭合围栏（含被截断的开头）', () => {
  const head = filler(900);
  for (const delta of [-60, -7, 0, 7, 60, 250]) {
    const text = head.slice(0, head.length + delta) + '\n' + openFence(30) + '\n' + filler(2);
    assertEquivalent(text, `未闭合围栏切点 ${delta}`);
  }
  const text = filler(1200) + '\n' + openFence(20);
  assertEquivalent(text, '尾部未闭合围栏');
});

test('尾窗剥离：围栏剥掉大段内容后仍要扩张到 6000 字尾窗', () => {
  // 中段一个大围栏被整块剥掉，剩下不足 6000 字：新路径必须继续扩张，
  // 否则尾窗会缩水、判定结果可能改变。
  const text = filler(200) + '\n' + fence(900) + '\n' + filler(60);
  const trace = {};
  stripCodeTail(text, { trace });
  assert.ok(trace.rounds >= 2, `应扩张过一次以上（实际 ${trace.rounds} 轮）`);
  assertEquivalent(text, '围栏吞掉大半内容');
});

test('尾窗剥离：行内代码、路径与 4 空格缩进行', () => {
  const rows = [];
  for (let i = 0; i < 400; i += 1) {
    rows.push(`第 ${i} 步读 \`lib/repeat.js\` 里的 \`stripCodeTail\`，路径 D:/DSH-MMYMOE/dsh-mmy-knight/lib/repeat.js`);
    rows.push(`    这是正常段落的缩进行，不该按代码删掉，第 ${i} 行。`);
    rows.push(`    const x${i} = await tools.${i}();`);
  }
  assertEquivalent(rows.join('\n'), '行内代码+缩进');
});

test('尾窗剥离：流式游标逐步推进与全量剥离一致', () => {
  const text = filler(500) + '\n' + fence(40) + '\n' + filler(300) + '\n' + fence(5) + '\n' + filler(120);
  const cursor = createFenceCursor();
  let acc = '';
  for (let i = 0; i < text.length; i += 37) {
    acc += text.slice(i, i + 37);
    const streamed = stripCodeTail(acc, { cursor });
    assert.equal(tail(streamed), tail(stripCode(acc)), `流式第 ${i} 字起应一致`);
    assert.deepEqual(analyzeRepeat(streamed, CFG), analyzeRepeat(stripCode(acc), CFG), `流式判定第 ${i} 字起应一致`);
  }
});

test('尾窗剥离：命中与未命中两类判定都不变', () => {
  const echo = filler(40) + '\n好。\n好。\n好。';
  const loop = filler(40) + '\n' + Array.from({ length: 20 }, () => '做。').join('\n');
  const clean = filler(40) + '\n先看日志。\n再看配置。\n最后重启。';
  for (const [label, text] of [['echo', echo], ['loop', loop], ['clean', clean]]) {
    assertEquivalent(text, `判定样本 ${label}`);
  }
  assert.ok(newPath(echo), '样本本身应命中，否则断言无效');
  assert.equal(newPath(clean), null);
});

test('尾窗剥离：正文 4d 判据（detectTinyLines）的输入同样不变', () => {
  const text =
    filler(30) +
    '\n' +
    Array.from({ length: 12 }, () => '做。').join('\n') +
    '\n' +
    filler(30) +
    '\n' +
    fence(6);
  assert.deepEqual(
    detectTinyLines(stripCodeTail(text), CFG),
    detectTinyLines(stripCode(text), CFG),
    '正文 4d 判据的输入应与旧路径一致',
  );
  // 长文本也一样（尾窗内部才是 4d 真正看的地方）。
  const long = filler(1200) + '\n' + Array.from({ length: 12 }, () => '做。').join('\n');
  assert.deepEqual(detectTinyLines(stripCodeTail(long), CFG), detectTinyLines(stripCode(long), CFG));
});

test('尾窗剥离：伪随机文本 fuzz（200 组）', () => {
  let seed = 20261128;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pieces = [
    () => filler(1),
    () => fence(1 + Math.floor(rnd() * 30)),
    () => openFence(1 + Math.floor(rnd() * 30)),
    () => '见 \`lib/repeat.js\` 与 \`npm run test\`。',
    () => '    const a = 1;',
    () => '    这是一行缩进的正常文字。',
    () => '好。',
    () => '做。',
    () => '',
  ];
  for (let round = 0; round < 200; round += 1) {
    const parts = [];
    const count = Math.floor(rnd() * 40);
    for (let i = 0; i < count; i += 1) parts.push(pieces[Math.floor(rnd() * pieces.length)]());
    assertEquivalent(parts.join('\n'), `fuzz#${round}`);
  }
});

test('尾窗剥离：长文本随机切点 fuzz（60 组，切点常落在围栏内）', () => {
  let seed = 998244353;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  for (let round = 0; round < 60; round += 1) {
    const bigFence = fence(200 + Math.floor(rnd() * 600));
    const head = filler(150 + Math.floor(rnd() * 400));
    const tailLen = Math.floor(rnd() * (TAIL_SPAN + 8000));
    const text = head + '\n' + bigFence + '\n' + pad(tailLen) + '\n' + filler(20);
    assertEquivalent(text, `长文本 fuzz#${round}`);
  }
});
