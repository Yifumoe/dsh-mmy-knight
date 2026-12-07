/* 设置页（客户端半边）：设置 → 插件 → 小伊的守护骑士。
 *
 * 走宿主的 configForms 服务（T4-03，2026-12-06：settingsScope 已在宿主 0.1.7 移除，
 * 这里实际拿的是 ctx.get('configForms')）：
 *   const cfg = ctx.get('configForms'); const scope = cfg.get('dsh-mmy-knight')
 *   scope.getSnapshot() → { value, user, revision, ... }；scope.set(k,v) / scope.unset(k)
 *
 * 注册姿势照抄能跑的 dsh-whale-persona / dsh-mmy-tools：
 *   ctx.slots.inject('settings.section', () => ctx.slots.register({...}, Comp))
 *   —— inject 的回调必须**返回 register 的 dispose**，且只注册一次。
 *
 * 字段表在这里硬编码一份（浏览器侧 require 不到宿主 lib/config.js）；
 * 加配置项时同步改 lib/config.js 和这里的 FIELDS。
 *
 * 交互：**显式保存**。输入只写本地草稿，点「保存」才逐项写回（T4-03，2026-12-06：不逐项回读，
 * 只按宿主 set/unset 的返回值判成败）。
 *
 * 这个文件不能抛：客户端插件一崩，整个 web UI 会白屏。所有注册都包在 try 里。 */
