/**
 * 思考语言守卫（2026-11-07 从 mmy-life 迁入 dsh-mmy-knight，2026-11-09 主人要求合并）。
 *
 * 主人原话「思考又变成英文了，我们需要什么才能固定中文思考？写进 AGENTS 和记忆库没有用」。
 *
 * 为什么 AGENTS / 记忆库不管用：
 *   那两条都是一次性的静态上下文，位置在长历史的最前面。上下文一长，模型的思考语言
 *   会被最近的英文内容（工具输出、代码、日志、报错）带跑；每 token 采样只看最近几千字。
 *   所以「写一次就指望它一直生效」在机制上不成立。
 *
 * 这一版用两个宿主级杠杆：
 *   1. `agent/pre-step`（waterfall）：**每一轮**在进入模型的最后一条消息后面追加一句
 *      语言约束。位置最靠后 = 影响力最大，而且不靠模型记性。
 *   2. `llm/stream`：统计 reasoning-delta 的中英比例，命中「英文思考」就记
 *      `.cache/thinking-lang.log`；strict 模式下由 `agent/turn-stopping` 用
 *      `agent.steer(...)` 推一条「用简体中文重新推理」，掐断重来（复用复读拦截
 *      已经验证过的通道）。
 *
 * 边界（诚实说明）：
 *   - 这不是 100% 硬锁。宿主不允许改写冻结的请求体（LOOP 请求 deep-frozen），
 *     所以只能靠「每轮注入 + 检测纠正」，不能像改参数那样强制。
 *   - strict 模式会多花一次生成的 token；默认只对「整段英文思考」触发，且每会话
 *     10 分钟最多纠正一次，避免烧钱。
 *   - 判定前会剥掉代码块/行内代码/路径，避免把「读日志时的英文」当成英文思考。
 */

import fs from 'node:fs';
import { join } from 'node:path';

import { createUserMessage } from '@deepseek-ai/dsh-llm';

// 播报能力三态（2026-11-29 0.3.5.6 ③）：交流习惯文案要按「本轮有没有播报工具」现算，
// 不能把本机工具名写死——插件会分发给别人装。progress.js 不反向依赖本文件，无循环引用。
import { resolveNarrator } from './progress.js';
import { openFenceStart, stripCode } from './repeat.js';

/** 每轮注入的语言约束。短、具体、可执行，别写成道德劝说。 */
const LANG_REMINDER =
  '［每轮重申·语言］你的推理过程（thinking / reasoning）必须用简体中文书写——' +
  '工具输出、代码、日志、报错里的英文不影响这条约束，读英文材料，用中文推理。';


/**
 * 每轮注入的交流习惯（语音 / 表情 / 重启），与语言约束分开开关。
 *
 * 2026-11-29 0.3.5.6 ③：原来这里是写死 `mmy_say` / `sticker_send` / `qq_send_voice` / `mmy_restart`
 * 四个名字的常量。插件是要分发出去给别人装的，那些工具在别人机器上可能根本不存在，
 * 写死名字等于每轮教模型去调一个不存在的工具。现在按 resolveNarrator 的能力三态现算：
 *   - 确认本轮有播报能力 → 点名那个工具；
 *   - 确认没有 / 能力未知（宿主不给清单）→ 只描述「有就用、没有就写一句话文字进展」，不点任何名字；
 *   - 有外部副作用的动作（重启、QQ 语音条）一律不点具体工具，只说「用宿主提供的方式」，
 *     也绝不改成「找一个类似工具」——那会诱导它乱调有副作用的接口。
 * 措辞统一用「尝试播报」而不是「播报」：TTS 可能失败，不承诺一定能出声。
 * @param {object} [narrator] resolveNarrator 的结果；不传按「能力未知」处理（不点名）
 */
