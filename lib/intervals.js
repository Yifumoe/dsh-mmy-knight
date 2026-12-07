/**
 * 定时器间隔的上下限与运行时收敛（2026-11-30 0.3.8，审查 H1/H2）。
 *
 * 背景：sessionHealthMinutes 与 scheduleRetryIntervalSec 都是设置页可填的非负整数
 * （Schema.natural()），值域原本没有上限，而这两个值最终都直接变成 setInterval 的
 * 毫秒数：
 *   - 超过 2147483647（约 24.8 天）时 Node 打印 TimeoutOverflowWarning，并把间隔
 *     **强制改成 1 毫秒**——不是变慢，是变成空转；实测 minutes=35792 时
 *     setInterval 收到的 effective delay 就是 1。
 *   - 存量配置（旧版本写进 cordis.patch.yml 的值、手改配置文件）根本不经过设置页与
 *     schema 校验，所以运行时必须自己再收敛一次，不能只靠设置层。
 *
 * 这里放两份东西：
 *   ① MAX_HEALTH_MINUTES / MAX_SCHEDULE_SECONDS —— 给 config.js 的 schema 用，
 *      按各自单位换算到毫秒后都不得超过 MAX_INTERVAL_MS；
 *   ② clampIntervalMs —— 给两处装配点（health.js 的 healthIntervalMs、
 *      schedule-retry.js 的 registerScheduleRetry）运行时兜底用。
 */

/** setInterval 能接受的最大延迟（毫秒），也是 Node 定时器字段的位宽上限。 */
export const MAX_INTERVAL_MS = 2_147_483_647;

/** 会话健康巡检的下限：60 秒（沿用 0.3.5.9 修「分钟当秒」时定下的口径）。 */
export const MIN_HEALTH_INTERVAL_MS = 60_000;

/** 调度重试心跳的下限：5 秒（沿用原实现）。 */
export const MIN_SCHEDULE_INTERVAL_MS = 5_000;

/** 设置页 / schema 的分钟上限：35791 分钟（= 2147460000 毫秒，仍低于位宽上限）。 */
export const MAX_HEALTH_MINUTES = Math.floor(MAX_INTERVAL_MS / 60_000);

/** 设置页 / schema 的秒上限：2147483 秒（= 2147483000 毫秒）。 */
export const MAX_SCHEDULE_SECONDS = Math.floor(MAX_INTERVAL_MS / 1_000);

/**
 * 把「想用的毫秒数」收敛到 [minMs, MAX_INTERVAL_MS]。
 *
 * - 有限数（含 0 与负数）按区间夹取：0 / 负数 → minMs（保持原实现的
 *   「至少满足最小间隔」语义，不因为配置填错就停止巡检）；
 * - 正无穷 → MAX_INTERVAL_MS，负无穷 / NaN → fallbackMs（配置彻底坏掉时退回默认周期）；
 * - 任何情况都不会返回超过 MAX_INTERVAL_MS 的值，也不会返回 NaN。
 *
 * T4-06，2026-12-06：fallbackMs 只是 NaN / 负无穷的兜底，**不是上限**。调用方已保证
 * 入参有限时它永远不会命中，不要拿它来表达「这里想要 5 / 10 分钟上限」——上限统一由
 * MAX_INTERVAL_MS 兜。health.js 的三处调用点已删掉这些死参。
 */
export function clampIntervalMs(ms, minMs, fallbackMs = minMs) {
  const n = Number(ms);
  let base;
  if (Number.isFinite(n)) base = n;
  else if (n > 0) base = MAX_INTERVAL_MS;
  else base = fallbackMs;
  if (!Number.isFinite(base)) base = fallbackMs;
  return Math.min(MAX_INTERVAL_MS, Math.max(minMs, base));
}
