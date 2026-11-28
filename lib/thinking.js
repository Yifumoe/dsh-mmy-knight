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
      ? '①思考过程中的关键节点尝试出声播报，别闷头干活；本机若有语音播报能力就用它，没有就用一句话写清进展。'
      : `①思考过程中的关键节点用 ${tool} 尝试出声播报，别闷头干活；播不出来就退一步，用一句话写清进展。`;
  return (
    '［每轮重申·交流］' +
    voice +
    '②正文回复先念朗读版再打字；本机若有表情包能力就配一张（用当轮拿到的链接，别复用旧的），没有就不配。' +
    '③给 QQ 发语音条时，同一段内容不要再出声念一遍，电脑和手机会各响一次。' +
    '④重启 DSH 请用宿主提供的重启方式（直接关 GUI 或手动杀进程不会往会话里排消息，会话会保持冷）；' +
    '本机若装了专门的重启工具，优先用它。' +
    // 2026-11-11 传染面审计 H1 + 设计评估 3.3：原文案一次列全 5 个原词，且注入在每轮消息末尾
    // （位置最靠后 = 影响力最大），等于每轮做一次最强 priming；事故会话里模型引用这类字样 128 次，
    // 一边念一边继续写。改成纯动作指令，不出现任何退化词，也不再提「完整句子」。
    '⑤思考过程别用动作标记凑节奏：判断完就直接进下一步（调用工具或给结论）；' +
    '需要说明时用一句话写清「做什么、预期什么结果」。'
  );
}

/**
 * 每轮注入的「行动锚」（2026-11-17 生成侧干预）。
 * 起因：4d 与熔断都只在退化发生后拦截，7 天仍 59 次；交流习惯里的「动作标记」那条只说「别用动作标记凑节奏」，
 * 太笼统。这里把「一步只做一件事、调用工具前不加引导句」写成可执行约束——位置在消息末尾，
 * 每轮生效，不靠模型记性。措辞不出现任何复读原词（避免 priming，见 2026-11-11 传染面审计）。
 */
export const ACTION_REMINDER =
  '［每轮重申·行动］一步只做一件事，说了就立刻做：要调用工具就直接调用，调用前不要先写一句引导语；' +
  '拿到工具结果就直接进下一步（换工具、换参数或给结论），不要复述、不要重复上一步。' +
  '没有下一步就直接收尾。';

/**
 * 每轮注入的「输出完整度」（2026-11-17 生成侧干预）。
 * 起因：会话压缩后，压缩摘要成为风格锚点，回复越写越短——只留结论、砍掉验证步骤与中间推论，
 * 被 tools/session-health.mjs 判为退化（3a6fadbb T171/T172 连续短行占比 > 0.15）。
 * 主人当场纠正「不缺 token，为什么省」。这里把「结论 + 依据 + 过程」写成可执行约束，
 * 位置放在每轮重申最末尾（影响力最大），用来顶住摘要带来的短锚点。
 * 措辞不出现任何复读原词，避免 priming（沿用 2026-11-11 传染面审计的规矩）。
 */
export const COMPLETE_REMINDER =
  '［每轮重申·完整度］回复要结论、依据、过程齐全：先给结果，再给依据（工具输出、实测数字、文件行号），' +
  '再写过程（查了什么、为什么这么判、还差什么）。' +
  '不要为了显得利落而砍掉验证步骤、中间推论或不确定项——短回答不是效率，是退化信号。' +
  '不确定就写清不确定在哪、打算怎么确认。';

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
    '［每轮重申·时区］时间基准固定为 UTC+8（Asia/Shanghai），现在是 ' +
    parts +
    '（UTC+8）。没有标时区的时间一律按 UTC+8 理解，别当成 UTC；' +
    '报时间、写日期、算间隔都用这个基准，需要别的时区要显式换算并标明。'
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
/** 同一会话两次强制纠正的最小间隔。 */
const STEER_INTERVAL_MS = 10 * 60 * 1000;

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
 * 切到「最后一个未闭合围栏」之前（2026-11-28 0.3.4.1，五路审计 H-1）。
 *
 * 为什么需要：`stripCodeForLang` 靠成对的三反引号剥围栏，而**流式过程中围栏必然是未闭合的**。
 * 于是代码块的每个字母都计入 latin，中文散文 + 一段 JS 就被判成「英文思考」，
 * strict 模式下真的打断生成，还告诉用户「刚才这一步的推理写成了英文」——与实际内容不符。
 * 实测（.cache/audit-034/probe-x-codeblock.mjs）：24 组「中文 + 5/10/20/40/80 行 JS + 中文」
 * 里 9 组真的 steer；前缀中文越多命中率越低（0 字 7/7 → 200 字 0/7）。
 *
 * 口径（Codex 复核定）：围栏打开时，只拿围栏之前的自然语言判定，**不因为围栏打开就整轮不判**；
 * 围栏闭合后自然恢复全文判定；流结束仍未闭合时同样不把围栏内代码当散文。
 * 所以这里返回「第一个未闭合围栏」之前的那段；没有未闭合围栏就原样返回全文。
 *
 * 按行首定界（而不是全文找三反引号）：行内出现的三反引号不算开围栏，
 * 同时支持 ``` 与 ~~~ 两种围栏（审计 F-4 提到波浪线围栏不被 stripCode 剥离）。
 */
const FENCE = String.fromCharCode(96).repeat(3);
const FENCE_TILDE = '~~~';

export function cutOpenFence(text) {
  const s = String(text ?? '');
  // 按出现次数配对（与 stripCodeForLang 的正则同口径）。
  // 为什么不按行首扫描：行首扫描认不出「文字```js」这种挤在同一行的开标记，
  // 会把后面的闭标记当成开标记，反而切掉正文（2026-11-28 写测试时撞到）。
  // 代价是行内的三反引号也算围栏，但行内代码通常用单个反引号，三连写极少。
  for (const mark of [FENCE, FENCE_TILDE]) {
    const count = s.split(mark).length - 1;
    if (count % 2 === 1) {
      const idx = s.lastIndexOf(mark);
      if (idx <= 0) return s;
      // 围栏在行首（允许缩进）就连缩进一起切掉；挤在文字中间只切标记本身，
      // 保住围栏前那句说明——它正是要拿去判语言的自然语言。
      const lineStart = s.lastIndexOf('\n', idx) + 1;
      const before = s.slice(lineStart, idx);
      if (before.trim() !== '') return s.slice(0, idx);
      // 连坐那行的换行一起去掉，让结果正好是「围栏之前的那段文本」。
      const cut = s.slice(0, lineStart);
      return cut.endsWith('\n') ? cut.slice(0, -1) : cut;
    }
  }
  return s;
}