export function styleReminder(narrator) {
  const tool = narrator?.available ? narrator.tool ?? 'mmy_say' : null;
  const voice =
    tool === null
      ? '①关键节点尝试出声播报，别闷头干活；有语音能力就用，没有就用一句话写清进展。'
      : `①关键节点用 ${tool} 尝试出声播报，别闷头干活；播不出就用一句话写清进展。`;
  return (
    '［每轮重申·交流］' +
    voice +
    '②正文先念朗读版再打字，有表情包能力就配一张（用当轮链接，别复用旧的）。' +
    // t3-F7，2026-12-06：瘦身后丢了动作对象，补回「别再用播报工具重念同一段」。
    '③QQ 语音条别再念同一段（别再用播报工具重念一遍），电脑和手机各响一次。' +
    '④重启 DSH 用宿主提供的方式（直接关 GUI 或杀进程不会往会话排消息）。' +
    // 2026-11-11 传染面审计 H1 + 设计评估 3.3：原文案一次列全 5 个原词，且注入在每轮消息末尾
    // （位置最靠后 = 影响力最大），等于每轮做一次最强 priming；事故会话里模型引用这类字样 128 次，
    // 一边念一边继续写。改成纯动作指令，不出现任何退化词，也不再提「完整句子」。
    // 2026-12-06 M-05：五项合计从 743 字符压到 600 以内，语义与守卫判据不变。
    '⑤别用动作标记凑节奏：判断完直接进下一步，需要说明就一句话写清做什么、预期什么结果。'
  );
}

/**
 * 每轮注入的「行动锚」（2026-11-17 生成侧干预）。
 * 起因：4d 与熔断都只在退化发生后拦截，7 天仍 59 次；交流习惯里的「动作标记」那条只说「别用动作标记凑节奏」，
 * 太笼统。这里把「一步只做一件事、调用工具前不加引导句」写成可执行约束——位置在消息末尾，
 * 每轮生效，不靠模型记性。措辞不出现任何复读原词（避免 priming，见 2026-11-11 传染面审计）。
 */
export const ACTION_REMINDER =
  '［每轮重申·行动］一步只做一件事，说了就立刻做：调用工具前不写引导语；' +
  '拿到结果直接下一步，不复述、不重复，没下一步就收尾。';

/**
 * 每轮注入的「输出完整度」（2026-11-17 生成侧干预）。
 * 起因：会话压缩后，压缩摘要成为风格锚点，回复越写越短——只留结论、砍掉验证步骤与中间推论，
 * 被 tools/session-health.mjs 判为退化（3a6fadbb T171/T172 连续短行占比 > 0.15）。
 * 主人当场纠正「不缺 token，为什么省」。这里把「结论 + 依据 + 过程」写成可执行约束，
 * 位置放在每轮重申最末尾（影响力最大），用来顶住摘要带来的短锚点。
 * 措辞不出现任何复读原词，避免 priming（沿用 2026-11-11 传染面审计的规矩）。
 */
export const COMPLETE_REMINDER =
  '［每轮重申·完整度］回复要结论、依据、过程齐全：先结果，再依据（工具输出、实测数字、行号），' +
  '再过程（查了什么、为什么这么判、还差什么）。' +
  // t3-F6，2026-12-06：progress 的过程提醒要求「简短、正文可省」，与这条「短回答是退化信号」
  // 同轮出现会互相抵消。这里写清优先级：过程提醒要求简短时，结论与依据仍不能省。
  '别为利落砍验证步骤与不确定项——短回答是退化信号；过程提醒要求简短时，结论与依据仍不能省。';

/**
 * 每轮注入的时区基准（2026-11-26 主人要求「往每轮重申里加一个 utc+8 时区固定」）。
 * 起因：会话里出现过把 UTC 当本地时间、日期换算错位——模型没有自己的钟，
 * 只能靠每轮给出一个带时区的当前时间当锚。时间在注入时现算，所以每一轮都是新的。
 */
export function tzReminder(now = new Date()) {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(now);
  return (
    '［每轮重申·时区］时间基准 UTC+8（Asia/Shanghai），现在是 ' +
    parts +
    '（UTC+8）。没标时区的一律按 UTC+8 理解，换算要标明。'
  );
}

const STRICT_STEER =
  '［语言纠正］刚才这一步的推理写成了英文。请改用简体中文重新推理，然后继续未完成的任务；' +
  '已经做完的部分不用重做。';

/** 判定阈值：去掉代码后至少这么多字符才判，避免短思考误伤。 */
const MIN_CHARS = 200;
/** 拉丁字母至少这么多，才算「真的在用英文写」。 */
const MIN_LATIN = 150;
/** 中文字符占比低于这个值，判为英文思考。 */
const MAX_CJK_RATIO = 0.05;
/**
 * 判定只看「最近这么长的自然语言」（2026-12-06 T3-01 / M-04）。
 *
 * 全文比例判据会被前文中文稀释：中文 2 万字之后整段转英文，中文占比仍有 33%，
 * 永远过不了 5% 阈值。改成只判尾部窗口后，「最近确实在写英文」才会触发。
 * 取 3000 字：约一屏推理，足够稳定；更短会把夹术语的中文段误判，更长又会被前文稀释。
 */
