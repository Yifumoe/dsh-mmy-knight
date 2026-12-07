/**
 * 复读退化拦截（鲸鱼娘自研，2026-10-30 替代上游 dsh-repeat-guard 0.3.3）。
 *
 * 挂两处：
 *   1. `llm/stream`：包一层上游流，检测思考段（reasoning-delta）里的复读退化。命中就补
 *      block-end + finish(stop) 掐断本次生成；提前 return 时必须显式向下游 iterator.return，
 *      否则上游 HTTP 流会继续跑到结束，供应商照常计满 token。
 *   2. `agent/turn-stopping`：本轮边界提交前，若有没续跑的标记，用 `agent.steer(...)` 推一条
 *      带证据的输入，让本轮再跑一步，而不是停下来等用户说话。
 *
 * 与上游 0.3.3 的差别（判据 1 类 → 3 类，且每条命中都能指出证据）：
 *   - echo：整行与短句表全等；单字项（写。查。看。做。）要连续出现 ≥3 次才算，
 *     因为列清单时它们独占一行是正常的，上游把它们当普通表项、阈值 1，误伤就是这么来的。
 *   - para：连续 N 行完全相同（整段抄三遍，上游完全不管，这才是真正烧钱的那类）。
 *   - sent：同一句在最近 20 句窗口里出现 ≥ N 次（句子级复读）。
 *   - 正文检测默认关（上游也不查正文）：正文复读比思考段少见，且拦错代价更高。
 *
 * 命中后写 `.cache/repeat-guard.jsonl`。
 *
 * 2026-10-31 二修（主人原话「卡复读之后你就直接不动了，先彻底解决复读」）：
 * 上一版把熔断计数放在 turn-stopping 里清零，本意是「每轮重新给满额」，
 * 结果 `agent/turn-stopping` 在**每次掐断后**都会触发 —— 计数永远是 0，
 * fuse 一次也没生效，会话陷入「拦 → steer → 再复读 → 再拦」的死循环。
 * 这一版改成与轮次无关的**时间窗口熔断**：窗口内（默认 15 分钟）累计命中超过
 * fuse 次，就进入冷却（默认 10 分钟）期间只放行不拦截。宁可让模型把复读写完，
 * 也不能让会话卡死。另外两处配套：
 *   - steer 每会话 5 分钟最多一次（反复 steer 就是反复请求，比复读更贵）；
 *   - 掐断时把复读尾巴挡在 block-end 之外，别把垃圾喂回上下文让它越学越歪。
 *
 * 2026-11-03 三修（事故：session-3046 熔断后一路复读到只能提前交接会话）：
 * 二修的「冷却期只放行」是错的——放行不等于恢复。日志里 18:06 熔断后到 18:13
 * 有 200+ 条 cooldown 放行，模型持续输出「跑。」「执行。」，用户只能交接。
 * 这一版把熔断的语义从「放行」改成「只截断、不 steer」：命中照旧掐断本次生成，
 * 但不再推续跑指令。不 steer 就不会有「拦→steer→再复读」的循环，熔断的初衷
 * （别把会话卡死）仍然成立；而截断保证复读不会一路烧到冷却结束。
 *
 * 2026-11-03 四修（主人拍板「先做半自动，再测全自动」）：
 * 三修只截断不 steer，会话确实不烧了，但也没有下一步——长任务只能等主人
 * 手动说「继续」。这一版给熔断加恢复梯度：
 *   第一次熔断（reason='fuse'）→ steer 一条恢复提示，让模型换表达继续；
 *   第二次熔断（已恢复过一次）→ steer 强制交接指令（写 memory/交接.md + 新建会话：
 *   工具名由 lib/tool-probe.js 的 findToolInList 从本轮清单里匹配，命中才点名）；
 *   第三次熔断 → 只截断，写 .cache/repeat-guard-escalate.json，交给 startup-catchup 报警；
 *   冷却期内（reason='cooldown'）→ 只截断，不恢复、不交接、不累计次数。
 * 半自动边界：mmy_new_chat 建的是空白会话，建完要主人说一句「继续」；
 * 全自动（交接指令直接带 seed 建会话）等这一版上线验证过再说。
 */

import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';

/** 缓存目录：DSH_HOME/cache 或 ~/.dsh/cache（不写死工作区路径） */
export function defaultCacheDir() {
  const home = process.env.DSH_HOME || (os.homedir ? os.homedir() + '/.dsh' : '.dsh');
  return String(home).replace(/\\/g, '/') + '/cache';
}
import { join } from 'node:path';

import { createUserMessage } from '@deepseek-ai/dsh-llm';

// 2026-11-29 0.3.7：共用一份「本轮可用工具清单」探测，交接文案不再写死 mmy_new_chat。
import { findToolInList, probeToolNames } from './tool-probe.js';

/** 普通短句表：整行全等、连续 echoMin 次算命中。标点照原样写。 */
const ECHO_LINES = [
  '好。',
  '好的。',
  '好嘞。',
  '对的。',
  '是的。',
  '可以的。',
  '明白了。',
  '收到。',
  '了解。',
  '执行。',
  '继续。',
  '确认。',
  '完成。',
  '搞定。',
  'ok.',
  'okay.',
  'sure.',
  'alright.',
  'right.',
  'yes.',
  'done.',
  'got it.',
  'let me go.',
  'let me do it.',
  'check it.',
];

/** 单字项：单独出现是正常的（列清单），连续 3 次以上才当复读。 */
const SINGLE_LINES = ['写。', '查。', '看。', '做。', '对。', '是。', '行。', '嗯。'];

const ECHO_SET = new Set(ECHO_LINES.map((line) => line.toLowerCase()));
const SINGLE_SET = new Set(SINGLE_LINES.map((line) => line.toLowerCase()));

/** 系统注入的提醒文本标记：模型把它当正文复读时，连续出现才算（2026-11-08 事故）。 */
const NUDGE_MARK = '（过程纪律提醒）';
/** 连续多少行都含提醒标记才算复读。2026-11-08 二次事故：原「窗口内 ≥2 次」太敏感，
 *  系统每轮都注入提醒，模型正常引用两次就被判复读、直接截断，说不出话。 */
const NUDGE_RUN_MIN = 3;

/**
 * 恢复话术池（2026-11-09 主人要求「恢复不能是上一句，是不是也要 10 个恢复语句随机？」）：
 * 熔断后第一次 steer 的恢复提示从固定文本改成 10 条随机，避免恢复提示本身被复读判据盯上。
 * 每条都以「（恢复提示）」开头、以「不要复述本句。」结尾，和过程纪律话术池同一套路。
 */
export const RECOVERY_NUDGES = [
  '（恢复提示）先说要调用哪个工具、要得出什么结论，再继续。不要复述本句。',
  '（恢复提示）下一步只做一件事：写出工具名或结论，然后动手。不要复述本句。',
  '（恢复提示）停一下，用一句话说明下一步动作，再往下做。不要复述本句。',
  '（恢复提示）先给结论或要调用的工具，再补理由，别重写上一段。不要复述本句。',
  '（恢复提示）把「接下来做什么」写成一句可执行的话，然后直接做。不要复述本句。',
  '（恢复提示）先报下一步的工具和参数，再说为什么，别重复刚才的句子。不要复述本句。',
  '（恢复提示）用「先……再……」说清下一步，然后直接做或调用工具。不要复述本句。',
  '（恢复提示）现在只输出：下一步工具或结论、预期结果，其余做完再说。不要复述本句。',
  '（恢复提示）先一句话交代要改哪个文件或跑哪条命令，然后动手。不要复述本句。',
  '（恢复提示）任务已完成就直接给结论；没完成就说下一步做什么。不要复述本句。',
];
let lastRecoveryIndex = -1;
/** 随机挑一条恢复话术，保证不与上次重复（同 pickProgressNudge 的套路）。 */
function pickRecoveryNudge() {
  const count = RECOVERY_NUDGES.length;
  if (count <= 1) return RECOVERY_NUDGES[0] ?? '';
  let index = Math.floor(Math.random() * (count - 1));
  if (lastRecoveryIndex >= 0 && index >= lastRecoveryIndex) index += 1;
  lastRecoveryIndex = index;
  return RECOVERY_NUDGES[index];
}

/** 只看尾部窗口：思考段再长，复读也发生在最近这些行里。避免每 chunk 全量重扫。 */
const WINDOW_LINES = 80;
/** 尾窗字数。测试要核对尾窗性质，导出免得手抄数字抄错（审计 D5）。 */
export const WINDOW_CHARS = 6000;
/**
 * 思考段进入判据的最短字数（2026-11-28 审计 F1 补文档）。
 * 这条门槛从插件初版（17b28b6）就有，代码与 README 一直没写。代价是**短思考里的复读完全不查**：
 * 实测 30 行「写。」共 89 字，判据本身能命中（`{kind:'echo',evidence:'写。',count:3}`），
 * 但被这道门外门槛挡住、整段放行。放这么高是为了避免极短思考里一两个重复词就误伤，
 * 代价已写进 README，要更敏感就把它调小（0 = 一有思考就判）。
 */
export const THOUGHT_MIN_CHARS = 600;
/** 句子级判定只看最近这么多句。 */
// 2026-11-09：20 → 40。4 种句子循环时 20 句里每种只有 5 次，被截断句一扰动就掉到 4 次漏判
// （主人实测：思考段 4 种说法各重复 22 次，最后 20 句每种只剩 4 次，sent 判据没命中）。
const SENT_WINDOW = 40;
/** 太短的句子不算（「好的」两字太容易撞）。 */
const SENT_MIN_LEN = 8;
/**
 * 长程低差异循环的窗口与短行门槛。
 * 2026-10-31 事故复盘：反复的是「做。」「好。」「做，好。」「（输出）做，好。好。」这种
 * **每行都略微不同**的短句，前三类判据（整行全等 / 连续计数 / 8 字以上同句）全部漏掉。
 * 所以这一类的判据不看「相等」，看「窗口内短行占比高 + 重复度高」。
 */
const LOOP_WINDOW = 40;
/** 两字行口癖的占比门槛（4d）：同一 ≤2 字行要占到窗口行数的 10% 以上才算打转（2026-11-16 实测：退化轮 12–18%，正常轮 <5%）。 */
const TINY_SHARE = 0.1;
const LOOP_SHORT = 12;

/**
 * 工具调用重复：同一工具 + 同一组参数在最近 N 个 assistant 步里出现 ≥ M 次。
 * 第六类判据（2026-10-31 从上游 #9121「技能无限循环」议题里挖出来的缺口：
 * 我们原先只拦文本复读，拦不住「同一技能一轮调无数次」）。
 * 只追加一条提示，不阻断、不改工具结果。
 */
const TOOL_WINDOW_DEFAULT = 20;
const TOOL_LOOP_MIN = 3;
/**
 * 等待类工具：反复调用是正常行为（一次等满 5 分钟、超时后再等），不计入重复。
 * 2026-10-31 用真实会话日志预演时唯一误报就是它。名字可能带 MCP 前缀
 * （`mcp__snowluma__qq_wait_for_messages`），所以按后缀匹配。
 */
const TOOL_LOOP_EXEMPT = [/qq_wait_for_messages$/];
function isToolExempt(name) {
  return TOOL_LOOP_EXEMPT.some((pattern) => pattern.test(name));
}

/**
 * 像代码/标记的行：写 HTML、写脚本时同一片段重复出现是正常的（`</div>` 连三行、
 * `<section class="band">` 在多个块里出现），不该按「复读」处理。命中这类行时
 * 把门槛放大 CODE_FACTOR 倍，只有在真死循环（重复十几次）时才拦。
 */
const CODEISH =
  /[<>{}]|=>|\(\s*\)|;\s*$|^\s*(?:const|let|var|import|export|function|return|if|for|while|yield|await|console\.)\b/i;
const CODE_FACTOR = 3;
function isCodeish(line) {
  return CODEISH.test(line);
}

/**
 * 纯符号行：不含任何文字/数字（「-   →」「---」「→」「***」）。这类行不是「说话」，
 * 重复几次是排版/分隔符，不是复读；正常写作里也会连刷。
 * 2026-11-10 主人反馈：本会话被「-   →」误伤两次，要求纯符号放宽次数限制。
 */
const SYMBOL_ONLY = /^[^\p{L}\p{N}]+$/u;
const SYMBOL_FACTOR = 4;
function isSymbolOnly(line) {
  return line.length > 0 && SYMBOL_ONLY.test(line);
}

/** 单字项连续出现多少次才算复读。 */
const SINGLE_RUN = 3;

/**
 * 纯应答词：正常对话、记笔记、列方案时天然高频，不作为复读证据。
 * 2026-10-31 实测：没有这张表时，我自己的思考段里每 40 行出现 5 次「好。」
 * 就被掐断，越掐越卡（误伤比漏判贵得多）。
 */
const TINY_ALLOW = new Set([
  '好。', '好的。', '好吧。', '对。', '对的。', '是的。', '是。', '嗯。',
  '行。', '可以。', '收到。', '明白。', '明白。', 'ok。', 'ok.', 'okay.',
]);

/** 熔断窗口（分钟）：窗口内累计命中多少次就进入冷却。 */
const FUSE_WINDOW_MIN = 15;
/** 熔断冷却（分钟）：冷却期内只放行，不再掐断。 */
const FUSE_COOLDOWN_MIN = 10;

/**
 * 上游流 chunk 里「明确表示本轮生成已结束」的类型；只有这些类型才让命中放行。
 *
 * 依据宿主 @deepseek-ai/dsh-llm（审计时版本 0.2.1-rc.5）：
 * - 流式阶段 StreamChunk 的 type 集合是 block-start / text-delta / reasoning-delta /
 *   tool-call-delta / block-end / usage / finish（types.d.ts:434-457）；
 * - lib/index.js:1186 只派发 case 'tool-call-delta'，裸 'tool-call' 是 assemble() 之后
 *   assistant/message.content[] 里的消息块类型，不会出现在流里（审计 H1：两套枚举混用）；
 * - finish 是正常终止；error 是上游异常形态（guardStream 另有 'error' in probeResult 通道）。
 *
 * 兜底原则：未知类型一律按「仍在生成」处理——宁可多截一次复读，也不能因为宿主新增
 * chunk 类型就把工具调用/后续内容当成收尾放行。
 */
const STREAM_END_TYPES = new Set(['finish', 'error']);
/** 掐断时回退掉多少行：把复读尾巴挡在上下文之外。 */
/** 折叠只处理这个长度以上的 reasoning 块（太短的不值得动，也更容易误判）。 */
const FOLD_MIN_CHARS = 300;

/** steer 限流：同一会话最短提醒间隔（毫秒）。反复 steer 就是反复请求，比复读本身更贵。 */
const STEER_INTERVAL_MS = 5 * 60 * 1000;
/** 被限流的普通提示最多存留多久：超过就作废，别拿过期指令去干扰新任务。 */
const STEER_STALE_MS = 15 * 60 * 1000;

/** 取出尾部窗口文本。 */
function tailOf(text) {
  return text.length > WINDOW_CHARS ? text.slice(-WINDOW_CHARS) : text;
}

