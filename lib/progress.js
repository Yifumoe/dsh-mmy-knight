/**
 * 过程纪律：连续多少个「只有工具调用、没有正文」的步骤后催一次。
 *
 * 2026-11-09 从 `mmy-life/lib/thinking-lang.js` 迁来（主人要求：过程纪律归 knight，
 * 和复读拦截放一起，设置页也在那边）。
 *
 * 为什么不能注入成普通 user message 就完事：
 *   注入的提醒会被模型当正文引用，复读判据再把它当「系统提醒复读」截断，形成死循环。
 *   所以这里做三件事：
 *   1. 话术池随机出，避免同一句反复注入被当成复读；
 *   2. 文本自带「不要复述本句」的约束；
 *   3. 默认 0（关）——2026-11-09 实测注入 546 次把输出切碎，先关着，要开在设置页调。
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm';

/** 连续多少个「只有工具调用、没有正文」的步骤后催一次（0 = 关）。 */
export const DEFAULT_PROGRESS_STEPS = 0;

/**
 * 话术模板（2026-11-29 0.3.5.6 ③）。
 *
 * 以前这里十条话术直接把 `mmy_say` 写死——那是给本机写的文案，插件分发给别人装时
 * 那个工具可能根本不存在，模型就会去调一个不存在的名字。现在只存模板：
 *   - `voice`：确认「本轮确实有播报能力」时用，点名具体工具；
 *   - `plain`：确认没有能力、或拿不到可信清单（能力未知）时用，退回「一句话写清进展」，
 *     一个工具名都不出现。
 * 模板本身不含任何工具名，具体名字在 buildNudges 里按 resolveNarrator 的结果注入；
 * 所以话术池不是模块加载时算死的，而是每次注入时现算。
 */
const NUDGE_TEMPLATES = [
  {
    voice: '（过程纪律提醒）上一步只执行了工具、没出声。用 {tool} 口头跟主人说一句：做了什么、结论是什么、下一步做什么，然后就继续；不用另外写正文。不要复述本句。',
    plain: '（过程纪律提醒）上一步只执行了工具、没出声。用一句话说清：做了什么、结论是什么、下一步做什么，然后就继续；不用另外写正文。不要复述本句。',
  },
  {
    voice: '（过程纪律提醒）这一步只有工具调用，人还听不到进展。用 {tool} 讲两三句刚才做了什么、看到什么结果、接下来怎么办，再继续。不要复述本句。',
    plain: '（过程纪律提醒）这一步只有工具调用，人还听不到进展。用一句话讲清刚才做了什么、看到什么结果、接下来怎么办，再继续。不要复述本句。',
  },
  {
    voice: '（过程纪律提醒）先用 {tool} 报一下当前进展、判断依据、下一步动作，简短就好；正文不用写。不要复述本句。',
    plain: '（过程纪律提醒）先用一句话报一下当前进展、判断依据、下一步动作，简短就好；正文不用写。不要复述本句。',
  },
  {
    voice: '（过程纪律提醒）工具跑完了，但还没开口。用 {tool} 补一句给人听的说明，然后接着做。不要复述本句。',
    plain: '（过程纪律提醒）工具跑完了，但还没开口。补一句话说明刚拿到的结果，然后接着做。不要复述本句。',
  },
  {
    voice: '（过程纪律提醒）别闷头干活。用 {tool} 说一句现在到哪一步、为什么这么做，再往下走。不要复述本句。',
    plain: '（过程纪律提醒）别闷头干活。用一句话说清现在到哪一步、为什么这么做，再往下走。不要复述本句。',
  },
  {
    voice: '（过程纪律提醒）这一步只看到工具调用。用 {tool} 说清楚你在查什么、为什么查，再继续。不要复述本句。',
    plain: '（过程纪律提醒）这一步只看到工具调用。用一句话说清楚你在查什么、为什么查，再继续。不要复述本句。',
  },
  {
    voice: '（过程纪律提醒）主人还等着听进展。用 {tool} 概括刚拿到的结果，然后继续。不要复述本句。',
    plain: '（过程纪律提醒）主人还等着听进展。用一句话概括刚拿到的结果，然后继续。不要复述本句。',
  },
  {
    voice: '（过程纪律提醒）先用 {tool} 说一句再调下一个工具：现在做到哪、结论是什么、下一步打算。不要复述本句。',
    plain: '（过程纪律提醒）先说清再调下一个工具：现在做到哪、结论是什么、下一步打算。不要复述本句。',
  },
  {
    voice: '（过程纪律提醒）这一轮还没出声。用 {tool} 报一下当前状态与判断，正文可以省。不要复述本句。',
    plain: '（过程纪律提醒）这一轮还没出声。用一句话报一下当前状态与判断，正文可以省。不要复述本句。',
  },
  {
    voice: '（过程纪律提醒）停一下，用 {tool} 说清这一步的结论，再决定下一步动作。不要复述本句。',
    plain: '（过程纪律提醒）停一下，用一句话说清这一步的结论，再决定下一步动作。不要复述本句。',
  },
];