export const TAIL_WINDOW_CHARS = 3000;
/** 末尾再抽这么长判一次，专抓「中文开头、后面整段转英文」；800 字约一段话。 */
const TAIL_FOCUS_CHARS = 800;
/** 在窗口之前多看的距离，用来找「窗口切点之前打开、窗口内仍未闭合」的代码围栏。 */
const FENCE_LOOKBACK_CHARS = 2000;
/** 判定只用尾部缓冲；留 2 倍余量，避免每个 delta 都切一次字符串。 */
const TAIL_BUFFER_CHARS = TAIL_WINDOW_CHARS + FENCE_LOOKBACK_CHARS;
/** 同一会话两次强制纠正的最小间隔。 */
const STEER_INTERVAL_MS = 10 * 60 * 1000;
/**
 * 没有 sessionId 时的日志节流（t3-F8，2026-12-06）：原来模块级布尔只记一次，首个缺
 * sessionId 的辅助流会把之后主流缺失的诊断也吞掉。改成 60 秒一记，既保留诊断又不刷屏。
 */
let noSessionLoggedAt = 0;
const NO_SESSION_LOG_INTERVAL_MS = 60_000;

/**
 * 检查点节奏（2026-11-28 0.3.0）：以前是「每涨 200 字就对全文重扫一遍」，
 * 而 classifyThinking 内部对整段文本跑两次全文正则 + stripCodeForLang，
 * 所以总成本是 O(n²)。实测 12 万字思考累计 773.6 ms，且同步阻塞在 llm/stream 上。
 *
 * 改成几何扩步：前 CHECK_KEEP 个检查点仍按 CHECK_STEP 字（覆盖开头最容易跑偏的阶段），
 * 之后步长 ×CHECK_GROWTH。
 *
 * 实测（2026-11-28 探针，按真实 guardStream 跑，累计扫描字符数 / 正文长度）：
 *   30k → 99172 = 3.31 倍，15 个检查点
 *   120k → 380207 = 3.17 倍，18 个检查点
 *   500k → 1536505 = 3.07 倍，21 个检查点
 * 倍数随长度缓慢下降并收敛（线性 = 常数倍），同口径旧方案是 75 / 300 / 1250 倍（平方增长）。
 * 流式实测耗时：10k 2.7ms、30k 4.7ms、120k 14.8ms、500k 74.7ms（旧方案 120k 为 773.6ms）。
 *
 * 代价（明确接受）：短暂的英文前缀可能被后续中文稀释而漏报——
 * 几何步长会跳过中间点，不同 delta 切分下的触发点也不完全相同。
 * 换掉的是 O(n²) 的确定开销，因为语言守卫每轮都在跑，而误判只是少纠正一次。
 */
export const CHECK_STEP = 200;
export const CHECK_KEEP = 5;
export const CHECK_GROWTH = 1.6;

/**
 * 推进到下一个检查点。抽成纯函数是为了能直接测「节奏」，不必去数内部调用次数。
 * @param {number} length 当前累计字符数
 * @param {number} step 当前步长
 * @param {number} checks 已经做过的检查次数
 */
export function nextCheckpoint(length, step, checks) {
  const nextChecks = checks + 1;
  const nextStep = nextChecks > CHECK_KEEP ? Math.round(step * CHECK_GROWTH) : step;
  return { nextCheckAt: length + nextStep, step: nextStep, checks: nextChecks };
}

/**
 * 未闭合围栏的判定口径（2026-11-28 0.3.4.1，五路审计 H-1）。
 *
 * 为什么需要：`stripCodeForLang` 靠成对的三反引号剥围栏，而**流式过程中围栏必然是未闭合的**。
 * 于是代码块的每个字母都计入 latin，中文散文 + 一段 JS 就被判成「英文思考」，
 * strict 模式下真的打断生成，还告诉用户「刚才这一步的推理写成了英文」——与实际内容不符。
 * 实测（.cache/audit-034/probe-x-codeblock.mjs）：24 组「中文 + 5/10/20/40/80 行 JS + 中文」
 * 里 9 组真的 steer；前缀中文越多命中率越低（0 字 7/7 → 200 字 0/7）。
 *
 * 口径（Codex 复核定）：围栏打开时，只拿围栏之前的自然语言判定，**不因为围栏打开就整轮不判**；
 * 围栏闭合后自然恢复全文判定；流结束仍未闭合时同样不把围栏内代码当散文。
 * 所以 stripCodeForLang 会返回「第一个未闭合围栏」之前的那段；没有未闭合围栏就按全文判定。
 *
 * 按行首定界（而不是全文找三反引号）：行内出现的三反引号不算开围栏，
 * 同时支持 ``` 与 ~~~ 两种围栏（审计 F-4 提到波浪线围栏不被 stripCode 剥离）。
 */