/** 按句末标点切句。分号不切：代码里 `a; b; a;` 会被切成同句，属于误伤。 */
function splitSentences(text, minLength = SENT_MIN_LEN) {
  return text
    .split(/[。！？!?\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= minLength);
}

/**
 * 工具调用前导语（2026-11-11 改动 5）：模型调工具前常输出「（好，输出工具调用）」
 * 「（输出工具调用）」这类括号占位语，被 sent 判据当成句子复读。
 * 日志实测：sent 判据 325 条命中里 302 条是这类前导语，真截断只有 31 条。
 * 只豁免「括号包裹 + 短 + 含输出/调用工具/正文」的形态，不碰正常句子。
 */
function isToolPreamble(sentence) {
  const text = String(sentence ?? '').trim();
  if (text.length > 24) return false;
  if (!text.startsWith('（') || !text.endsWith('）')) return false;
  return /输出工具调用|调用工具|输出正文/.test(text);
}

/** 4 空格缩进只删「像代码」的行，行内单反引号也须成对。 */
function stripInlineCode(text) {
  return text
    .replace(/(?<!\x60)\x60(?!\x60)[^\x60\n]+\x60(?!\x60)/g, ' ')
    .replace(/^[ \t]{4,}\S.*$/gm, (line) => (isCodeish(line) ? '' : line));
}

/** 已提交的围栏位置。末尾尚可增长的标记留到下一份 delta 再提交。 */
export function createFenceCursor() {
  return { at: 0, open: null, closed: [] };
}

function scanFences(text, cursor = createFenceCursor(), allowInlineOpening = false) {
  if (cursor.at > text.length) Object.assign(cursor, createFenceCursor());
  const marks = /\x60{3,}|~{3,}/g;
  let open = cursor.open;
  let end = text.length;
  let lastClosed = null;
  marks.lastIndex = cursor.at;
  for (let match; (match = marks.exec(text));) {
    const i = match.index;
    const tentative = marks.lastIndex === text.length;
    const prefix = text.slice(Math.max(0, i - 5), i).match(/(?:^|\n)([ \t]{0,3})$/);
    const inlineOpening = !open && allowInlineOpening && /^[A-Za-z][\w+-]*[ \t]*\r?\n/.test(text.slice(marks.lastIndex, marks.lastIndex + 64));
    if (prefix || inlineOpening) {
      const from = i - (prefix?.[1].length ?? 0);
      const marker = match[0];
      if (!open) {
        open = { from, char: marker[0], size: marker.length };
      } else if (open.char === marker[0] && marker.length >= open.size) {
        // 一旦看到闭标记即可继续判断后面的正文。保留同行的后缀。
        const range = { from: open.from, to: marks.lastIndex };
        if (tentative) lastClosed = range;
        else cursor.closed.push(range);
        open = null;
      }
    }
    if (tentative) {
      cursor.at = i;
      end = open?.from ?? text.length;
      return { end, closed: lastClosed ? [...cursor.closed, lastClosed] : cursor.closed };
    }
    cursor.at = marks.lastIndex;
    cursor.open = open;
  }
  // 标记可能横跨 delta；不重复扫描较早的正文。
  cursor.at = Math.max(cursor.at, text.length - 2);
  end = open?.from ?? end;
  return { end, closed: cursor.closed };
}

function stripFencedSlice(text, start, end, closed) {
  const parts = [];
  let stop = end;
  for (let i = closed.length - 1; i >= 0; i -= 1) {
    const { from, to } = closed[i];
    if (to <= start) break;
    if (from >= end) continue;
    parts.push(text.slice(Math.max(start, to), stop), '\n');
    stop = Math.max(start, from);
  }
  parts.push(text.slice(start, stop));
  return stripInlineCode(parts.reverse().join(''));
}

/** 屏蔽 Markdown 围栏（包括尚未闭合的）及行内代码，保留围栏之外的正文。 */
export function openFenceStart(text, { allowInlineOpening = false } = {}) {
  return scanFences(text, undefined, allowInlineOpening).end;
}

export function stripCode(text, { allowInlineOpening = false } = {}) {
  const { end, closed } = scanFences(text, undefined, allowInlineOpening);
  return stripFencedSlice(text, 0, end, closed);
}

/** 先多取几倍尾窗，剥掉代码后不足实际尾窗才向前扩张。 */
export const STRIP_TAIL_FACTOR = 3;

/** 与全文先剥代码再取尾窗等价。未闭合围栏不占尾窗，也不反复扫描围栏内的长代码。 */
export function stripCodeTail(text, { factor, cursor, trace } = {}) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  const raw = Number(factor);
  let span = WINDOW_CHARS * (Number.isFinite(raw) && raw >= 1 ? raw : STRIP_TAIL_FACTOR);
  const { end, closed } = scanFences(source, cursor);
  for (let round = 0; round < 8; round += 1) {
    let start = Math.max(0, end - span);
    if (start > 0) start = source.lastIndexOf('\n', start - 1) + 1;
    // 对齐包含切点的围栏；只读取两端的散文，不复制围栏里的整块代码。
    for (let i = closed.length - 1; start > 0 && i >= 0; i -= 1) {
      const { from, to } = closed[i];
      if (to <= start) break;
      if (from < start) start = from;
    }
    const result = stripFencedSlice(source, start, end, closed);
    if (trace) {
      trace.firstStart ??= start;
      trace.start = start;
      trace.span = end - start;
      trace.stripped = result.length;
      trace.rounds = round + 1;
    }
    if (start === 0 || result.length >= WINDOW_CHARS) return result;
    span *= 2;
  }
  return stripFencedSlice(source, 0, end, closed);
}

/**
 * 判定一段文本有没有复读退化。
 * @param {string} text 累积的生成文本
 * @param {{echoMin:number, paraMin:number, sentMin:number}} cfg 判据参数，0 表示关掉该类
 * @returns {{kind:string, evidence:string, count:number}|null} 命中返回证据，未命中 null
 */
/**
 * 4d 判据本体：同一 ≤2 字行在 40 行窗口里反复出现（每步工具前打一行同款短催促词）。
 * 抽出来是因为正文通道要单独调用它（2026-11-29 起只在 bodyGuard 开时调用）。
 */
function tinyFromLines(lines, cfg) {
  const tinyMin = Number(cfg?.tinyRepeatMin ?? 0);
  if (!(tinyMin > 0)) return null;
  const tinyWin = lines.slice(-LOOP_WINDOW);
  if (tinyWin.length < 12) return null;
  const tiny = new Map();
  for (const line of tinyWin) {
    const t = line.trim();
    if (t.length < 1 || t.length > 2) continue;
    if (TINY_ALLOW.has(t.toLowerCase())) continue;
    if (isCodeish(t) || isSymbolOnly(t)) continue;
    tiny.set(t, (tiny.get(t) ?? 0) + 1);
  }
  for (const [t, n] of tiny) {
    if (n >= tinyMin && n / tinyWin.length >= TINY_SHARE) {
      return { kind: 'loop', evidence: '两字行「' + t + '」', count: n };
    }
  }
  return null;
}

/** 只跑 4d 的入口：给正文流式通道用（仅在 bodyGuard 开时调用，见 createStreamGuard）。 */
export function detectTinyLines(text, cfg) {
  const lines = tailOf(text)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return tinyFromLines(lines, cfg);
}

export function analyzeRepeat(text, cfg) {
  const lines = tailOf(text)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const recent = lines.slice(-WINDOW_LINES);
  if (recent.length === 0) return null;

  // 1. 碎嘴短句：同一句连续出现才算（以前不同短句也累加，「好。收到。好的。」会被误判）
  if (cfg.echoMin > 0) {
    let run = 0;
    let single = 0;
    let lastSingle = '';
    let lastEcho = '';
    for (const line of recent) {
      const low = line.toLowerCase();
      if (SINGLE_SET.has(low)) {
        single = low === lastSingle ? single + 1 : 1;
        lastSingle = low;
        run = 0;
        lastEcho = '';
        if (single >= SINGLE_RUN) return { kind: 'echo', evidence: line, count: single };
        continue;
      }
      lastSingle = '';
      if (ECHO_SET.has(low)) {
        run = low === lastEcho ? run + 1 : 1;
        lastEcho = low;
        if (run >= cfg.echoMin) return { kind: 'echo', evidence: line, count: run };
      } else {
        run = 0;
        lastEcho = '';
      }
    }
  }

  // 2. 整段复读：连续 N 行完全相同（代码/标记行门槛放大，写 HTML 时重复属正常）
  if (cfg.paraMin > 0) {
    let run = 1;
    for (let i = 1; i < recent.length; i += 1) {
      run = recent[i] === recent[i - 1] ? run + 1 : 1;
      const symbol = isSymbolOnly(recent[i]);
      // 2026-12-06：5-7 字短句以前既不进 sent（<8 字）也不进 para，成了盲区；
      // 现在并入 para，但要求更高连续次数（至少 5 次），避免正常短句重复被误伤。
      if (!symbol && recent[i].length < 5) continue;
      const need = isCodeish(recent[i])
        ? cfg.paraMin * CODE_FACTOR
        : symbol
          ? cfg.paraMin * SYMBOL_FACTOR
          : recent[i].length < SENT_MIN_LEN
            ? Math.max(cfg.paraMin + 2, 5)
            : cfg.paraMin;
      if (run >= need) {
        return { kind: 'para', evidence: recent[i].slice(0, 80), count: run };
      }
    }
  }

  // 3. 句子复读：同一句在窗口里出现 N 次（代码/标记句同理放大）
  //    2026-11-09：先统计整个窗口再判，并加「去重率」条件——窗口里不同句子不超过一半，
  //    才算循环复读；正常长文本里同一句偶尔出现 5 次不会被误伤。
  if (cfg.sentMin > 0) {
    const window = splitSentences(recent.join('\n'), 1)
      .filter((sentence) => !isToolPreamble(sentence) && !/^(?:第\s*)?\d+\s*(?:段|章|节|项|点|条)?$/.test(sentence))
      .slice(-SENT_WINDOW);
    const seen = new Map();
    let shortContext = 0;
    for (const sentence of window) {
      // 短句不作为命中证据，但保留其所在位置，避免长句与短句交替时误判。
      if (sentence.length < SENT_MIN_LEN) shortContext += 1;
      else seen.set(sentence, (seen.get(sentence) ?? 0) + 1);
    }
    const loopish = seen.size + shortContext <= Math.ceil(window.length * 0.5);
    for (const [sentence, count] of seen) {
      const need = isCodeish(sentence)
        ? cfg.sentMin * CODE_FACTOR
        : isSymbolOnly(sentence)
          ? cfg.sentMin * SYMBOL_FACTOR
          : cfg.sentMin;
      if (count >= need && loopish) {
        return { kind: 'sent', evidence: sentence.slice(0, 80), count };
      }
    }
  }

  // 3b. 最长连续相同句数（issue #1 的尺子）：正常思考最多 6 连、异常最少 45 连，
  //     中间 38 连是空的。行级 para 抓「连续相同行」，这里补「句子级连续」——
  //     行首编号/缩进不同但句子一样时 para 漏，sent 又只看出现次数不看连续。
  if (cfg.maxRunMin > 0) {
    const segs = splitSentences(recent.join('\n'));
    let best = 0;
    let cur = 1;
    let bestSeg = '';
    for (let i = 1; i < segs.length; i += 1) {
      cur = segs[i] === segs[i - 1] ? cur + 1 : 1;
      if (cur > best) {
        best = cur;
        bestSeg = segs[i];
      }
    }
    if (best >= cfg.maxRunMin) {
      // sample 是可供 trimRepeated 定位的重复句原文（审计 M4：以前只给「最长连续 N 句」，
      // 裁剪正则解析不出，命中后原样保留复读尾巴）。evidence 保持旧格式给日志/提示用。
      return { kind: 'loop', evidence: `最长连续 ${best} 句`, count: best, sample: bestSeg };
    }
  }

  // 4. 长程低差异循环：每行都在变，但整体在原地打转（2026-10-31「做，好」事故）
  if (cfg.loopMin > 0) {
    const win = recent.slice(-LOOP_WINDOW);
    // 4a. A/B 交替：line[i] 与 line[i-2] 相同、与 line[i-1] 不同。
    //     独立门槛 6 行：以前被 4b 的「至少 20 行」挡住，短会话里的交替永远漏判（P2）。
    if (win.length >= 6) {
      let alt = 0;
      for (let i = 2; i < win.length; i += 1) {
        const sameClass = (win[i].length >= SENT_MIN_LEN) === (win[i - 1].length >= SENT_MIN_LEN);
        alt = sameClass && win[i] === win[i - 2] && win[i] !== win[i - 1] ? alt + 1 : 0;
        if (alt >= cfg.loopMin) {
          return { kind: 'loop', evidence: `A/B 交替：${win[i].slice(0, 40)}`, count: alt };
        }
      }
    }
    if (win.length >= Math.ceil(LOOP_WINDOW / 2)) {
      // 4b. 短行打转：短行占多数、且内容高度雷同（去重后不到一半），再看有没有片段
      //     出现在 60% 以上的短行里。只看「出现次数」会误伤正常列表，
      //     加「去重率」这一层才能把「40 行换了 2 种说法」和「40 行各说各的」分开。
      const shorts = win.filter((line) => line.length <= LOOP_SHORT && !isCodeish(line));
      if (
        shorts.length >= Math.ceil(win.length * 0.6) &&
        new Set(shorts).size <= shorts.length * 0.5
      ) {
        const rowsByGram = new Map();
        for (const line of shorts) {
          const grams = new Set();
          for (let n = 2; n <= Math.min(4, line.length); n += 1) {
            for (let i = 0; i + n <= line.length; i += 1) grams.add(line.slice(i, i + n));
          }
          for (const gram of grams) rowsByGram.set(gram, (rowsByGram.get(gram) ?? 0) + 1);
        }
        const needRows = Math.ceil(shorts.length * 0.6);
        for (const [gram, rows] of rowsByGram) {
          if (
            rows >= needRows &&
            rows >= cfg.loopMin &&
            gram.trim().length >= 2 &&
            !isSymbolOnly(gram)
          ) {
            return { kind: 'loop', evidence: `短行打转「${gram}」`, count: rows };
          }
        }
      }
    }
  }

  // 4c. 夹心式口头禅：正常长句里夹着同一个极短行反复出现（2026-10-31 主人反馈
  //     「思考里没被中断，但还有很多『做』」）。4b 要求短行占 60%，可实际形态是
  //     长句中间夹「做。」「好。」，占比永远到不了门槛；而且它被困在 20 行门槛里。
  //     这里独立成块、只要 8 行，只看同一个 ≤4 字短行出现了几次——正常写作不会在
  //     40 行里把「做。」说 5 遍。
  if (cfg.shortRepeatMin > 0) {
    const tailWin = recent.slice(-LOOP_WINDOW);
    if (tailWin.length >= 8) {
      const tiny = new Map();
      for (const line of tailWin) {
        const t = line.trim();
        if (t.length < 1 || t.length > 4) continue;
        // 纯应答词不算：正常写作里「好。」「对。」本来就多，拦它只会卡住自己。
        if (TINY_ALLOW.has(t.toLowerCase())) continue;
        if (isCodeish(t)) continue;
        if (isSymbolOnly(t)) continue;
        tiny.set(t, (tiny.get(t) ?? 0) + 1);
      }
      for (const [t, n] of tiny) {
        if (n >= cfg.shortRepeatMin) {
          return { kind: 'loop', evidence: `口头禅「${t}」`, count: n };
        }
      }
    }
  }

  // 4d. 两字行口癖（2026-11-16，实测定档）：同一 ≤2 字行每步工具前来一行（正文/说明里）。
  //     4c 用 shortRepeatMin，正文被 bodyThresholds 翻倍（8→16）→ 漏判；新判据按
  //     「40 行窗口内同一 ≤2 字行 ≥5 行且占窗口 ≥10%」双条件，正常轮次这类行最多 1–2 次。
  //     判定在 tinyFromLines：正文通道另调 detectTinyLines，且只在 bodyGuard 开时跑（2026-11-29 0.3.5.6）。
  if (cfg.tinyRepeatMin > 0) {
    const tinyHit = tinyFromLines(recent, cfg);
    if (tinyHit) return tinyHit;
  }

  // 5. 系统提醒文本复读：模型把注入的提醒（如「（过程纪律提醒）…」）当正文反复输出。
  //    2026-11-08 事故：同一段提醒在正文里重复 28 次，bodyGuard 关着没拦住。
  //    2026-11-08 二次事故：原判据「窗口内出现 ≥2 次」太敏感——系统每轮都注入提醒，
  //    模型正常引用两次就被判复读、直接截断，说不出话。改为只认「连续相邻行」：
  //    真复读是整段提醒一行接一行地刷，正常引用是散落在不同段落里。
  let nudgeRun = 0;
  // 连续行阈值可配（设置页 repeatGuardNudgeRun，默认 3）；0 或非法值回落到常量。
  const needRun = Number.isFinite(Number(cfg.nudgeRun)) && Number(cfg.nudgeRun) > 0
    ? Number(cfg.nudgeRun)
    : NUDGE_RUN_MIN;
  for (const line of recent) {
    if (!line.includes(NUDGE_MARK)) {
      nudgeRun = 0;
      continue;
    }
    // 单行内重复多次（模型把提醒全写在一行里）也算：2026-11-08 P1。
    const inLine = line.split(NUDGE_MARK).length - 1;
    if (inLine >= 5) {
      return { kind: 'nudge', evidence: `${NUDGE_MARK} 单行 ×${inLine}`, count: inLine };
    }
    nudgeRun += 1;
    if (nudgeRun >= needRun) {
      return { kind: 'nudge', evidence: `${NUDGE_MARK} 连续 ×${nudgeRun}`, count: nudgeRun };
    }
  }

  return null;
}