/** 播报能力三态。判据只有一个：宿主给不给「本轮可用的工具清单」。 */
export const NARRATOR_AVAILABLE = 'available';
export const NARRATOR_UNAVAILABLE = 'unavailable';
export const NARRATOR_UNKNOWN = 'unknown';

/**
 * 内置播报名三种形态：裸名 + 两种命名空间前缀。恒在集合里，用于识别历史调用
 * （宿主可能把工具注册成 `pkg.__mmy_say` 或 `pkg.mmy_say`，见 lastStepWasSilent）。
 */
export const BUILTIN_NARRATOR_NAMES = Object.freeze(['mmy_say', '__mmy_say', '.mmy_say']);

/** 把宿主给的清单形状统一成 Set<string>；认不出来就返回 null（= 形状不对，按拿不到处理）。 */
function normalizeNameList(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Set) {
    const out = new Set();
    for (const item of value) {
      const name = String(item ?? '').trim();
      if (name) out.add(name);
    }
    return out;
  }
  if (value instanceof Map) return normalizeNameList([...value.keys()]);
  if (Array.isArray(value)) {
    const out = new Set();
    for (const item of value) {
      if (typeof item === 'string') {
        const name = item.trim();
        if (name) out.add(name);
        continue;
      }
      if (item && typeof item === 'object') {
        const name = String(item.name ?? item.id ?? item.toolName ?? '').trim();
        if (name) out.add(name);
      }
    }
    return out;
  }
  return null;
}

/** 读一个候选来源；是函数就调用（宿主可能用 getter），抛错一律当拿不到。 */
function readToolNameSet(source) {
  if (source === undefined || source === null) return null;
  try {
    return normalizeNameList(typeof source === 'function' ? source() : source);
  } catch {
    return null;
  }
}

/**
 * 探测「本轮可用工具清单」。
 *
 * 只认 session / agent 级、或名字本身就表明「本轮可用」的字段；**故意不看 ctx.tools 的全局注册表**——
 * 全局已注册 ≠ 本轮对模型可用（Codex 口径），拿它判 available 会把「没有播报能力」误判成有。
 * 一个候选都拿不到 → null，调用方判 unknown，不猜。
 */
function probeToolNames(scope) {
  if (scope === null || scope === undefined) return null;
  // 每个候选都包成 getter 再交给 readToolNameSet：属性访问本身也可能抛（宿主用 Proxy /
  // 访问器时可选链挡不住），必须在同一个 try 里发生，否则一条抛错就漏成 unknown 之外的结果。
  const candidates = [
    () => readToolNameSet(() => scope.toolNames),
    () => readToolNameSet(() => scope.availableTools),
    // 2026-11-29 0.3.5.7：传进来的可能是整条 pre-step 载荷（scope.agent 才是宿主的 agent），
    // 那时清单挂在 agent 自己身上而不是外层，这两条不能漏，否则等于换个位置继续判 unknown。
    () => readToolNameSet(() => scope.agent?.toolNames),
    () => readToolNameSet(() => scope.agent?.availableTools),
    () => readToolNameSet(() => scope.agent?.tools),
    () => readToolNameSet(() => scope.session?.tools),
    () => readToolNameSet(() => scope.agent?.session?.tools),
    () => readToolNameSet(() => scope.tools?.available),
  ];
  for (const read of candidates) {
    const set = read();
    if (set !== null) return set;
  }
  return null;
}