/** 未闭合围栏的切分由 stripCodeForLang → openFenceStart 完成（原 cutOpenFence 2026-12-06 T3-03 删除）。 */

const LOG_LINE = /^\s*(?:(?:\d{4}-\d\d-\d\d[T ][\d:.,+-]+Z?|[\d:.]{8,15})\s+)?(?:\[(?:TRACE|DEBUG|INFO|WARN|ERROR|FATAL)\]\s*|(?:TRACE|DEBUG|INFO|WARN|ERROR|FATAL)[: \t-]+)/;
const STACK_LINE = /^\s*(?:at\s+(?:[^\n]*\()?[^()\s]+:\d+:\d+\)?\s*$|(?:[A-Za-z_$][\w.$]*Error|Error|Exception):\s)/;

/** 仅排除有明确格式的日志、堆栈和 JSON。自然语言继续参与判定。 */
function stripDiagnostics(text) {
  const lines = text.split('\n');
  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (LOG_LINE.test(line) || STACK_LINE.test(line)) continue;
    const lead = line.trimStart();
    if (!/^(?:\{\s*(?:"|$)|\[\s*(?:[{"\[]|$))/.test(lead)) {
      kept.push(line);
      continue;
    }

    // 只在独立 JSON 形态下寻找完整值；有引号的字符串里括号不算结构。
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = i; j < lines.length && end === -1; j += 1) {
      for (const char of lines[j]) {
        if (escaped) { escaped = false; continue; }
        if (inString && char === '\\') { escaped = true; continue; }
        if (char === '"') { inString = !inString; continue; }
        if (inString) continue;
        if (char === '{' || char === '[') depth += 1;
        if (char === '}' || char === ']') depth -= 1;
      }
      if (depth <= 0) end = j;
    }
    // 未闭合时一次性扫到末尾、闭合但解析失败时只看这一块：两种情况都必须把块内剩下的行
    // 逐行过一遍，不能像原来那样整段原样拼回去。
    // 2026-12-01（Codex 复核 0.3.8 提出）：未闭合 JSON 后紧跟的多行 [ERROR] 日志 / 堆栈
    // 会被原样保留下来参与语言判定，20 行日志就是 2015 个字母，一段 28 字中文思考被判成
    // 英文思考、strict 模式真的推「用中文重来」。实测 cjk=28 latin=2015 english=true。
    // 日志与堆栈本来就是机器输出，块内也要剥；块内的自然语言（写在 JSON 说明里的中文）
    // 仍然保留。顺带保住 O(n)：i 直接跳到 stop，每行只被看一次。
    const stop = end === -1 ? lines.length - 1 : end;
    if (end !== -1) {
      try {
        JSON.parse(lines.slice(i, end + 1).join('\n'));
        i = end;
        continue;
      } catch {
        // 形似 JSON 的说明、伪代码或无效片段仍参与语言判定。
      }
    }
    for (let j = i; j <= stop; j += 1) {
      const inner = lines[j];
      if (LOG_LINE.test(inner) || STACK_LINE.test(inner)) continue;
      kept.push(inner);
    }
    i = stop;
  }
  return kept.join('\n');
}

/** 去掉代码和机器输出，剩下的才算「思考文本」。 */
export function stripCodeForLang(text) {
  return stripCode(stripDiagnostics(String(text ?? '')), { allowInlineOpening: true })
    .replace(/\b[A-Za-z]:\\[^\s，。；、）)】]+/g, ' ')
    .replace(/\/[A-Za-z0-9._\-/]{3,}/g, ' ');
}

/** 统计中文字符与拉丁字母；只认自然语言可识别的字符。 */
function countLang(text) {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  return { cjk, latin, chars: cjk + latin };
}

/**
 * 围栏区间扫描（R3-02/R3-03/R3-05，2026-12-06）。
 *
 * 与 repeat.js 的 scanFences 同口径（行首 0-3 空格 + 三反引号 / 三波浪线，成对配对），
 * 但这里只需要「已闭合区间」与「未闭合开标记位置」，不需要流式游标。放在本文件里是为了
 * 不碰 repeat.js（那边由 r1 负责，避免并行改同一文件）。
 */