window.__ModuleLoader__.load({
  id: 'dsh-mmy-knight',
  factory: (require) => {
    const module = { exports: {} };
    const React = require('react');
    const h = React.createElement;

    const NS = 'dsh-mmy-knight';
    const SECTION_SLOT = 'settings.section';
    /** getSnapshot 的稳定兜底对象（每次返回新对象会触发 React 无限重渲染告警）。 */
    const EMPTY_SNAP = Object.freeze({ value: Object.freeze({}), user: Object.freeze({}) });

    /** 与宿主 lib/config.js 的字段保持一致（只放插件真的会读的项）。 */
    const FIELDS = [
      // —— 复读拦截 · 基础判据 ——
      { group: '复读拦截', key: 'repeatGuardEnabled', label: '总开关（1 开 / 0 关）', type: 'switch', def: 0, hint: '挂在 llm/stream 上拦思考段与正文复读；0 = 完全不干涉生成' },
      { group: '复读拦截', key: 'repeatGuardEchoMin', label: '碎嘴短句连续几次算复读', type: 'number', def: 2, hint: '默认 2；单字项（写。查。看。做。）固定要连续 3 次，避免列清单误伤' },
      { group: '复读拦截', key: 'repeatGuardParaMin', label: '整段重复：连续几行全等', type: 'number', def: 3, hint: '0 = 关掉这类' },
      { group: '复读拦截', key: 'repeatGuardSentMin', label: '句子复读：同句出现几次', type: 'number', def: 5, hint: '只看最近 40 句、8 字以上的句子；0 = 关掉这类。2026-11-09 默认 3→5：正常复述报告结论会被判复读。2026-11-11：工具调用前导语（（好，输出工具调用））自动跳过，不再计入' },
      { group: '复读拦截', key: 'repeatGuardLoopMin', label: '原地打转：短行重复多少次算复读', type: 'number', def: 4, hint: '专治每行都略有不同的循环（「做，好。」那一类）；0 = 关掉这类' },
      { group: '复读拦截', key: 'repeatGuardMaxRun', label: '最长连续相同句数：连续几句一样算复读', type: 'number', def: 10, hint: '0 = 关；正常思考最多 6 连，异常最少 45 连，10 落在空隙里（2026-11-17 补进设置页）' },
      { group: '复读拦截', key: 'repeatGuardBody', label: '也查正文（1 开 / 0 关）', type: 'switch', def: 1, hint: '正文重复是真实事故，只查思考段会漏；已有去重率门槛，误伤低' },
      { group: '复读拦截', key: 'repeatGuardShortRepeat', label: '口头禅：同一极短句出现几次算打转', type: 'number', def: 8, hint: '专治长句里夹着「做。」「好。」的夹心式重复，只看次数不看占比；0 = 关掉这类。2026-11-09 默认 5→8：口头禅本身不是复读' },
      { group: '复读拦截', key: 'repeatGuardTinyRepeat', label: '两字行口癖：≤2 字的行出现几次算打转', type: 'number', def: 5, hint: '专治每调一次工具前打一行「跑。」；与占比门槛（占窗口 10% 以上）同时满足才拦。正文其它判据阈值翻倍，这条不翻倍。受「也查正文」总开关约束：bodyGuard=0 时这条也不跑。2026-11-16 加，默认 5' },
      { group: '复读拦截', key: 'repeatGuardNudgeRun', label: '系统提醒复读：连续几行算复读', type: 'number', def: 3, hint: '模型把注入的「（过程纪律提醒）」当正文刷；只认连续相邻行，单行内重复 ≥5 次也直接命中' },
      { group: '复读拦截', key: 'repeatGuardDedup', label: '同指纹去重（1 开 / 0 关）', type: 'switch', def: 1, hint: '同一次复读已被截断后，后续流再命中同一指纹只放行、不重复 steer；nudge 与无会话不参与' },
      { group: '复读拦截', key: 'repeatGuardDedupWindow', label: '去重窗口（分钟）', type: 'number', def: 10, hint: '同一指纹只在这段时间内算同一次；过了重新拦截' },
      { group: '复读拦截', key: 'repeatGuardDedupMaxPasses', label: '同指纹每窗口最多放行几次', type: 'number', def: 2, hint: '防止去重把真死循环也放过去；0 = 关掉去重放行' },
      { group: '复读拦截', key: 'repeatGuardDedupText', label: '正文也参与去重（1 开 / 0 关）', type: 'switch', def: 0, hint: '正文放行风险高，默认关；思考段始终参与' },

      // —— 会话健康（2026-11-16 从 dsh-mmy-tools 迁入）——
      { group: '会话健康', key: 'sessionHealthEnabled', label: '巡检总开关（1 开 / 0 关）', type: 'switch', def: 1, hint: '后台零 token 增量扫会话事件流，给输入框右侧的「健康」徽章供数；0 = 完全停掉（徽章显示 —）' },
      { group: '会话健康', key: 'sessionHealthMinutes', label: '巡检间隔（分钟，1~35791）', type: 'number', def: 5, min: 1, max: 35791, hint: '只解新增的 zstd 帧，5 分钟一次开销很小；调小更实时但更费 IO。改动需重载插件才生效（定时器与快照过期阈值都在装配时定死，阈值 = 本周期 + 60 秒余量，避免页面轮询抢在定时器前触发补扫）。上限 35791 分钟来自 setInterval 的位宽（2^31-1 毫秒），再大 Node 会把间隔截成 1 毫秒' },
      { group: '会话健康', key: 'sessionHealthDays', label: '只看最近几天的会话', type: 'number', def: 3, hint: '更老的会话跳过不扫；3 天足够覆盖正在干活的会话' },
      // R3-13，2026-12-06：health.js 已在读 sessionHealthLimit（缺省 60），这里补设置页入口。
      { group: '会话健康', key: 'sessionHealthLimit', label: '每轮最多纳入的会话数（至少 1）', type: 'number', def: 60, min: 1, hint: '后台每轮巡检最多统计这么多个会话；超出的会话在 tick 日志里告警。至少 1，默认 60' },
      { group: '会话健康', key: 'sessionHealthFallbackScan', label: '同步兜底：快照过期太久时请求内补扫一次（1 开 / 0 关）', type: 'switch', def: 0, hint: '请求路径平时只返回快照、过期就转后台扫；只有快照距今超过下面那个阈值（默认 10 分钟 ≈ 两个巡检周期）且当前没在扫，才在请求里同步补扫一次——对付休眠/时钟跳变后定时器迟滞。0 = 永不同步扫，最坏情况一直显示旧快照' },
      { group: '会话健康', key: 'sessionHealthFallbackMinutes', label: '同步兜底的过期阈值（分钟，下限 60 秒）', type: 'number', def: 10, min: 0, max: 1440, step: 1, hint: '只在上面那个开关打开时才有意义：快照距今超过这么久、且当前没在扫，请求里才同步补扫一次。取 60 秒以下没意义（正好等于前端轮询间隔，每次轮询都判过期，等于把同步扫盘搬回来）；填 0 = 按最小 60 秒（1 分钟）跑' },

      // —— 过程纪律 ——
      { group: '过程纪律', key: 'progressNudgeSteps', label: '连续几步没出声就催一次（0 = 关）', type: 'number', def: 0, hint: '上一步只有工具调用、也没有文字或播报时，连续攒够这么多步就在下一步注入一条进展提醒：有播报工具就点名它，没有或未知就只要求一句话文字，正文可以省。建议 3~5（1 = 每步都催，太吵）' },

      // —— 思考语言 ——
      { group: '思考语言', key: 'thinkingLangGuard', label: '思考语言守卫（1 开 / 0 关）', type: 'switch', def: 1, hint: '每轮在最后一条消息后注入中文思考约束；0 = 完全不注入' },
      { group: '思考语言', key: 'thinkingLangStyle', label: '每轮注入交流习惯（1 开 / 0 关）', type: 'switch', def: 1, hint: '语音播报 / 表情包 / 重启方式三条；与语言约束分开，不想被提醒就关这个' },
      { group: '思考语言', key: 'thinkingLangStrict', label: '检测到英文思考就强制中文重来（1 开 / 0 关）', type: 'switch', def: 1, hint: 'strict 会多花一次生成的 token；只对整段英文思考触发，每会话 10 分钟最多纠正一次' },
      { group: '思考语言', key: 'timeZoneHint', label: '每轮注入时区基准（1 开 / 0 关）', type: 'switch', def: 1, hint: '固定 UTC+8 / Asia/Shanghai，并带注入时刻的当前时间；防止把 UTC 当本地时间' },
      { group: '思考语言', key: 'actionAnchor', label: '每轮注入行动锚（1 开 / 0 关）', type: 'switch', def: 1, hint: '一步只做一件事：调用工具前不加引导句、不原地复述；与语言约束分开开关' },
      { group: '思考语言', key: 'outputCompleteness', label: '每轮注入完整度要求（1 开 / 0 关）', type: 'switch', def: 1, hint: '要求结论 / 依据 / 过程齐全，不许为了显得利落砍掉验证步骤；与语言约束分开开关' },

      // —— 熔断与恢复 ——
      { group: '熔断与恢复', key: 'repeatGuardFuse', label: '熔断窗口内最多拦几次', type: 'number', def: 2, hint: '超了就进冷却；按时间窗口累计，不再每轮清零' },
      { group: '熔断与恢复', key: 'repeatGuardFuseWindow', label: '熔断统计窗口（分钟）', type: 'number', def: 15, hint: '窗口内累计命中次数超过上限就进冷却；窗口过了自动清零' },
      { group: '熔断与恢复', key: 'repeatGuardCooldownMin', label: '熔断后静默冷却（分钟）', type: 'number', def: 10, hint: '冷却期内仍截断、但不再 steer；结束后重新计数' },
      { group: '熔断与恢复', key: 'repeatGuardMaxRecoveries', label: '熔断后自动恢复几次', type: 'number', def: 1, hint: '第一次熔断 steer 一条恢复提示，超过这个次数就转强制交接' },
      { group: '熔断与恢复', key: 'repeatGuardHandoff', label: '恢复后仍熔断就强制交接（1 开 / 0 关）', type: 'switch', def: 1, hint: '交接指令让模型写 memory/交接.md 并调 mmy_new_chat；关掉则只截断不交接' },
      { group: '熔断与恢复', key: 'repeatGuardCooldownMax', label: '冷却期放行预算（命中几次后强制终止）', type: 'number', def: 8, hint: '冷却期不再无限放行：同一会话命中超过这个数就截断并终止本轮（0 = 不限，旧行为）' },

      // —— 折叠与工具循环 ——
      { group: '折叠与工具循环', key: 'repeatGuardFold', label: '退化步折叠（1 开 / 0 关，默认关）', type: 'switch', def: 0, hint: '把已判成复读的那一步连同工具结果，从模型可见历史里换成一句说明；会话日志不变' },
      { group: '折叠与工具循环', key: 'repeatGuardFoldDryRun', label: '折叠先只观察（1 = 只记日志）', type: 'switch', def: 1, hint: '先看日志里哪些步会被折，确认没问题再改成 0 让折叠真正生效' },
      { group: '折叠与工具循环', key: 'repeatGuardFoldMinChars', label: '折叠：思考段最短多少字才处理', type: 'number', def: 300, hint: '太短的块不值得动，也更容易误判' },
      { group: '折叠与工具循环', key: 'repeatGuardToolLoop', label: '工具调用重复：同参数重复几次算打转', type: 'number', def: 3, hint: '同一工具 + 同一组参数在最近若干步内出现这么多次，就追加一条提示（不阻断、不改工具结果）；0 = 关掉这类' },
      { group: '折叠与工具循环', key: 'repeatGuardToolWindow', label: '工具调用重复：看最近多少步', type: 'number', def: 20, hint: '只看最近这么多个 assistant 步里的工具调用；太小容易误判、太大会把陈年调用算进来' },

      // —— 调度器重试 ——
      { group: '调度器重试', key: 'scheduleRetryEnabled', label: '投递失败自动重试（1 开 / 0 关）', type: 'switch', def: 1, hint: '调度器投递失败时按心跳重试；0 = 不装心跳' },
      // T4-02，2026-12-06：下限改 0，与 README「0 也按 5 秒跑」一致；运行时仍夹到 5 秒。
      { group: '调度器重试', key: 'scheduleRetryIntervalSec', label: '重试心跳间隔（秒，0~2147483）', type: 'number', def: 60, min: 0, max: 2147483, hint: '每隔这么久检查一次待重试的投递；0 或小于 5 秒都按 5 秒跑。上限 2147483 秒来自 setInterval 的位宽（2^31-1 毫秒），再大 Node 会把间隔截成 1 毫秒' },

      // —— 公共 ——
      { group: '公共', key: 'cacheDir', label: '日志与状态目录', type: 'text', def: '', hint: '留空 = DSH_HOME/cache；宿主侧 startup-catchup 与 mmy_repeat_guard 会同时读工作区 .cache 和这里' },
    ];

    // ── 焦点框压制：宿主会给可聚焦元素画黑框，容器内全覆盖 ──
    const FOCUS_CSS = [
      '[data-knight-root], [data-knight-root] *{-webkit-tap-highlight-color:transparent!important;}',
      '[data-knight-root]:focus,[data-knight-root]:focus-visible,',
      '[data-knight-root] *:focus,[data-knight-root] *:focus-visible{',
      'outline:none!important;outline-offset:0!important;box-shadow:none!important;}',
      '[data-knight-root] *::-moz-focus-inner{border:0!important;}',
      '[data-knight-root] *:focus::before,[data-knight-root] *:focus::after,',
      '[data-knight-root] *:focus-visible::before,[data-knight-root] *:focus-visible::after{',
      'content:none!important;display:none!important;}',
      '[data-knight-root] button[data-knight-btn="1"]{',
      'border:1px solid rgba(var(--knight-line-rgb),.18)!important;}',
      '[data-knight-root] .knight-card{transition:border-color .16s ease,background-color .16s ease,box-shadow .16s ease;}',
      '[data-knight-root] .knight-card:hover{',
      'border-color:rgba(var(--knight-accent-rgb),.5)!important;',
      'background:rgba(var(--knight-accent-rgb),.045)!important;',
      'box-shadow:0 2px 10px -4px rgba(var(--knight-accent-rgb),.22)!important;}',
      '[data-knight-root] .knight-card-toggle{border:0!important;outline:0!important;border-radius:0;box-shadow:none!important;background:transparent!important;transition:color .14s ease;}',
      '[data-knight-root] .knight-card-toggle:hover{color:rgba(var(--knight-accent-rgb),1)!important;}',
      // 绫波丽冷调：浅色走 EVA 浅色板，深色回落到中性亮灰；改风格只改这一处。
      '[data-knight-root]{--knight-line-rgb:40,105,138;--knight-accent-rgb:23,107,145;--knight-accent-strong-rgb:17,87,119;--knight-danger-rgb:173,61,87;--knight-ok-rgb:38,114,99;--knight-warn-rgb:146,96,8;--knight-surface:#f7fbfd;--knight-surface-2:#eff6fa;--knight-text:#1B3A47;--knight-text-2:#334E5A;--knight-muted-rgb:127,140,141;--knight-line-2:#C9DCE6;--knight-surface-3:#F1F4F6;--knight-mincho:"Yu Mincho","游明朝","YuMincho","BIZ UD Mincho","MS PMincho","Noto Serif SC","Songti SC","SimSun",serif;}',
      '[data-ds-dark-theme] [data-knight-root]{--knight-line-rgb:150,170,180;--knight-accent-rgb:35,121,157;--knight-accent-strong-rgb:47,113,144;--knight-danger-rgb:224,96,118;--knight-ok-rgb:80,160,140;--knight-warn-rgb:229,162,79;--knight-surface:#181c23;--knight-surface-2:#14171c;--knight-text:#dbe6ec;--knight-text-2:#c3d3dc;--knight-muted-rgb:147,166,176;--knight-line-2:#3a4650;--knight-surface-3:#1d222a;--knight-mincho:"Yu Mincho","游明朝","YuMincho","BIZ UD Mincho","MS PMincho","Noto Serif SC","Songti SC","SimSun",serif;}',
    ].join('\n');

    // ── 设计令牌（绫波丽冷调：NB=青蓝发丝线、AC=主色青蓝、DG=暗玫红危险色）──
    const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    const NB = (a) => `rgba(var(--knight-line-rgb),${a})`;
    const AC = (a) => `rgba(var(--knight-accent-rgb),${a})`;
    const AC2 = (a) => `rgba(var(--knight-accent-strong-rgb),${a})`;
    const DG = (a) => `rgba(var(--knight-danger-rgb),${a})`;
    const OK = (a) => `rgba(var(--knight-ok-rgb),${a})`;

    const S = {
      wrap: { fontSize: 13, lineHeight: 1.6, maxWidth: 820, display: 'flex', flexDirection: 'column', gap: 10, color: 'inherit' },
      hero: { display: 'flex', alignItems: 'center', gap: 14, padding: '16px 18px', borderRadius: 14, border: `1px solid ${NB(0.16)}`, background: 'var(--knight-surface)', boxShadow: `inset 3px 0 0 ${AC(0.85)}`, margin: 0 },
      heroAvatar: { width: 38, height: 38, borderRadius: 12, display: 'grid', placeItems: 'center', background: AC(0.16), color: AC(1), fontSize: 19, flexShrink: 0 },
      heroText: { minWidth: 0, flex: 1 },
      heroTitle: { fontFamily: 'var(--knight-mincho)', fontSize: 20, fontWeight: 700, lineHeight: 1.25, letterSpacing: '.04em', color: AC(1) },
      heroSub: { fontSize: 12, opacity: 0.6, marginTop: 3 },
      pill: { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '2px 9px', borderRadius: 999, fontSize: 11, fontWeight: 500, border: `1px solid ${OK(0.32)}`, background: OK(0.12), color: OK(0.95), whiteSpace: 'nowrap', flexShrink: 0 },
      blockTitle: { fontFamily: 'var(--knight-mincho)', fontSize: 13, fontWeight: 700, letterSpacing: '.18em', opacity: 0.62, color: AC(0.9), margin: '14px 2px 2px' },

      card: { position: 'relative', border: `1px solid ${NB(0.14)}`, borderLeft: `3px solid ${AC(0.62)}`, borderRadius: 14, padding: '16px 16px 18px', background: 'var(--knight-surface)', marginBottom: 0, boxShadow: `0 1px 2px ${NB(0.05)}` },
      cardPlain: { borderLeftColor: NB(0.28) },
      cardActions: { display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0, marginLeft: 'auto' },
      cardHead: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 },
      cardToggle: { display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0, padding: 0, border: 0, background: 'transparent', color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer' },
      cardCaret: { flexShrink: 0, display: 'inline-block', width: 12, fontFamily: 'Segoe UI Symbol, sans-serif', fontSize: 12, lineHeight: 1, opacity: 0.55, transition: 'transform .15s', transform: 'rotate(0deg)' },
      cardTitle: { fontFamily: 'var(--knight-mincho)', fontSize: 14.5, fontWeight: 700, letterSpacing: '.03em', color: AC(0.95), flex: 1, minWidth: 0 },
      cardDesc: { fontSize: 12, opacity: 0.55, lineHeight: 1.55, margin: '0 0 12px' },

      row: { display: 'grid', gridTemplateColumns: 'minmax(150px, 210px) minmax(0, 1fr)', gap: 16, alignItems: 'center', padding: '9px 0', borderTop: `1px solid ${NB(0.07)}` },
      rowFirst: { borderTop: 'none', paddingTop: 2 },
      labelBox: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 },
      label: { fontSize: 12.5, opacity: 0.92, lineHeight: 1.5, wordBreak: 'break-word' },
      hint: { fontSize: 11.5, opacity: 0.5, marginTop: 2, lineHeight: 1.55 },
      input: { padding: '8px 11px', borderRadius: 10, border: `1px solid ${NB(0.14)}`, background: 'var(--knight-surface-2)', color: 'inherit', fontSize: 13, lineHeight: 1.5, width: '100%', boxSizing: 'border-box', outline: 'none', fontFamily: 'inherit', transition: 'border-color .12s, box-shadow .12s, background .12s' },
      inputDirty: { borderColor: AC(0.55), background: AC(0.07), boxShadow: `0 0 0 3px ${AC(0.1)}` },
      inputFocus: { borderColor: AC(0.6), background: 'transparent', boxShadow: `0 0 0 4px ${AC(0.16)}` },
      select: { padding: '8px 11px', borderRadius: 10, border: `1px solid ${NB(0.14)}`, background: 'var(--knight-surface-2)', color: 'inherit', fontSize: 13, lineHeight: 1.5, width: '100%', boxSizing: 'border-box', outline: 'none', fontFamily: 'inherit', cursor: 'pointer' },
      switch: { justifySelf: 'start', minWidth: 68, padding: '7px 16px', borderRadius: 999, border: `1px solid ${NB(0.18)}`, background: NB(0.05), color: 'inherit', fontSize: 12.5, lineHeight: 1.4, cursor: 'pointer', fontFamily: 'inherit', transition: 'background .12s, border-color .12s, color .12s' },
      switchOn: { borderColor: OK(0.5), background: OK(0.14), color: OK(0.98), fontWeight: 600 },

      bar: { display: 'flex', gap: 10, alignItems: 'center', marginTop: 2, paddingTop: 14, borderTop: `1px solid ${NB(0.1)}`, flexWrap: 'wrap' },
      status: { fontSize: 12, opacity: 0.55, flex: 1, minWidth: 120, lineHeight: 1.5 },
      statusDirty: { color: AC(0.95), opacity: 0.95 },
      btnPrimary: { padding: '8px 20px', borderRadius: 10, border: `1px solid ${AC(1)}`, background: AC(1), color: '#fff', fontSize: 13, fontWeight: 600, lineHeight: 1.3, cursor: 'pointer', fontFamily: 'inherit', minWidth: 92, textAlign: 'center', boxShadow: `0 4px 12px -6px ${AC(0.7)}`, transition: 'background .12s, box-shadow .12s' },
      btnPrimaryHover: { background: AC2(1), borderColor: AC2(1), boxShadow: `0 6px 16px -6px ${AC2(0.85)}` },
      btnPrimaryOff: { opacity: 0.4, cursor: 'default' },
      btnGhost: { padding: '7px 13px', borderRadius: 10, border: `1px solid ${NB(0.14)}`, background: NB(0.045), color: 'inherit', fontSize: 12.5, lineHeight: 1.3, cursor: 'pointer', fontFamily: 'inherit', transition: 'background .12s, border-color .12s' },
      btnGhostHover: { background: NB(0.09), borderColor: NB(0.34) },
      btnGhostOff: { opacity: 0.4, cursor: 'default' },
      btnMini: { marginLeft: 6, padding: '1px 7px', borderRadius: 999, border: `1px solid ${NB(0.18)}`, background: 'transparent', color: 'inherit', fontSize: 11, lineHeight: 1.5, cursor: 'pointer', opacity: 0.7, fontFamily: 'inherit' },
      btnMiniHover: { opacity: 1, borderColor: AC(0.5), color: AC(0.95) },

      err: { marginTop: 10, padding: '10px 12px', borderRadius: 11, border: `1px solid ${DG(0.34)}`, background: DG(0.09), color: DG(0.96), fontSize: 12, lineHeight: 1.55, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      footer: { fontSize: 11.5, opacity: 0.5, marginTop: 2, lineHeight: 1.7 },
    };

    /** 内联 style 没有 :hover / :focus，小按钮在这里补反馈。 */
    function Btn(props) {
      const [on, setOn] = React.useState(false);
      let style = props.style;
      if (props.off && props.offStyle) style = { ...style, ...props.offStyle };
      if (on && !props.off && props.hoverStyle) style = { ...style, ...props.hoverStyle };
      return h('button', {
        type: 'button',
        style: { outline: 'none', ...style },
        'data-knight-btn': '1',
        title: props.title,
        onClick: props.off ? undefined : props.onClick,
        onMouseEnter: () => setOn(true),
        onMouseLeave: () => setOn(false),
        onFocus: () => setOn(true),
        onBlur: () => setOn(false),
      }, props.children);
    }

    /** 卡片外壳：cardHead + 可折叠正文（点标题收起 / 展开）。 */
    function Panel(props) {
      const [collapsed, setCollapsed] = React.useState(props.defaultCollapsed === true);
      const collapsible = props.collapsible !== false;
      const head = h('div', { key: 'head', style: S.cardHead }, [
        collapsible
          ? h('button', {
            key: 't',
            type: 'button',
            className: 'knight-card-toggle',
            style: S.cardToggle,
            onClick: () => setCollapsed((c) => !c),
            title: collapsed ? '展开' : '收起',
            'aria-expanded': !collapsed,
          }, [
            h('span', { key: 'c', style: collapsed ? S.cardCaret : { ...S.cardCaret, transform: 'rotate(90deg)' } }, '▸'),
            h('span', { key: 'n', style: S.cardTitle }, props.title),
          ])
          : h('div', { key: 't', style: S.cardTitle }, props.title),
        props.actions ? h('div', { key: 'a', style: S.cardActions }, props.actions) : null,
      ]);
      const baseStyle = props.plain ? { ...S.card, ...S.cardPlain } : S.card;
      const boxStyle = (collapsible && collapsed) ? { ...baseStyle, padding: '11px 16px', borderLeftColor: NB(0.2) } : baseStyle;
      return h('div', { className: 'knight-card', style: boxStyle }, [
        head,
        (collapsible && collapsed) ? null : h('div', { key: 'b' }, [
          props.desc ? h('div', { key: 'd', style: S.cardDesc }, props.desc) : null,
          props.children,
        ]),
      ].filter(Boolean));
    }

    function Section(props) {
      // scope 可能晚一点才就绪（configForms 是异步服务），所以做成 state + 轮询；
      // useSyncExternalStore 必须**无条件**调用——不能因为 scope 还空就跳过一次 hook。
      const getScope = props && props.getScope;
      const [scope, setScope] = React.useState(() => {
        const initial = props && props.scope;
        return typeof initial?.getSnapshot === 'function' ? initial : null;
      });
      React.useEffect(() => {
        if (scope || typeof getScope !== 'function') return undefined;
        // 2026-12-06 T4 low：以前无上限、每 5 秒永久重试；改成有限次 + 指数退避。
        // 500ms 起、×1.6 到 5 秒，最多 12 次（约 45 秒）——宿主还没挂上 configForms 就放弃，
        // 用户重开设置页会重新走一轮，不必让它一直空转。
        const MAX_TRIES = 12;
        let delay = 500;
        let tries = 0;
        let timer;
        const tick = () => {
          let got = null;
          try { got = getScope(); } catch { got = null; }
          if (typeof got?.getSnapshot === 'function') { setScope(got); return; }
          tries += 1;
          if (tries >= MAX_TRIES) {
            try { console.warn('[dsh-mmy-knight] 设置页未就绪：configForms 12 次仍未挂上，停止轮询'); } catch { /* ignore */ }
            return;
          }
          delay = Math.min(Math.round(delay * 1.6), 5000);
          timer = setTimeout(tick, delay);
        };
        timer = setTimeout(tick, delay);
        return () => clearTimeout(timer);
      }, [scope, getScope]);

      const subscribe = React.useCallback((cb) => {
        try {
          if (scope && typeof scope.subscribe === 'function') return scope.subscribe(cb) || (() => {});
          return () => {};
        } catch { return () => {}; }
      }, [scope]);
      // getSnapshot 必须返回**同一个对象引用**，否则 useSyncExternalStore 会一直认为
      // 「变了」→ 无限重渲染。所以这里用固定的 EMPTY 兜底；异常分支也按「scope + 错误文本」缓存同一个对象。
      const errorSnap = React.useRef({ scope: null, snap: { status: 'error', error: '' } });
      const getSnapshot = React.useCallback(() => {
        try {
          const v = scope && typeof scope.getSnapshot === 'function' ? scope.getSnapshot() : null;
          return v || EMPTY_SNAP;
        } catch (e) {
          const error = String((e && e.message) || e);
          if (errorSnap.current.scope !== scope || errorSnap.current.snap.error !== error) {
            errorSnap.current = { scope, snap: { status: 'error', error } };
          }
          return errorSnap.current.snap;
        }
      }, [scope]);
      const snap = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

      const [draft, setDraft] = React.useState({});
      // 保存成功后宿主快照不一定立刻刷新（subscribe 不触发时 baseOf 会读到旧值，
      // 表现是「改成 1 保存、再改回 0 时保存按钮变灰」）。这里记一份本地已保存值兜底。
      const [saved, setSaved] = React.useState({});
      const [status, setStatus] = React.useState('');
      const flashTimer = React.useRef(null);
      React.useEffect(() => () => { if (flashTimer.current) clearTimeout(flashTimer.current); }, []);
      const [failed, setFailed] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      /** 输入框焦点：内联 style 没有 :focus，用它叠 inputFocus。 */
      const [focusKey, setFocusKey] = React.useState('');

      const usable = !!(scope && typeof scope.getSnapshot === 'function');
      if (!usable) {
        return h('div', { style: { fontSize: 13, opacity: 0.78, lineHeight: 1.9 } }, [
          h('p', { key: 'a' }, props && props.why ? `设置页没接上：${props.why}` : '设置页没接上：configForms 作用域还没就绪，等几秒或重开这一页。'),
          h('p', { key: 'b' }, '这段时间仍然可以改用工具或配置文件。'),
        ]);
      }

      const stored = (snap && (snap.value || {})) || {};
      const user = (snap && (snap.user || {})) || {};
      const flash = (msg) => {
        setStatus(msg);
        if (flashTimer.current) clearTimeout(flashTimer.current);
        flashTimer.current = setTimeout(() => setStatus(''), 2600);
      };

      const baseOf = (f) => {
        if (Object.prototype.hasOwnProperty.call(saved, f.key)) return saved[f.key];
        if (Object.prototype.hasOwnProperty.call(user, f.key)) return user[f.key];
        return stored[f.key] === undefined ? f.def : stored[f.key];
      };
      const asText = (v) => (v === undefined || v === null ? '' : String(v));
      const shown = (f) => (Object.prototype.hasOwnProperty.call(draft, f.key) ? draft[f.key] : asText(baseOf(f)));
      const isDirty = (f) => Object.prototype.hasOwnProperty.call(draft, f.key) && String(draft[f.key]) !== asText(baseOf(f));
      const dirty = FIELDS.filter(isDirty);
      const overridden = (f) => Object.prototype.hasOwnProperty.call(user, f.key);

      /** 宿主只提供 set/unset（没有批量 mutate），所以逐字段写。 */
      const write = async (key, value) => {
        if (typeof scope.set !== 'function' || typeof scope.unset !== 'function') {
          throw new Error('这个设置作用域没有 set/unset，写不进去（宿主版本不对？）');
        }
        const accepted = value === undefined ? await scope.unset(key) : await scope.set(key, value);
        // T4-04，2026-12-06：拒收原因不只「字段不是 volatile」——并发改配置触发的 revision
        // 围栏、只读字段、值不合法都会返回 false，文案按实际可能的原因写全。
        if (accepted === false) throw new Error('宿主拒绝了这次写入（并发修改 / 值不合法 / 字段只读）');
        return accepted;
      };

      const save = async () => {
        if (busy) return;
        if (!dirty.length) { flash('没有改动'); return; }
        setFailed(''); setBusy(true);
        const ok = []; const bad = [];
        const savedValues = {};
        for (const f of dirty) {
          const raw = draft[f.key];
          const empty = String(raw == null ? '' : raw).trim() === '';
          const numeric = f.type !== 'text';
          const v = numeric ? (empty ? undefined : Number(raw)) : raw;
          if (numeric && !empty && (!Number.isSafeInteger(v) || v < 0)) {
            bad.push(`${f.key}: 请输入非负整数`);
            continue;
          }
          // 2026-11-30 0.3.8（审查 H1/H2）：带上下限的字段先在本地拦一次，
          // 免得把越界值发给宿主（宿主 schema 会拒，但只回一句「宿主拒绝了这次写入」，
          // 看不出是超了上限）。
          if (f.type === 'number' && !empty && ((f.min != null && v < f.min) || (f.max != null && v > f.max))) {
            bad.push(`${f.key}: 应在 ${f.min ?? '不限'} ~ ${f.max ?? '不限'} 之间`);
            continue;
          }
          try { await write(f.key, v); ok.push(f.key); savedValues[f.key] = v; }
          catch (e) { bad.push(`${f.key}: ${(e && e.message) || e}`); }
        }
        setBusy(false);
        if (ok.length) setSaved((prev) => ({ ...prev, ...savedValues }));
        setDraft((prev) => {
          const next = { ...prev };
          for (const k of ok) delete next[k];
          return next;
        });
        if (bad.length) {
          setFailed(`已保存 ${ok.length} 项，${bad.length} 项保存失败：\n${bad.join('\n')}`);
          return;
        }
        flash(`已保存 ${ok.length} 项`);
      };

      const revert = () => { setDraft({}); setFailed(''); flash('已撤销未保存的改动'); };

      const resetOne = async (f) => {
        setFailed('');
        try {
          await write(f.key, undefined);
          setDraft((prev) => { const next = { ...prev }; delete next[f.key]; return next; });
          setSaved((prev) => { const next = { ...prev }; delete next[f.key]; return next; });
          flash(`${f.label} 已恢复默认`);
        } catch (e) { setFailed(`${f.key} 恢复失败：${(e && e.message) || e}`); }
      };

      const dirtyNote = dirty.length ? `${dirty.length} 项未保存` : (status || '改完点「保存」生效');

      /** 按 type 出控件：text/number 是输入框，switch 是胶囊开关。 */
      const control = (f, d, focused) => {
        const setVal = (v) => {
          setDraft((prev) => ({ ...prev, [f.key]: v }));
          if (failed) setFailed('');
        };
        const focusProps = {
          onFocus: () => setFocusKey(f.key),
          onBlur: () => setFocusKey((k) => (k === f.key ? '' : k)),
        };
        if (f.type === 'switch') {
          const on = Number(shown(f)) > 0;
          return h('button', {
            key: 'i',
            type: 'button',
            disabled: busy,
            'data-knight-switch': on ? '1' : '0',
            'aria-pressed': on ? 'true' : 'false',
            style: { ...S.switch, ...(on ? S.switchOn : null), ...(d ? S.inputDirty : null) },
            onClick: () => setVal(on ? '0' : '1'),
          }, on ? '开' : '关');
        }
        return h('input', {
          key: 'i',
          disabled: busy,
          style: { ...S.input, ...(d ? S.inputDirty : null), ...(focused ? S.inputFocus : null) },
          type: f.type === 'number' ? 'number' : 'text',
          ...(f.type === 'number' ? { min: String(f.min ?? 0), step: '1' } : null),
          ...(f.max != null ? { max: String(f.max) } : null),
          value: shown(f),
          ...focusProps,
          onChange: (e) => setVal(e.target.value),
        });
      };

      const groups = [];
      for (const f of FIELDS) if (!groups.includes(f.group)) groups.push(f.group);

      const cards = groups.map((g) => h(Panel, {
        key: `g-${g}`,
        title: `${g} · ${FIELDS.filter((f) => f.group === g).length} 项`,
        plain: true,
        collapsible: true,
        defaultCollapsed: true,
        children: FIELDS.filter((f) => f.group === g).map((f, idx) => {
          const d = isDirty(f);
          const focused = focusKey === f.key;
          return h('div', { key: f.key, style: idx === 0 ? { ...S.row, ...S.rowFirst } : S.row }, [
            h('div', { key: 'l', style: S.labelBox }, [
              h('div', { key: 'n', style: S.label },
                f.label,
                overridden(f) ? h(Btn, {
                  key: 'r',
                  style: S.btnMini,
                  hoverStyle: S.btnMiniHover,
                  off: busy,
                  title: '恢复默认值',
                  onClick: () => resetOne(f),
                }, '默认') : null),
              f.hint ? h('div', { key: 'h', style: S.hint }, f.hint) : null,
              d ? h('div', { key: 'd', style: { ...S.hint, color: AC(0.95), opacity: 0.9 } }, '未保存') : null,
            ]),
            control(f, d, focused),
          ]);
        }),
      }));

      return h('div', { style: S.wrap, 'data-knight-root': '1' }, [
        h('div', { key: 'hero', style: S.hero }, [
          h('div', { key: 'a', style: S.heroAvatar }, '🐋'),
          h('div', { key: 't', style: S.heroText }, [
            h('div', { key: 'ti', style: S.heroTitle }, '小伊的守护骑士'),
            h('div', { key: 's', style: S.heroSub }, `dsh-mmy-knight · ${FIELDS.length} 项配置 · ${groups.length} 个分组`),
          ]),
          h('span', { key: 'p', style: S.pill }, 'llm/stream'),
        ]),
        h('div', { key: 'bt-cfg', style: S.blockTitle }, '配置'),
        ...cards,
        h('div', { key: 'bar', style: S.bar }, [
          h('span', { key: 's', style: dirty.length ? { ...S.status, ...S.statusDirty } : S.status }, dirtyNote),
          h(Btn, {
            key: 'save',
            style: S.btnPrimary,
            offStyle: S.btnPrimaryOff,
            hoverStyle: S.btnPrimaryHover,
            off: !dirty.length || busy,
            onClick: save,
          }, busy ? '保存中…' : '保存'),
          h(Btn, {
            key: 'revert',
            style: S.btnGhost,
            offStyle: S.btnGhostOff,
            hoverStyle: S.btnGhostHover,
            off: !dirty.length || busy,
            onClick: revert,
          }, '撤销'),
        ]),
        failed ? h('div', { key: 'err', style: S.err }, failed) : null,
        h('div', { key: 'note', style: S.footer },
          '改完点「保存」。需要重载插件的选项已单独注明。日志在 cacheDir/repeat-guard.jsonl。'),
      ].filter(Boolean));
    }

    function softService(ctx, name) {
      if (typeof ctx.get === 'function') { try { return ctx.get(name); } catch { return undefined; } }
      try { return ctx[name]; } catch { return undefined; }
    }

    /** 宿主全局的 :focus-visible 会给可点行画黑框；用一段样式表压在插件容器里。 */
    function injectFocusCss() {
      try {
        if (typeof document === 'undefined' || !document.head) return;
        if (document.getElementById('dsh-mmy-knight-focus-css')) return;
        const el = document.createElement('style');
        el.id = 'dsh-mmy-knight-focus-css';
        el.textContent = FOCUS_CSS;
        // 放到 body 末尾：同特异性时后插入的规则胜，压住宿主靠后注入的样式
        (document.body || document.head).appendChild(el);
      } catch { /* ignore */ }
    }

    // ===== 会话健康（2026-11-12 主人定；2026-11-16 从 dsh-mmy-tools 迁入）：输入框底部的档位徽章 + 点开的未归档会话面板 =====
    // 数据来自宿主 /api/mmy-knight/session-health（后台零 token 增量扫描）；这里只做展示，
    // 不拦截、不停轮，档位只是给人看的标签。
    // 2026-12-06 T4 low：档位色改走主题变量（浅色/深色各一套），不再硬编码浅色底。
    const HEALTH_LEVELS = {
      warn: { text: '危险', color: 'rgba(var(--knight-danger-rgb), 1)', bg: 'rgba(var(--knight-danger-rgb), .12)', border: 'rgba(var(--knight-danger-rgb), .35)' },
      watch: { text: '注意', color: 'rgba(var(--knight-warn-rgb), 1)', bg: 'rgba(var(--knight-warn-rgb), .12)', border: 'rgba(var(--knight-warn-rgb), .35)' },
      ok: { text: '正常', color: 'rgba(var(--knight-ok-rgb), 1)', bg: 'rgba(var(--knight-ok-rgb), .12)', border: 'rgba(var(--knight-ok-rgb), .35)' },
      na: { text: '—', color: 'rgba(var(--knight-muted-rgb), 1)', bg: 'rgba(var(--knight-line-rgb), .08)', border: 'rgba(var(--knight-line-rgb), .25)' },
    };
    // 档位排序：数字越小越差。徽章主档取「最近 N 轮」，全量档只作参考。
    const HEALTH_RANK = { warn: 0, watch: 1, ok: 2, na: 3 };
    // 0.3.5.3：尾部半帧分两种——「还没补齐」和「还在长」都算进行中，标灰不算坏；其余才算坏帧。
    const isTailPending = (reasonCode) => reasonCode === 'incompleteTail' || reasonCode === 'tail_progressing';
    let healthCache = null;
    let healthAt = 0;
    let healthPromise = null;
    // 2026-12-04 审查 F2：请求失败以前只回旧缓存或 null，前端拿不到任何「失败」信号，
    // 徽章于是恒显示「加载中…」。失败时把标记挂进返回快照——不新增第二个 hook，
    // 保持 useState 下标与既有测试夹具（state[0] = data）兼容；下一次成功请求返回不带标记的快照。
    let healthErrorAt = 0;
    function healthFailure() {
      healthErrorAt = Date.now();
      const base = healthCache || { at: 0, pending: false, summary: { total: 0, warn: 0, watch: 0, ok: 0 }, sessions: [] };
      return Object.assign({}, base, { knightErrorAt: healthErrorAt });
    }
    function fetchHealth(force) {
      const now = Date.now();
      // 2026-11-28 0.3.0：请求路径只返回快照，后台扫描未完成时带 pending:true。
      // 这种状态下缓存只保 3 秒——首次加载要尽快看到数据，别被 20 秒缓存挡住。
      const ttl = healthCache && (healthCache.pending || healthCache.stale) ? 3000 : 20000;
      // 失败后绕过 TTL：否则下一次 tick 会直接吃旧缓存，界面假装已恢复（F2）。
      if (!force && !healthErrorAt && healthCache && now - healthAt < ttl) return Promise.resolve(healthCache);
      if (healthPromise) return healthPromise;
      healthPromise = fetch('/api/mmy-knight/session-health', { signal: AbortSignal.timeout(8000) })
        .then((r) => r.json())
        .then((j) => {
          if (j && j.ok) { healthCache = j; healthAt = Date.now(); healthErrorAt = 0; return healthCache; }
          return healthFailure();
        })
        .catch(() => healthFailure())
        .then((v) => { healthPromise = null; return v; });
      return healthPromise;
    }
    function useHealthData(intervalMs) {
      const [data, setData] = React.useState(healthCache);
      React.useEffect(() => {
        let alive = true;
        let timer = null;
        // 自调度而不是 setInterval：首次加载（pending）时 3 秒后再问一次，
        // 有快照后回到常规 60 秒轮询，避免「加载中」停在屏幕上等一分钟。
        let failures = 0;
        const tick = () => {
          fetchHealth(false).then((d) => {
            if (!alive) return;
            if (d) setData(d);
            // 失败快照带 knightErrorAt：别按 60 秒轮询让「失败」挂一分钟（F2）；
            // 2026-12-06 T4 low：也别固定 5 秒死循环——指数退避 5s→10s→20s→40s→60s 封顶，成功即复位。
            let wait;
            if (d && !d.knightErrorAt) {
              failures = 0;
              wait = d.pending ? 3000 : (intervalMs || 60000);
            } else {
              failures += 1;
              wait = Math.min(5000 * 2 ** (failures - 1), 60000);
            }
            timer = setTimeout(tick, wait);
          });
        };
        tick();
        return () => { alive = false; if (timer) clearTimeout(timer); };
      }, [intervalMs]);
      // 手动强制刷新（F1）：点击徽章时立刻把 force 结果写回 state，不等下一次 tick。
      const reload = () => { fetchHealth(true).then((d) => { if (d) setData(d); }); };
      return [data, reload];
    }
    function shortId(id) {
      return String(id || '').replace(/^session-/, '').slice(0, 8) || '—';
    }
    /** 归档会话 id 集合：sessions/workspaces 快照能读到就过滤，读不到就不过滤（别让面板消失）。 */
    function useArchivedSet(ctx) {
      const read = () => {
        try {
          const get = (k) => (ctx && typeof ctx.get === 'function' ? ctx.get(k) : ctx && ctx[k]);
          const set = new Set();
          const w = get('workspaces');
          const wsnap = w && w.list && w.list.getSnapshot ? w.list.getSnapshot() : null;
          for (const id of (wsnap && wsnap.archivedSessionIds) || []) set.add(id);
          const s = get('sessions');
          const ssnap = s && s.list && s.list.getSnapshot ? s.list.getSnapshot() : null;
          for (const id of Object.keys((ssnap && ssnap.byId) || {})) {
            const rec = ssnap.byId[id];
            if (rec && (rec.archived === true || rec.archivedAt)) set.add(id);
          }
          return set;
        } catch { return null; }
      };
      const [set, setSet] = React.useState(() => read());
      const sig = (v) => (v ? [...v].sort().join(',') : '');
      React.useEffect(() => {
        const t = setInterval(() => {
          const next = read();
          setSet((prev) => (sig(prev) === sig(next) ? prev : next));
        }, 5000);
        return () => clearInterval(t);
      }, [ctx]);
      return set;
    }
    function HealthPanel({ data, sid, ctx, onClose }) {
      const archived = useArchivedSet(ctx);
      React.useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') onClose(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [onClose]);
      const all = (data && data.sessions) || [];
      const active = archived ? all.filter((r) => !archived.has(r.id)) : all;
      // 归档集合要是把全部都标了（读服务读偏），别让面板空着——退回全量显示
      const base = active.length ? active : all;
      const list = base.slice().sort((a, b) => {
        const d = (HEALTH_RANK[a.recentLevel || a.level] ?? 3) - (HEALTH_RANK[b.recentLevel || b.level] ?? 3);
        return d !== 0 ? d : b.mtime - a.mtime;
      });
      const s = (data && data.summary) || { total: 0, warn: 0, watch: 0, ok: 0 };
      // 2026-11-28 0.3.0：请求路径只返快照，首次/后台扫描未完成时不能显示成「0 个会话」。
      const loading = !data || (data.pending === true && all.length === 0);
      const rootUnavailable = data?.rootState === 'sessionRootUnreadable';
      // 2026-12-04 审查 F3：巡检关闭时 health.js 返回 pending:false / at:0 / sessions:[]，
      // 旧判据会把它说成「还没有数据；后台每 5 分钟扫一次」。响应里的 debug.enabled 才是准话。
      const closed = !!(data && data.debug && data.debug.enabled === false);
      // 2026-12-04 审查 F2：失败快照带 knightErrorAt；成功快照不带，恢复后自动回正常态。
      const failed = !!(data && data.knightErrorAt);
      const ledgerIssue = {
        missing: '复读台账未找到',
        partial: '复读台账读取不完整，命中数可能偏少',
        unreadable: '复读台账无法读取，命中数不可用',
      }[data?.guardLedger?.state];
      return h('div', {
        'data-knight-root': '1',
        style: {
          position: 'fixed', right: 18, bottom: 104, zIndex: 9999,
          width: 390, maxHeight: '62vh', overflow: 'auto',
          background: 'var(--knight-surface)', border: '1px solid var(--knight-line-2)', borderRadius: 10,
          boxShadow: '0 8px 28px ' + AC(0.18), padding: '10px 12px',
          font: '12px/1.5 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
          color: 'var(--knight-text)', textAlign: 'left',
        },
      }, [
        h('div', { key: 'hd', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 } }, [
          h('strong', { key: 't', style: { fontSize: 12.5, color: 'rgba(var(--knight-accent-rgb), 1)' } }, '未归档会话健康'),
          h('span', { key: 'x', onClick: onClose, style: { cursor: 'pointer', color: 'rgba(var(--knight-muted-rgb), 1)', padding: '0 4px' } }, '✕'),
        ]),
        rootUnavailable ? h('div', { key: 'root-error', style: { color: 'rgba(var(--knight-warn-rgb), 1)', marginBottom: 8 } },
          data.at ? '巡检暂不可用，显示上次有效快照' : '巡检暂不可用，无法读取会话目录') : null,
        closed ? h('div', { key: 'closed', style: { color: 'rgba(var(--knight-warn-rgb), 1)', marginBottom: 8 } },
          data.at
            ? '巡检已关闭，下面显示上次快照'
            : '巡检已关闭：后台不再扫描会话；到「设置 → 插件 → 小伊的守护骑士」把「巡检总开关」打开') : null,
        failed ? h('div', { key: 'req-error', style: { color: 'rgba(var(--knight-warn-rgb), 1)', marginBottom: 8 } },
          '读取健康数据失败，正在自动重试（逐步退避）' + (data.at ? '；下面显示上次快照 ' + new Date(data.at).toLocaleTimeString() : '')) : null,
        !rootUnavailable || data.at ? h('div', { key: 'sum', style: { color: 'var(--knight-text-2)', marginBottom: 8 } },
          loading
            ? '正在后台扫描会话，稍等几秒…（请求路径只读快照，扫描在后台跑）'
            : closed && !data.at
              ? '巡检已关闭，没有扫描数据'
            : '最近扫描 ' + s.total + ' 个｜最近 危险 ' + (s.recentWarn ?? s.warn) + '/注意 ' + (s.recentWatch ?? s.watch) + '/正常 ' + (s.recentOk ?? s.ok)
              + '｜全量 危险 ' + s.warn + '/注意 ' + s.watch + '/正常 ' + s.ok
              + (data && data.at ? '｜' + new Date(data.at).toLocaleTimeString() : '')
              + (closed && data.at ? '｜巡检已关闭（显示上次快照）' : '')
              + (!rootUnavailable && data && (data.pending || data.stale) ? '｜数据可能不是最新（后台正在刷新）' : '')
              // 0.3.5.1：坏帧/半帧/读不了是文件层面的问题，不该混在健康档位里让人看不见。
              + (data && data.diagnostics && data.diagnostics.length
                  ? '｜坏帧 ' + data.diagnostics.filter((d) => !isTailPending(d.reasonCode)).length
                    + ' / 半帧 ' + data.diagnostics.filter((d) => isTailPending(d.reasonCode)).length
                  : '')
              + (data && data.failed && data.failed.length ? '｜读不了 ' + data.failed.length : '')
              // 0.3.5.6：文件级问题（格式不认识 / 文件名 stat 不了）单列一档，别跟坏帧混在一起。
              // 旧快照没有这个字段 → 空数组兜底，旧数据不会炸。
              + (((data && data.fileIssues) || []).length ? '｜文件级问题 ' + data.fileIssues.length : '')) : null,
        data?.limitedSessions > 0 || ledgerIssue
          ? h('div', { key: 'coverage', style: { color: 'rgba(var(--knight-warn-rgb), 1)', marginBottom: 6 } }, [
              data?.limitedSessions > 0 ? '因会话数上限未扫描 ' + data.limitedSessions + ' 个' : '',
              ledgerIssue || '',
            ].filter(Boolean).join('｜'))
          : null,
        ...list.map((row) => {
          const lv = row.recentLevel || row.level;
          const m = HEALTH_LEVELS[lv] || HEALTH_LEVELS.ok;
          const am = HEALTH_LEVELS[row.level] || HEALTH_LEVELS.ok;
          const stale = (HEALTH_RANK[row.level] ?? 3) < (HEALTH_RANK[lv] ?? 3);
          const body = row.body;
          // 2026-12-01 主人：正文正常时不必再挂一个「正文正常」——和外层档位同义，纯刷屏。
          // 信息不丢：轮数与峰值在 tooltip 与详情行里；这里只在正文确实异常时才标出来。
          const bodyLv = body?.turns ? (body.recentLevel || body.level) : null;
          const bodyMeta = bodyLv && bodyLv !== 'ok' ? (HEALTH_LEVELS[bodyLv] || null) : null;
          return h('div', {
            key: row.id,
            style: {
              display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, padding: '4px 6px', borderRadius: 6,
              background: row.id === sid ? 'rgba(var(--knight-accent-rgb), .1)' : 'transparent', marginBottom: 2,
            },
          }, [
            h('span', { key: 'dot', style: { width: 7, height: 7, borderRadius: 4, background: m.color, flex: '0 0 auto' } }),
            h('span', {
              key: 'id',
              title: row.id,
              style: { color: 'var(--knight-text-2)', maxWidth: 170, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, row.title || shortId(row.id)),
            h('span', { key: 'lv', style: { color: m.color, flex: '0 0 auto' } }, m.text),
            stale ? h('span', { key: 'old', style: { color: am.color, opacity: 0.7, flex: '0 0 auto' } }, '全量' + am.text) : null,
            bodyMeta ? h('span', {
              key: 'body',
              title: '正文 ' + body.turns + ' 轮｜最近峰值 ' + Math.round((body.recentPeak || 0) * 100) + '%',
              style: { color: bodyMeta.color, flex: '0 0 auto' },
            }, '正文' + bodyMeta.text) : null,
            row.jsonlOversizeLines > 0 ? h('span', {
              key: 'oversize', style: { color: 'rgba(var(--knight-warn-rgb), 1)', flex: '0 0 auto' },
              title: '超长事件行已跳过，这些行未参与统计',
            }, '超长事件 ' + row.jsonlOversizeLines) : null,
            // 0.3.5.1：坏帧/半帧以前完全不可见（扫描层把诊断吞了），现在标在行上。
            // 半帧是灰色（正常追加中，不算坏），部分解出/坏尾才用橙色。0.3.5.3 起 tail_progressing 也算半帧。
            row.diagState && row.diagState !== 'ok'
              ? h('span', {
                  key: 'diag',
                  title: isTailPending(row.diagState)
                    ? (row.diagState === 'tail_progressing'
                        ? '文件尾部还有半帧没补齐，但尾巴还在长或本轮解出了新帧——算进行中，不算坏'
                        : '文件尾部有一帧还没写完（或正在追加），下一轮补齐就正常')
                    : '中间有 ' + (row.skippedFrames || 0) + ' 帧解不开，其余帧已照常统计',
                  style: isTailPending(row.diagState)
                    ? { color: 'rgba(var(--knight-muted-rgb), 1)', background: 'var(--knight-surface-3)', border: '1px solid var(--knight-line-2)', borderRadius: 7, padding: '0 4px', flex: '0 0 auto' }
                    : { color: 'rgba(var(--knight-warn-rgb), 1)', background: 'rgba(var(--knight-warn-rgb), .12)', border: '1px solid rgba(var(--knight-warn-rgb), .3)', borderRadius: 7, padding: '0 4px', flex: '0 0 auto' },
                }, isTailPending(row.diagState) ? '半帧' : '坏帧' + (row.skippedFrames || ''))
              : null,
            row.toolHits || row.toolSuppressed
              ? h('span', {
                  key: 'tool',
                  title: '工具循环提醒 ' + (row.toolHits || 0) + ' 次' + (row.toolSuppressed ? '，熔断/冷却抑制 ' + row.toolSuppressed + ' 次' : ''),
                  style: { color: 'rgba(var(--knight-warn-rgb), 1)', background: 'rgba(var(--knight-warn-rgb), .12)', border: '1px solid rgba(var(--knight-warn-rgb), .3)', borderRadius: 7, padding: '0 4px', flex: '0 0 auto' },
                }, '工具' + (row.toolHits || 0))
              : null,
            h('span', { key: 'n', style: { color: 'rgba(var(--knight-muted-rgb), 1)', marginLeft: 'auto' } },
              row.turns ? '思考 ' + row.turns + ' 轮｜最近峰值 ' + Math.round((row.recentPeak || 0) * 100) + '%' : '无思考数据'),
          ]);
        }),
        list.length === 0 && !rootUnavailable
          ? h('div', { key: 'empty', style: { color: 'rgba(var(--knight-muted-rgb), 1)' } },
              loading ? '正在后台扫描会话…（首次扫描约几秒，扫完自动刷新）'
                : closed ? '巡检已关闭，不会自动扫描；把「巡检总开关」打开后才会有数据'
                : failed ? '读取失败，暂无数据；正在自动重试'
                : '还没有数据；后台启动后每 5 分钟扫一次')
          : null,
        // 0.3.5.6（Codex 第四条）：文件级问题（宿主换了会话文件格式 / 文件名 stat 不了）以前被 catch 吞掉，
        // 面板永远是「一切正常」。现在单列一块，最多列 5 条，其余折叠成「还有 N 条」。
        ((data && data.fileIssues) || []).length
          ? h('div', { key: 'file-issues', style: { marginTop: 8, padding: '5px 7px', borderRadius: 6, background: 'rgba(var(--knight-warn-rgb), .12)', border: '1px solid rgba(var(--knight-warn-rgb), .3)', color: 'rgba(var(--knight-warn-rgb), 1)', fontSize: 11 } }, [
              h('div', { key: 't' }, '文件级问题 ' + data.fileIssues.length + ' 条'),
              ...data.fileIssues.slice(0, 5).map((it, i) => h('div', {
                key: 'i' + i,
                title: (it && it.file) || '',
                style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
              }, '· ' + (it && it.kind === 'unsupportedFormat'
                  ? '格式不认识：' + (it.name || '') + '（当前只认 ' + (it.expected || 'session.v4.jsonl.zstd') + '）'
                  : '读不了：' + ((it && (it.reasonCode || it.code)) || '?') + ' ' + String((it && it.id) || '').slice(0, 8)))),
              data.fileIssues.length > 5
                ? h('div', { key: 'more' }, '…还有 ' + (data.fileIssues.length - 5) + ' 条')
                : null,
            ])
          : null,
        h('div', { key: 'note', style: { marginTop: 8, color: 'rgba(var(--knight-muted-rgb), .9)', fontSize: 11 } },
          '会话范围由巡检设置决定，档位仅供观察。主档看最近 10 轮思考，全量档供参考。正文只在异常时单独标出，峰值为各自单轮 ≤2 字短行占比。'),
      ]);
    }
    /**
     * repShort 归因文案（2026-12-04 退化审查 v2）。
     * 措辞与 tools/session-health.mjs 的 why() 同源：健康巡检里「口癖」一律改称「短语高频重复」，
     * 仪式词命中（kind==='ritual'，见 health.js 的 RITUAL_WORDS）标「仪式句堆积，建议压缩推理/合并步骤」，
     * 其余标「疑似口癖型退化」。两处改要一起改。
     */
    function phraseRepeatText(x) {
      return '短语高频重复「' + x.word + '」×' + x.count
        + (x.kind === 'ritual' ? '（仪式句堆积，建议压缩推理/合并步骤）' : '（疑似口癖型退化）');
    }
    function HealthBadge(props) {
      const ctx = props && props.ctx;
      const [data, reload] = useHealthData(60000);
      const [open, setOpen] = React.useState(false);
      const sid = (props && props.sessionId) || '';
      const sessions = (data && data.sessions) || [];
      const row = sid ? sessions.find((s) => s.id === sid) : null;
      const recentLv = row ? (row.recentLevel || row.level) : 'na';
      const meta = HEALTH_LEVELS[recentLv] || HEALTH_LEVELS.na;
      const allMeta = HEALTH_LEVELS[row ? row.level : 'na'] || HEALTH_LEVELS.na;
      // 全量档比最近档更差 = 历史遗留（已恢复但旧轮次还挂着），徽章加「·旧」提示
      const stale = !!row && (HEALTH_RANK[row.level] ?? 3) < (HEALTH_RANK[recentLv] ?? 3);
      // 2026-11-28 0.3.0：首次加载 = 还没拿到任何快照（快照在后台扫），跟「有快照但这会话没数据」要分开说。
      const loading = !data || (data.pending === true && sessions.length === 0);
      const rootUnavailable = data?.rootState === 'sessionRootUnreadable';
      // 2026-12-04 审查 F3：巡检关闭必须明说，别显示「加载中」或「本轮还没有数据」。
      const closed = !!(data && data.debug && data.debug.enabled === false);
      // 2026-12-04 审查 F2：失败快照带 knightErrorAt；成功快照不带，恢复后自动回正常态。
      const failed = !!(data && data.knightErrorAt);
      const tone = (loading || closed) ? { color: 'rgba(var(--knight-muted-rgb), 1)', bg: 'rgba(var(--knight-line-rgb), .08)', border: 'rgba(var(--knight-line-rgb), .25)' }
        : (failed && !row) ? { color: 'rgba(var(--knight-warn-rgb), 1)', bg: 'rgba(var(--knight-warn-rgb), .12)', border: 'rgba(var(--knight-warn-rgb), .35)' }
        : meta;
      const tip = rootUnavailable
        ? (row ? '会话健康：巡检暂不可用，此档位来自上次有效快照' : '会话健康：巡检暂不可用，无法读取会话目录')
        : closed
        ? '会话健康：巡检已关闭' + (row ? '，此档位来自上次有效快照' : '') + '（到「设置 → 插件 → 小伊的守护骑士 → 会话健康」重新打开）'
        : failed
        ? '会话健康：读取失败，正在自动重试（逐步退避）' + (data.at ? '；上次数据 ' + new Date(data.at).toLocaleTimeString() : '')
        : loading
        ? '会话健康：正在后台扫描会话…（请求路径只读快照，首次扫描几秒后自动出现）'
        : row
        ? '会话健康（最近 ' + (row.recentTurns || 10) + ' 轮）：' + meta.text
          + '｜全量 ' + row.turns + ' 轮：' + allMeta.text
          + '｜最近峰值 ' + Math.round((row.recentPeak || 0) * 100) + '%（T' + row.recentPeakTurn + '）'
          + '｜全量峰值 ' + Math.round(row.peak * 100) + '%（T' + row.peakTurn + '）'
          + (row.recentTiny ? '｜最近单字行 T' + row.recentTiny.turn + ' ' + row.recentTiny.short + ' 次/' + Math.round(row.recentTiny.ratio * 100) + '%' : '')
          + (row.recentRepShort ? '｜最近 ' + phraseRepeatText(row.recentRepShort) + ' T' + row.recentRepShort.turn : '')
          + (row.recentRep ? '｜最近复读 T' + row.recentRep.turn + ' dedup ' + row.recentRep.dedup : '')
          + (row.tiny ? '｜全量单字行 T' + row.tiny.turn + ' ' + row.tiny.short + ' 次/' + Math.round(row.tiny.ratio * 100) + '%' : '')
          + (row.repShort ? '｜全量 ' + phraseRepeatText(row.repShort) + ' T' + row.repShort.turn : '')
          + (row.rep ? '｜全量复读 T' + row.rep.turn + ' dedup ' + row.rep.dedup : '')
          + (row.firstConsecutive != null ? '｜连续超标自 T' + row.firstConsecutive : '')
          // 0.3.4.1 H-4：命中数统一读 guardHits（分类器口径）。以前取 loop+sent，
          // 会把带 kind 的折叠/暂存记录也算成命中，和统计工具的数字对不上。
          + (row.guardHits ? '｜复读拦截命中 ' + row.guardHits : '')
           // 0.3.5.1：文件层面的问题（尾巴没写完 / 中间坏帧）单独说，别混进「复读命中」。
           // 0.3.5.3 P3：是否半帧统一走 isTailPending；tail_progressing 是「还在长」，不许落进坏帧那一支。
           + (isTailPending(row.diagState)
               ? (row.diagState === 'tail_progressing'
                   ? '｜文件尾部半帧还在增长（正常追加中）'
                   : '｜文件尾部还有一帧没写完（正常追加中）')
               : '')
           + (row.diagState && row.diagState !== 'ok' && !isTailPending(row.diagState)
               ? '｜坏帧 ' + (row.skippedFrames || 0) + ' 个（其余帧已正常统计）' : '')
          + (row.toolHits || row.toolSuppressed ? '｜工具循环提醒 ' + (row.toolHits || 0) + (row.toolSuppressed ? ' · 提醒被抑制 ' + row.toolSuppressed : '') : '')
          + (row.guardTruncated ? '｜普通拦截截断 ' + row.guardTruncated : '')
          + (row.guardFusedTruncated ? '｜熔断截断 ' + row.guardFusedTruncated : '')
          + (row.guardPassed ? '｜流式放行 ' + row.guardPassed : '')
          + (row.guardUnknown ? '｜历史熔断·结果未知 ' + row.guardUnknown : '')
          // 0.3.5.2 F6：折叠/预扫自身出错单列一档；0 不显示，别刷屏。
          + (row.guardFoldError ? '｜折叠出错 ' + row.guardFoldError : '')
          + (row.body?.turns ? '｜正文 ' + row.body.turns + ' 轮：'
              + (HEALTH_LEVELS[row.body.recentLevel || row.body.level] || HEALTH_LEVELS.na).text
              + '，最近峰值 ' + Math.round((row.body.recentPeak || 0) * 100) + '%' : '')
          + (row.jsonlOversizeLines > 0 ? '｜跳过超长事件 ' + row.jsonlOversizeLines : '')
          + '｜数据 ' + new Date(data.at).toLocaleTimeString()
          : (sid ? '会话健康：本轮还没有数据（后台每 5 分钟扫一次；新会话下一轮才有档位）' : '会话健康：未拿到会话 id');
      return h('span', { style: { position: 'relative', display: 'inline-flex' }, 'data-knight-root': '1' }, [
        h('button', {
          key: 'badge',
          type: 'button',
          title: tip + '（点开看未归档会话）',
          onClick: () => {
            setOpen((v) => !v);
            // 2026-12-04 审查 F1：以前这里是空回调，点开只等下一次 60 秒 tick。
            // 现在把 force 结果直接 setData：请求一返回就触发重渲染（下一帧），面板立即反映最新快照。
            reload();
          },
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 4,
            padding: '1px 7px', borderRadius: 9, fontSize: 11, lineHeight: '16px',
            color: tone.color, background: tone.bg,
            border: '1px solid ' + (tone.border || 'rgba(var(--knight-line-rgb), .3)'),
            cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit',
          },
        }, [
          h('span', { key: 'd', style: { width: 6, height: 6, borderRadius: 3, background: meta.color, display: 'inline-block' } }),
          h('span', { key: 't' },
            rootUnavailable ? '巡检暂不可用'
              : closed ? '健康 已关闭'
              : (failed && !row) ? '健康 读取失败'
              : loading ? '健康 加载中…'
              : '健康 ' + meta.text + (stale || failed ? '·旧' : '')),
        ]),
        open ? h(HealthPanel, { key: 'panel', data, sid, ctx, onClose: () => setOpen(false) }) : null,
      ]);
    }

    function applyInner(ctx) {
      injectFocusCss();
      const getScope = () => {
        try {
          const cfg = softService(ctx, 'configForms');
          if (!cfg || typeof cfg.get !== 'function') return null;
          return cfg.get(NS) || null;
        } catch { return null; }
      };

      // 照抄 dsh-whale-persona：inject 的回调返回 register 的 dispose，且只注册这一次。
      const scopeAtMount = getScope();
      // 2026-12-04 审查 F4：section 注册以前裸奔，slot 冲突会中断 applyInner，把下面的健康徽章一起吞掉。
      // 两处注册各自独立 try，谁失败都只降级自己（文件头「所有注册都包在 try 里」的约定）。
      try {
        ctx.slots.inject(SECTION_SLOT, () => ctx.slots.register(
          {
            name: SECTION_SLOT,
            id: 'dsh-mmy-knight',
            order: 37,
            label: () => '小伊的守护骑士',
          },
          (props) => h(Section, { ...props, scope: (props && props.scope) || scopeAtMount, getScope }),
        ));
      } catch (e) {
        console.warn('[dsh-mmy-knight] 设置页 section 注册失败：', e && e.message);
      }

      // 输入框右侧（发送键左边那排）的会话健康徽章：点开是未归档会话面板。
      // 2026-11-16 从 dsh-mmy-tools 迁入——健康巡检是复读退化的事后观测，跟拦截同源，判据不该分两处。
      try {
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register(
          { name: 'conversation.input.right', id: 'mmy-knight-health', order: 8 },
          (props) => h(HealthBadge, { ...props, ctx }),
        ));
      } catch (e) {
        console.warn('[dsh-mmy-knight] 会话健康徽章注册失败：', e && e.message);
      }
    }

    // 依赖注入：slots 必需；configForms 不写进 inject，缺了就由 Section 自己轮询补上。
    module.exports.inject = ['slots'];

    // 客户端入口绝不能把整页拖垮：任何意外都只降级成「设置页没接上」。
    module.exports.apply = function apply(ctx) {
      try { applyInner(ctx); } catch (e) {
        try { console.warn('[dsh-mmy-knight] 客户端注册失败：', e && e.message); } catch { /* ignore */ }
      }
    };

    return module.exports;
  },
});