/** 清单里的名字是否匹配某个播报名：全等，或带 `__` / `.` 命名空间前缀。 */
export function matchesNarratorName(listedName, names = BUILTIN_NARRATOR_NAMES) {
  const name = String(listedName ?? '').trim();
  if (!name) return false;
  for (const base of names) {
    const bare = String(base ?? '').trim();
    if (!bare) continue;
    if (name === bare) return true;
    if (bare.startsWith('__') || bare.startsWith('.')) continue;
    if (name.endsWith(`__${bare}`) || name.endsWith(`.${bare}`)) return true;
  }
  return false;
}

/**
 * 文案里该点哪个名字。
 *
 * 2026-11-29 0.3.5.7（Codex 复核第一条）：以前用 `cut + 2` 统一砍命名空间前缀，
 * 但点号只占 1 个字符——`vendor.mmy_say` 会被削成 `my_say`，而清单里真正可调用的是
 * `vendor.mmy_say`。提示里写一个不存在的工具名，比不写更糟。
 *
 * 现在的口径：内置三形态（`mmy_say` / `__mmy_say` / `.mmy_say`）是约定写法，还原成裸名；
 * 其余带命名空间的名字是宿主给的可调用真名，原样保留。
 */
function bareNarratorName(listedName) {
  const name = String(listedName ?? '').trim();
  for (const base of BUILTIN_NARRATOR_NAMES) {
    const bare = String(base ?? '').trim();
    if (!bare || bare.startsWith('__') || bare.startsWith('.')) continue;
    if (name === bare) return bare;
    if (name === `__${bare}` || name === `.${bare}`) return bare;
    // `包名__mmy_say`：双下划线固定两字符，切掉前缀安全。点号命名空间不走这条——
    // 宿主给的 `vendor.mmy_say` 才是可调用真名，切了反而调不到。
    if (name.endsWith(`__${bare}`)) return bare;
  }
  return name;
}

/**
 * 解析播报能力三态（2026-11-29 0.3.5.6 ③）。
 *
 * @param {object} ctx 作用域：cordis 上下文，或带 `session`/`agent` 的探测对象
 * @param {object} cfg 配置（只读 `narratorTools` 别名，本期不新增配置键）
 * @returns {{ names: Set<string>, state: 'available'|'unavailable'|'unknown',
 *            known: 'yes'|'no'|'unknown', available: boolean,
 *            toolNames: Set<string>|null, tool?: string }}
 */
export function resolveNarrator(ctx, cfg) {
  const names = new Set(BUILTIN_NARRATOR_NAMES);
  // narratorTools 是内部实验项（2026-11-29）：故意不进 lib/config.js 的 Schema，
  // 也就不会出现在设置页与 README 配置表里；只为测试与本机临时试别名留的入口，别当正式配置宣传。
  const extra = cfg?.narratorTools;
  const extras = Array.isArray(extra) ? extra : typeof extra === 'string' ? extra.split(',') : [];
  for (const item of extras) {
    const name = String(item ?? '').trim();
    if (name) names.add(name);
  }

  const listed = probeToolNames(ctx);
  if (listed === null) {
    return { names, state: NARRATOR_UNKNOWN, known: 'unknown', available: false, toolNames: null };
  }
  let hit;
  for (const name of listed) {
    if (matchesNarratorName(name, names)) {
      hit = name;
      break;
    }
  }
  const available = hit !== undefined;
  return {
    names,
    state: available ? NARRATOR_AVAILABLE : NARRATOR_UNAVAILABLE,
    known: available ? 'yes' : 'no',
    available,
    toolNames: listed,
    ...(available ? { tool: bareNarratorName(hit) } : {}),
  };
}

/** 按能力生成话术池：有播报能力才点名，没有/未知一律退回纯文字要求。 */
export function buildNudges(narrator) {
  const tool = narrator?.available ? narrator.tool ?? 'mmy_say' : null;
  return NUDGE_TEMPLATES.map((item) => (tool ? item.voice.split('{tool}').join(tool) : item.plain));
}

/** 上一次挑中的下标（-1 = 还没挑过）；避免连续两次注入同一句被复读判据盯上。 */
let lastNudgeIndex = -1;

/**
 * 从话术池里随机挑一条，且不与上一次重复（避免同一句反复注入被当成复读）。
 * @param {object} [narrator] resolveNarrator 的结果；不传按「能力未知」处理（退回纯文字）
 */