export function fenceRanges(text) {
  const source = String(text ?? '');
  const marks = /\x60{3,}|~{3,}/g;
  const closed = [];
  let open = null;
  for (let match; (match = marks.exec(source));) {
    const index = match.index;
    const prefix = source.slice(Math.max(0, index - 5), index).match(/(?:^|\n)([ \t]{0,3})$/);
    const inlineOpening = !open && /^[A-Za-z][\w+-]*[ \t]*\r?\n/.test(source.slice(marks.lastIndex, marks.lastIndex + 64));
    if (!prefix && !inlineOpening) continue;
    const from = index - (prefix?.[1].length ?? 0);
    const marker = match[0];
    if (!open) {
      open = { from, char: marker[0], size: marker.length };
    } else if (open.char === marker[0] && marker.length >= open.size) {
      closed.push({ from: open.from, to: marks.lastIndex });
      open = null;
    }
  }
  return { closed, end: open?.from ?? source.length };
}

/**
 * 取判定用的尾部窗口（R3-02，2026-12-06 重写；原 M-04 版本只在窗口内找未闭合围栏）。
 *
 * 原实现的两个问题：
 *   1. 只在「窗口之前的 2000 字」里找围栏开标记，代码块比 lookback 长时开标记完全丢失；
 *   2. 窗口切点落在已闭合围栏内部时，闭标记被当成新开标记，围栏后的中文整段被剥掉，
 *      中文思考被判成英文（A 组 4311 字符实测 cjk=0/english=true）。
 * 现在的口径：先扫整段 source（≤10000 字）拿到已闭合区间与未闭合开标记，窗口起点若落在
 * 任一围栏内部就前移到该围栏的开标记，保证交给 stripCodeForLang 的片段里围栏是完整的；
 * 未闭合围栏之后的内容不进窗口（与 stripCodeForLang 同口径）。
 */
function tailWindow(text) {
  const source = String(text ?? '');
  if (source.length <= TAIL_WINDOW_CHARS) return source;
  const { closed, end } = fenceRanges(source);
  const bodyEnd = end;
  let start = Math.max(0, bodyEnd - TAIL_WINDOW_CHARS - FENCE_LOOKBACK_CHARS);
  const nl = source.indexOf('\n', start);
  if (nl !== -1 && nl + 1 <= bodyEnd) start = nl + 1;
  for (let i = closed.length - 1; i >= 0; i -= 1) {
    const { from, to } = closed[i];
    if (to <= start) break;
    if (from < start && start < to) { start = from; break; }
  }
  return source.slice(start, bodyEnd);
}

/** 返回 { cjk, latin, chars, english } —— english 为 true 表示判为英文思考。 */
export function classifyThinking(text) {
  // 先用尾部窗口再剥代码：既避免全文比例被稀释，也让单次判定成本与正文长度无关。
  const s0 = stripCodeForLang(tailWindow(text));
  // R3-02，2026-12-06：对齐围栏后窗口可能跨多个围栏，剥代码后的自然语言仍可能超过
  // TAIL_WINDOW_CHARS；再取一次尾部窗口，保持「只看最近 3000 字自然语言」的口径。
  const s = s0.length > TAIL_WINDOW_CHARS ? s0.slice(-TAIL_WINDOW_CHARS) : s0;
  const whole = countLang(s);
  // 末尾再抽一小段：抓「中文 200 字 + 英文 800 字」这种整体比例仍偏中文、
  // 但最近确实在写英文的形态；纯中文夹术语时尾部仍是中文，不会误伤。
  const focusText = s.length > TAIL_FOCUS_CHARS ? s.slice(-TAIL_FOCUS_CHARS) : s;
  const focus = focusText === s ? whole : countLang(focusText);
  const english =
    (whole.chars >= MIN_CHARS && whole.latin >= MIN_LATIN && whole.cjk / Math.max(1, whole.chars) < MAX_CJK_RATIO) ||
    (focus.chars >= MIN_CHARS && focus.latin >= MIN_LATIN && focus.cjk / Math.max(1, focus.chars) < MAX_CJK_RATIO);
  return { cjk: whole.cjk, latin: whole.latin, chars: whole.chars, english };
}

