/**
 * 调度器投递失败自动重试。
 *
 * 背景：dsh-schedule 的 drive() 在「全部到点任务都失败」时不再设下一次 timer
 * （next=undefined），任务会永久休眠。每 N 秒调一次 requestDrive() 让它重新扫描，
 * 失败任务下一轮会重试。
 *
 * 取服务的方式：schedule 注册在根域，插件隔离域里 ctx.get('schedule') 拿不到，
 * 必须走 ctx.root.get('schedule')。
 */
import { clampIntervalMs, MIN_SCHEDULE_INTERVAL_MS } from './intervals.js';

/**
 * 无 ctx.effect 时的 exit 兜底（T4-07，2026-12-06）。
 *
 * 旧实现每次 apply 都 `process.once('exit', ...)`，同进程重复 apply 时 listener 累积
 * （实测 0→3）。改成模块级唯一 handler + timer 集合：只注册一次，退出时统一清理。
 */
const exitFallbackTimers = new Set();
let exitFallbackHandler = null;

function trackExitFallback(timer) {
  exitFallbackTimers.add(timer);
  if (exitFallbackHandler) return;
  exitFallbackHandler = () => {
    for (const t of exitFallbackTimers) clearInterval(t);
    exitFallbackTimers.clear();
    exitFallbackHandler = null;
  };
  process.once('exit', exitFallbackHandler);
}

/** 测试用：清掉 exit 兜底注册与 timer，避免跨用例污染 listener 计数（T4-07）。 */
export function resetExitFallbackForTest() {
  for (const t of exitFallbackTimers) clearInterval(t);
  exitFallbackTimers.clear();
  if (exitFallbackHandler) {
    process.removeListener('exit', exitFallbackHandler);
    exitFallbackHandler = null;
  }
}

/**
 * 重试心跳间隔（毫秒），已收敛到 [5 秒, 2^31-1]。抽成导出函数是为了让测试能直接
 * 断言「传给 setInterval 的毫秒数」，不必等真定时器跑。
 *
 * 为什么返回毫秒而不是秒：秒 → 毫秒要乘 1000，而夹到上限后 2147483647 / 1000
 * 再 × 1000 会算出 2147483647.0000002，正好越过位宽触发 1ms 截断。整数毫秒没有这个坑。
 */
export function scheduleRetryIntervalMs(cfg) {
  const raw = cfg?.scheduleRetryIntervalSec;
  // 2026-12-06 T4/M-07：0/负数不再被 || 60 吞成默认 60 秒——交给 clamp 收敛到下限 5 秒，
  // 与 README「运行时最短 5 秒」、config 描述「小于 5 秒按 5 秒跑」一致。
  // 只有缺省（undefined/null）与彻底坏掉（NaN）才退回 60 秒。
  const sec = Number(raw ?? 60);
  return clampIntervalMs(sec * 1_000, MIN_SCHEDULE_INTERVAL_MS, 60_000);
}

export function registerScheduleRetry(ctx, cfg = {}, log = () => {}) {
  if (Number(cfg.scheduleRetryEnabled ?? 1) === 0) return null;
  // 2026-11-30 0.3.8（审查 H2）：原先只有 Math.max(5, ...)，没有上限。
  // 秒数超过 2147483 时 sec * 1000 越过 2^31-1，Node 会打印 TimeoutOverflowWarning
  // 并把间隔**强制截成 1 毫秒**——重试心跳从「每分钟一次」变成空转烧 CPU。
  // 下限 5 秒、上限位宽内，存量配置不经 schema 校验也能在这里被夹住。
  const intervalMs = scheduleRetryIntervalMs(cfg);
  let probed = false;
  let lastErrorAt = 0;
  const tick = () => {
    try {
      const schedule = typeof ctx.root?.get === 'function' ? ctx.root.get('schedule') : undefined;
      if (!probed) {
        probed = true;
        log(`schedule=${typeof schedule} runtime=${typeof schedule?.runtime} requestDrive=${typeof schedule?.runtime?.requestDrive}`);
      }
      // 服务不存在时不再空转调用（以前可选链静默吞掉，日志也看不出）。
      if (typeof schedule?.runtime?.requestDrive !== 'function') return;
      schedule.runtime.requestDrive();
    } catch (e) {
      // 以前只在首次失败时记日志，后续失败全丢（P1）。改成限流记录：同一类错误 5 分钟一条。
      const now = Date.now();
      if (now - lastErrorAt > 5 * 60 * 1000) {
        lastErrorAt = now;
        log(`requestDrive 失败：${e?.message ?? e}`);
      }
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  // ctx.effect 不存在时也要有兜底清理，否则 timer 泄漏（P2）。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => clearInterval(timer), 'dsh-mmy-knight: schedule retry timer');
  } else {
    // T4-07，2026-12-06：走模块级幂等注册，不再每次 apply 加一个 exit listener。
    trackExitFallback(timer);
  }
  return timer;
}
