/**
 * 当前会话可用工具清单的探测（2026-11-29 0.3.7 从 lib/progress.js 抽出）。
 *
 * 为什么单独成文件：播报能力（progress.js）与熔断交接文案（repeat.js）都要判断「本轮到底能调
 * 哪些工具」，两处各写一份必然漂移——一处补了 agent?.toolNames、另一处漏了，就会出现
 * 「话术认定没有播报能力、交接却点名 mmy_new_chat」这种自相矛盾的注入。
 * 为什么不直接让 repeat.js import progress.js：progress.js 依赖 @deepseek-ai/dsh-llm 的
 * createUserMessage，方向反了迟早绕成环。探测本身零依赖，放这里两边都往下引。
 */

/**
 * 把宿主给的清单形状统一成 Set<string>；认不出来就返回 null（= 形状不对，按拿不到处理）。
 *
 * 2026-12-01 修：**空清单也返回 null**。此前空数组/空 Set 一律返回空 Set，probeToolNames
 * 遇第一个非 null 就 return，于是「前面的字段存在但为空、后面的字段才有真清单」会被当场
 * 判成「确认没有工具」——第三方复查称的白降级，实测 7 种形状里有 5 种中招。
 * 语义纠正：读到空集合不等于「确认没有」，只等于「这一层没告诉我有」→ 继续往后面的
 * 候选找，全都没给出名字才算拿不到（null→unknown，调用方不猜）。
 */
export function normalizeNameList(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Set) {
    if (value.size === 0) return null;
    const out = new Set();
    for (const item of value) {
      const name = String(item ?? '').trim();
      if (name) out.add(name);
    }
    return out.size ? out : null;
  }
  if (value instanceof Map) return normalizeNameList([...value.keys()]);
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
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
    return out.size ? out : null;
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
 * 全局已注册 ≠ 本轮对模型可用（Codex 口径），拿它判 available 会把「没有这个工具」误判成有。
 * 一个候选都拿不到 → null，调用方判 unknown，不猜。
 *
 * 空清单（读到 Set/数组但一个名字都没有）= 这一层没告诉我，**不是**确认没有，继续往后面的
 * 候选找；全都空才返回 null（unknown）。2026-12-01 改：原实现遇第一个非 null 就 return，
 * 空数组会把后面真有清单的字段整个盖掉。
 */
export function probeToolNames(scope) {
  if (scope === null || scope === undefined) return null;
  // 每个候选都包成 getter 再交给 readToolNameSet：属性访问本身也可能抛（宿主用 Proxy /
  // 访问器时可选链挡不住），必须在同一个 try 里发生，否则一条抛错就漏成 unknown 之外的结果。
  const candidates = [
    () => readToolNameSet(() => scope.toolNames),
    () => readToolNameSet(() => scope.availableTools),
    // 2026-11-29 0.3.5.7：传进来的可能是整条 pre-step / turn-stopping 载荷（scope.agent 才是宿主的
    // agent），那时清单挂在 agent 自己身上而不是外层，这几条不能漏，否则等于换个位置继续判 unknown。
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

/**
 * 在清单里找某个工具的真名（2026-11-29 0.3.7，Codex 口径）。
 *
 * 规则：
 *   1. 裸名优先——清单里同时有 `mmy_new_chat` 与 `pkg__mmy_new_chat` 时用裸名；
 *   2. 只有命名空间形态时，**唯一候选**才认（宿主确认可调用的完整名字）；
 *   3. 多个候选无法消歧 → null，调用方按「不可用」处理（宁可让用户手动，也别点名一个可能调不到的）。
 *
 * 注意这里没有复用播报那套「剥前缀还原裸名」（progress.js 的 bareNarratorName）：播报是只读的
 * 提醒文案，写错名字最多哑火；交接会真的去建会话，名字必须与清单里逐字一致才敢点名。
 *
 * @param {Set<string>|null} listed probeToolNames 的结果（null = 拿不到清单）
 * @param {string} baseName 要找的裸名
 * @returns {string|null} 可点名的真名；找不到或无法确定 → null
 */
export function findToolInList(listed, baseName) {
  if (!(listed instanceof Set) || !listed.size) return null;
  const base = String(baseName ?? '').trim();
  if (!base) return null;
  if (listed.has(base)) return base;
  const prefixed = [];
  for (const name of listed) {
    const text = String(name ?? '');
    if (text.endsWith(`__${base}`) || text.endsWith(`.${base}`)) prefixed.push(text);
  }
  if (prefixed.length === 1) return prefixed[0];
  return null;
}