function appendLog(cfg, entry) {
  try {
    const dir = cfg.cacheDir || '.cache';
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(join(dir, 'thinking-lang.log'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  } catch {
    /* 日志写不进去不影响功能 */
  }
}

/**
 * 本步是否已有 repeat 守卫排队的 steer（t3-F4，2026-12-06）。
 * 只看 inbox.nextStep 里来自 plugin:repeat-guard 的消息：普通用户输入不算。
 * 宿主不提供 inbox 时返回 false，退化为原行为（宁可偶尔双 steer，也不吞掉纠正）。
 */
function hasRepeatSteerPending(agent) {
  const pending = agent?.inbox?.nextStep;
  if (!Array.isArray(pending)) return false;
  return pending.some((message) => message?.source?.kind === 'plugin:repeat-guard');
}

/** Map 只留最近 N 个会话，防止长跑进程里无限增长。 */
function pruneMap(map, max = 200) {
  if (!map || map.size <= max) return map;
  const drop = map.size - max;
  let i = 0;
  for (const key of map.keys()) {
    map.delete(key);
    if (++i >= drop) break;
  }
  return map;
}

/**
 * 装配入口。
 * @param {object} ctx 插件上下文
 * @param {object} cfg 解引用后的配置代理
 */
export function registerThinkingLang(ctx, cfg) {
  const readConfig = () => ({
    enabled: Number(cfg.thinkingLangGuard ?? 1) !== 0,
    style: Number(cfg.thinkingLangStyle ?? 1) !== 0,
    strict: Number(cfg.thinkingLangStrict ?? 1) !== 0,
    anchor: Number(cfg.actionAnchor ?? 1) !== 0,
    completeness: Number(cfg.outputCompleteness ?? 1) !== 0,
    tz: Number(cfg.timeZoneHint ?? 1) !== 0,
    cacheDir: cfg.cacheDir || '.cache',
  });

  /** 每会话状态：本轮是否已注入、最近一次纠正时间、本轮是否已判为英文。 */
  const state = {
    turn: new Map(), // sessionId -> turn
    flagged: new Map(), // sessionId -> true
    lastSteer: new Map(), // sessionId -> ts
    // t3-F4，2026-12-06：同轮被 repeat 抢先 steer 时，把语言纠正延到下一轮 pre-step 注入。
    correction: new Map(), // sessionId -> true
  };

  // 1) 每轮注入中文约束（过程纪律已迁到 dsh-mmy-knight/lib/progress.js，2026-11-09）。
  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const decision = await next();
      try {
        const opts = readConfig();
        if (decision?.kind !== 'enter') return decision;
        // 2026-12-04 审计 M9：`thinkingLangGuard` 只管「语言」这一项，不能连坐其余四项独立注入。
        // 原来这里写 `if (!opts.enabled || decision?.kind !== 'enter') return decision`，提前返回发生在
        // 五项拼装之前，thinkingLangGuard:0 会把时区/交流/行动/完整度一起吞掉；而下面拼装处又对
        // opts.enabled 单独判了一次，README 与 client.js 文案也都写「分开开关」——作者本意就是分开的。
        // 这里只保留决策类型检查；五项全关时提前返回，保持「全关 = 无任何副作用」的旧语义。
        if (!(opts.enabled || opts.tz || opts.style || opts.anchor || opts.completeness)) return decision;
        const agent = payload?.agent;
        const session = agent?.session;
        const sessionId = session?.id ?? 'no-session';
        const turn = Number(payload?.turn ?? 0);
        const messages = Array.isArray(decision.messages) ? [...decision.messages] : [];
        let changed = false;

        // a) 每轮一次：语言约束 + 交流习惯，各自独立开关
        if (state.turn.get(sessionId) !== turn) {
          state.turn.set(sessionId, turn);
          pruneMap(state.turn);
          state.flagged.delete(sessionId);
          // 2026-11-17 合并：多条重申（语言/时区/交流/行动/完整度）合成一条 message 注入。
          // 原来分三条 = 三个 user message，每轮都要分别解析框架与标签；合成一条后内容不变、条数减三。
          const parts = [];
          if (opts.enabled) parts.push(LANG_REMINDER);
          if (opts.tz) parts.push(tzReminder());
          // 2026-11-29 0.3.5.7：与 progress.js 同源，payload 覆盖 agent，两个位置的清单都查。
          if (opts.style) parts.push(styleReminder(resolveNarrator(payload ?? agent ?? ctx, cfg)));
          if (opts.anchor) parts.push(ACTION_REMINDER);
          if (opts.completeness) parts.push(COMPLETE_REMINDER);
          // t3-F4，2026-12-06：上一轮被 repeat 的 nudge 抢先 steer 时，语言纠正延到这里
          // 与每轮重申合并注入——同一轮两条 steer 会各拉起一次续跑。
          if (state.correction.get(sessionId)) {
            state.correction.delete(sessionId);
            parts.push(STRICT_STEER);
            appendLog(opts, { sessionId, action: 'steer-deferred-delivered' });
          }
          if (parts.length) {
            parts.push('按以上要求行动，无需复述这些提醒。');
            messages.push(
              createUserMessage({
                content: [{ type: 'text', text: parts.join('\n') }],
                source: { kind: 'plugin:dsh-mmy-knight', form: 'notice', summary: '每轮重申（语言/时区/交流/行动/完整度）' },
              }),
            );
            changed = true;
          }
        }

        return changed ? { ...decision, messages } : decision;
      } catch {
        // 注入失败绝不能拖垮这一步
        return decision;
      }
    },
    { global: true },
  );

  // 2) 流式检测：只看 reasoning-delta，不改流、不掐断（strict 的掐断交给 turn-stopping）。
  ctx.on(
    'llm/stream',
    (options, next) => {
      const opts = readConfig();
      // 2026-12-06 R-15：同 repeat.js，purpose: null 也要按主流程处理。
      if (!opts.enabled || (options?.purpose !== undefined && options?.purpose !== null)) return next();
      // 2026-12-06 T3-08：没有 sessionId 就显式禁用本轮检测（guardStream 里记一次日志），
      // 不再回退 'no-session' 让多个会话共享 flagged/lastSteer。
      return guardStream(next(), options?.sessionId, opts, state);
    },
    { global: true },
  );

  // 3) 轮末纠正：strict 模式下把「英文思考」变成一条中文重来的指令。
  ctx.on('agent/turn-stopping', (payload) => {
    try {
      const opts = readConfig();
      if (!opts.enabled || !opts.strict) return;
      // 2026-12-06 T3-08：拿不到会话 id 就无法对应 flagged，直接跳过，不共享 no-session 状态。
      const sessionId = payload?.agent?.session?.id;
      if (!sessionId || !state.flagged.get(sessionId)) return;
      const now = Date.now();
      if (now - (state.lastSteer.get(sessionId) ?? 0) < STEER_INTERVAL_MS) return;
      // t3-F4，2026-12-06：同一轮 repeat 的 nudge 已经 steer 过（inbox.nextStep 里有
      // plugin:repeat-guard），这里不再发第二条；纠正记到 correction，下一轮 pre-step 合并注入。
      if (hasRepeatSteerPending(payload?.agent)) {
        state.flagged.delete(sessionId);
        state.correction.set(sessionId, true);
        pruneMap(state.correction);
        appendLog(opts, { sessionId, action: 'steer-deferred' });
        return;
      }
      // t3-F5，2026-12-06：先写 lastSteer 是为了并发保护，但 steer 失败必须回滚——
      // 否则 10 分钟冷却被白白占用，下一次真该纠正时被限流。flagged 也在成功后才清。
      const prevSteer = state.lastSteer.get(sessionId);
      state.lastSteer.set(sessionId, now);
      pruneMap(state.lastSteer);
      try {
        payload.agent.steer(
          createUserMessage({
            content: [{ type: 'text', text: STRICT_STEER }],
            source: { kind: 'plugin:dsh-mmy-knight', form: 'notice', summary: '思考语言纠正' },
          }),
        );
      } catch (error) {
        if (prevSteer === undefined) state.lastSteer.delete(sessionId);
        else state.lastSteer.set(sessionId, prevSteer);
        appendLog(readConfig(), { sessionId, action: 'steer-error', error: String(error) });
        return;
      }
      state.flagged.delete(sessionId);
      appendLog(opts, { sessionId, action: 'steer' });
    } catch (error) {
      appendLog(readConfig(), { action: 'steer-error', error: String(error) });
    }
  });

  try {
    console.log('[mmy-knight] 思考语言守卫已装备（每轮注入语言/时区/交流/行动/完整度 + 英文思考检测/纠正）');
  } catch {
    /* stdout 不可用不影响功能 */
  }
}