/** 去掉围栏代码块、行内代码、反引号路径，剩下的才算「思考文本」。 */
export function stripCodeForLang(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/\b[A-Za-z]:\\[^\s，。；、）)】]+/g, ' ')
    .replace(/\/[A-Za-z0-9._\-/]{3,}/g, ' ');
}

/** 返回 { cjk, latin, chars, english } —— english 为 true 表示判为英文思考。 */
export function classifyThinking(text) {
  // 0.3.4.1 H-1：先切掉未闭合围栏及其后内容，再剥代码、再判比例。
  const s = stripCodeForLang(cutOpenFence(text));
  const cjk = (s.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (s.match(/[A-Za-z]/g) ?? []).length;
  const chars = cjk + latin;
  const english = chars >= MIN_CHARS && latin >= MIN_LATIN && cjk / Math.max(1, chars) < MAX_CJK_RATIO;
  return { cjk, latin, chars, english };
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
  };

  // 1) 每轮注入中文约束（过程纪律已迁到 dsh-mmy-knight/lib/progress.js，2026-11-09）。
  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const decision = await next();
      try {
        const opts = readConfig();
        if (!opts.enabled || decision?.kind !== 'enter') return decision;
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
          if (parts.length) {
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
      if (!opts.enabled || options?.purpose !== undefined) return next();
      const sessionId = options?.sessionId ?? 'no-session';
      return guardStream(next(), sessionId, opts, state);
    },
    { global: true },
  );

  // 3) 轮末纠正：strict 模式下把「英文思考」变成一条中文重来的指令。
  ctx.on('agent/turn-stopping', (payload) => {
    try {
      const opts = readConfig();
      if (!opts.enabled || !opts.strict) return;
      const sessionId = payload?.agent?.session?.id ?? 'no-session';
      if (!state.flagged.get(sessionId)) return;
      const now = Date.now();
      if (now - (state.lastSteer.get(sessionId) ?? 0) < STEER_INTERVAL_MS) return;
      state.lastSteer.set(sessionId, now);
      pruneMap(state.lastSteer);
      state.flagged.delete(sessionId);
      appendLog(opts, { sessionId, action: 'steer' });
      payload.agent.steer(
        createUserMessage({
          content: [{ type: 'text', text: STRICT_STEER }],
          source: { kind: 'plugin:dsh-mmy-knight', form: 'notice', summary: '思考语言纠正' },
        }),
      );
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
  let thought = '';
  let nextCheckAt = MIN_CHARS;
  let step = CHECK_STEP;
  let checks = 0;
  // 已判为英文（或本轮已被标记）就不再累计、不再重扫——判据一次命中就够了，
  // 继续扫只会白白吃掉流上的时间。
  let stopped = state.flagged.get(sessionId) === true;
  let lastCheckedLen = -1;
  const judge = () => {
    lastCheckedLen = thought.length;
    const verdict = classifyThinking(thought);
    if (!verdict.english) return;
    if (!state.flagged.get(sessionId)) {
      state.flagged.set(sessionId, true);
      pruneMap(state.flagged);
      appendLog(opts, { sessionId, action: 'detected', ...verdict });
    }
    stopped = true;
  };
  for await (const chunk of downstream) {
    if (chunk?.type === 'reasoning-delta' && !stopped) {
      thought += chunk.text ?? '';
      // 边涨边判：模型可能前段中文、后段切英文，只判一次会漏。
      if (thought.length >= nextCheckAt) {
        judge();
        if (!stopped) {
          const next = nextCheckpoint(thought.length, step, checks);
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
  if (!stopped && thought.length >= MIN_CHARS && thought.length !== lastCheckedLen) judge();
}