export function pickProgressNudge(narrator) {
  const pool = buildNudges(narrator);
  const count = pool.length;
  if (count <= 1) return pool[0];
  let index = Math.floor(Math.random() * (count - 1));
  if (lastNudgeIndex >= 0 && index >= lastNudgeIndex) index += 1;
  lastNudgeIndex = index;
  return pool[index];
}

/**
 * 上一步是不是「只调工具、没说话」。
 * 从会话 surface 倒着找最近的 assistant/message：有非空 text 块 = 说过话；
 * 碰到 user/message 或 turn/start = 本轮还没轮到它说，不算沉默。
 * @param {object} agent
 * @param {Set<string>|string[]} [names] 播报名集合（默认内置三种形态）；传 resolveNarrator().names
 *   就能把 cfg.narratorTools 配的别名也算进来，保证「判沉默」与「生成话术」共读同一份能力配置。
 * @returns {boolean}
 */
export function lastStepWasSilent(agent, names) {
  const session = agent?.session;
  const surface = session?.surface;
  if (surface === undefined || !Array.isArray(surface.nodes)) return false;
  for (let index = surface.nodes.length - 1; index >= 0; index -= 1) {
    const event = session.eventAt(surface.nodes[index]);
    if (event === undefined) continue;
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content;
      if (!Array.isArray(content)) return false;
      // 2026-11-11 主人定：进展用语音播报即可，不必每轮写正文。
      // 只要这一步调了播报工具（TTS），就算「开过口」，不再催。
      // 2026-11-29：名字匹配改走 matchesNarratorName——保留 mmy_say / __mmy_say / .mmy_say
      // 三种形态，且与 resolveNarrator 共用同一份名字集合（别名也算）。
      return !content.some((block) => {
        if (block?.type === 'text' && String(block.text ?? '').trim() !== '') return true;
        if (block?.type === 'tool-call') return matchesNarratorName(block.name, names);
        return false;
      });
    }
    if (event.type === 'user/message' || event.type === 'turn/start') return false;
  }
  return false;
}

/**
 * 装配入口：由 lib/index.js 的 apply 调用。
 * @param {object} ctx cordis 上下文
 * @param {object} cfg 解引用后的配置代理（每次读都是最新值）
 */
export function registerProgressNudge(ctx, cfg) {
  /** session 对象 -> 连续沉默步数（WeakMap：会话对象回收后自动清）。 */
  const silent = new WeakMap();

  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const decision = await next();
      try {
        const steps = Math.max(0, Math.trunc(Number(cfg.progressNudgeSteps ?? DEFAULT_PROGRESS_STEPS)));
        if (steps <= 0) return decision;
        if (decision?.kind !== 'enter') return decision;
        const agent = payload?.agent;
        const session = agent?.session;
        const step = Number(payload?.step ?? 0);
        if (session === undefined || step <= 1) return decision;

        // 能力结果在这一步只算一次：判沉默与生成话术都用它，避免两处口径漂移。
        // 2026-11-29 0.3.5.7（Codex 复核第二条）：只传 agent 会漏掉宿主挂在外层的本轮清单；
        // payload 上也有 agent，传它等于两个位置都查（probeToolNames 会读 scope.agent?.tools）。
        const narrator = resolveNarrator(payload ?? agent ?? ctx, cfg);
        if (!lastStepWasSilent(agent, narrator.names)) {
          silent.set(session, 0);
          return decision;
        }
        const run = (silent.get(session) ?? 0) + 1;
        if (run < steps) {
          silent.set(session, run);
          return decision;
        }
        silent.set(session, 0);
        const messages = Array.isArray(decision.messages) ? [...decision.messages] : [];
        // 话术在注入这一刻按能力现算（上面那次 narrator 就是同一次探测的结果）：
        // 有播报能力才点名，没有/未知退回纯文字要求。
        messages.push(
          createUserMessage({
            content: [{ type: 'text', text: pickProgressNudge(narrator) }],
            source: {
              kind: 'plugin:dsh-mmy-knight',
              form: 'notice',
              // 摘要也不能写死「语音」：没有播报能力时这条提醒要的是文字进展。
              summary: '过程纪律：要求播报当前进展',
            },
          }),
        );
        return { ...decision, messages };
      } catch {
        // 注入失败绝不能拖垮这一步
        return decision;
      }
    },
    { global: true },
  );
}