/** 包一层流：累计 reasoning，判定英文思考后打标记 + 记日志，不改动上游输出。 */
export async function* guardStream(downstream, sessionId, opts, state) {
  // 2026-12-06 T3-08：没有会话 id 就无法把 flagged / lastSteer 归到某个会话。
  // 以前回退 'no-session' 会让多个会话共享同一份状态，串判、串纠正；宁可本轮不判。
  if (!sessionId) {
    // t3-F8，2026-12-06：60 秒一记（原来模块级布尔只记一次，会吞掉后续主流缺失的诊断）。
    if (Date.now() - noSessionLoggedAt > NO_SESSION_LOG_INTERVAL_MS) {
      noSessionLoggedAt = Date.now();
      appendLog(opts, { action: 'skip-no-session' });
    }
    for await (const chunk of downstream) yield chunk;
    return;
  }
  // 只保留尾部缓冲：判定窗口 3000 + 找围栏的 2000，留 2 倍裁切余量（见 TAIL_BUFFER_CHARS）。
  let tail = '';
  // R3-03/R3-05（2026-12-06）：裁切点一旦落进围栏内部，闭标记就会被当成新开标记。
  // 超长代码块前移到开标记后仍超硬上限时，宁可直接放弃本轮流式判定（fenceLost），
  // 也不能拿「从代码中间开始」的文本判英文。
  let fenceLost = false;
  let total = 0;
  let nextCheckAt = MIN_CHARS;
  let step = CHECK_STEP;
  let checks = 0;
  // 已判为英文（或本轮已被标记）就不再累计、不再重扫——判据一次命中就够了，
  // 继续扫只会白白吃掉流上的时间。
  let stopped = state.flagged.get(sessionId) === true;
  let lastCheckedLen = -1;
  const judge = (final = false) => {
    lastCheckedLen = total;
    if (fenceLost) return;
    // R3-03，2026-12-06：中间检查点落在未闭合围栏内时先不判——围栏里的代码不是散文，
    // 尾巴中文还没到就判死会把「中文—代码—中文」误判成英文。等围栏闭合或流末终判。
    if (!final && openFenceStart(tail, { allowInlineOpening: true }) < tail.length) return;
    const verdict = classifyThinking(tail);
    if (!verdict.english) return;
    if (!state.flagged.get(sessionId)) {
      state.flagged.set(sessionId, true);
      pruneMap(state.flagged);
      appendLog(opts, { sessionId, action: 'detected', ...verdict });
    }
    // 不可逆只在「窗口稳定」后发生：走到这里说明 tail 起点已对齐围栏外、当前不在未闭合
    // 围栏内（或已到流末），判据与离线 classifyThinking 同源，可以停止累计。
    stopped = true;
  };
  for await (const chunk of downstream) {
    if (chunk?.type === 'reasoning-delta' && !stopped) {
      const text = String(chunk.text ?? '');
      total += text.length;
      tail += text;
      // 裁切放在两倍缓冲处，摊销 O(1)：每个 delta 都 slice 会退化成 O(n·窗口)。
      if (tail.length > TAIL_BUFFER_CHARS * 2) {
        let cut = tail.length - TAIL_BUFFER_CHARS;
        // R3-05，2026-12-06：裁切点先对齐行首，再对齐围栏——落在围栏内部就前移到开标记，
        // 保证保留下来的片段里围栏成对（否则闭标记会被当成新开标记）。
        const nl = tail.indexOf('\n', cut);
        if (nl !== -1 && nl + 1 < tail.length) cut = nl + 1;
        const { closed, end } = fenceRanges(tail);
        if (end < tail.length && cut > end) {
          cut = end; // 当前在未闭合围栏内：保留开标记以来的全部内容，等闭合再判
        } else {
          for (let i = closed.length - 1; i >= 0; i -= 1) {
            const { from, to } = closed[i];
            if (to <= cut) break;
            if (from < cut && cut < to) { cut = from; break; }
          }
        }
        if (tail.length - cut > TAIL_BUFFER_CHARS * 6) {
          // 超长未闭合代码块：缓冲会无限膨胀，放弃本轮判定（漏判优于误伤）。
          tail = '';
          fenceLost = true;
        } else {
          tail = tail.slice(cut);
        }
      }
      // 边涨边判：模型可能前段中文、后段切英文，只判一次会漏。
      if (total >= nextCheckAt) {
        judge();
        if (!stopped) {
          const next = nextCheckpoint(total, step, checks);
          nextCheckAt = next.nextCheckAt;
          step = next.step;
          checks = next.checks;
        }
      }
    }
    yield chunk;
  }
  // 流正常结束补一次终判：几何步长会让最后一段没被检查过，补上才不会漏掉
  // 「整段都在末尾才转英文」这种形态。长度和上一次检查相同就跳过，别重复扫。
  if (!stopped && total >= MIN_CHARS && total !== lastCheckedLen) judge(true);
}
