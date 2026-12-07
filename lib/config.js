/**
 * dsh-mmy-knight 的配置：复读拦截 + 调度器投递重试。
 * 字段名沿用 `repeatGuard*`（从 dsh-mmy-tools 迁过来时不用改配置）。
 */
import Schema from '@deepseek-ai/schemastery';

import { MAX_HEALTH_MINUTES, MAX_SCHEDULE_SECONDS } from './intervals.js';

/**
 * 「0/1 或 true/false」纯开关字段的 schema。
 *
 * 2026-12-04 审计 M10：这类字段以前统一用 Schema.natural()，手改 cordis.patch.yml 写
 * `thinkingLangGuard: false`（YAML 布尔是最自然的写法）会在插件装配前抛
 * `$.thinkingLangGuard expected number but got false`，结果整个插件不装载，而不是退回默认值。
 * 现在同时接受布尔与自然数：true → 1、false → 0，数字 0/1/2.. 原样保留（既有数字配置完全兼容）。
 * 只用于描述为「1 开 / 0 关」的纯开关；阈值字段（0 = 关/不限、1..N 是阈值）仍用 Schema.natural()，
 * 因为把 true 归一化成 1 会改变语义（例如 progressNudgeSteps:true 不等于「每步都催」）。
 */
function switchLike() {
  return Schema.transform(Schema.union([Schema.boolean(), Schema.natural()]), (value) =>
    typeof value === 'boolean' ? (value ? 1 : 0) : value,
  );
}

export const name = 'dsh-mmy-knight';