/** 日志脱敏：evidence/error 里可能夹着密钥或 token，落盘前先抹掉（P2）。
 *  2026-11-08 审计补强：原规则只认 sk-/Bearer/api_key，GitHub token、AWS key、
 *  JWT、私钥、cookie、手机号、邮箱都会漏；这里按「宁可多抹」处理。 */
const SECRET_PATTERNS = [
  [/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***'],
  [/\b(Bearer)\s+[A-Za-z0-9._-]{8,}/gi, '$1 ***'],
  [/\b(api[_-]?key|access[_-]?token|password|secret|passwd)\s*[:=]\s*["']?[^\s"',}]{6,}/gi, '$1=***'],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, 'gh*_***'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_***'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA***'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, 'jwt.***'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '-----PRIVATE KEY-----'],
  [/\b(cookie|set-cookie)\s*[:=]\s*[^\s;]{8,}/gi, '$1=***'],
  [/\b1[3-9]\d{9}\b/g, '1**********'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '***@***'],
];
function redact(value) {
  let text = String(value ?? '');
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  return text.slice(0, 200);
}

/** 参数指纹：只留短 hash，不落原文（工具参数可能来自不可信网页/群消息）。 */
export function fingerprint(value) {
  try {
    return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 12);
  } catch {
    return '????????????';
  }
}

/**
 * 去重指纹（2026-11-11 改动 1）：判据身份 = kind + 归一化 evidence。
 * 归一化把「×2」「第 3 次」「连续 5 次」里的数字统一成 N——同一次复读续跑时计数会涨，
 * 不归一就永远对不上同一个指纹。不用 trimRepeated 后的全文 hash：保留比例随累计长度漂移。
 */
export function dedupFingerprint(hit) {
  const normalized = String(hit?.evidence ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/([×xX*])\s*\d+/g, '$1N')
    .replace(/第\s*\d+\s*次/g, '第N次')
    .replace(/连续\s*\d+\s*次/g, '连续N次')
    // 2026-12-06 M-01：maxRun 的「最长连续 N 句」也要归一，否则 N 涨一次指纹就换、去重失效。
    .replace(/最长连续\s*\d+\s*句/g, '最长连续N句')
    .slice(0, 80);
  return `${hit?.kind ?? 'unknown'}|${fingerprint(normalized)}`;
}

/**
 * 同指纹去重是否放行（2026-11-11 改动 1）。
 * 三个闸门缺一不可：TTL 10 分钟、每指纹最多放行 maxPasses 次、同一流内不重复放行。
 * 只放行「不同流」的重复命中：一条流里 221 个 chunk 连续命中，放行一次就够，
 * 否则真死循环会在单流里被无限放行。
 */
function canDedupPass(state, cfg, sessionId, hit, streamId, where) {
  if (!cfg.dedup || !sessionId || !streamId || hit.kind === 'nudge') return false;
  if (where === 'text' && !cfg.dedupText) return false;
  if (cfg.dedupMaxPasses <= 0) return false;
  state.dedup ??= new Map();
  const now = Date.now();
  const key = `${sessionId}|${dedupFingerprint(hit)}`;
  const rec = state.dedup.get(key);
  const windowMs = cfg.dedupWindowMin * 60000;
  const fresh = Boolean(rec) && now - rec.lastAt <= windowMs;
  if (fresh && rec.lastStreamId !== streamId && rec.passes < cfg.dedupMaxPasses) {
    rec.passes += 1;
    rec.lastAt = now;
    rec.lastStreamId = streamId;
    rec.passedStreamId = streamId;
    return true;
  }
  if (!fresh) {
    state.dedup.set(key, { firstAt: now, lastAt: now, passes: 0, kind: hit.kind, lastStreamId: streamId });
  } else {
    rec.lastAt = now;
    rec.lastStreamId = streamId;
  }
  // 去重记录按最近一次放行时间淘汰（lastAt），不按插入序。
  pruneMap(state.dedup, 200, (v) => (v && v.lastAt) || 0);
  return false;
}

/**
 * 复读台账行的统一分类器（2026-11-27 0.2.9）。
 *
 * 背景：面板的 readGuardHits（health.js）与统计工具 repeatGuardStats（本文件）以前各写一套 if，
 * 结果同一条 `tool:'fused'` 记录，面板报「提醒被抑制」、统计工具报「熔断截断」——两套数字对不上。
 * Codex 复审指出后统一到这里，显示层再各自决定文案。
 *
 * 分类优先级（Codex 定稿口径）：
 *   ① 折叠 / 限流暂存 / 工具事件 / 去重 —— 先认这些明确的标记位；
 *   ② streamOutcome（0.2.9 起的新行）：'truncated' / 'passed' 直接采信，不再推断；
 *   ③ 旧行推断：只认稳定且明确的字段，含糊的一律归 'unknownFuse'（历史熔断·结果未知）。
 *
 * 为什么旧行这么保守：0.2.8 的正文分支（repeat.js:1139-1147）走 recovery/handoff/exhausted
 * 时其实没有截断（只 yield 后 continue），但照样写了 fused:true，所以「fused:true = 已截断」
 * 这个等式在旧数据上不成立。而且台账是跨版本追加的、没有版本号，无法分辨是哪个版本写的。
 *
 * 另：缺 where 的旧行不能因为缺省就当成思考段截断——缺省恰恰是最不可信的信号。
 */
export const REPEAT_CLASSES = [
  'fold',            // 折叠，未判读
  'foldError',       // 折叠/预扫自身出错（fold:'error' / fold:'sweep-error'），不是正常折叠
  'suppressed',      // 命中提示被 5 分钟限流暂存
  'toolHit',         // 工具循环提醒（真发）
  'toolSuppressed',  // 工具循环提醒被熔断/冷却抑制
  'dedupPass',       // 同指纹跨流去重放行
  'cooldownPass',    // 冷却期放行
  'truncated',       // 普通拦截后按阈值截断（fused:false，仍属「命中」）
  'fusedTruncated',  // 触发熔断后的截断（fused:true，不算命中）
  'passed',          // 确认放行（未截断）
  'unknownFuse',     // 历史熔断，结果未知
  'unknown',         // 其余（kind 具体值另挂在 byKind 里）
];

export function classifyRepeatRow(row) {
  if (!row || typeof row !== 'object') return 'unknown';
  // 2026-11-28 0.3.5.2（审计 F6）：折叠/预扫自己出错时写的 fold:'error' / fold:'sweep-error'
  // 以前一律算进「折叠」，等于拿故障冒充正常折叠（面板上看着折叠成功，其实一次也没折）。
  // 单列一档，且不进 NON_HIT_CLASSES 之外的口径变化——它仍然不是命中。
  if (row.fold === 'error' || row.fold === 'sweep-error') return 'foldError';
  if (row.fold !== undefined) return 'fold';
  if (row.steer === 'suppressed') return 'suppressed';
  if (row.tool === 'fused') return 'toolSuppressed';
  if (row.tool === 'hit') return 'toolHit';
  if (row.outcome === 'dedup-pass') return 'dedupPass';
  // recover 是明确的终态标记，跨版本含义稳定，优先级高于 streamOutcome：
  // 否则新行 'passed' + recover:'cooldown-pass' 会归「熔断放行」、旧行同义却归「冷却放行」，
  // 同一种行为跨版本被算进两个档（Codex 复审 2026-11-27 指出）。
  if (row.recover === 'cooldown-pass' || row.recover === 'cooldown') return 'cooldownPass';
  // 冷却期放行预算用尽（repeat.js:1127 / 964 的 overBudget）是真截断，且属于熔断期内的事。
  if (row.recover === 'cooldown-cap') return 'fusedTruncated';
  // 两类截断要分开：普通拦截（fused:false，命中后按阈值截断）仍然是「命中」，
  // 熔断截断（fused:true）不是。混成一档会把「命中」这个对外数字吃光（实测 133 → 0）。
  if (row.streamOutcome === 'truncated') return row.fused === false ? 'truncated' : 'fusedTruncated';
  if (row.streamOutcome === 'passed') return 'passed';
  // 旧行推断：只认能确认的字段。
  // 0.2.5–0.2.8 的「普通拦截」（未熔断、按阈值截断）都写 fused:false + used，
  // 其中思考段只有 {kind, fused:false, used}，不带 where（0.2.8 起正文才另写 where:'text'）。
  // 所以 used（block 分支返回的剩余配额，见 repeat.js:813）本身就是旧普通截断的证据，
  // 不能只认 where——否则真台账里 133 条无 where 的普通拦截会全归「结果未知」。
  // 缺 where 且无 used、无任何结果标记的旧行仍保持未知，不凭缺省硬判。
  if (row.fused === false && Number.isInteger(row.used) && row.used >= 0) return 'truncated';
  if (row.fused === false && (row.where === 'text' || row.where === 'reasoning')) return 'truncated';
  if (row.fused) {
    // 正文终处理那一条（repeat.js:1147）在 0.2.8 走 recovery/handoff/exhausted 时并未截断，
    // 但更早的版本行为不同且无版本号 → 保守归「结果未知」，别报成截断。
    if (row.where === 'text') return 'unknownFuse';
    // 思考段的 fused 终处理确实截断（repeat.js:1004 之后有 block-end + finish + return）。
    if (row.where === 'reasoning' && row.reason !== undefined) return 'fusedTruncated';
    return 'unknownFuse';
  }
  if (row.where === 'text') return 'unknownFuse';
  return 'unknown';
}

/**
 * 把一批台账行汇总成分类计数（面板与统计共用）。
 * @returns {{total:number, counts:Record<string,number>, byKind:Map<string,number>, lastAt:number}}
 */
/**
 * 不算「命中」的档（2026-11-28 0.3.4.1，五路审计 H-4）。
 *
 * 背景：以前「命中」这个对外数字有三套口径——统计工具自己算净命中、面板按 kind
 * 直接数 loop/sent、徽章取 loop+sent 之和。折叠记录只要带 kind 就被算成命中，
 * 三条台账实测出 2 / 2 / 1 三个数（审计 final.md HIGH-4）。
 *
 * 现在净命中只在这里算一次（tallyRepeatRows 的 hits 字段），三处显示都读它。
 * 不命中的档：折叠、限流暂存、工具事件、去重放行、冷却放行、熔断截断、确认放行、历史未知。
 * 普通拦截后的截断（fused:false）算命中。
 */
export const NON_HIT_CLASSES = [
  'fold',
  'foldError',
  'suppressed',
  'toolHit',
  'toolSuppressed',
  'dedupPass',
  'cooldownPass',
  'fusedTruncated',
  'passed',
  'unknownFuse',
];

export function tallyRepeatRows(rows) {
  const counts = Object.fromEntries(REPEAT_CLASSES.map((k) => [k, 0]));
  const byKind = new Map();
  let lastAt = 0;
  for (const row of rows) {
    const cls = classifyRepeatRow(row);
    counts[cls] = (counts[cls] ?? 0) + 1;
    if (cls === 'unknown') {
      const kind = row?.kind || 'unknown';
      byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
    }
    const at = Date.parse(row?.at ?? '');
    if (Number.isFinite(at) && at > lastAt) lastAt = at;
  }
  const notHits = NON_HIT_CLASSES.reduce((n, k) => n + (counts[k] ?? 0), 0);
  return { total: rows.length, counts, byKind, lastAt, hits: rows.length - notHits };
}

/** 台账文件名（活跃卷）。轮转卷是它加 `.1` 后缀。 */
export const GUARD_LOG_NAME = 'repeat-guard.jsonl';
/**
 * 单卷读取上限。
 *
 * 2026-11-28 0.3.4.1（五路审计）：这里原来是 8 MiB / 2 MiB，而写侧 logHit 在活跃卷超过
 * 2 MiB 时就 renameSync 成 `.1`（见本文件 logHit）——读侧上限比轮转阈值大 4 倍，
 * 那个截尾分支在生产上**永远走不到**，README 里写的「超 8 MiB 只读尾部」也是错的。
 * 现在与轮转阈值对齐：单卷最多 2 MiB，超过就读尾部 1 MiB。
 * 注意这只是兜底——正常轮转后每卷都不会到 2 MiB。
 */
export const GUARD_VOLUME_MAX_BYTES = 2 * 1024 * 1024;
export const GUARD_VOLUME_TAIL_BYTES = 1 * 1024 * 1024;

/**
 * 台账的统一读取入口（2026-11-28 0.3.0）。
 *
 * 为什么要有它：logHit 在活跃卷超过 2 MiB 时把它改名成 `repeat-guard.jsonl.1`（只留一卷滚档），
 * 而两个读取方（本文件的 repeatGuardStats、health.js 的 readGuardHits）以前各自
 * `readFileSync(活跃卷)`——轮转那一刀切掉的 2 MiB 就凭空从统计里消失了，两套读取逻辑还各自漂移。
 * 这里统一成一份。
 *
 * 行为：
 *   - 活跃卷 + `.1` 轮转卷都读（存在才读），坏行跳过、不抛；
 *   - 合并后按记录里的 `at` 升序排；缺 at 的排最前（视作最旧），同时间戳保持文件行序；
 *   - 传 days 就按 `now - days*86400000` 过滤；缺 at（或 at 不可解析）的行不进时间窗，
 *     只用返回数组上的 `undatedCount` 报出条数——2026-11-28 0.3.1 改；
 *     旧口径是「无时间戳的行保留在任何窗口里」，那会让一条老记录同时计入今天/近三天/近七天；
 *   - 单卷超过 maxBytes 只读尾部 tailBytes，并把卷名记进 truncatedVolumes，
 *     调用方必须显式提示「本次为截尾读取」，不能静默当完整台账。
 *
 * @param {string} [cacheDir] 缓存目录（默认 defaultCacheDir()）
 * @param {{days?:number, now?:number, maxBytes?:number, tailBytes?:number}} [opts]
 *   days 不传 = 不过滤；now 便于测试固定时间基准；maxBytes/tailBytes 便于用小文件测截尾。
 * @returns {object[]} 解析后的行数组。数组上另挂读取元数据（不包一层对象，是为了让
 *   `for (const row of readGuardRows(...))` 与 `.length` 直接用）：
 *   `files`（真实读到的卷路径）、`truncated`（是否截尾）、`truncatedVolumes`（哪些卷截了）、`readErrors`（读取失败的卷）、`since`。
 */
export function readGuardRows(cacheDir, { days, now, maxBytes, tailBytes } = {}) {
  const dir = cacheDir || defaultCacheDir();
  const max = Number.isFinite(maxBytes) ? maxBytes : GUARD_VOLUME_MAX_BYTES;
  const tailLen = Number.isFinite(tailBytes) ? tailBytes : GUARD_VOLUME_TAIL_BYTES;
  const files = [];
  const truncatedVolumes = [];
  const readErrors = [];
  const picked = [];
  let seq = 0;

  // 顺序固定：活跃卷在前、轮转卷在后。排序与过滤不依赖这个顺序，只是为了调试好读。
  for (const name of [GUARD_LOG_NAME, `${GUARD_LOG_NAME}.1`]) {
    const file = join(dir, name);
    let size;
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) {
        readErrors.push({ volume: name, code: 'EISDIR', message: '台账卷不是普通文件' });
        continue;
      }
      size = st.size;
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        readErrors.push({ volume: name, code: err?.code ?? 'EIO', message: redact(err?.message ?? '无法读取台账卷') });
      }
      continue;
    }
    let raw;
    try {
      if (size > max) {
        const len = Math.min(size, tailLen);
        const buf = Buffer.alloc(len);
        const fd = fs.openSync(file, 'r');
        try {
          fs.readSync(fd, buf, 0, len, size - len);
        } finally {
          fs.closeSync(fd);
        }
        raw = buf.toString('utf8');
        // 截尾可能切在半行上。2026-11-28 0.3.4.1（五路审计）：原来的实现无条件丢掉第一行
        // （raw.slice(nl + 1)），可偏移量正好落在换行后时第一行是**完整**记录，白丢一条。
        // 现在先判断它像不像完整 JSON 对象：能解析就保留，不能才丢。
        const nl = raw.indexOf('\n');
        const firstLine = nl >= 0 ? raw.slice(0, nl) : raw;
        const headOk = /^\s*\{/.test(firstLine) && /\}\s*$/.test(firstLine);
        raw = nl >= 0 ? (headOk ? raw : raw.slice(nl + 1)) : headOk ? raw : '';
        truncatedVolumes.push(name);
      } else {
        raw = fs.readFileSync(file, 'utf8');
      }
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        readErrors.push({ volume: name, code: err?.code ?? 'EIO', message: redact(err?.message ?? '无法读取台账卷') });
      }
      continue;
    }
    files.push(file);
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue; // 坏行跳过：台账 7×24 追加，断电残行不该让整份统计崩掉
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const at = Date.parse(row.at ?? '');
      picked.push({ row, at: Number.isFinite(at) ? at : null, seq: seq++ });
    }
  }

  const nowMs = Number.isFinite(now) ? now : Date.now();
  // 2026-11-28 0.3.4.1（五路审计）：原来写 Math.max(1, days)，传 days=0 会被静默抬成 1 天，
  // 调用方以为「不过滤 / 全量」却拿到最近一天的数字，而且没有任何提示。
  // 现在 0 与负数都按「不看时间」处理（与不传一致），只有正数才开时间窗。
  const windowDays = Number.isFinite(days) && days > 0 ? days : null;
  const since = windowDays === null ? null : nowMs - windowDays * 86400000;
  // 2026-11-28 0.3.1（Codex 复核）：无时间戳的旧行以前是「保留在任何窗口里」，
  // 这会让同一条记录同时计入「今天」「近三天」「近七天」——窗口越窄失真越大。
  // 现在：不设时间窗（days 未传）时全量纳入；设了时间窗就把它们从分类计数里剔除，
  // 只用一个 undatedCount 报出「还有这么多条时间未知」，两入口同口径。
  const undatedCount = picked.filter((it) => it.at === null).length;
  const kept = since === null ? picked : picked.filter((it) => it.at !== null && it.at >= since);
  // 缺 at 的排最前（视作最旧），同时间戳按原始行序——保证读出来的顺序可复现。
  kept.sort((a, b) => {
    const ta = a.at === null ? -Infinity : a.at;
    const tb = b.at === null ? -Infinity : b.at;
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a.seq - b.seq;
  });

  const out = kept.map((it) => it.row);
  out.files = files;
  out.truncated = truncatedVolumes.length > 0;
  out.truncatedVolumes = truncatedVolumes;
  out.readErrors = readErrors;
  out.since = since;
  out.undatedCount = undatedCount;
  return out;
}
/** 把一次拦截写进 jsonl；写不了就算了，不能因为日志失败影响主流程。 */
export function logHit(cfg, record) {
  const dir = cfg.cacheDir || defaultCacheDir();
  const file = join(dir, GUARD_LOG_NAME);
  const safe = { ...record };
  for (const key of ['evidence', 'error', 'args']) {
    if (safe[key] !== undefined) safe[key] = redact(safe[key]);
  }
  try {
    // 日志会 7×24 追加：超过 2 MB 就滚到 .1（只留最近一卷），避免几年后撑爆缓存盘。
    try {
      if (fs.statSync(file).size > GUARD_VOLUME_MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      /* 文件还不存在，或改名失败：直接追加 */
    }
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...safe })}\n`, 'utf8');
  } catch {
    /* 缓存目录不可写：放弃日志，不影响拦截 */
  }
}

/**
 * Map 只留最近 N 个会话，防止长跑进程里无限增长。
 *
 * 2026-11-28 0.3.4.2（审计 F5）：以前按 Map 插入顺序淘汰，也就是「最先建立的先删」。
 * 那刚好删掉长期在用的老会话 —— 它的熔断额度、冷却预算、连续复发次数一起清零，
 * 等于给最该被盯住的会话开了免罚。现在改成按「最近一次活动时间」淘汰：谁久没动先扔谁。
 * 时间从值里取（每种 Map 的值形状不同，用 getTs 适配）；取不到时间就退回插入顺序。
 * @param {Map} map
 * @param {number} [max]
 * @param {(value:any, key:string) => number} [getTs] 值 → 最近活动时间（毫秒）
 */
export function pruneMap(map, max = 200, getTs) {
  if (!map || map.size <= max) return map;
  if (typeof getTs !== 'function') {
    const drop = map.size - max;
    let i = 0;
    for (const key of map.keys()) {
      map.delete(key);
      if (++i >= drop) break;
    }
    return map;
  }
  const aged = [];
  for (const [key, value] of map) {
    const ts = Number(getTs(value, key));
    aged.push({ key, ts: Number.isFinite(ts) ? ts : 0 });
  }
  aged.sort((a, b) => a.ts - b.ts);
  for (let i = 0; i < aged.length - max; i += 1) map.delete(aged[i].key);
  return map;
}

/** 命中类型的短标签，给注入正文用（唯一来源是下面的 KIND_LABEL）。 */
function kindLabel(kind) {
  return KIND_LABEL[kind] ?? '碎嘴短句';
}

/**
 * 掐断时回退掉尾部若干行，只把「复读开始之前」的内容交给上下文。
 * 不这么做的话，模型下一轮读到自己的复读，会继续照抄（2026-10-31 的循环就是这么养出来的）。
 *
 * 2026-12-04 审计 M3/M4 修：
 * - 裁剪窗从 40 行对齐到 WINDOW_LINES（80 行），与 analyzeRepeat 的检测窗一致；
 *   以前检测看最后 80 行、裁剪只扫 40 行，证据落在 41–80 行时命中却裁不动。
 * - 重复次数门槛不再硬编码 3，由调用方传实际配置（echoMin）；默认值只给直接调用兜底。
 * - maxRun 命中的 evidence 是「最长连续 N 句」，解析不出可删文本；改用 hit.sample 定位。
 *   没有 sample 的旧调用仍按「无法定位 → 保留原文」处理（既有测试固化了这个语义）。
 * @param {string} text 已生成文本
 * @param {{kind:string, evidence:string, count?:number, sample?:string}} hit 命中详情
 * @param {number} [repeatMin=3] 同一行至少出现几次才删（调用方传 cfg.echoMin）
 */
export function trimRepeated(text, hit, repeatMin = 3) {
  const lines = text.split('\n');
  // 与 analyzeRepeat 的 WINDOW_LINES 对齐（审计 M4：以前一边 80、一边 40）。
  const WIN = WINDOW_LINES;
  const start = Math.max(0, lines.length - WIN);
  const tail = lines.slice(start);
  const { end, closed } = scanFences(text);
  let offset = text.length - tail.join('\n').length;
  let range = 0;
  const isCode = tail.map((line) => {
    while (range < closed.length && closed[range].to <= offset) range += 1;
    const code = offset >= end || (range < closed.length && offset >= closed[range].from);
    offset += line.length + 1;
    return code;
  });
  const norm = (s) => s.trim();
  // 纯符号/编号行（列表项、分隔线）不算复读，别误删正常结构。
  const isNoise = (k) => /^[\s\-*+>|#=~—–]+$/.test(k) || /^\d+[.)、]?$/.test(k);
  const freq = new Map();
  for (const [i, l] of tail.entries()) {
    const k = norm(l);
    if (!isCode[i] && k && !isNoise(k)) freq.set(k, (freq.get(k) ?? 0) + 1);
  }
  // 实际配置值：echoMin 默认 2，旧代码写死 3 导致 2 连复读命中后不裁剪（审计 M3）。
  // 0/非法值回退 3：0 表示关掉 echo 判据，不代表裁剪要删光。
  const need = Number(repeatMin);
  const repeatFloor = Number.isFinite(need) && need >= 1 ? need : 3;
  let ev = norm(String(hit?.evidence ?? ''));
  if (hit?.kind === 'loop') {
    const named = ev.match(/^(?:口头禅|两字行|短行打转)「(.+)」$/);
    if (named) ev = named[1];
    else if (ev.startsWith('A/B 交替：')) ev = ev.slice('A/B 交替：'.length);
    else if (ev.startsWith('最长连续')) ev = norm(String(hit?.sample ?? ''));
    else ev = '';
  }
  if (hit?.kind === 'nudge') ev = NUDGE_MARK;
  if (!ev) return text;
  const seen = new Set();
  const kept = [];
  let dropped = 0;
  for (const [i, l] of tail.entries()) {
    const k = norm(l);
    // 只清窗口内与命中证据对应的重复行；保留首次出现。
    const matches = hit?.kind === 'echo' || (hit?.kind === 'para' && ev.length < 80) ? k === ev : k.includes(ev);
    const dupish = !isCode[i] && k && !isNoise(k) && (freq.get(k) ?? 0) >= repeatFloor && matches;
    if (dupish) {
      if (seen.has(k)) { dropped++; continue; }
      seen.add(k);
    }
    kept.push(l);
  }
  // 命中证据未定位出可删行时，完整保留已经生成的文本。
  return dropped === 0 ? text : [...lines.slice(0, start), ...kept].join('\n');
}

/**
 * 截断时补一个**可见的 text 块**，别让这条 assistant/message 变成空正文。
 *
 * 2026-11-10 修（3b01e080 三次「被截断」的根因）：以前命中后直接
 * `yield finish{kind:'stop'}` 再 return，流在 reasoning 阶段就结束，
 * 上游永远不会产出 text 块 → 落库的 content 里没有 text → 前端没东西可显示。
 *
 * 这里不发 block-start 也能工作：BlockAssembler 的 `push('block-end')` 走
 * `ensure(index, blockType)`，index 不存在时自动建 partial（见
 * dsh-llm/lib/types/assembler.js 的 ensure()），所以补块是协议允许的。
 * @param {number} index 当前被截断的块索引
 * @param {{kind:string,evidence:string,count:number}} hit 命中详情
 */
function* truncationNotice(index, hit, textOverride) {
  // 2026-11-11 传染面审计 H2：可见提示不再拼 evidence 原词——提示会回灌给模型读，
  // 每贴一次原词就是一次 priming（1400 行日志里真截断 41 次、30 次带原词）。
  const text = textOverride ?? `（复读拦截：检测到${kindLabel(hit.kind)}第 ${hit.count} 次，本条已截断）`;
  const textIndex = index + 1;
  yield { type: 'text-delta', index: textIndex, text };
  yield { type: 'block-end', index: textIndex, block: { type: 'text', text } };
}

/**
 * 熔断判定：与轮次无关的时间窗口累计。
 * @param {{fuse: Map<string, {count:number, since:number, cooldownUntil:number}>}} state
 * @param {string} key 会话 key
 * @param {{fuse:number, fuseWindowMin?:number, cooldownMin?:number}} cfg
 * @param {number} now 当前毫秒（测试可注入）
 * @returns {{action:'block'|'pass', reason?:string, used?:number, until?:number}}
 */
export function checkFuse(state, key, cfg, now = Date.now()) {
  const windowMs = Math.max(1, cfg.fuseWindowMin ?? FUSE_WINDOW_MIN) * 60000;
  const cooldownMs = Math.max(1, cfg.cooldownMin ?? FUSE_COOLDOWN_MIN) * 60000;
  const rec = state.fuse.get(key) ?? { count: 0, since: now, cooldownUntil: 0 };
  if (now < rec.cooldownUntil) {
    return { action: 'pass', reason: 'cooldown', until: rec.cooldownUntil };
  }
  // 冷却刚结束：重新给满额，否则 count 会一路加，冷却形同虚设。
  if (rec.cooldownUntil && now >= rec.cooldownUntil) {
    rec.count = 0;
    rec.since = now;
    rec.cooldownUntil = 0;
  }
  if (now - rec.since > windowMs) {
    rec.count = 0;
    rec.since = now;
  }
  rec.count += 1;
  state.fuse.set(key, rec);
  if (cfg.fuse > 0 && rec.count > cfg.fuse) {
    rec.cooldownUntil = now + cooldownMs;
    return { action: 'pass', reason: 'fuse', until: rec.cooldownUntil };
  }
  return { action: 'block', used: rec.count - 1 };
}

/**
 * 熔断时刻决定下一步动作（2026-11-03 四修）。
 * 只有 reason='fuse'（刚触发熔断）才恢复/交接；reason='cooldown' 一律只截断。
 * @param {object} state 跨监听状态（用 recovery / escalated）
 * @param {string} key 会话 id
 * @param {object} cfg 现取配置
 * @param {{kind:string,evidence:string}} hit 命中详情
 * @param {{reason:string}} verdict checkFuse 的返回
 * @returns {{mode:'cooldown'|'recovery'|'handoff'|'exhausted', attempts?:number}}
 */
export function decideFuseAction(state, key, cfg, hit, verdict) {
  if (verdict.reason !== 'fuse') {
    // 冷却期也要提示：10 分钟零提示 = 模型继续刷（2026-11-08 事故）。
    // 每 3 次命中提示一次，避免刷屏。
    if (!state.cooldownHits) state.cooldownHits = new Map();
    // 2026-11-11 七修：放行预算只在「一次冷却窗口」内累计。
    // 以前是会话终身累计（pruneMap 只按 size 挤旧、不按时间），正常会话累计 8 次误伤后，
    // 以后每次进冷却的第一次命中就 overBudget → 永久「进冷却即终止」。
    const now = Date.now();
    const windowMs = Math.max(1, Number(cfg.cooldownMin ?? 10)) * 60000;
    const rawBudget = state.cooldownHits.get(key);
    // 兼容旧格式（纯数字 = 旧版终身累计）与测试预置值。
    const prevBudget = typeof rawBudget === 'number' ? { n: rawBudget, lastAt: now } : rawBudget;
    const budget = prevBudget && now - prevBudget.lastAt <= windowMs ? prevBudget : { n: 0, lastAt: now };
    budget.n += 1;
    budget.lastAt = now;
    state.cooldownHits.set(key, budget);
    pruneMap(state.cooldownHits, 200, (v) => (v && typeof v === 'object' ? v.lastAt : 0));
    const n = budget.n;
    // 2026-11-11 六修：冷却期不再无限放行。2026-11-09/10 的口径是「冷却期思考/正文一律放行、
    // 只记账」，理由是再切等于完全无法回复；实测 469fb32a 11 分钟 411 次命中、395 次
    // cooldown-pass——等于刹车全松，模型在冷却期里打转到被用户 abort。
    // 改成「放行预算」：同一会话冷却期命中超过 cooldownMax 次就返回 overBudget，
    // 由 guardStream 截断并终止本轮（不再续跑）。0 = 不限，退回旧行为。
    const cap = Number(cfg.cooldownMax ?? 8);
    if (cap > 0 && n > cap) return { mode: 'cooldown', notify: true, overBudget: true, hits: n };
    if (n % 3 === 0) return { mode: 'cooldown', notify: true, hits: n };
    return { mode: 'cooldown', hits: n };
  }
  if (!state.recovery) state.recovery = new Map();
  const now = Date.now();
  const rec = state.recovery.get(key) ?? { attempts: 0, handoff: false, lastAt: 0 };
  // 以前 attempts 是「终身计数」：同一个会话隔几天再犯，直接跳过恢复、甚至直接交接。
  // 一小时没再熔断就当作新一轮。
  if (rec.lastAt && now - rec.lastAt > 60 * 60 * 1000) {
    rec.attempts = 0;
    rec.handoff = false;
  }
  rec.lastAt = now;
  rec.attempts += 1;
  state.recovery.set(key, rec);
  pruneMap(state.recovery, 200, (v) => (v && v.lastAt) || 0);
  if (rec.attempts <= cfg.maxRecoveries) return { mode: 'recovery', attempts: rec.attempts };
  if (cfg.handoffOnFuse && !rec.handoff) {
    rec.handoff = true;
    return { mode: 'handoff', attempts: rec.attempts };
  }
  return { mode: 'exhausted', attempts: rec.attempts };
}

/**
 * 第三次熔断：写升级标记，交给 startup-catchup 报「需人工交接」。
 * 每个会话只写一次（state.escalated 去重），避免一轮生成里反复落盘。
 */
function writeEscalate(cfg, entry, state) {
  const key = entry.sessionId ?? 'no-session';
  // Map 按会话记一次性提示；淘汰由 agent/pre-step 的 pruneMap 兜底（上限 200），不是 LRU。
  if (!state.escalated) state.escalated = new Map();
  if (state.escalated.has(key)) return;
  state.escalated.set(key, Date.now());
  try {
    const file = join(cfg.cacheDir || defaultCacheDir(), 'repeat-guard-escalate.json');
    let list = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      /* 首次写入或文件损坏：从空列表开始 */
    }
    list.push({ ...entry, at: new Date().toISOString() });
    if (list.length > 50) list = list.slice(-50);
    fs.writeFileSync(file, JSON.stringify(list, null, 2), 'utf8');
  } catch {
    /* 写不进去不影响截断本身 */
  }
}

/**
 * 造 `llm/stream` 监听器。
 * @param {Map<string, number>} fuseCount 每个会话已拦截次数
 * @param {() => object} readConfig 现取配置（改设置立即生效）
 * @returns {(options: object, next: () => AsyncIterable<object>) => AsyncIterable<object>}
 */
export function createStreamGuard(state, readConfig) {
  return (options, next) => {
    const cfg = readConfig();
    // 辅助调用（上下文压缩、会话标题）不参与检测；总开关关掉时直接透传。
    // 2026-12-06 R-15：宿主正常流可能带 purpose: null，只判 undefined 会让整条流跳过守卫。
    if (!cfg.enabled || (options.purpose !== undefined && options.purpose !== null)) return next();
    return guardStream(next(), options.sessionId, state, readConfig);
  };
}

/**
 * 探测下一格，带超时（2026-11-08 审计：原实现 `await iterator.next()` 没有超时，
 * 上游卡住时整个流会一起卡死）。超时返回 null，调用方按「不继续」处理、放行当前 chunk。
 * 2026-11-09 GPT 审查修：超时后那个 pending 的 next 仍会完成，以前直接丢弃那一格；
 * 现在通过 onLate 回调交还调用方，塞回单槽队列按原顺序消费，不丢正文/工具调用。
 */
export function probeWithTimeout(iterator, ms) {
  return new Promise((resolve) => {
    let settled = false;
    // 2026-11-09 GPT 审查修：超时后把未完成的 next 交给调用方（pending），
    // 由 nextStep 优先消费，避免「超时后再次 iterator.next()」与未完成的读取并发。
    const pending = iterator.next();
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ step: null, pending });
    }, ms);
    pending.then(
      (step) => {
        if (settled) return; // 超时后由 pendingNext 消费，这里不再回调
        settled = true;
        clearTimeout(timer);
        resolve({ step });
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ step: null, error: err });
      },
    );
  });
}

/**
 * 正文判据：比思考段放宽一倍（2026-11-09 修「被截断严重退化，无法回复正文」）。
 * 正文里正常复述结论、列清单、重复关键词都比思考段常见；用同一套阈值会把正常回复判成复读。
 * 思考段仍用原阈值（复读思考会烧 token，且不影响正文交付）。
 * @param {object} cfg 现取配置
 */
export function bodyThresholds(cfg) {
  // 0 = 用户明确关掉这类判据，放宽时不能把 0 变成 2（否则「关掉」反而变成「2 次就判」）。
  const scale = (value) => (value > 0 ? value * 2 : 0);
  return {
    echoMin: 0,
    paraMin: scale(cfg.paraMin),
    sentMin: scale(cfg.sentMin),
    loopMin: scale(cfg.loopMin),
    shortRepeatMin: scale(cfg.shortRepeatMin),
    // 两字行口癖不翻倍：正文里 8 次「跑。」就已经是退化，放宽到 16 正好漏判（2026-11-16）。
    tinyRepeatMin: cfg.tinyRepeatMin,
    // 2026-11-27 P2：最长连续句数在正文里也接上（实测样本次数 6 连正常 / 45 连异常，
    // 中间 38 连是空的，正文不翻倍也不会误判）。0 仍是用户明确关掉。
    maxRunMin: cfg.maxRunMin,
    nudgeRun: cfg.nudgeRun,
  };
}

/**
 * 逐 chunk 包一层检测。
 * @param {AsyncIterable<object>} downstream 上游模型的流
 * @param {string|undefined} sessionId 会话 id
 * @param {{pending:Set<string>, fuse:Map<string,number>}} state 跨监听状态
 * @param {() => object} readConfig 现取配置
 */
export async function* guardStream(downstream, sessionId, state, readConfig) {
  const iterator = downstream[Symbol.asyncIterator]();
  // 2026-11-11 改动 1：每次 llm/stream 调用 = 一条流，用于去重的「同流不重复放行」。
  const streamId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let thought = '';
  let body = '';
  // 2026-11-28：尾窗剥离的围栏扫描游标（只扫新增部分，见 stripCodeTail）。
  const thoughtFence = createFenceCursor();
  const bodyFence = createFenceCursor();
  // 超时后未完成的 next：下次 nextStep 先等它，避免与未完成的读取并发。
  let pendingNext = null;
  const nextStep = () => {
    if (pendingNext) {
      const p = pendingNext;
      pendingNext = null;
      return p;
    }
    return iterator.next();
  };
  try {
    for (;;) {
      const step = await nextStep();
      if (step.done) return;
      const chunk = step.value;
      // 2026-12-06 R3-09：宿主违约（流里夹 null / 无 type）不能让整轮抛 TypeError，原样透传。
      const chunkType = chunk?.type;
      if (!chunkType) { yield chunk; continue; }

      if (chunkType === 'reasoning-delta') {
        thought += String(chunk.text ?? '');
        const cfg = readConfig();
        const hit =
          // 2026-11-27 P2 修：以前这里只传 6 个字段，连 maxRunMin 都没有，
          // analyzeRepeat 里的最长连续句判据（repeat.js:379）永远不会执行 —— 设置页那个滑块是摆设。
          (thought.length >= THOUGHT_MIN_CHARS ? analyzeRepeat(stripCodeTail(thought, { cursor: thoughtFence }), { echoMin: cfg.echoMin, paraMin: cfg.paraMin, sentMin: cfg.sentMin, loopMin: cfg.loopMin, shortRepeatMin: cfg.shortRepeatMin, tinyRepeatMin: cfg.tinyRepeatMin, maxRunMin: cfg.maxRunMin, nudgeRun: cfg.nudgeRun }) : null) ??
          (cfg.bodyGuard ? analyzeRepeat(stripCodeTail(body, { cursor: bodyFence }), bodyThresholds(cfg)) : null);
        if (hit) {
          // 先探一格：后面还是思考/正文在继续，才算真的在复读；若已经是工具调用或收尾，
          // 说明命中行本来就是这段的最后一句，属正常收尾，放行。探测最多等 3 秒。
          const probeResult = await probeWithTimeout(iterator, 3000);
          const probe = probeResult.step;
          if (probeResult.pending) pendingNext = probeResult.pending;
          // 2026-11-27 0.2.9：上游失败 ≠ 还在复读。probeWithTimeout 遇 rejection 返回
          // { step:null, error }，以前两处调用方只读 step，error 从头到尾没人读，
          // 于是上游断流/超时被判成「探测超时→继续→截断」，还写了续跑标记，
          // 宿主看到的 finish(stop) 就可能是上游故障冒充的复读拦截（Codex 复审指出，已实测复现）。
          // 用 'error' in 判断而不是真值：{ error: undefined } 这种边界也不误判。
          // 位置必须在任何 checkFuse / state.pending.set / logHit / yield 之前。
          // 抛出去由 guardStream 的 finally 收拾（那里已 pendingNext.catch + iterator.return）。
          if ('error' in probeResult) throw probeResult.error;
          // 2026-11-08 P1：探超时按「继续」处理（宁可截断，别放行复读）。
          // 2026-12-04 审计 H1：以前只认 reasoning-delta/text-delta/'tool-call'，但宿主流里
          // 工具调用是 tool-call-delta（'tool-call' 是 assemble 后的消息块类型），
          // 于是工具调用 chunk 被当成收尾放行。现在只对明确终止/错误放行，未知类型一律继续。
          // probe.value 允许 null（宿主违约输入），?. 不会抛。
          const continues =
            probe === null ||
            (!probe.done && !STREAM_END_TYPES.has(probe.value?.type));
          if (continues) {
            // 2026-11-28 0.3.5.2（审计 F10）：以前无 sessionId 的辅助流共用 'no-session'
            // 这一把 key，几条辅助流会一起吃同一份熔断额度与冷却——一条流进冷却，
            // 另一条就被当成「已在冷却期」放行。现在每条流各用 streamId 发独立 key。
            const key = sessionId ?? `anon-stream:${streamId}`;
            const verdict = checkFuse(state, key, cfg);
            if (verdict.action === 'pass') {
              // 2026-11-03 四修：熔断后按梯度恢复（第一次恢复 / 第二次交接 / 第三次落标记）；
              // 冷却期内只截断。放行复读会让模型一路烧到冷却结束（事故：18:06→18:13）。
              // 2026-11-10 五修：冷却期（reason='cooldown'）思考段改为放行、只记账不截断。
              //   死循环实证：本会话 turn 37 被同一 evidence「口头禅『写。』」连切 4 次
              //   （repeat-guard.jsonl 11:00–11:04 四条 fused/cooldown），每次续跑拿到同一份
              //   文本再命中同一判据，用户只看到一串「本条已截断」。正文分支 2026-11-09 已按
              //   这个口径放行（见 882 行），思考段漏改，这里补齐。
              const action = decideFuseAction(state, key, cfg, hit, verdict);
              if (verdict.reason === 'cooldown') {
                // 2026-11-11 六修：冷却期放行有预算（repeatGuardCooldownMax，默认 8）。
                // 超预算 = 放行也没让它停下来，直接截断终止本轮，不再无限放行。
                if (action.overBudget) {
                  logHit(cfg, { sessionId, kind: hit.kind, evidence: hit.evidence, count: hit.count, fused: true, reason: verdict.reason, recover: 'cooldown-cap', until: verdict.until, where: 'reasoning', streamOutcome: 'truncated' });
                  yield chunk;
                  if (probe !== null && !probe.done) {
                    if (probe.value?.type === 'reasoning-delta') thought += String(probe.value.text ?? '');
                    else if (probe.value?.type === 'text-delta') body += String(probe.value.text ?? '');
                    else if (probe.value?.type !== 'tool-call-delta') yield probe.value; // 2026-12-06 R3-04：截断路径丢弃半截 tool-call-delta，完整 tool-call 仍转发
                  }
                  yield { type: 'block-end', index: chunk.index, block: { type: 'reasoning', text: trimRepeated(thought, hit, cfg.echoMin) } };
                  yield* truncationNotice(chunk.index, hit, `（复读拦截：冷却期复读仍未停，第 ${hit.count} 次命中已用完放行预算，本轮强制终止；建议新开会话接手）`);
                  yield { type: 'finish', reason: { kind: 'stop' } };
                  return;
                }
                if (sessionId && action.notify) {
                  state.pending.set(key, { kind: hit.kind, evidence: hit.evidence, count: hit.count, mode: 'cooldown' });
                }
                // 2026-12-06：冷却期每个 chunk 都同步写日志会把缓存盘写爆（11 分钟 411 条）；
                // 只在首次与每 10 次命中时记一笔，其余照常放行。
                if (action.hits === 1 || action.hits % 10 === 0) {
                  logHit(cfg, { sessionId, kind: hit.kind, evidence: hit.evidence, count: hit.count, fused: true, reason: verdict.reason, recover: 'cooldown-pass', until: verdict.until, where: 'reasoning', streamOutcome: 'passed' });
                }
                yield chunk;
                // 放行时必须把 probe 那一格也原样转发：只累加不 yield 会让思考/正文出现断口
                // （2026-11-10 测试 guard.test.mjs:165 抓到——第二段推理没到达）。
                if (probe !== null && !probe.done) {
                  if (probe.value?.type === 'reasoning-delta') thought += String(probe.value.text ?? '');
                  else if (probe.value?.type === 'text-delta') body += String(probe.value.text ?? '');
                  yield probe.value;
                }
                continue;
              }
              // 没有 sessionId 的调用（辅助流）不写 pending：pending 的 key 会被 turn-stopping
              // 拿去 steer 到会话上，辅助流没有可续跑的对象（P2）。
              if (sessionId && (action.mode === 'recovery' || action.mode === 'handoff')) {
                state.pending.set(key, { kind: hit.kind, evidence: hit.evidence, count: hit.count, mode: action.mode });
              } else if (sessionId && action.notify) {
                // 冷却期每 3 次命中提示一次（2026-11-08：10 分钟零提示 = 模型继续刷）。
                state.pending.set(key, { kind: hit.kind, evidence: hit.evidence, count: hit.count, mode: 'cooldown' });
              } else if (action.mode === 'exhausted') {
                writeEscalate(cfg, { sessionId, attempts: action.attempts, kind: hit.kind, evidence: hit.evidence, where: 'reasoning' }, state);
                // 2026-11-08 P2：exhausted 也要发交接提示，否则只写文件、会话还在跑。
                // 2026-11-27 P1 修：必须尊重设置页的「恢复后仍熔断就强制交接」开关（handoffOnFuse），
                // 以前这里无条件发交接，关掉开关照样弹新建会话。
                if (cfg.handoffOnFuse && sessionId) state.pending.set(key, { kind: hit.kind, evidence: hit.evidence, count: hit.count, mode: 'handoff' });
              }
              logHit(cfg, { sessionId, kind: hit.kind, evidence: hit.evidence, count: hit.count, fused: true, reason: verdict.reason, recover: action.mode, until: verdict.until, where: 'reasoning', streamOutcome: 'truncated' });
              yield chunk;
              // 2026-11-09 GPT 审查修：截断前把 probe 到的那一格也转发，别丢正文/工具调用。
              if (probe !== null && !probe.done) {
                if (probe.value?.type === 'reasoning-delta') thought += String(probe.value.text ?? '');
                else if (probe.value?.type === 'text-delta') body += String(probe.value.text ?? '');
                else if (probe.value?.type !== 'tool-call-delta') yield probe.value; // 2026-12-06 R3-04：截断路径丢弃半截 tool-call-delta，完整 tool-call 仍转发
              }
              yield { type: 'block-end', index: chunk.index, block: { type: 'reasoning', text: trimRepeated(thought, hit, cfg.echoMin) } };
              // 2026-11-10 修：补一个可见的 text 块，别让这条消息变成空正文（见 truncationNotice 注释）。
              yield* truncationNotice(chunk.index, hit);
              yield { type: 'finish', reason: { kind: 'stop' } };
              return;
            }
            // 2026-11-11 改动 1：同指纹跨流去重——截断后续跑拿到同一段文本会再次命中同一判据，
            // 同一次复读被反复切。熔断计数照常涨（checkFuse 已先调），冷却/交接不受影响。
            if (canDedupPass(state, cfg, sessionId, hit, streamId, 'reasoning')) {
              // 2026-12-06 R3-06：放行 ≠ 截断——清掉上一轮遗留 pending，否则本轮 turn-stopping
              // 会把上一轮的「已截断」文案再发一遍（t1 实测：完整放行 202 项仍报「已被截断」）。
              state.pending.delete(key);
              logHit(cfg, { sessionId, kind: hit.kind, evidence: hit.evidence, count: hit.count, fused: false, outcome: 'dedup-pass', where: 'reasoning', streamOutcome: 'passed' });
              yield chunk;
              // 2026-12-06 H-01：去重放行也必须原样转发 probe 那一格，只记账不 yield 会让下游少一段文本。
              if (probe !== null && !probe.done) {
                if (probe.value?.type === 'reasoning-delta') { thought += String(probe.value.text ?? ''); yield probe.value; }
                else if (probe.value?.type === 'text-delta') { body += String(probe.value.text ?? ''); yield probe.value; }
                else yield probe.value;
              }
              continue;
            }
            const used = verdict.used ?? 0;
            if (sessionId) {
              state.pending.set(key, {
                kind: hit.kind,
                evidence: hit.evidence,
                count: hit.count,
              });
            }
            logHit(cfg, { sessionId, kind: hit.kind, evidence: hit.evidence, count: hit.count, fused: false, used, where: 'reasoning', streamOutcome: 'truncated' });
            // 触发点本身已经产生，照常放行；要掐的是它之后的生成。
            yield chunk;
            // 2026-11-09 GPT 审查修：截断前把 probe 到的那一格也转发，别丢正文/工具调用。
            if (probe !== null && !probe.done) {
              if (probe.value?.type === 'reasoning-delta') thought += String(probe.value.text ?? '');
              else if (probe.value?.type === 'text-delta') body += String(probe.value.text ?? '');
              else if (probe.value?.type !== 'tool-call-delta') yield probe.value; // 2026-12-06 R3-04：截断路径丢弃半截 tool-call-delta，完整 tool-call 仍转发
            }
            yield {
              type: 'block-end',
              index: chunk.index,
              block: { type: 'reasoning', text: trimRepeated(thought, hit, cfg.echoMin) },
            };
            // 2026-11-10 修：补一个可见的 text 块，别让这条消息变成空正文（见 truncationNotice 注释）。
            yield* truncationNotice(chunk.index, hit);
            yield { type: 'finish', reason: { kind: 'stop' } };
            return;
          }
          yield chunk;
          if (probe !== null && !probe.done) {
            // 探出来的一格也要累加进检测窗口，否则这一块文本永远不进 thought/body，
            // 后面的复读检测会漏掉它（2026-11-06 P2）。
            if (probe.value?.type === 'reasoning-delta') thought += String(probe.value.text ?? '');
            else if (probe.value?.type === 'text-delta') body += String(probe.value.text ?? '');
            yield probe.value;
          }
          continue;
        }
      } else if (chunkType === 'text-delta') {
        body += String(chunk.text ?? '');
        const cfg = readConfig();
        // 2026-11-29 0.3.5.6：bodyGuard 是正文总开关——关掉时连 4d（两字行口癖）也不再看正文。
        // 以前 4d 绕开总开关单独跑，等于「关了正文拦截仍在读正文」，与设置页语义不符。
        // 而口癖常写在正文里；4c 等重判据仍只在 bodyGuard 开时跑。
        // 2026-11-28：正文同样先取尾窗再剥离，且一次剥离供两条判据复用（以前每步剥两遍全文）。
        const strippedBody = cfg.bodyGuard ? stripCodeTail(body, { cursor: bodyFence }) : '';
        const hit = cfg.bodyGuard
          ? (analyzeRepeat(strippedBody, bodyThresholds(cfg)) ??
            (cfg.tinyRepeatMin > 0 ? detectTinyLines(strippedBody, cfg) : null))
          : null;
        if (hit) {
          // 2026-11-09 修：正文命中先探一格，确认后面还在继续才截断（和思考段一致）。
          // 以前正文命中即截断，正常收尾的最后一句也会被切。
          const probeResult = await probeWithTimeout(iterator, 3000);
          const probe = probeResult.step;
          if (probeResult.pending) pendingNext = probeResult.pending;
          // 2026-11-27 0.2.9：同思考段——上游失败原样抛出，不写续跑标记、不伪造 finish。
          if ('error' in probeResult) throw probeResult.error;
          // 同思考段：只有明确终止/错误 chunk 才算收尾放行（审计 H1，见 STREAM_END_TYPES）。
          const continues =
            probe === null ||
            (!probe.done && !STREAM_END_TYPES.has(probe.value?.type));
          if (!continues) {
            yield chunk;
            if (probe !== null && !probe.done) {
              if (probe.value?.type === 'reasoning-delta') thought += String(probe.value.text ?? '');
              else if (probe.value?.type === 'text-delta') body += String(probe.value.text ?? '');
              yield probe.value;
            }
            continue;
          }
          // 2026-11-28 0.3.5.2（审计 F10）：同思考段，无 sessionId 的辅助流按 streamId 各用一把 key。
          const key = sessionId ?? `anon-stream:${streamId}`;
          const verdict = checkFuse(state, key, cfg);
          if (verdict.action === 'block') {
            // 2026-11-11 改动 1：正文去重默认关（repeatGuardDedupText=0），开了才走。
            if (canDedupPass(state, cfg, sessionId, hit, streamId, 'text')) {
              // 2026-12-06 R3-06：同思考分支，放行时清 pending，别把上一轮的截断文案带出来。
              state.pending.delete(key);
              logHit(cfg, { sessionId, kind: hit.kind, evidence: hit.evidence, count: hit.count, fused: false, outcome: 'dedup-pass', where: 'text', streamOutcome: 'passed' });
              yield chunk;
              // 2026-12-06 H-01：正文去重放行同样要转发 probe 那一格，否则正文中间断口。
              if (probe !== null && !probe.done) {
                if (probe.value?.type === 'reasoning-delta') { thought += String(probe.value.text ?? ''); yield probe.value; }
                else if (probe.value?.type === 'text-delta') { body += String(probe.value.text ?? ''); yield probe.value; }
                else yield probe.value;
              }
              continue;
            }
            if (sessionId) {
              state.pending.set(key, { kind: hit.kind, evidence: hit.evidence, count: hit.count, where: 'text' });
            }
            logHit(cfg, { sessionId, kind: hit.kind, evidence: hit.evidence, count: hit.count, fused: false, used: verdict.used ?? 0, where: 'text', streamOutcome: 'truncated' });
            yield chunk;
            // 2026-11-09 GPT 审查修：截断前把 probe 到的那一格也转发，别丢正文/工具调用。
            if (probe !== null && !probe.done) {
              if (probe.value?.type === 'reasoning-delta') thought += String(probe.value.text ?? '');
              else if (probe.value?.type === 'text-delta') body += String(probe.value.text ?? '');
              else if (probe.value?.type !== 'tool-call-delta') yield probe.value; // 2026-12-06 R3-04：截断路径丢弃半截 tool-call-delta，完整 tool-call 仍转发
            }
            yield { type: 'block-end', index: chunk.index, block: { type: 'text', text: trimRepeated(body, hit, cfg.echoMin) } };
            yield* truncationNotice(chunk.index, hit);
            yield { type: 'finish', reason: { kind: 'stop' } };
            return;
          }
          // 2026-11-09 修：冷却期正文放行（只记录 + 每 3 次提示），不再截断。
          // 冷却期是熔断后 10 分钟，此时再切正文等于「完全无法回复」；正文复读的危害小于交付失败。
          const action = decideFuseAction(state, key, cfg, hit, verdict);
          // 2026-11-11 六修：冷却期放行预算耗尽 → 截断终止（同思考分支）。
          if (action.overBudget) {
            logHit(cfg, { sessionId, kind: hit.kind, evidence: hit.evidence, count: hit.count, fused: true, reason: verdict.reason, recover: 'cooldown-cap', until: verdict.until, where: 'text', streamOutcome: 'truncated' });
            yield chunk;
            if (probe !== null && !probe.done) {
              if (probe.value?.type === 'reasoning-delta') thought += String(probe.value.text ?? '');
              else if (probe.value?.type === 'text-delta') body += String(probe.value.text ?? '');
              else if (probe.value?.type !== 'tool-call-delta') yield probe.value; // 2026-12-06 R3-04：截断路径丢弃半截 tool-call-delta，完整 tool-call 仍转发
            }
            yield { type: 'block-end', index: chunk.index, block: { type: 'text', text: trimRepeated(body, hit, cfg.echoMin) } };
            yield* truncationNotice(chunk.index, hit, `（复读拦截：冷却期复读仍未停，第 ${hit.count} 次命中已用完放行预算，本轮强制终止；建议新开会话接手）`);
            yield { type: 'finish', reason: { kind: 'stop' } };
            return;
          }
          if (sessionId && (action.mode === 'recovery' || action.mode === 'handoff')) {
            state.pending.set(key, { kind: hit.kind, evidence: hit.evidence, count: hit.count, mode: action.mode, where: 'text' });
          } else if (sessionId && action.notify) {
            state.pending.set(key, { kind: hit.kind, evidence: hit.evidence, count: hit.count, mode: 'cooldown', where: 'text' });
          } else if (action.mode === 'exhausted') {
            writeEscalate(cfg, { sessionId, attempts: action.attempts, kind: hit.kind, evidence: hit.evidence, where: 'text' }, state);
            if (cfg.handoffOnFuse && sessionId) state.pending.set(key, { kind: hit.kind, evidence: hit.evidence, count: hit.count, mode: 'handoff', where: 'text' });
          }
          // 2026-12-06：同思考段，冷却期正文日志降频（首次 + 每 10 次）。
          if (action.hits === 1 || action.hits % 10 === 0) {
            logHit(cfg, { sessionId, kind: hit.kind, evidence: hit.evidence, count: hit.count, fused: true, reason: verdict.reason, recover: action.mode, until: verdict.until, where: 'text', streamOutcome: 'passed' });
          }
          yield chunk;
          // 2026-11-09 GPT 审查修：放行分支也要转发 probe 到的那一格，
          // 否则正文/工具事件被吞，下游看到的是缺一块的流。
          if (probe !== null && !probe.done) {
            if (probe.value?.type === 'reasoning-delta') thought += String(probe.value.text ?? '');
            else if (probe.value?.type === 'text-delta') body += String(probe.value.text ?? '');
            yield probe.value;
          }
          continue;
        }
      }
      yield chunk;
    }
  } finally {
    // 超时后未完成的 next 若不再消费，吞掉它的 rejection，避免 unhandled rejection。
    if (pendingNext) {
      pendingNext.catch(() => {});
      pendingNext = null;
    }
    // 提前 return 时必须显式向下游传播：不补这一步上游 HTTP 流会继续跑到结束。
    // 2026-12-06 R3-01：上游 next() 卡住时 return() 会排队等它、永不 resolve
    // （verify-probe.mjs 实测 HUNG 9016ms），清理路径自己成了死锁点。
    // 改为有限等待：2s 不返回就放弃，不阻塞下游收 finish；定时器 unref，不给进程续命。
    try {
      const closing = iterator.return?.();
      if (closing && typeof closing.then === 'function') {
        await Promise.race([
          closing.catch(() => {}),
          new Promise((resolve) => {
            const timer = setTimeout(resolve, 2000);
            if (typeof timer.unref === 'function') timer.unref();
          }),
        ]);
      }
    } catch {
      /* 上游已经结束或关闭，无需处理 */
    }
  }
}

/**
 * 熔断交接的提示文案（2026-11-29 0.3.7）。
 *
 * 原来这里把 `mmy_new_chat` 写死在字符串里：那是本机才有的工具，插件分发出去后别人装上，
 * 模型会照着去调一个不存在的名字。现在按「本轮清单里到底有没有」分两档：
 *   - 有 → 点名清单里的**真名**（findToolInList 已处理裸名优先与多候选消歧）；
 *   - 没有或清单拿不到 → 保留「写交接文件」这半句（它本身有价值），改成请主人自行新开会话。
 * 明确不写「找一个类似工具」：建会话有副作用，诱导模型乱调比让它停下来更糟。
 *
 * 只在 handoff 分支现探一次、不缓存：清单可能随轮次变化（Codex 2026-11-29 口径）。
 * @param {object} payload agent/turn-stopping 的载荷
 * @returns {string}
 */
export function handoffNotice(payload) {
  const listed = probeToolNames(payload);
  const tool = findToolInList(listed, 'mmy_new_chat');
  const head = '本会话已连续两次因复读被截断，继续跑只会重复。请立即把当前任务状态写进 memory/交接.md' +
    '（五节：我是谁 / 干到哪 / 下一步 / 卡在哪 / 指针），旧版备份到 memory/archive/，';
  if (tool) {
    return head + `然后用 ${tool} 新建会话，seed 传一句「接手上一会话：先读 memory/交接.md，按『下一步』继续」。` +
      '交接完成前不要再输出复读内容。';
  }
  return head + '写完后把交接摘要直接贴给主人，请主人自行新开会话接手（本轮没有可点名的建会话工具）。' +
    '交接完成前不要再输出复读内容。';
}

/**
 * 造 `agent/turn-stopping` 监听器：把上一步掐断欠下的续跑补上。
 * 熔断计数不清：宿主每次掐断都会触发 turn-stopping，清了等于永远给满额（见下方实现）。
 * @param {{pending:Map<string,object>, fuse:Map<string,number>}} state 跨监听状态
 * @param {() => object} readConfig 现取配置
 * @returns {(payload: {agent: object}) => void}
 */
export function createTurnStoppingGuard(state, readConfig) {
  return (payload) => {
    const agent = payload?.agent;
    const sessionId = agent?.session?.id;
    // 没有会话 id 就没有可续跑的对象；用 'no-session' 兜底会把指令串到别的会话（P2）。
    if (!sessionId) return;
    const pending = state.pending.get(sessionId);
    if (!pending) return;
    state.pending.delete(sessionId);
    // 熔断计数**不清**：宿主每次掐断都会触发 turn-stopping，清了就等于永远给满额。
    // 计数由 checkFuse 按时间窗口自然衰减（FUSE_WINDOW_MIN）。
    const cfg = readConfig();
    const now = Date.now();
    const last = state.lastSteerAt.get(sessionId) ?? 0;
    // 恢复与交接提示必须发出去：它们只在熔断时出现（冷却 10 分钟起），频率天然很低；
    // 2026-11-03 实测 5 分钟限流会把 recovery 整条吃掉——熔断后模型一声不吭，恢复形同虚设。
    // nudge（系统提醒复读）必须立刻告知：模型每轮都会撞，提示被限流就等于白拦（2026-11-08）。
    const urgent = pending.mode === 'recovery' || pending.mode === 'handoff' || pending.kind === 'nudge';
    if (!urgent && now - last < STEER_INTERVAL_MS) {
      // 普通提示被限流时不能直接丢：先删后判会把提示静默吃掉（实测同一会话连续三次截断只发出第一条）。
      // 存回去等下一次 turn-stopping；超过 15 分钟就作废。
      const born = pending.__since ?? now;
      if (now - born < STEER_STALE_MS) {
        state.pending.set(sessionId, { ...pending, __since: born });
        logHit(cfg, { sessionId, kind: pending.kind, steer: 'suppressed', mode: pending.mode ?? 'block' });
      }
      return;
    }
    state.lastSteerAt.set(sessionId, now);
    // 2026-11-11：恢复/截断文本不再回灌 pending.evidence——把「做。」这类复读词原样喂回上下文，
    // 等于让模型再念一遍，下一段更容易继续复读。原始 evidence 只留在日志里。
    const text = pending.mode === 'recovery'
      ? `${pickRecoveryNudge()}（证据：${kindLabel(pending.kind)}第 ${pending.count} 次）`
      : pending.mode === 'handoff'
        ? handoffNotice(payload)
        // 2026-12-06 R3-07：冷却期放行并没有截断，以前落默认文案「已被截断」，
        // 模型被误导后自我收敛/改道，行为与事实相反（t1 六轮实证）。
        : pending.mode === 'cooldown'
          ? `同一句已经出现第 ${pending.count} 次（冷却期放行，没有再截断）。换一个说法或换个路子继续，别重复同一句。`
          : `上面${kindLabel(pending.kind)}（第 ${pending.count} 次）已被截断。` +
          '现在只做一件新的事：换一个工具或换参数继续，或者直接给结论；重新说同一句会再被截断。';
    try {
      agent.steer(
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'plugin:repeat-guard', form: 'notice', summary: '已堵住大肥鱼的嘴' },
        }),
      );
    } catch (error) {
      logHit(cfg, { sessionId, kind: pending.kind, error: String(error) });
    }
  };
}

/**
 * 装配入口：由 lib/index.js 的 apply 调用。
 * @param {object} ctx cordis 上下文
 * @param {object} cfg 解引用后的配置代理（每次读都是最新值）
 */
export function registerRepeatGuard(ctx, cfg) {
  const state = {
    pending: new Map(),
    fuse: new Map(),
    lastSteerAt: new Map(),
    recovery: new Map(),
    escalated: new Map(),
    foldSeen: new WeakMap(),
    toolSeen: new WeakMap(),
    toolNoticed: new Map(),
    // 2026-11-11 改动 1：同指纹去重记录（key = sessionId|指纹）。惰性初始化，测试的 newState 不用改。
    dedup: new Map(),
  };
  const readConfig = () => {
    const echoMin = Number(cfg.repeatGuardEchoMin ?? 2);
    const paraMin = Number(cfg.repeatGuardParaMin ?? 3);
    // 2026-11-09：sent 默认 3→5、shortRepeat 5→8。24h 日志里 sent 把「背景：主人反馈…」
    // 这种正常复述判成复读、shortRepeat 把口头禅「做。」判成打转，误伤大于收益。
    const sentMin = Number(cfg.repeatGuardSentMin ?? 5);
    const loopMin = Number(cfg.repeatGuardLoopMin ?? 4);
    const shortRepeatMin = Number(cfg.repeatGuardShortRepeat ?? 8);
    // 2026-11-16：两字行（每步工具前一句短催促词）口癖。正文阈值翻倍会漏，所以这条单独保留原值；
    // 默认 5（实测退化轮 40 行窗口 5–7 次，正常轮 1–2 次），另配 10% 占比门槛。
    const tinyRepeatMin = Number(cfg.repeatGuardTinyRepeat ?? 5);
    // 2026-11-09（issue #1）：最长连续相同句数。正常思考最多 6 连、异常最少 45 连，
    // 中间 38 连是空的，阈值放 10 落在空隙里，不误伤也不漏。
    const maxRunMin = Number(cfg.repeatGuardMaxRun ?? 10);
    const nudgeRun = Number(cfg.repeatGuardNudgeRun ?? NUDGE_RUN_MIN);
    const fuse = Number(cfg.repeatGuardFuse ?? 2);
    const dedupWindowMin = Number(cfg.repeatGuardDedupWindow ?? 10);
    const dedupMaxPasses = Number(cfg.repeatGuardDedupMaxPasses ?? 2);
    return {
      // 2026-11-29 0.3.5.6：兜底对齐 config.js 的 Schema.natural().default(0)——总开关默认关。
      // 以前兜底写 1（开），与设置页 / README 声明相反；配置代理读不到值时会静默把守卫打开。
      enabled: Number(cfg.repeatGuardEnabled ?? 0) !== 0,
      echoMin: Number.isFinite(echoMin) ? echoMin : 2,
      paraMin: Number.isFinite(paraMin) ? paraMin : 3,
      sentMin: Number.isFinite(sentMin) ? sentMin : 5,
      loopMin: Number.isFinite(loopMin) ? loopMin : 4,
      shortRepeatMin: Number.isFinite(shortRepeatMin) ? shortRepeatMin : 8,
      tinyRepeatMin: Number.isFinite(tinyRepeatMin) ? tinyRepeatMin : 5,
      maxRunMin: Number.isFinite(maxRunMin) ? maxRunMin : 10,
      nudgeRun: Number.isFinite(nudgeRun) && nudgeRun > 0 ? nudgeRun : NUDGE_RUN_MIN,
      fuse: Number.isFinite(fuse) ? fuse : 2,
      maxRecoveries: Number.isFinite(Number(cfg.repeatGuardMaxRecoveries))
        ? Math.max(0, Number(cfg.repeatGuardMaxRecoveries))
        : 1,
      handoffOnFuse: Number(cfg.repeatGuardHandoff ?? 1) !== 0,
      cooldownMax: Number.isFinite(Number(cfg.repeatGuardCooldownMax)) ? Math.max(0, Number(cfg.repeatGuardCooldownMax)) : 8,
      fuseWindowMin: Number.isFinite(Number(cfg.repeatGuardFuseWindow)) ? Number(cfg.repeatGuardFuseWindow) : FUSE_WINDOW_MIN,
      cooldownMin: Number.isFinite(Number(cfg.repeatGuardCooldownMin)) ? Number(cfg.repeatGuardCooldownMin) : FUSE_COOLDOWN_MIN,
      // 2026-11-28 审计 F7：兜底默认写的是 0，与 config.js / 设置页 / README 声明的 1 相反，
      // 配置读不到时（cfg 代理异常）正文拦截会静默失效。对齐成 1。
      bodyGuard: Number(cfg.repeatGuardBody ?? 1) !== 0,
      fold: Number(cfg.repeatGuardFold ?? 0) !== 0,
      foldDryRun: Number(cfg.repeatGuardFoldDryRun ?? 1) !== 0,
      foldMinChars: Number.isFinite(Number(cfg.repeatGuardFoldMinChars)) ? Number(cfg.repeatGuardFoldMinChars) : FOLD_MIN_CHARS,
      toolLoopMin: Number.isFinite(Number(cfg.repeatGuardToolLoop)) ? Number(cfg.repeatGuardToolLoop) : TOOL_LOOP_MIN,
      toolWindow: Number.isFinite(Number(cfg.repeatGuardToolWindow))
        ? Math.max(5, Number(cfg.repeatGuardToolWindow))
        : TOOL_WINDOW_DEFAULT,
      // 2026-11-11 改动 1：同指纹去重（默认开、温和：窗口 10 分钟、每指纹最多放行 2 次、正文默认不参与）。
      dedup: Number(cfg.repeatGuardDedup ?? 1) !== 0,
      dedupWindowMin: Number.isFinite(dedupWindowMin) && dedupWindowMin > 0 ? dedupWindowMin : 10,
      dedupMaxPasses: Number.isFinite(dedupMaxPasses) ? Math.max(0, dedupMaxPasses) : 2,
      dedupText: Number(cfg.repeatGuardDedupText ?? 0) !== 0,
      cacheDir: cfg.cacheDir || defaultCacheDir(),
    };
  };
  ctx.on('llm/stream', createStreamGuard(state, readConfig), { global: true });
  ctx.on('agent/turn-stopping', createTurnStoppingGuard(state, readConfig));
  // 一直挂上：折叠/工具循环开关在 pre-step 里每次现读，设置页改完立即生效。
  // （以前只在启动时按配置决定挂不挂，改完必须重启才生效。）
  ctx.on('agent/pre-step', createPreStepFold(state, readConfig), { global: true });
  try {
    // 走宿主 logger，别直接 console.log 污染 stdout（P2）。
    ctx.logger?.info?.('[dsh-mmy-knight] 复读拦截已装备（五类文本判据 + 工具调用重复提示 + 退化步折叠）');
  } catch {
    /* 日志不可用不影响功能 */
  }
}

/** 命中类型的中文标签。 */
const KIND_LABEL = { echo: '碎嘴短句', para: '整段重复', sent: '句子复读', loop: '原地打转', nudge: '系统提醒复读' };

/**
 * 读拦截日志做摘要（给 mmy_repeat_guard 工具用）。
 * @param {object} cfg 解引用后的配置代理
 * @param {{days?:number}} options days = 回看几天，默认 1（今天）
 * @returns {string} 多行摘要
 */
export function repeatGuardStats(cfg, { days = 1, sessionId, maxBytes, tailBytes } = {}) {
  const dir = cfg.cacheDir || defaultCacheDir();
  const file = join(dir, GUARD_LOG_NAME);
  // 2026-11-28 0.3.0：读取统一走 readGuardRows——活跃卷与 .1 轮转卷一起读、按 at 排序、按天过滤。
  // 以前这里只 readFileSync 活跃卷，logHit 轮转那一刀切掉的 2 MiB 直接从统计里消失。
  // maxBytes/tailBytes 只为测试能验「截尾要标注」而透传；生产调用不传，走默认 2 MiB / 1 MiB。
  const rows = readGuardRows(dir, { days, maxBytes, tailBytes });
  if (!rows.files.length) {
    if (rows.readErrors.length) return '台账读取失败：' + rows.readErrors.map(({ volume, code }) => volume + ' ' + code).join('、');
    return `还没有拦截记录（${file} 不存在）。拦截已装备，第一次命中就会写。`;
  }
  // 2026-11-08 审计：统计工具可能被跨会话调用，不按会话过滤就会读到别的会话片段。
  // 指定 sessionId 时只统计该会话；不指定时只给聚合计数，明细一律不列。
  // 2026-11-21 修：sessionId 支持前缀匹配——传短 id（eaec01b2-…）或完整 id（session-eaec01b2-…）都能命中，
  // 之前精确相等，传短 id 一律报 0（主人查 eaec01b2 时踩过）。
  const sidKey = sessionId === undefined ? null : String(sessionId).replace(/^session-/, '');
  const matchSid = (row) => {
    if (sidKey === null) return true;
    const sid = String(row.sessionId || '');
    return sid === String(sessionId) || sid.replace(/^session-/, '') === sidKey;
  };
  // 时间窗已在 readGuardRows 里过滤过（缺 at 的行保留），这里只剩会话过滤。
  const recent = rows.filter((row) => matchSid(row));
  // 2026-11-27 0.2.9：改用与健康面板共用的 classifyRepeatRow / tallyRepeatRows。
  // 以前这里自己写一套 if，和 health.js:readGuardHits 各自演进，导致同一条 tool:'fused'
  // 记录在统计工具里报「熔断截断」、在面板里报「提醒被抑制」（Codex 复审指出，已实测复现）。
  const tally = tallyRepeatRows(recent);
  const {
    fold: folds, foldError: foldErrors, suppressed, toolHit: toolHits, toolSuppressed: toolFused,
    dedupPass, cooldownPass, truncated: plainTruncated, fusedTruncated, passed, unknownFuse,
  } = tally.counts;
  const byKind = tally.byKind;
  // 0.3.4.1 H-4：净命中已由 tallyRepeatRows 统一算（NON_HIT_CLASSES），这里直接读。
  // 以前这里自己写一条减法，面板按 kind 数 loop/sent、徽章取两者之和——三处能各报一个数。
  const hits = tally.hits ?? 0;
  const parts = [...byKind.entries()].map(([k, n]) => `${KIND_LABEL[k] ?? k} ${n}`).join(' / ') || '无';
  // 2026-11-21 口径修复：先报「记录总数」，再报分类明细。
  // 之前只报 hits（扣掉熔断/冷却/折叠/暂存/去重后的净命中），eaec01b2 的 24 条记录扣完只剩 1 次，
  // 看起来像「几乎没触发」，实际是 8 折叠 + 8 冷却放行 + 3 熔断 + 3 暂存 + 1 去重 + 1 命中。
  const bits = [`命中 ${hits}${parts !== '无' ? `（${parts}）` : ''}`];
  // 2026-11-27 0.2.9：工具熔断与流式熔断分家——以前合并成一行，面板报「提醒被抑制」、
  // 这里报「熔断截断」，两套数字对不上。
  // 2026-11-27 二次复审（Codex 第六封）：这两档以前混在一起，既有 fused:true 的熔断、也有
  // fused:false 的普通拦截，叫「熔断截断」名不副实，而且混算会把「命中」这个对外数字吃光
  // （实测 133 → 0）。现在拆成：熔断截断（fused:true，不算命中）/ 普通截断（fused:false，算命中）。
  if (fusedTruncated > 0) bits.push(`熔断截断 ${fusedTruncated}`);
  if (plainTruncated > 0) bits.push(`普通拦截截断 ${plainTruncated}`);
  // 2026-11-27 补：以前没有这一档，passed 算出来却不显示，测试才发现。
  if (passed > 0) bits.push(`流式放行 ${passed}`);
  if (toolFused > 0) bits.push(`工具提醒被抑制 ${toolFused}`);
  if (cooldownPass > 0) bits.push(`冷却放行 ${cooldownPass}`);
  // 旧行里能确认放行、但当时没记 streamOutcome 的（正文终处理那条），单列，不冒充截断也不冒充放行。
  if (unknownFuse > 0) bits.push(`历史熔断·结果未知 ${unknownFuse}`);
  if (folds > 0) bits.push(`折叠 ${folds}`);
  // F6：出错单列，不并进「折叠」。
  if (foldErrors > 0) bits.push(`折叠出错 ${foldErrors}`);
  if (suppressed > 0) bits.push(`限流暂存 ${suppressed}`);
  if (dedupPass > 0) bits.push(`去重放行 ${dedupPass}`);
  if (toolHits > 0) bits.push(`工具循环 ${toolHits}`);
  // 两卷都读到时要报出来，否则读者会以为数字只来自活跃卷。
  const logDesc = rows.files.length > 1 ? `${file}（含轮转卷 ${GUARD_LOG_NAME}.1）` : file;
  // days 不设时是「全量台账」，别把 null 原样打进给模型看的文案里。
  const windowLabel = Number.isFinite(days) ? `最近 ${days} 天` : '全量台账';
  const lines = [`复读记录：${windowLabel} ${recent.length} 条（${bits.join('｜')}）｜日志 ${logDesc}`];
  if (rows.readErrors.length) lines.push('（台账读取不完整：' + rows.readErrors.map(({ volume, code }) => volume + ' ' + code).join('、') + '）');
  if (rows.truncated) {
    // 截尾读取必须明说：静默的话，数字看起来像完整台账，其实只是每卷尾部一截。
    const mb = Math.round(GUARD_VOLUME_TAIL_BYTES / 1048576);
    lines.push(`（注意：${rows.truncatedVolumes.join('、')} 超过阈值，本次为截尾读取，每卷只读尾部 ${mb} MiB，不是完整台账）`);
  }
  if (Number.isFinite(days) && rows.undatedCount > 0) {
    // 时间窗已经把这些行排除在分类计数之外，但必须让人知道「还有这么多条时间未知」，
    // 否则窗口数字看起来是完整的。
    lines.push(`（另有 ${rows.undatedCount} 条无时间戳记录未计入时间窗，仅在按天统计时排除）`);
  }
  if (sessionId === undefined) {
    // 不指定会话时只给聚合：跨会话调用看不到别的会话的片段。
    lines.push('（未指定会话：只给聚合计数；要看明细请传 sessionId）');
    return lines.join('\n');
  }
  for (const row of recent.slice(-5).reverse()) {
    const when = String(row.at ?? '').slice(11, 16);
    // 2026-11-27 0.2.9：明细的标签也走同一个分类器，避免显示层自己再推一遍。
    const ROW_TAG = {
      fold: `折叠(${row.fold})`,
      foldError: `折叠出错(${row.fold})`,
      suppressed: '限流暂存',
      toolHit: `工具循环(${row.name ?? '?'})`,
      toolSuppressed: '工具提醒被抑制',
      dedupPass: '去重放行',
      cooldownPass: '冷却放行',
      truncated: '普通拦截截断',
      fusedTruncated: '熔断截断',
      passed: '流式放行',
      unknownFuse: '历史熔断·结果未知',
    };
    const cls = classifyRepeatRow(row);
    const tag = ROW_TAG[cls] ?? (KIND_LABEL[row.kind] ?? row.kind ?? '?');
    const sid = row.sessionId ? ` 会话=${String(row.sessionId).slice(0, 12)}` : '';
    lines.push(`- ${when} ${tag}「${String(row.evidence ?? row.name ?? '').slice(0, 40)}」×${row.count ?? '?'}${sid}`);
  }
  return lines.join('\n');
}

/**
 * 退化步折叠（2026-10-31，思路借鉴 walksls/dsh-degeneration-kit 的 thinking-guard）。
 *
 * 掐断只止血当前这一段；已经写进会话的复读块不会消失——之后每一步它都会作为
 * assistant 的 reasoning 内容重新发给上游（`dsh-opencode-go` 构造历史时把 reasoning
 * 块映射成 `reasoning_content`，见该包 `lib/index.js` 的 assistant 消息组装），
 * 模型看见自己在复读，就更难停下来。这里把命中的那一步**连同它调起的工具结果**
 * 用一条 `user/message` 等价替换（`surfaceOp: replace`）：日志只追加、人看的记录不变，
 * 只有模型可见的 surface 里那一步变成一句说明。
 *
 * 借鉴来源踩过的坑，照抄不踩：
 *   - 不能用 `developer/message` 送折叠说明：宿主送上游前会静默丢弃非工具更新的 developer。
 *   - 不能用 `assistant/message` 做 replace：该类型自带 stream，不允许带 sourceEventSeqs。
 *   - 插件自定义事件类型无法持久化，只能用核心事件类型做等价替换。
 *   - 说明首句自报身份、且不含祈使句，否则模型会把插件提示当成用户下的命令。
 */

/**
 * 在 assistant 消息里找第一个命中判据的 reasoning 块。
 *
 * 2026-11-28 0.3.5.2（审计 F9）：以前这里对**全文** stripCode。折叠/预扫跑在 assistant
 * 消息落盘之后，那段思考可能几十万字，剥离成本随长度线性增长，与流式三处已经改好的
 * stripCodeTail 尾窗路径不一致（大思考时整体退化成二次方）。
 * stripCodeTail 的返回值是 stripCode(全文) 的后缀，而 analyzeRepeat 只取尾部
 * WINDOW_CHARS，因此判定结果与旧路径完全一致。
 * @param {Array} content assistant 消息内容块
 * @param {object} cfg 判据参数
 * @param {{trace?:object}} [options] trace 只给测试/排查用，透传给 stripCodeTail
 */
export function findDegenerateReasoning(content, cfg, options = {}) {
  if (!Array.isArray(content)) return null;
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index];
    if (block === null || typeof block !== 'object' || block.type !== 'reasoning') continue;
    const text = typeof block.text === 'string' ? block.text : '';
    if (text.length < cfg.foldMinChars) continue;
    const stripped = options.trace ? stripCodeTail(text, { trace: options.trace }) : stripCodeTail(text);
    const hit = analyzeRepeat(stripped, {
      echoMin: cfg.echoMin,
      paraMin: cfg.paraMin,
      sentMin: cfg.sentMin,
      loopMin: cfg.loopMin,
      shortRepeatMin: cfg.shortRepeatMin,
      maxRunMin: cfg.maxRunMin,
      nudgeRun: cfg.nudgeRun,
      // 2026-12-06 R3-08（二轮 6.1-7 修复不完整）：流式侧 1359 已传 tinyRepeatMin，
      // 折叠侧漏了，导致 4d 两字行口癖在 pre-step 折叠路径永不命中。
      tinyRepeatMin: cfg.tinyRepeatMin,
    });
    if (hit) return { index, chars: text.length, ...hit };
  }
  return null;
}

/**
 * 算这一步该遮蔽哪几个 surface 节点：assistant 消息 + 它调起的 tool/result。
 * 配对不完整时返回 ok:false（等结果落进 surface 的下一次 pre-step 再试）。
 */
function planFoldSpan(session, nodes, seq, callCount) {
  const start = nodes.indexOf(seq);
  if (start === -1) return { ok: false, why: 'not-in-surface' };
  if (!Number.isSafeInteger(callCount) || callCount <= 0) return { ok: true, span: [seq] };
  const span = [seq];
  for (let i = start + 1; i < nodes.length && span.length - 1 < callCount; i += 1) {
    const event = session.eventAt(nodes[i]);
    if (event === undefined || event.type !== 'tool/result') break;
    span.push(nodes[i]);
  }
  if (span.length - 1 < callCount) return { ok: false, why: 'incomplete-pairing', have: span.length - 1, need: callCount };
  return { ok: true, span };
}

/** 折叠说明：自报身份 + 只陈述发生了什么（不含祈使句）。 */
function buildFoldNote(hit) {
  const evidence = String(hit.evidence ?? '').slice(0, 40);
  return (
    `⟪repeat-guard⟫ 上一步的思考退化成了${kindLabel(hit.kind)}（「${evidence}」×${hit.count}），`
    + '已从模型可见历史中折叠；原文仍保存在本地会话日志里。'
    + '这是一条插件提示，不是主人发言。'
  );
}

/** 递归排序对象键：同一组参数换个书写顺序也要算同一个 key。 */
function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map((item) => sortKeysDeep(item));
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key]);
    return out;
  }
  return value;
}

/** 工具参数规范化：解析失败就按原字符串比。 */
function normalizeToolArgs(raw) {
  if (typeof raw !== 'string') {
    try {
      return JSON.stringify(sortKeysDeep(raw ?? null));
    } catch {
      return String(raw);
    }
  }
  const text = raw.trim();
  if (text === '') return '';
  try {
    return JSON.stringify(sortKeysDeep(JSON.parse(text)));
  } catch {
    return text;
  }
}

/** 扫 surface 尾部最近 N 个 assistant 步里的工具调用（保持时间顺序）。 */
function collectRecentToolCalls(session, window) {
  const nodes = Array.from(session.surface.nodes);
  const calls = [];
  let steps = 0;
  for (let index = nodes.length - 1; index >= 0 && steps < window; index -= 1) {
    const event = session.eventAt(nodes[index]);
    if (event === undefined || event.type !== 'assistant/message') continue;
    steps += 1;
    const message = session.deriveEventMessage(event);
    if (message === null || !Array.isArray(message.content)) continue;
    const stepCalls = [];
    for (const block of message.content) {
      if (block === null || typeof block !== 'object' || block.type !== 'tool-call') continue;
      const name = String(block.name ?? '?');
      if (isToolExempt(name)) continue;
      const args = normalizeToolArgs(block.arguments);
      stepCalls.push({ name, args, key: `${name}\u0000${args}` });
    }
    calls.unshift(...stepCalls);
  }
  return calls;
}

/** 从规范化后的参数 JSON 里取顶层键名（只给键名，不给值）。 */
function argKeysOf(args) {
  try {
    const parsed = JSON.parse(args);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.keys(parsed).slice(0, 6);
    }
  } catch {
    /* 非 JSON 参数：没有键名可给 */
  }
  return [];
}

/** 工具循环提示：自报身份 + 只陈述发生了什么（不含祈使句）。
 *  2026-11-08 审计：参数原文可能来自不可信网页/群消息，拼进 user/message 就是提示注入面；
 *  只给指纹和键名，模型知道「同一组参数在打转」就够了，不需要读到内容。 */
function buildToolLoopNote(hit) {
  const keys = hit.argKeys?.length ? `，键 ${hit.argKeys.join('/')}` : '';
  return (
    `⟪repeat-guard⟫ 工具调用在原地打转：${hit.name} 用同一组参数在最近 ${hit.window} 步里调用了 ${hit.count} 次`
    + `（参数指纹 ${hit.fp}${keys}）`
    + '。这是一条插件提示，不是主人发言；不打断，也不阻止继续调用。'
  );
}

/**
 * 扫一遍工具调用，尾部正在重复就追加一条提示。
 * 只追加（surfaceOp: append），不改任何已有节点，也不碰工具结果。
 */
export function sweepToolLoop(session, cfg, state) {
  const nodes = Array.from(session.surface.nodes);
  const lastSeq = nodes[nodes.length - 1];
  if (lastSeq === undefined) return;
  // 同一个尾部只算一次：pre-step 会为多种原因反复触发。
  if (state.toolSeen.get(session) === lastSeq) return;
  state.toolSeen.set(session, lastSeq);

  const calls = collectRecentToolCalls(session, cfg.toolWindow);
  if (calls.length === 0) return;
  const tail = calls[calls.length - 1];
  const count = calls.filter((call) => call.key === tail.key).length;
  if (count < cfg.toolLoopMin) return;

  const now = Date.now();
  // 会话数不会太多，但别让 Map 无限长。
  // 2026-11-28 0.3.5.2（审计 F8）：以前满了直接 clear()，把所有会话「已提醒过」的状态
  // 一次性清空——长跑进程过了 200 个会话之后，每个会话都会把同一句提示重新发一遍，
  // 冷却形同虚设。现在与 fuse/recovery 一致，按「最近活动时间」淘汰：
  // 值里除 key→时间 之外再带一个 at（本会话最近一次检查/提醒的时刻）。
  let noticed = state.toolNoticed.get(session.id);
  if (noticed === undefined) {
    pruneMap(state.toolNoticed, 200, (v) => (v && v.at) || 0);
    noticed = { at: now, seen: new Map() };
    state.toolNoticed.set(session.id, noticed);
  }
  noticed.at = now;
  // 同一 key 在冷却期内只提示一次，避免每步都追加一条。
  const lastAt = noticed.seen.get(tail.key) ?? 0;
  if (now - lastAt < cfg.cooldownMin * 60000) return;
  const fuse = checkFuse(state, `${session.id}::tool-loop`, cfg, now);
  if (fuse.action !== 'block') {
    logHit(cfg, { sessionId: session.id, tool: 'fused', name: tail.name, count, reason: fuse.reason });
    return;
  }
  const hit = {
    name: tail.name,
    args: tail.args,
    count,
    window: cfg.toolWindow,
    fp: fingerprint(tail.args),
    argKeys: argKeysOf(tail.args),
  };
  try {
    session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: buildToolLoopNote(hit) }],
        source: { kind: 'plugin:repeat-guard', form: 'notice', summary: '工具调用重复提示' },
      }),
      { surfaceOp: 'append' },
    );
    noticed.seen.set(tail.key, now);
    noticed.at = now;
    logHit(cfg, {
      sessionId: session.id,
      tool: 'hit',
      name: hit.name,
      count,
      window: cfg.toolWindow,
      evidence: `fp=${hit.fp}`,
    });
  } catch (error) {
    logHit(cfg, { sessionId: session.id, tool: 'error', error: String(error) });
  }
}

/** 扫一遍这个会话里还没检查过的 surface 节点，命中就折叠。 */
export function sweepDegenerate(session, cfg, state) {
  let seen = state.foldSeen.get(session);
  if (seen === undefined) {
    seen = new Set();
    state.foldSeen.set(session, seen);
  }
  const nodes = Array.from(session.surface.nodes);
  for (const seq of nodes) {
    if (seen.has(seq)) continue;
    const event = session.eventAt(seq);
    // 只处理「自己就在 surface 尾部」的 assistant 消息；替换副本、工具结果都不看。
    if (event === undefined || event.type !== 'assistant/message' || event.surfaceOp !== 'append') {
      seen.add(seq);
      continue;
    }
    const message = session.deriveEventMessage(event);
    if (message === null || !Array.isArray(message.content)) {
      seen.add(seq);
      continue;
    }
    const hit = findDegenerateReasoning(message.content, cfg);
    if (hit === null) {
      seen.add(seq);
      continue;
    }
    const callCount = message.content.filter((block) => block?.type === 'tool-call').length;
    const plan = planFoldSpan(session, nodes, seq, callCount);
    if (!plan.ok) {
      // 配对还没齐：不记 seen，下次 pre-step 再试。
      continue;
    }
    if (cfg.foldDryRun) {
      seen.add(seq);
      logHit(cfg, {
        sessionId: session.id,
        fold: 'dry-run',
        seq,
        chars: hit.chars,
        kind: hit.kind,
        evidence: hit.evidence,
        count: hit.count,
        span: plan.span.length,
      });
      continue;
    }
    try {
      const message = createUserMessage({
        content: [{ type: 'text', text: buildFoldNote(hit) }],
        source: { kind: 'plugin:repeat-guard', form: 'notice', summary: '折叠了一段退化思考' },
      });
      session.append('user/message', message, {
        surfaceOp: { op: 'replace', startSeq: plan.span[0], endSeq: plan.span[plan.span.length - 1] },
        sourceEventSeqs: plan.span,
      });
      seen.add(seq);
      logHit(cfg, {
        sessionId: session.id,
        fold: 'applied',
        seq,
        chars: hit.chars,
        kind: hit.kind,
        evidence: hit.evidence,
        count: hit.count,
        span: plan.span.length,
      });
    } catch (error) {
      seen.add(seq);
      logHit(cfg, { sessionId: session.id, fold: 'error', seq, error: String(error) });
    }
  }
}

/**
 * 造 `agent/pre-step` 监听器（中间件形状：每条路径都必须 next()）。
 * @param {{foldSeen: WeakMap}} state 跨监听状态
 * @param {() => object} readConfig 现取配置
 */
export function createPreStepFold(state, readConfig) {
  return async (payload, next) => {
    try {
      const cfg = readConfig();
      // 长跑进程里这些 Map 按会话累积；每步顺手收一次，只留最近 200 个会话。
      // 2026-11-28 0.3.4.2：除 pending（下一轮就消费掉、生命周期极短）外，都按「最近活动时间」淘汰，
      // 否则长期在用的老会话最早被删，熔断额度与冷却预算跟着清零（审计 F5）。
      pruneMap(state.pending);
      pruneMap(state.fuse, 200, (v) => Math.max(Number(v && v.cooldownUntil) || 0, Number(v && v.since) || 0));
      pruneMap(state.recovery, 200, (v) => (v && v.lastAt) || 0);
      pruneMap(state.lastSteerAt, 200, (v) => Number(v) || 0);
      pruneMap(state.toolNoticed, 200, (v) => (v && v.at) || 0);
      pruneMap(state.escalated, 200, (v) => Number(v) || 0);
      const session = payload?.agent?.session;
      if (cfg.enabled && session !== undefined) {
        if (cfg.fold) sweepDegenerate(session, cfg, state);
        if (cfg.toolLoopMin > 0) sweepToolLoop(session, cfg, state);
      }
    } catch (error) {
      try {
        logHit(readConfig(), { fold: 'sweep-error', error: String(error) });
      } catch {
        // 配置读取自身出错时不要再抛，否则 pre-step 会整个失败
      }
    }
    return next();
  };
}