export const Config = Schema.object({
  // —— 复读拦截 ——
  repeatGuardEnabled: switchLike().default(0).description('总开关（1 开 / 0 关）').volatile(),
  repeatGuardEchoMin: Schema.natural().default(2).description('碎嘴短句连续几次算复读').volatile(),
  repeatGuardParaMin: Schema.natural().default(3).description('整段重复：连续几行全等').volatile(),
  repeatGuardSentMin: Schema.natural().default(5).description('句子复读：同一句出现几次').volatile(),
  repeatGuardLoopMin: Schema.natural().default(4).description('原地打转：短行重复多少次算复读').volatile(),
  repeatGuardBody: switchLike().default(1).description('也查正文（1 开 / 0 关；正文重复是真实事故，默认开）').volatile(),
  repeatGuardShortRepeat: Schema.natural().default(8).description('口头禅：同一极短句出现几次算打转').volatile(),
  repeatGuardTinyRepeat: Schema.natural().default(5).description('两字行口癖：≤2 字的行（「跑。」）在 40 行窗口里出现几次算打转（还要占窗口 10% 以上；正文不翻倍）').volatile(),
  repeatGuardMaxRun: Schema.natural().default(10).description('最长连续相同句数：连续几句一样算复读（0 = 关；正常思考最多 6 连，异常最少 45 连，10 落在空隙里）').volatile(),
  repeatGuardNudgeRun: Schema.natural().default(3).description('系统提醒复读：连续几行含提醒标记算复读').volatile(),
  repeatGuardFuse: Schema.natural().default(2).description('熔断窗口内最多拦几次').volatile(),
  repeatGuardFuseWindow: Schema.natural().default(15).description('熔断统计窗口（分钟）').volatile(),
  repeatGuardCooldownMin: Schema.natural().default(10).description('熔断后静默冷却（分钟）').volatile(),
  repeatGuardMaxRecoveries: Schema.natural().default(1).description('熔断后自动恢复几次').volatile(),
  repeatGuardHandoff: switchLike().default(1).description('恢复后仍熔断就强制交接（1 开 / 0 关；默认开，开了会新建会话）').volatile(),
  repeatGuardCooldownMax: Schema.natural().default(8).description('冷却期放行预算：冷却期内同一会话命中超过这么多次就截断终止本轮（0 = 不限）').volatile(),
  repeatGuardFold: switchLike().default(0).description('退化步折叠（1 开 / 0 关）').volatile(),
  repeatGuardFoldDryRun: switchLike().default(1).description('折叠先只观察（1 = 只记日志）').volatile(),
  repeatGuardFoldMinChars: Schema.natural().default(300).description('折叠：思考段最短多少字才处理').volatile(),
  repeatGuardToolLoop: Schema.natural().default(3).description('工具调用重复：同参数重复几次算打转').volatile(),
  repeatGuardToolWindow: Schema.natural().default(20).description('工具调用重复：看最近多少步').volatile(),
  repeatGuardDedup: switchLike().default(1).description('同指纹去重：同一次复读截断后续跑再命中只放行不重切（1 开 / 0 关）').volatile(),
  repeatGuardDedupWindow: Schema.natural().default(10).description('去重窗口（分钟）：同指纹在这段时间内才算同一次').volatile(),
  repeatGuardDedupMaxPasses: Schema.natural().default(2).description('同指纹每窗口最多放行几次（0 = 关）').volatile(),
  repeatGuardDedupText: switchLike().default(0).description('正文也参与去重（1 开 / 0 关；正文放行风险高，默认关）').volatile(),

  // —— 会话健康（2026-11-16 从 dsh-mmy-tools 迁入）——
  sessionHealthEnabled: switchLike().default(1).description('会话健康巡检总开关（1 开 / 0 关）').volatile(),
  sessionHealthMinutes: Schema.natural().max(MAX_HEALTH_MINUTES).default(5).description('巡检间隔（分钟，上限 35791；增量扫描，只解新增 zstd 帧）。改动需重载插件才生效：定时器与快照过期阈值均按装配时的周期计算，阈值 = 周期 + 60 秒余量').volatile(),
  sessionHealthDays: Schema.natural().default(3).description('看最近几天的会话（更老的跳过）').volatile(),
  // R3-13，2026-12-06：上一轮的 F10 只改了 health.js 读取侧（那里已有「读不到用 60」兜底），
  // config schema / 设置页 FIELDS / README 三处都没有这个字段——补上，否则设置页无法配置，
  // YAML 写了也会被 schema 丢掉，README 的「limit 走配置」就是虚报。
  sessionHealthLimit: Schema.natural().min(1).default(60).description('每轮最多纳入的会话数（至少 1；超限在 tick 日志告警）').volatile(),
  sessionHealthFallbackScan: switchLike().default(0).description('同步兜底：快照过期太久时请求内补扫一次（1 开 / 0 关；阈值 sessionHealthFallbackMinutes 默认 10 分钟）').volatile(),
  // T4-05，2026-12-06：补 max(1440) 与设置页 FIELDS.max 对齐。以前 YAML 能写超大值，
  // 换算成毫秒后可被 clamp 收敛到约 24.8 天，同步兜底扫事实上永不触发。
  sessionHealthFallbackMinutes: Schema.natural().max(1440).default(10).description('兜底阈值（分钟，上限 1440）：快照距今超过它且当前没在扫，才在请求里同步补扫').volatile(),

  // —— 过程纪律 ——
  progressNudgeSteps: Schema.natural().default(0).description('连续几步「只调工具没说话」就催一次进展（有播报工具才点名语音，否则一句话文字，正文可省；0 = 关；建议 3~5，1 = 每步都催太吵；2026-11-09 从 mmy-life 迁来，默认关）').volatile(),

  // —— 思考语言 ——
  thinkingLangGuard: switchLike().default(1).description('思考语言守卫（1 开 / 0 关；每轮注入中文约束 + 检测英文思考）').volatile(),
  thinkingLangStyle: switchLike().default(1).description('每轮注入交流习惯（语音播报 / 表情包 / 重启方式；1 开 / 0 关）').volatile(),
  thinkingLangStrict: switchLike().default(1).description('检测到英文思考就强制中文重来（1 开 / 0 关；会多花一次生成的 token）').volatile(),
  actionAnchor: switchLike().default(1).description('每轮注入行动锚：一步只做一件事、调用工具前不加引导句（1 开 / 0 关；生成侧干预）').volatile(),
  outputCompleteness: switchLike().default(1).description('每轮注入完整度要求（1 开 / 0 关；要结论/依据/过程齐全，不许为了利落砍验证步骤）').volatile(),
  timeZoneHint: switchLike().default(1).description('每轮注入时区基准（UTC+8 / Asia/Shanghai，带当前时间；1 开 / 0 关）').volatile(),

  // —— 调度器投递重试 ——
  scheduleRetryEnabled: switchLike().default(1).description('投递失败自动重试（1 开 / 0 关）').volatile(),
  // T4-02，2026-12-06：设置页下限从 5 改成 0，与 README「0 也按 5 秒跑」一致；
  // schema 只允许 ≥0（负数在装配期报错），存量 YAML / 绕过 schema 的负数由 scheduleRetryIntervalMs 夹到 5 秒。
  scheduleRetryIntervalSec: Schema.natural().min(0).max(MAX_SCHEDULE_SECONDS).default(60).description('重试心跳间隔（秒，上限 2147483；0 或小于 5 秒按 5 秒跑）').volatile(),

  // —— 公共 ——
  cacheDir: Schema.string().default('').description('日志与状态目录，留空 = DSH_HOME/cache').volatile(),
});
