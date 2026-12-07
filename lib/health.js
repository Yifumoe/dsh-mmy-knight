/** 会话健康巡检（2026-11-16 从 dsh-mmy-tools 迁入 dsh-mmy-knight）。
 * 主人定：健康巡检是「复读退化的事后观测」，跟拦截同源，判据不该分两处。
 *
 * 会话健康巡检（2026-11-12 主人定：隔几分钟自动查，状态挂到输入框底部）。
 *
 * 做什么：宿主这边零 token 地读会话事件流，按轮统计 reasoning 里「短行（≤2 字）占比」，
 * 叠加复读拦截日志的命中次数，产出每个会话的健康档位，写 .cache/session-health.json，
 * 并通过 /api/mmy-knight/session-health 给前端两个槽位供数。
 *
 * 为什么不每轮全量解：会话文件是 zstd 多帧，活跃会话几分钟就长一点。
 * 这里记住「已解到哪个字节偏移」，下一轮只解新帧（帧未写完就留到下次），
 * 所以 5 分钟一轮的 CPU 基本只花在真正新增的几十 KB 上。
 *
 * 阈值口径与 tools/session-health.mjs 一致（那边是 CLI 版，别各调各的）：
 *   MIN_LINES=50、连续两轮 >0.15、单轮 >0.25@100 行。
 * 先「只记录不告警」：档位只是标签，不拦截、不停轮、不发通知。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
// 2026-11-27 0.2.9：分类口径只留一份，面板与统计工具共用（Codex 复审指出两边各写一套导致数字对不上）。
import { tallyRepeatRows, readGuardRows } from './repeat.js';
import { createWorkerScanner } from './health-worker-pool.js';
import { clampIntervalMs, MAX_INTERVAL_MS, MIN_HEALTH_INTERVAL_MS } from './intervals.js';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
/**
 * 单会话单轮最多读多少字节（R3-12 / t2-F3，2026-12-06）。
 * 旧注释声称「上限由 MAX_SESSION_BYTES 夹住」，但这个常量根本不存在：一个 10GB 的
 * 坏文件会直接 Buffer.allocUnsafe(10GB) 抛 RangeError，整轮巡检跟着挂。
 * 现在的语义：超过上限就只读这一段，decodeFrames 把末尾当作未完成尾帧，下一轮从
 * offset 继续读 —— 与大文件增量续解同一条路径，不需要流式解压。
 * 64MB 远大于实测单会话量级（10^7 B），正常文件永远走不到分支。
 */
export const MAX_SESSION_BYTES = 64 * 1024 * 1024;
/** 工作区根：lib/health.js → dsh-mmy-knight → 上一层（profile 里是 symlink，路径即源码位置）。 */
export function defaultWsDir() {
  return path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
}

export const MIN_LINES = 50;
export const RATIO_WARN = 0.15;
export const RATIO_HARD = 0.25;
/**
 * 仪式词（2026-12-04 退化审查 v2）：这些短词被单轮重复几十上百次，是「每步前先念一遍」
 * 的仪式句堆积（流程冗余），不是口癖型退化。判据本身不变（≥50 次 / 2–6 字纯中文），
 * 只在归因处分叉：仪式词命中降为 watch，不参与 warn。
 */
export const RITUAL_WORDS = Object.freeze(['执行', '出声', '一步', 'plan', '压缩', '摘要']);
/** 命中的词算不算仪式词（大小写不敏感；词内包含也算，「下一步/执行中」不放过）。 */
export function isRitualWord(word) {
  const w = String(word ?? '').trim().toLowerCase();
  if (!w) return false;
  return RITUAL_WORDS.some((k) => k.toLowerCase() === w || w.includes(k.toLowerCase()));
}
/**
 * 尾停判定的默认观察窗（毫秒）。
 * 2026-11-28 0.3.5.2（Codex 口径）：启动会立刻扫一次、10 秒后再补一次，
 * 「同尾偏移连续两轮没增长」证明不了停滞；改成「同一文件身份 + 同一尾偏移」
 * 持续超过一个实际巡检周期才算 tail_stalled，在此之前仍是 incompleteTail。
 * 默认 300 秒与 healthIntervalMs 的默认巡检周期同值；调用方应按实际周期传入。
 */
export const DEFAULT_TAIL_STALL_MS = 300_000;
// 2026-11-28 0.3.5.3（Codex 第二条）：增量缓存的有界保留参数。
// 不在本轮 list 里的会话保留这么多轮，之后整项丢弃；另有绝对条目上限与估算容量上限兜底。
export const CACHE_KEEP_ROUNDS = 20;
export const CACHE_MAX_ENTRIES = 1000;
// 容量单位 = JSONL 尾部字符数 + 思考/正文轮数 + 各轮逐句计数 Map 的大小。
//
// 2026-11-28 0.3.5.5：这个值原来拍的是 200_000，实测证明拍错了，改成 1_000_000。
// 实测（.cache/probe-cache-cost3.mjs 逐会话单独量，不受总量闸影响）：本机最近 60 个会话
// units p50=2851 / p90=7831 / p99=35933 / max=35933 / 合计 266000；最近 200 个会话合计 531494。
// 200_000 只够后者的 38%，于是每轮都有一批会话被挤出去、下轮又全量重解 —— 缓存抖动。
// 连跑五轮同一份数据实测（.cache/probe-cache-roll.mjs）：
//   上限 200_000：每轮解帧 83788/48038/8398/16210/37643，条目在 39~57 之间抖，耗时 1.2~3.8 秒；
//   上限 500_000：第二轮起 102/43/42/40 毫秒，解帧归零（200 会话那档仍不够：合计 531742 超）；
//   上限 1_000_000：60 会话档 83788→4→0→0→0，耗时 11/0.07/0.04/0.04/0.04 秒；
//                    200 会话档 134450→1→0，耗时 15.9/0.08/0.05 秒，合计 531742 只占 53%。
// 留一倍余量：本机会话数再翻一倍也放得下，不至于退回「每轮重解」。
// 放宽不等于无界：CACHE_MAX_ENTRIES 仍在，单项超限闸（0.3.5.4）仍在，前缀整体 crc32 校验仍在。
export const CACHE_MAX_UNITS = 1_000_000;
// 增量 JSONL 单行上限（UTF-16 单位）。超限时丢弃整行，并在下一个换行处恢复。
export const MAX_JSONL_LINE_CHARS = 256 * 1024;
const PREFIX_READ_CHUNK_BYTES = 64 * 1024;
const STATE_NAME = 'knight-health.json';
/**
 * 续解前缀指纹（2026-11-28 0.3.5）。
 * 0.3.4.2 只校验「头 1 KiB + 衔接处前 64 字节」两段抽样指纹，Codex 构造出一个仍会漏的边界：
 * 80 个等长帧里覆写**中间**某一帧、再追加一帧 —— 两段指纹都不变，于是从旧 offset 续解，
 * 中间那帧的改动被永久漏掉。已在本机复现（.cache/probe-midframe.mjs）。
 * 抽样指纹本质上证明不了「中间没被改」，所以改成校验**整个已解前缀**。
 * 成本可接受：本机最大会话 29.5 MiB 全量 crc32 实测 13.4 ms，而该文件整轮解压本身要 1.6 秒。
 * 前提：crc32 只是完整性校验，不是密码学签名；要防恶意构造得换 sha256。
 */

/** DSH 根目录：显式传参 > 环境变量 > 用户目录（sessionRoot / 归档名单同一口径）。 */
function resolveHome(home) {
  return home || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/**
 * 已归档会话名单（$DSH_HOME/storages/workspace.json 的 global.archivedSessionIds）。
 * 2026-12-04 修 H2：归档会话不再占巡检名额、不再进告警。
 * 读不到 / 坏 JSON 一律返回空 Set = 不过滤（保持旧行为），不能因为面板元数据坏掉拖垮巡检。
 * 口径与 tools/session-health.mjs 的 readArchivedIds 一致；名单与目录名都归一化去 session- 前缀，带不带前缀都认。
 */
// R3-11 / t2-F2，2026-12-06：最近一次「成功读到」的归档名单，按 home 缓存。
// 坏 JSON / 读不到时回退到这份名单 —— 以前直接返回空 Set，归档会话会重新占用 limit 名额
// （而且 JSON 坏掉的时刻往往正是宿主正在写它，一次瞬时失败不该让 500+ 归档会话全回来）。
const archivedIdsCache = new Map();

function readArchivedSessionIds(home) {
  const base = resolveHome(home);
  const p = path.join(base, 'storages', 'workspace.json');
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const list = j?.global?.archivedSessionIds;
    const set = new Set((Array.isArray(list) ? list : []).map((s) => String(s).replace(/^session-/, '')));
    archivedIdsCache.set(base, set);
    return set;
  } catch {
    // R3-11 / t2-F2，2026-12-06：坏 JSON / 读不到不再「一律不过滤」：
    //   · 有上一份成功名单 → 沿用它（归档会话继续不占名额，本次失败只留痕）；
    //   · 从没成功读过 → 只能按旧行为不过滤，但必须留痕（否则归档会话悄悄占名额）。
    const cached = archivedIdsCache.get(base);
    const empty = cached ? new Set(cached) : new Set();
    empty.__archivedReadFailed = true;
    if (cached) empty.__archivedCacheUsed = true;
    return empty;
  }
}

/** 会话目录：$DSH_HOME/sessions/<workspace>/<sessionId>/session.v4.jsonl.zstd */
function sessionRoot(home) {
  return path.join(resolveHome(home), 'sessions');
}

/**
 * 当前认的会话文件版本号（唯一来源）。
 * 文件名从这里拼，候选正则用 \d+ 通配 —— 版本号只写在这一个常量里，
 * 将来宿主换 v5，改这一处 + 让 ENOENT 诊断把 cand.version 报出来就够了。
 */
export const SESSION_FILE_VERSION = 4;
/** 候选白名单：只认 session.v<数字>.jsonl.zstd 这一种形状。 */
const SESSION_FILE_RE = /^session\.v(\d+)\.jsonl\.zstd$/;

/** 当前版本的会话文件名；将来加版本只改 SESSION_FILE_VERSION。 */
function sessionFileName(version = SESSION_FILE_VERSION) {
  return 'session.v' + version + '.jsonl.zstd';
}

/**
 * 会话目录里的「别的版本」文件（2026-11-29 0.3.5.6，Codex 第四条）。
 *
 * 白名单**只**认 session.v<数字>.jsonl.zstd：
 *   - session.v4.jsonl.zstd.tmp / *.bak / 导出副本 / 任何别的 *.jsonl* —— 都不算候选。
 *     放宽成 *.jsonl* 会把「写入用的临时文件」误报成「宿主换格式了」，噪声盖过信号。
 *   - 当前版本自己排除掉：调用方只在「当前版本文件 ENOENT」时才来问，理论上同名文件
 *     必然不存在，但显式排除一次更保险，也不怕这段将来被挪去别处用。
 *
 * 目录读不了（被删 / 没权限）时返回 null：没有证据说明「换了格式」，不许编诊断 ——
 * 那种情况由调用方在 stat 的 EACCES 分支里报 readError。
 *
 * @param {string} dir 会话目录
 * @param {object} [opts]
 * @param {number} [opts.version] 当前版本号，默认 SESSION_FILE_VERSION
 * @returns {{name:string,file:string,version:number}|null} 按版本号升序取第一个，结果稳定
 */
export function findFormatCandidate(dir, { version = SESSION_FILE_VERSION } = {}) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const hits = [];
  for (const name of names) {
    const m = SESSION_FILE_RE.exec(name);
    if (!m) continue;
    const v = Number(m[1]);
    if (!Number.isFinite(v) || v === version) continue;
    hits.push({ name, file: path.join(dir, name), version: v });
  }
  if (!hits.length) return null;
  hits.sort((a, b) => a.version - b.version || a.name.localeCompare(b.name));
  return hits[0];
}

/**
 * 找最近活跃的会话文件；超过 maxAgeDays 或排不进 limit 的不看（全库 200+ 会话，别每轮都啃）。
 *
 * 2026-11-29 0.3.5.6（Codex 第四条）：以前 statSync 一个 catch 全吞，ENOENT / EACCES / EBUSY
 * 一律当「跳过」，两种完全不同的病长得一模一样：
 *   ① 宿主把会话文件名换了（v4 → v5）：面板上什么都不显示，也没人知道格式变了；
 *   ② 有文件但 stat 读不了（权限 / 文件被独占）：跟「这个会话还没写盘」一样安静消失。
 * 现在按错误码分开：
 *   - ENOENT / ENOTDIR → 去查同目录有没有别的版本（findFormatCandidate），有就报 unsupportedFormat，
 *     没有就当空目录正常跳过（新建会话的常态，不刷诊断）；
 *   - 其余（EACCES / EPERM / EBUSY / EIO…）→ 记 readError 诊断，**不丢**。
 * 文件级问题不是帧级问题，所以单独归口（scanSessions 里叫 fileIssues），绝不混进帧级 diagnostics。
 *
 * @param {string} home
 * @param {object} [opts]
 * @param {number} [opts.maxAgeDays] 只看最近几天活跃的（默认 3 天）
 * @param {number} [opts.limit] 最多返回几条（默认 60）
 * @param {Array} [opts.diagnostics] 可选的收集数组：文件级问题追加到这里
 * @param {Function} [opts.statSync] stat 实现，默认真 fs.statSync。只给测试注入错误码用
 *   （Windows 上把文件 ACL 改成「不可读」不可靠，只能注入一个抛 EACCES 的包装）。
 * @returns {Array} 原返回数组；另挂非枚举属性：
 *   .rootState 会话根目录状态（ok / empty / sessionRootUnreadable）
 *   .fileIssues 文件级问题（每条 {id, ws, file, kind, reasonCode, code, message}，格式那条多 name/version/expected）
 *   .scannedDirs 扫到几个「当前版本文件存在」的会话目录（分母，用来区分「真没有会话」与「全都不认」）
 *   为什么非枚举：数组既有语义（forEach / map / 逐字段 deepEqual）一个字都不能变。
 */
export function listSessionFiles(home, { maxAgeDays = 3, limit = 60, diagnostics, statSync = fs.statSync, readdirSync = fs.readdirSync, log = () => {} } = {}) {
  const root = sessionRoot(home);
  // 2026-12-04 修 H2：已归档会话不参与巡检（不占 limit 名额、不进 scannedDirs / 告警）。
  // workspace.json 读不到时 archived 为空 Set，行为与旧版一致（不过滤）。
  const archived = readArchivedSessionIds(home);
  if (archived.__archivedReadFailed) {
    // R3-11 / t2-F2，2026-12-06：沿用缓存时必须说清楚，否则「为什么归档会话没回来」无从查起。
    try {
      log(
        archived.__archivedCacheUsed
          ? '归档名单读取失败（沿用上一份成功名单）：workspace.json 坏或读不到'
          : '归档名单读取失败（按未归档处理，归档会话会占用本轮名额）：workspace.json 坏或读不到',
      );
    } catch {
      /* 日志本身不许影响巡检 */
    }
  }
  // 文件级问题（读不了 / 格式不认识）。帧级诊断在 scanSessions 的 diagnostics 里，两码事。
  const issues = Array.isArray(diagnostics) ? diagnostics : [];
  /** 扫到几个当前版本文件存在的会话目录（不含格式不认、不含读不了）。 */
  let dirs = 0;
  /** 收口：把文件级问题与分母挂到返回数组上（非枚举，不改数组既有语义）。 */
  const finish = (list, rootState = 'ok', limitedSessions = 0) => {
    Object.defineProperty(list, 'rootState', { value: rootState });
    Object.defineProperty(list, 'fileIssues', { value: issues, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(list, 'scannedDirs', { value: dirs, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(list, 'limitedSessions', { value: limitedSessions });
    // R3-11 / t2-F2，2026-12-06：把「名单不可用」这个事实带出去（非枚举，不影响数组语义），
    // 调用方与测试据此区分「确实没有归档会话」与「名单读不到」。
    Object.defineProperty(list, 'archivedReadFailed', { value: !!archived.__archivedReadFailed, enumerable: false, configurable: true });
    Object.defineProperty(list, 'archivedCacheUsed', { value: !!archived.__archivedCacheUsed, enumerable: false, configurable: true });
    return list;
  };
  let workspaces;
  try {
    workspaces = readdirSync(root);
  } catch (e) {
    if (e?.code === 'ENOENT') return finish([], 'empty');
    issues.push({
      id: '', ws: '', file: root, kind: 'readError', reasonCode: 'sessionRootUnreadable',
      code: String(e?.code || ''), message: String(e?.message || e),
    });
    return finish([], 'sessionRootUnreadable');
  }
  if (workspaces.length === 0) return finish([], 'empty');
  // R3-13 / t2-F8，2026-12-06：maxAgeDays = 0 是「不限天龄」，不是「只要 mtime 晚于此刻」。
  // 旧式 Date.now() - 0 会把 cutoff 推到当下，所有历史会话当场消失；负数同理（配置层已夹到 0）。
  const cutoff = maxAgeDays > 0 ? Date.now() - maxAgeDays * 86400000 : -Infinity;
  const out = [];
  for (const ws of workspaces) {
    const wsDir = path.join(root, ws);
    try {
      if (!statSync(wsDir).isDirectory()) continue;
    } catch (e) {
      // 工作区目录 stat 不了：里面所有会话都看不见，必须报（静默少一整片会话是最坏的形态）。
      issues.push({
        id: '',
        ws,
        file: wsDir,
        kind: 'readError',
        reasonCode: 'workspaceUnreadable',
        code: String((e && e.code) || ''),
        message: String((e && e.message) || e),
      });
      continue;
    }
    // 工作区目录列不出来同理：整片消失，不能当「这个工作区没会话」。
    let entries;
    try {
      entries = readdirSync(wsDir);
    } catch (e) {
      issues.push({
        id: '',
        ws,
        file: wsDir,
        kind: 'readError',
        reasonCode: 'workspaceUnreadable',
        code: String((e && e.code) || ''),
        message: String((e && e.message) || e),
      });
      continue;
    }
    for (const sid of entries) {
      // H2：归档会话直接跳过——不 stat、不计数、不告警；带不带 session- 前缀都认。
      if (archived.has(String(sid).replace(/^session-/, ''))) continue;
      const dir = path.join(wsDir, sid);
      const file = path.join(dir, sessionFileName());
      let st;
      try {
        st = statSync(file);
      } catch (e) {
        const code = String((e && e.code) || '');
        // 只有「当前版本这个文件不存在」才谈得上「是不是换了格式」。
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          const cand = findFormatCandidate(dir);
          if (cand) {
            // 有别的版本 = 宿主换格式了：这个会话不进 sessions，也不当空目录跳过。
            issues.push({
              id: sid,
              ws,
              file: cand.file,
              name: cand.name,
              version: cand.version,
              expected: sessionFileName(),
              kind: 'unsupportedFormat',
              reasonCode: 'unsupportedFormat',
              code,
              message: '发现 ' + cand.name + '，当前只认 ' + sessionFileName(),
            });
          }
          // 没有候选 = 这个会话目录本来就没写盘（新建会话的常态），安静跳过。
          continue;
        }
        // EACCES / EPERM / EBUSY / EIO…：不是「没有」，是「读不了」，绝不静默吞。
        issues.push({
          id: sid,
          ws,
          file,
          kind: 'readError',
          reasonCode: 'readError',
          code,
          message: String((e && e.message) || e),
        });
        continue;
      }
      dirs += 1;
      if (st.mtimeMs < cutoff) continue;
      // ino 一起带出去：增量复用要判「还是不是同一个文件」，只看大小推不出来（审计 A2/A3）。
      // ctimeMs 一起带（2026-11-28 0.3.5.2 审计 F8）：同 inode + 同 size + mtime 被精确恢复的覆写，
      // 只看 size/mtime 会判成「没变」而漏扫；实测同 inode 覆写后 ctimeMs 仍前进（.cache/probe-ctime2.mjs）。
      out.push({ id: sid, file, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino, ws });
    }
  }
  const picked = out.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
  return finish(picked, 'ok', out.length - picked.length);
}

/**
 * 「这个文件相对上一轮有没有变」的唯一判据（2026-11-28 0.3.5.2 审计 F8/F10）。
 *
 * 四个字段并列看：inode（换了文件）、size（长度变了）、mtimeMs（改过）、ctimeMs（元数据改动）。
 * ctimeMs 补的是「同 inode + 同 size + mtime 被精确恢复」的覆写缺口——实测这种覆写后 ctimeMs
 * 仍会前进（.cache/probe-ctime.md：+60.5ms），而 mtime 用户态可以伪造回去。
 * 旧状态没有 ctimeMs（升级后首轮 / 老快照）时不参与比较：宁可多扫一轮，也别把一切判成「变了」而全量重解。
 *
 * @returns {boolean} true = 可以零字节复用缓存
 */
export function isUnchanged(prev, st) {
  if (!prev || !st) return false;
  if (prev.ino !== st.ino) return false;
  if (prev.size !== st.size || prev.mtimeMs !== st.mtimeMs) return false;
  if (typeof prev.ctimeMs === 'number' && typeof st.ctimeMs === 'number' && prev.ctimeMs !== st.ctimeMs) return false;
  return true;
}

/**
 * 读一个会话文件，保证「记下来的 size/身份」与「拿到的字节」出自同一个文件版本。
 *
 * 2026-11-28 0.3.5.2（审计 F10）：以前是 statSync 取尺寸、readFileSync 读内容，两个操作。
 * 活跃会话若在两者之间被替换或截短，就会存下互不匹配的 size/offset——下一轮续解从错位置开始，
 * 算出来的统计是错的，而且不会报错。现在只认一个 fd：
 *   openSync → fstatSync 定身份 →（wantBytes 说不必读就到此为止，零字节 IO）
 *   → readSync(fd, …) 读同一 fd → 再 fstatSync 复核 → closeSync
 * 读不到首见范围，或末次 fstat 发现截短、等长改写，都会重读；读取范围在首见尺寸截止，
 * 因此同时追加不影响本轮。下轮会重新核验整个已解前缀。
 * 为什么不用「ctimeMs 变没变」判复用：Windows 上追加也会刷新 ctime，那样每轮都得整份重读。
 *
 * @param {string} file
 * @param {object} [opts]
 * @param {(st:object)=>boolean} [opts.wantBytes] 拿到首见身份后决定要不要读字节（返回 false 则 buf 为 null）
 * @param {(st:object)=>({from:number,prefixCrc:number}|null)} [opts.resume] 可复用的前缀；必须逐字节核验 CRC
 * @param {number} [opts.attempts] 并发改写时整份重读的次数上限
 * @returns {{buf:Buffer|null,from?:number,prefixCrc?:number,size:number,mtimeMs:number,ctimeMs:number,ino:number}}
 */
export function readSessionFile(file, { wantBytes = () => true, resume = () => null, attempts = 2, maxBytes = MAX_SESSION_BYTES } = {}) {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    let fd = -1;
    try {
      fd = fs.openSync(file, 'r');
      const st1 = fs.fstatSync(fd);
      if (!st1.isFile()) throw new Error('会话路径不是普通文件');
      if (!wantBytes(st1)) {
        // 快路径：只取身份，零字节 IO。unchanged 判定与「读多少」用的是同一套 fd 语义。
        return { buf: null, size: st1.size, mtimeMs: st1.mtimeMs, ctimeMs: st1.ctimeMs, ino: st1.ino };
      }
      let from = 0;
      let prefixCrc = 0;
      const candidate = resume(st1);
      if (candidate && Number.isInteger(candidate.from) && candidate.from > 0 && candidate.from <= st1.size) {
        // 校验不抽样。分块算完完整前缀，以常量内存确认它仍可复用。
        const scratch = Buffer.allocUnsafe(Math.min(PREFIX_READ_CHUNK_BYTES, candidate.from));
        let crc = 0;
        for (let start = 0; start < candidate.from;) {
          const length = Math.min(scratch.length, candidate.from - start);
          const read = fs.readSync(fd, scratch, 0, length, start);
          if (read === 0) break;
          crc = zlib.crc32(scratch.subarray(0, read), crc);
          start += read;
          if (start === candidate.from && crc === candidate.prefixCrc) {
            from = start;
            prefixCrc = crc;
          }
        }
      }
      // 2026-12-06（审查 F7）：整份增量一次分配。zstd 多帧要连续 buffer 才能顺序解压，
      // 分块读取还得自己拼帧，复杂度换不到实际收益（单会话 10^7 B 量级）。
      // R3-12 / t2-F3，2026-12-06：常量真的生效了 —— 超过 MAX_SESSION_BYTES 只读一段，
      // 由 partialRead 告诉上层「这一轮没读到文件尾」，下一轮从 offset 续读。
      const want = st1.size - from;
      const buf = Buffer.allocUnsafe(Math.min(want, maxBytes));
      let read = 0;
      while (read < buf.length) {
        const n = fs.readSync(fd, buf, read, buf.length - read, from + read);
        if (n === 0) break;
        read += n;
      }
      const st2 = fs.fstatSync(fd);
      if (read < buf.length || st2.size < st1.size || (st2.size === st1.size && !isUnchanged(st1, st2))) {
        lastError = new Error('读会话时文件被截短或改写，重读');
        continue;
      }
      const partialRead = read < want;
      return { buf, from, prefixCrc, size: st1.size, mtimeMs: st1.mtimeMs, ctimeMs: st1.ctimeMs, ino: st1.ino, partialRead };
    } catch (e) {
      lastError = e;
      // open 阶段就失败（不存在/没权限）：重试也不会变，直接放弃。
      if (e && (e.code === 'ENOENT' || e.code === 'EACCES' || e.code === 'EPERM')) break;
    } finally {
      if (fd >= 0) {
        try {
          fs.closeSync(fd);
        } catch {
          /* 关不掉不影响本轮结果 */
        }
      }
    }
  }
  throw lastError || new Error('读会话失败');
}

/**
 * 从 buf 的 from 位置起，按魔数切 zstd 帧 → 解压 → 拼文本。
 *
 * 返回 { text, next, diag }。diag 让调用方看见「解压过程中出了什么事」（2026-11-28 0.3.5.1，
 * 起因：以前中间坏帧被静默跳过、末帧坏了就停住，扫描层拿到的永远是「一切正常」）。
 * 判据是「错误发生在哪里」+「还有没有可用数据」，不是「连续 N 帧失败」——
 * 连续失败就中止会把后面能解的帧一起丢掉。四档：
 *
 *   ok            全部帧解压成功，没有半帧。
 *   incompleteTail 尾部只有一个不完整帧（正在写 / 追加中途），或末帧解压报 EOF。
 *                 next 停在该帧起点，下次补齐后能接着解；正常追加**不算坏**。
 *                 同一尾偏移持续多轮不增长时由上层另报 tail_stalled（这里只给偏移）。
 *   partial       中间有帧解不开，但**后面确实解出过有效帧** → 好帧留下，坏帧计数进 skippedFrames。
 *                 只看「下一个魔数」不算恢复，必须有后续帧成功解压才算。
 *   corrupt       没有任何可用帧，且不是「尾部还在写」（排除条件由上层判断：文件还在长）。
 *
 * 读文件失败（open/read）不在这里，属于 unreadable，由 scanSessions 兜住。
 *
 * 为什么不靠错误码分类：真截短帧与「魔数+垃圾」坏尾，zstdDecompressSync 都报
 * Z_BUF_ERROR / unexpected end of file，单次异常码分不开（Codex 实测）。
 */
export function decodeFrames(buf, from, { hasPrefix = false } = {}) {
  // 2026-11-28 0.3.5.3（Codex 第四条）：多记一个 tailLen —— 尾部未完成区占的字节数。
  // 判停要看它有没有变长，只比 tailOffset 分不出「尾帧在慢慢长」和「真停住」。
  const diag = { state: 'ok', skippedFrames: 0, tailOffset: 0, tailBytes: 0, tailLen: 0, decodedFrames: 0 };
  // R3-12 / t2-F4，2026-12-06：这里只收集**所有**魔数位置，不再提前按帧头过滤。
  // 是不是真帧边界，由下面「从 cursor 解到该位置是否成功」决定：
  //   · 解压成功 → 这个魔数确实是边界；
  //   · 失败且 cursor 处是像样帧头 → 切早了（魔数在帧内部），合并等更远的切分点；
  //   · 失败且 cursor 处不像帧头 → cursor 本身就是坏帧/坏尾。
  // 只按 FHD 预过滤会误伤真坏帧：坏帧的魔数被丢掉，垃圾粘在上一帧尾巴上，
  // 上一帧解压失败 → 整帧数据连同尾巴一起丢（2026-12-06 回归踩到）。
  const starts = [];
  for (let i = from; i < buf.length; ) {
    const idx = buf.indexOf(MAGIC, i);
    if (idx < 0) break;
    starts.push(idx);
    i = idx + 4;
  }
  if (!starts.length) {
    // 2026-11-27 P2 修：这里以前直接 next = buf.length，若尾部恰好只落了 1~3 字节帧头
    // （zstd 魔数 28 b5 2f fd），下次从 buf.length 起就再也找不到魔数，整帧永久丢。
    // 现在把「尾部是魔数前缀」的位置留给下次拼接。
    for (let tail = Math.min(MAGIC.length - 1, buf.length - from); tail > 0; tail -= 1) {
      const start = buf.length - tail;
      if (MAGIC.subarray(0, tail).equals(buf.subarray(start))) {
        diag.state = 'incompleteTail';
        diag.tailOffset = start;
        diag.tailBytes = tail;
        diag.tailLen = Math.max(0, buf.length - start);
        return { text: '', next: start, diag };
      }
    }
    // 2026-11-28 0.3.5.3（Codex 第四条）：非空、一个魔数都没有、也不是魔数前缀。
    // 以前这里直接 return、diag.state 还是 'ok'，上层于是 hasUsable=false / reason='ok'，
    // 会话既不进 sessions 也不进 diagnostics/failed —— 整份文件静默消失。
    // 现在单列一档 'noFrames'（只陈述「非空却没有帧」这个解码事实），由上层判成 corrupt。
    // 两条不许回归：空文件（新建会话还没写）保持 'ok'；尾部是 1~3 字节魔数前缀保持 incompleteTail。
    // from > 0（增量续解、前缀已经解过好帧）不套这档：那只是「还没等到新帧」，不是整份文件没帧。
    if (buf.length === 0) return { text: '', next: 0, diag };
    if (from === 0 && !hasPrefix) {
      diag.state = 'noFrames';
      diag.tailOffset = 0;
      diag.tailBytes = 0;
      diag.tailLen = buf.length;
    }
    return { text: '', next: buf.length, diag };
  }
  const parts = [];
  let cursor = from;
  let sawTailStop = false;
  for (let k = 0; k <= starts.length; k++) {
    const s = k < starts.length ? starts[k] : buf.length;
    if (s <= cursor) continue;
    try {
      parts.push(zlib.zstdDecompressSync(buf.subarray(cursor, s)));
      diag.decodedFrames += 1;
      cursor = s;
      continue;
    } catch {
      /* 分类见下 */
    }
    if (isPlausibleZstdFrameHeader(buf, cursor)) {
      // 两种可能：假魔数在帧内部（切早了），或者 cursor 处整帧坏了。
      // 前瞻一格：s 处若是像样帧头、且从 s 到下一个切分点能独立解开，那就是 cursor 坏了。
      const sEnd = k + 1 < starts.length ? starts[k + 1] : buf.length;
      if (sEnd > s) {
        let recovered = false;
        try {
          zlib.zstdDecompressSync(buf.subarray(s, sEnd));
          recovered = true;
        } catch {
          /* 下一段也解不开 */
        }
        if (recovered) {
          diag.skippedFrames += 1;
          cursor = s;
          continue;
        }
      }
      continue;
    }
    // cursor 不是像样的帧头：坏帧/坏尾。后面还有切分点就整段跳过去，否则停在这里等下一轮。
    if (k < starts.length) {
      diag.skippedFrames += 1;
      cursor = s;
      continue;
    }
    sawTailStop = true;
    break;
  }
  // 循环结束还剩下没处理的字节（尾帧解不开 / 坏尾）：都算「尾部未完成」，
  // 由上层按观察窗升级成 tail_stalled 或 corrupt。漏了这行会把坏尾报成 ok。
  if (cursor < buf.length) sawTailStop = true;
  let next = cursor;
  // 2026-11-27 P2 修：尾部如果只剩 1~3 字节魔数前缀（zstd 魔数 28 b5 2f fd），
  // 上面 indexOf 根本找不到它，而 next 已经推进到 buf.length —— 下次这半截帧头
  // 就被永久跳过，整帧丢失。这里把 next 退回到前缀起点，等下次拼齐再解。
  for (let tail = Math.min(MAGIC.length - 1, buf.length); tail > 0; tail -= 1) {
    const start = buf.length - tail;
    if (start < from) break;
    if (MAGIC.subarray(0, tail).equals(buf.subarray(start))) {
      if (start < next) next = start;
      sawTailStop = true;
      diag.tailBytes = tail;
      break;
    }
  }
  if (sawTailStop) {
    diag.state = 'incompleteTail';
    diag.tailOffset = next;
    diag.tailLen = Math.max(0, buf.length - next);
  } else if (diag.skippedFrames > 0) {
    // 中间坏过帧：只有后面确实解出过帧才算 partial（看得见恢复）；一个都没解出来就是 corrupt。
    diag.state = diag.decodedFrames > 0 ? 'partial' : 'corrupt';
  }
  return { text: Buffer.concat(parts).toString('utf8'), next, diag };
}

/**
 * 候选魔数后面跟的是不是一个像样的 zstd 帧头（R3-12 / t2-F4，2026-12-06）。
 *
 * 旧实现只按 4 字节魔数盲切：压缩数据里恰好出现 28 b5 2f fd 时会被当成帧边界，
 * 把一帧切成两段 —— 前段解不开（skippedFrames+1），后段也解不开，白丢一帧。
 * 真正的 zstd 帧头在魔数后至少还有 1 字节 Frame_Header_Descriptor：
 *   bit 4 (Unused) 与 bit 3 (Reserved) 必须为 0，其余位都有定义。
 * 只校验这两位就能把误切概率压到 1/4，同时**不会**误伤任何合法帧。
 * 帧头字段是否越界不当拒绝理由（可能是正在写的尾帧），交给解压判 EOF。
 */
export function isPlausibleZstdFrameHeader(buf, idx) {
  if (!buf || idx < 0 || idx + 4 >= buf.length) return false;
  const fhd = buf[idx + 4];
  if ((fhd & 0x18) !== 0) return false;
  const singleSegment = (fhd & 0x20) !== 0;
  const fcsFlag = fhd >> 6;
  // Frame_Content_Size 字段：单段帧 flag=0 时是 1 字节，非单段帧 flag=0 表示没有该字段。
  const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag];
  const dictSize = [0, 1, 2, 4][fhd & 0x03];
  const headerEnd = idx + 5 + (singleSegment ? 0 : 1) + fcsSize + dictSize;
  // 越界说明帧头还没写完（尾帧），不是「假魔数」；但至少 FHD 已通过校验。
  return headerEnd <= buf.length || idx + 5 <= buf.length;
}

/** 空统计结构。2026-11-28 0.3.2：导出供工作线程（lib/health-worker.js）复用同一份实现。 */
export function blankStat() {
  return { turns: new Map(), bodyTurns: new Map(), tail: '', droppingLine: false, jsonlOversizeLines: 0, lastTurn: 0 };
}

function turnRow(turns, turn) {
  let row = turns.get(turn);
  if (!row) {
    row = { lines: 0, short: 0, total: 0, cnt: new Map() };
    turns.set(turn, row);
  }
  return row;
}

function countLines(text, row) {
  for (const ln of text.split('\n')) {
    const s = ln.trim();
    if (!s) continue;
    row.lines += 1;
    if (s.length <= 2) row.short += 1;
    // 单字中文行单列；符号行不算口癖。
    const bare = s.replace(/[\s，。、！？,.!?"'“”‘’《》()（）:：;；\-—…]/g, '');
    if (bare.length === 1 && /[\u4e00-\u9fa5]/.test(bare)) row.tiny = (row.tiny || 0) + 1;
    for (const raw of s.split(/[。！？!?；;]/)) {
      const n = raw.replace(/[\s，。、！？,.!?"'“”‘’《》()（）:：;；\-—…]/g, '');
      if (n.length < 2) continue;
      row.total += 1;
      row.cnt.set(n, (row.cnt.get(n) || 0) + 1);
    }
  }
}

function ingestLine(line, st) {
  if (!line) return;
  let event;
  try { event = JSON.parse(line); } catch { return; }
  const eventTurn = event?.data?.turn;
  if (event?.type === 'turn/start') {
    if (typeof eventTurn === 'number') st.lastTurn = eventTurn;
    return;
  }
  if (event?.type !== 'assistant/message') return;
  const blocks = event?.data?.message?.content;
  if (!Array.isArray(blocks)) return;
  const turn = typeof eventTurn === 'number' ? eventTurn : st.lastTurn || 0;
  for (const block of blocks) {
    if (typeof block?.text !== 'string') continue;
    if (block.type === 'reasoning' && block.text.trim()) {
      countLines(block.text, turnRow(st.turns, turn));
    } else if (block.type === 'text') {
      const value = block.text.replace(/\s+/g, '');
      if (!value || value === '[]' || value === '{}' || value === 'null') {
        // 空答复仍沿用既有指标，不作为正文样本影响正文的比值。
        const row = turnRow(st.turns, turn);
        row.empty = (row.empty || 0) + 1;
      } else {
        st.bodyTurns ??= new Map();
        countLines(block.text, turnRow(st.bodyTurns, turn));
      }
    }
  }
}

/** 半行最多缓存一条；超限后等待行终止，避免把丢弃行的后缀当作事件。 */
export function ingest(text, st) {
  if (!text) return;
  st.tail ??= '';
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline;
    if (!st.droppingLine) {
      if (st.tail.length + end - start > MAX_JSONL_LINE_CHARS) {
        st.tail = '';
        st.droppingLine = true;
        st.jsonlOversizeLines = (st.jsonlOversizeLines || 0) + 1;
      } else {
        st.tail += text.slice(start, end);
        if (newline < 0) {
          // V8 子串可能引用整段解压文本。独立拷贝尾巴，避免小尾巴钉住大缓冲。
          st.tail = Buffer.from(st.tail, 'utf16le').toString('utf16le');
          return;
        }
        ingestLine(st.tail, st);
        st.tail = '';
      }
    }
    if (newline < 0) return;
    st.droppingLine = false;
    start = newline + 1;
  }
}

/** 对一组轮次行做判定（全量与最近窗口共用同一套口径）。 */
export function judgeRows(rows) {
  let firstConsecutive = null;
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1];
    const b = rows[i];
    if (a.lines >= MIN_LINES && b.lines >= MIN_LINES && a.ratio > RATIO_WARN && b.ratio > RATIO_WARN) {
      firstConsecutive = b.turn;
      break;
    }
  }
  const hard = rows.find((r) => r.lines >= 100 && r.ratio > RATIO_HARD) ?? null;
  // 2026-11-21 修：peak 只在行数够的轮里取——T21 只有 8 行但 ratio 0.25，
  // 会把 T22 的 0.24/74 行盖住，导致 watch 都判不出来（31407479 实测）。
  const peak = rows.reduce((m, r) => (r.lines >= MIN_LINES && r.ratio > m.ratio ? r : m), { turn: 0, ratio: 0, lines: 0 });
  // 分句重复信号（2026-11-13 加）：整句复读时短行占比可能只有 0.05，但 dedup 会掉到 0.5-0.75。
  // 基线取自最近 12 个会话：正常 ≥0.90，轻度 0.78-0.88，明显退化 0.54-0.71。
  // maxRepeatLen≥8 是防误报：改代码/整理记忆时 reasoning 里会大量重复同一个短符号
  // （`const`、`);`、字段名），dedup 会被压到 0.6 左右，但重复片段的长度只有 3-5 字，
  // 那不是复读。真复读重复的是整句（≥10 字）。
  // 2026-11-17 补：短推理轮（segs<300）同样会整句循环，285 分句 / dedup 0.109 / 同句 25 次曾判 ok（4c0b445b T37）。
  const repHard =
    rows.find(
      (r) =>
        (r.segs >= 300 && r.dedup < 0.75 && r.maxRepeatLen >= 8) ||
        (r.maxRepeat >= 50 && r.maxRepeatLen >= 10) ||
        (r.segs >= 150 && r.dedup < 0.5 && r.maxRepeatLen >= 8),
    ) ?? null;
  const repWatch =
    rows.find(
      (r) =>
        (r.segs >= 300 && r.dedup < 0.88 && r.maxRepeatLen >= 8) ||
        (r.segs >= 60 && r.dedup < 0.45 && r.maxRepeatLen >= 20),
    ) ?? null;
  // 短词口癖（2026-11-21 加）：2–6 字纯中文分句单轮重复 ≥50 次 = 口癖型退化。
  // 与整句复读区分：代码符号/字段名多为英文或带符号，纯中文短词高频重复才是口癖
  // （eaec01b2 的「执行」单轮 674 次，因 maxRepeatLen=2 被 ≥8 的判据全部漏掉）。
  // 2026-12-04 修 M5：逐轮判定取最高严重档——命中行先拆「非仪式词（phrase）」与「仪式词（ritual）」，
  // 短语命中优先参与 warn 归因，全部是仪式词才落 watch。旧实现 rows.find 只取第一个命中轮，
  // 「T1 仪式 ×60 + T2 真口癖 ×80」会被首轮误判成 ritual 而漏报。
  const isShortRepeatRow = (r) =>
    r.maxRepeat >= 50 &&
    r.maxRepeatLen >= 2 &&
    r.maxRepeatLen <= 6 &&
    /^[\u4e00-\u9fa5]+$/.test(r.maxRepeatWord || '');
  const repShortPhrase = rows.find((r) => isShortRepeatRow(r) && !isRitualWord(r.maxRepeatWord)) ?? null;
  const repShortRitual = rows.find((r) => isShortRepeatRow(r) && isRitualWord(r.maxRepeatWord)) ?? null;
  const repShort = repShortPhrase ?? repShortRitual;
  const repShortKind = repShortPhrase ? 'phrase' : repShortRitual ? 'ritual' : null;
  const rep = repHard ?? repWatch ?? null;
  // 单字行口癖（2026-11-21 加）：单轮 ≥30 行、单字行 ≥10 次、占比 ≥0.15 = 口癖型短行
  // （31407479 的 T22：74 行里 14 个「跑。写。发。」，占比 0.24）。
  const tinyHard = rows.find((r) => r.lines >= 30 && r.tiny >= 10 && r.ratio >= 0.15) ?? null;
  // 空答复（基线：8 个会话除故障那个外全部为 0，故障会话单轮 37 次）
  const emptyHard = rows.find((r) => r.empty >= 3) ?? null;
  let level = 'ok';
  // 仪式词命中不参与 warn，只落到下面的 watch 一档（2026-12-04）。
  if (hard || firstConsecutive !== null || repHard || (repShort && repShortKind !== 'ritual') || tinyHard || emptyHard) level = 'warn';
  else if ((peak.lines >= MIN_LINES && peak.ratio > 0.1) || repWatch || (repShort && repShortKind === 'ritual')) level = 'watch';
  return {
    level,
    firstConsecutive,
    hard,
    peak,
    rep: rep ? { turn: rep.turn, dedup: Number(rep.dedup.toFixed(2)), maxRepeat: rep.maxRepeat, maxRepeatLen: rep.maxRepeatLen, hard: rep === repHard } : null,
    repShort: repShort ? { turn: repShort.turn, word: repShort.maxRepeatWord, count: repShort.maxRepeat, kind: repShortKind } : null,
    tiny: tinyHard ? { turn: tinyHard.turn, short: tinyHard.tiny, ratio: Number(tinyHard.ratio.toFixed(2)) } : null,
    emptyTurn: emptyHard ? emptyHard.turn : null,
    emptyCount: emptyHard ? emptyHard.empty : 0,
  };
}

/** 把累积的 turns 表折成判定结果（口径同 tools/session-health.mjs）；recentTurns 只取最近 N 轮另算一档。 */
function summarizeTurns(turns, recentTurns) {
  const rows = [...turns.entries()]
    .map(([turn, r]) => {
      let maxc = 0;
      let maxlen = 0;
      let maxword = '';
      if (r.cnt) {
        for (const [k, v] of r.cnt) {
          if (v > maxc) {
            maxc = v;
            maxlen = k.length;
            maxword = k;
          }
        }
      }
      const total = r.total || 0;
      const uniq = r.cnt ? r.cnt.size : 0;
      return {
        turn,
        ratio: r.lines ? r.short / r.lines : 0,
        lines: r.lines,
        short: r.short || 0,
        tiny: r.tiny || 0,
        empty: r.empty || 0,
        segs: total,
        dedup: total ? uniq / total : 1,
        maxRepeat: maxc,
        maxRepeatLen: maxlen,
        maxRepeatWord: maxword,
      };
    })
    .sort((a, b) => a.turn - b.turn);
  const all = judgeRows(rows);
  const recentRows = rows.slice(-Math.max(1, recentTurns));
  const recent = judgeRows(recentRows);
  const last = rows[rows.length - 1] || null;
  return {
    turns: rows.length,
    ...all,
    last,
    recent: { turns: recentRows.length, ...recent },
  };
}

export function summarize(st, { recentTurns = 10 } = {}) {
  const reasoning = summarizeTurns(st.turns, recentTurns);
  if (st.bodyTurns?.size) reasoning.body = summarizeTurns(st.bodyTurns, recentTurns);
  return reasoning;
}

/** 解析一段 JSONL 文本（CLI 与宿主共用；--file 传 .jsonl 时用）。 */
export function parseSessionText(text) {
  const st = blankStat();
  ingest(text, st);
  return st;
}

/** 读一个 zstd 会话文件并解析（CLI 与宿主共用同一套解码/统计）。 */
export function parseSessionFile(file) {
  const buf = fs.readFileSync(file);
  const { text } = decodeFrames(buf, 0);
  return parseSessionText(text);
}

/** 复读拦截日志按会话聚合（缺文件就空表；这信号只做辅证，不单独定档）。
 * 2026-11-27 P2 修：参数是**缓存目录**（= repeat.js 的 defaultCacheDir()，~/.dsh/cache），
 * 不是工作区。以前传 wsDir 再拼 .cache，读的是插件源码目录下那份 11-07 就停更的旧文件，
 * 巡检的复读命中因此长期恒 0。 */
export function readGuardHits(cacheDir, { days = 3 } = {}) {
  const hits = new Map();
  // 2026-11-28 0.3.0：改走 repeat.js 的 readGuardRows——活跃卷 + .1 轮转卷一起读、
  // 坏行跳过、按 at 排序、按天过滤、超阈值截尾。以前这里自己 readFileSync 活跃卷，
  // 轮转那一刀切掉的记录会从面板里凭空消失，且与 repeatGuardStats 各写一套读取逻辑。
  let all;
  try {
    all = readGuardRows(cacheDir, { days });
  } catch (e) {
    hits.ledger = { state: 'unreadable', readErrors: [{ volume: '', code: String(e?.code || ''), message: String(e?.message || e) }], truncatedVolumes: [] };
    return hits;
  }
  const readErrors = all.readErrors ?? [];
  const truncatedVolumes = all.truncatedVolumes ?? [];
  const state = readErrors.length || truncatedVolumes.length
    ? (all.files?.length ? 'partial' : 'unreadable')
    : (all.files?.length ? 'ok' : 'missing');
  hits.ledger = { state, readErrors, truncatedVolumes };
  // 2026-11-28 0.3.1：时间窗内的分类计数已经剔掉无时间戳的行，
  // 这里把条数带出去，面板和统计工具才好说「还有这么多条时间未知」。
  hits.undatedCount = Number(all.undatedCount ?? 0);
  // 按会话分组后再统一分类：口径只有一份（repeat.js 的 classifyRepeatRow / tallyRepeatRows），
  // 面板与 knight_repeat_stats 走的是同一个函数，同一条记录不可能再报出两个档位。
  const bySid = new Map();
  for (const e of all) {
    const sid = e?.sessionId;
    if (!sid) continue;
    const arr = bySid.get(sid);
    if (arr) arr.push(e);
    else bySid.set(sid, [e]);
  }
  for (const [sid, rows] of bySid) {
    const t = tallyRepeatRows(rows);
    const c = t.counts;
    // loop / sent 是面板专有的「判据命中」计数（来自 kind 字段），分类器不参与，保留原语义。
    let loop = 0;
    let sent = 0;
    for (const r of rows) {
      if (r.kind === 'loop') loop += 1;
      else if (r.kind === 'sent') sent += 1;
    }
    hits.set(sid, {
      loop,
      sent,
      cooldownPass: c.cooldownPass ?? 0,
      toolHits: c.toolHit ?? 0,
      toolSuppressed: c.toolSuppressed ?? 0,
      // 0.2.9 新增：截断/放行/历史未知，与统计工具逐项对应。
      // truncated 只算「普通拦截后的截断」（fused:false，属命中）；熔断截断另算 fusedTruncated。
      truncated: c.truncated ?? 0,
      fusedTruncated: c.fusedTruncated ?? 0,
      passed: c.passed ?? 0,
      unknownFuse: c.unknownFuse ?? 0,
      dedupPass: c.dedupPass ?? 0,
      folded: c.fold ?? 0,
      // 0.3.5.2 F6：折叠/预扫自身出错（fold:'error' / 'sweep-error'）单列一档。
      // 以前面板只拿 folded，故障行被算成「折叠成功」，正是 F6 要消掉的「拿故障冒充正常」。
      foldError: c.foldError ?? 0,
      suppressed: c.suppressed ?? 0,
      // 0.3.4.1 H-4：净命中由分类器统一算一次，徽章/提示条都读这个数，不再拿 loop+sent 凑。
      hits: t.hits ?? 0,
      total: t.total,
      lastAt: t.lastAt,
    });
  }
  return hits;
}

/**
 * 建一个常驻巡检器。scan() 做增量、写状态文件；build() 只读结果（给路由/checkup）。
 */
function safeService(ctx, name) {
  try {
    return ctx?.get?.(name);
  } catch {
    return undefined;
  }
}

/**
 * 会话标题解析器：冷会话走 sessionProjectionCache（零 IO），活会话走投影快照；
 * 60 秒内复用一份 id→title 表，避免每次 scan 重扫磁盘。
 */
// R3-13 / t2-F6，2026-12-06：注释一直写「60 秒内复用一份 id→title 表」，实现却每次
// 都重扫 listSessions + 投影缓存。现在真的缓存：按 home 路径存一份，TTL 60 秒，
// 命中时返回副本（调用方拿到的 Map 可能被就地改，不能把缓存本体交出去）。
// now/ttlMs 可注入，测试要推进时间不必真睡。
const sessionTitlesCache = new Map();

export async function loadSessionTitles(ctx, home, { ttlMs = 60_000, now = Date.now } = {}) {
  const base = path.resolve(home || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
  const cached = sessionTitlesCache.get(base);
  if (cached && now() - cached.at < ttlMs) return new Map(cached.map);
  const next = new Map();
    try {
      const query = safeService(ctx, 'sessionQuery');
      const cache = safeService(ctx, 'sessionProjectionCache');
      const raw = await query?.listSessions?.();
      const list = Array.isArray(raw) ? raw : [];
      for (const it of list) {
        const h = it?.header || it;
        if (!h?.id) continue;
        let t = '';
        try {
          const block = cache?.cachedSnapshot?.(h, ['title']);
          if (block?.values?.title) t = String(block.values.title);
        } catch {
          /* 落到 header */
        }
        if (!t) t = String(h?.title ?? h?.meta?.title ?? h?.projection?.title ?? '');
        if (t) next.set(String(h.id), t);
      }
    } catch {
      /* 取不到就保持空表，面板还会退化成短 id */
    }
  if (next.size === 0) {
    // 服务取不到时直接读投影缓存：record.rows.title.val 就是标题，文件名是去掉 session- 的 id
    try {
      const dir = path.join(base, 'storages', 'session_projcache', 'sessions');
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.json')) continue;
        const uuid = name.slice(0, -5);
        try {
          const j = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
          const t = j?.record?.rows?.title?.val;
          if (typeof t === 'string' && t) {
            next.set(uuid, t);
            next.set('session-' + uuid, t);
          }
        } catch {
          /* 坏文件跳过 */
        }
      }
    } catch {
      /* 缓存目录不存在就算了 */
    }
  }
  sessionTitlesCache.set(base, { at: now(), map: next });
  return next;
}

/**
 * 扫描核心：列文件 → 读盘 → 解压 zstd 帧 → 解析 JSONL → 按轮汇总。
 *
 * 2026-11-28 0.3.2 从 createSessionHealth.scan() 里抽出来，让主线程（同步兜底）与
 * 工作线程（lib/health-worker.js）共用同一份实现 —— 判据口径只能有一份。
 *
 * files 是增量状态（sessionId → {size, offset, stat}），必须由调用方持有并在多轮间复用：
 * 文件没长就零解压，长了只解新增帧。传新的 Map 就等于全量重扫。
 *
 * 注意：这里不解标题、不读复读台账 —— 标题要宿主 ctx、台账只要 6ms，都留在主线程补。
 *
 * @returns {{ scanned:number, changed:number, sessions:object[], failed:object[], diagnostics:object[], frames:object[], fileIssues:object[], scannedDirs:number, rootState:string }}
 *
 * 2026-11-29 0.3.5.6（Codex 第四条）：返回值新增两个字段（只增不改）——
 *   fileIssues  文件级问题：stat 读不了（EACCES/EPERM/EBUSY…）与「文件名版本不认识」（unsupportedFormat）。
 *   scannedDirs 当前版本文件真正存在的会话目录数（分母；scanned 是「入选的」，两个数不同才知道有没有漏）。
 */
export function scanSessions({
  home,
  maxAgeDays = 3,
  limit = 60,
  files,
  log = () => {},
  // 时钟可注入：尾停判定要比「持续了多久」，测试必须能推进时间（否则只能真睡 5 分钟）。
  now = Date.now,
  // 观察窗：由调用方按实际巡检周期传入（registerSessionHealth 传 healthIntervalMs(cfg)）。
  // 工作线程那条路径（lib/health-worker.js）由主线程把同一个值放进消息里带过去。
  stallMs = DEFAULT_TAIL_STALL_MS,
  // 读盘实现可注入（默认就是上面那个 readSessionFile）：测试要模拟「stat 与 read 之间被替换」，
  // 真进程里同步代码之间没有插入点，只能靠注入造出这个时序。
  readSession = readSessionFile,
  // stat 实现可注入（默认真 fs）：测试要造 EACCES 只能靠注入，Windows 上改 ACL 不可靠。
  statSync = fs.statSync,
  readdirSync = fs.readdirSync,
} = {}) {
  // 2026-11-29 0.3.5.6（Codex 第四条）：文件级问题单独归口，不混进帧级 diagnostics。
  // 帧级 diagnostics 的语义是「这个文件里第几帧坏了」，塞进「文件根本 stat 不到」
  // 或「文件名是 v5 不是 v4」会把两种事搅成一种，前端也没法分开计数。
  // 这里把同一个数组既传给 listSessionFiles、又挂进返回值：前者往里写，后者往外带。
  const fileIssues = [];
  const list = listSessionFiles(home, { maxAgeDays, limit, diagnostics: fileIssues, statSync, readdirSync, log });
  const rootState = list.rootState;
  const sessions = [];
  // 2026-11-28 0.3.5.1：按文件收集诊断，别让一个坏文件打断整轮（Codex 第四条口径：
  // 只在整轮无法枚举或 Worker 生命周期出错时才全局降级）。
  const failed = [];
  const diagnostics = [];
  // 2026-11-28 0.3.5.2（审计 F9）：本轮逐文件的帧级账。
  // 为什么不挂在会话行上：行表达「这个会话现在什么状态」，增量与全量本就该逐字段相等
  // （fixes-20261128-035 那三条 deepEqual 就是靠这个抓「偷偷全量重扫」）；
  // 而「这一轮解了几帧」两次扫描天然不同，混进行里只会把状态语义搅浑。
  // 所以单列一份 frames：纯追加后 framesDecoded 必须恰好 1，文件没动必须恰好 0。
  const frames = [];
  let changed = 0;
  if (rootState === 'sessionRootUnreadable') {
    // 列不出根目录时，本轮没有证据淘汰任何增量缓存。
    return { scanned: 0, changed, sessions, failed, diagnostics, frames, fileIssues, scannedDirs: 0, limitedSessions: 0, rootState };
  }
  // 2026-11-28 0.3.5.3（Codex 第二条）：缓存要有界。
  // 现状是只增不减：tests 用 limit=1 轮转 15 个会话，files 里就留 15 项；而 st.turns 是
  // Map<turn,{lines,short,total,cnt}>、cnt 又是逐句计数的 Map —— 单会话缓存随轮数线性增长，
  // 不是固定尺寸元数据。所以既要有条目上限，也要有按 turns.size 与各 cnt.size 累加估出来的容量上限。
  // 为什么不每轮直接淘汰「不在本轮 list 里」的：那会丢增量状态，下一轮它们一入选就全量重解。
  // 改成有界保留：不在本轮 list 里的项记 lastSeenRound，保留 CACHE_KEEP_ROUNDS 轮后才删。
  const round = Number(files.__round ?? 0) + 1;
  files.__round = round;
  for (const item of list) {
    const cached = files.get(item.id);
    // 只校 ino：身份对不上就是另一个文件（路径被复用），整项丢掉重新来过。
    const prev = cached && cached.ino === item.ino ? cached : undefined;
    // 2026-11-28 0.3.5.2（审计 F10）：身份与字节必须同源。
    // listSessionFiles 的 stat 只负责挑文件和排序；实际读盘判据都用这个 fd 的 fstat。
    let opened = null;
    let openError = null;
    try {
      opened = readSession(item.file, {
        // R3-12 / t2-F3，2026-12-06：上一轮因 MAX_SESSION_BYTES 没读完时，文件即使没变
        // 也必须继续读 —— 否则 offset 停在中途、剩余字节永远解不到。
        wantBytes: (st1) => !isUnchanged(prev, st1) || prev?.partialRead === true,
        resume: (st1) => prev && prev.ino === st1.ino && (prev.size < st1.size || prev.partialRead === true)
          && prev.offset > 0 && typeof prev.prefixCrc === 'number'
          ? { from: prev.offset, prefixCrc: prev.prefixCrc }
          : null,
      });
    } catch (e) {
      openError = e;
    }
    // 真实身份以这个 fd 为准：下面所有 size/mtimeMs/ctimeMs/ino 都读 cur，不再读 item 的旧 stat。
    const cur = opened
      ? { id: item.id, file: item.file, ws: item.ws, size: opened.size, mtimeMs: opened.mtimeMs, ctimeMs: opened.ctimeMs, ino: opened.ino }
      : { ...item };
    let st = prev?.stat;
    const sameFile = !!(prev && opened && prev.ino === cur.ino);
    // 「没变」由 wantBytes 那一步定死（isUnchanged 是唯一判据）：buf 为 null 即没读字节。
    const unchanged = !!(opened && opened.buf === null);
    // 诊断随文件缓存保留：这一轮没读盘，也不能让「尾部还有半帧」这个事实凭空消失。
    let diag = prev?.diag ?? null;
    let tailRounds = Number(prev?.tailRounds ?? 0);
    // 2026-11-28 0.3.5.1（Codex 第六条）：把「已消费前缀里的累计损坏」与「当前尾帧状态」分开记账。
    // 只存当前 diag 的话，下次追加一帧正常数据、增量解码返回 ok，中间那批坏帧的记录就被整份覆盖掉了。
    let skippedTotal = Number(prev?.skippedTotal ?? 0);
    let decodedTotal = Number(prev?.decodedTotal ?? 0);
    // 2026-11-28 0.3.5.2（审计 F9）：本轮实际解压/跳过的帧数。
    // 累计值分不清「只扫了一个文件」和「从头重解了一遍」——纯追加时累计值会慢慢涨，
    // 但本轮值必须恰好等于新增帧数（纯追加 1 帧就是 1），这才是能抓回归的断言口径。
    let framesDecodedThisRound = 0;
    let framesSkippedThisRound = 0;
    let stale = false;
    // 2026-11-28 0.3.5.2（Codex 口径）：尾停不再数「第几轮」，改成记「首见时间」。
    // 启动后立刻扫一次、10 秒后再补一次，两轮之间只隔 10 秒，按轮数判会当场误判停滞。
    // 判据：同一文件身份（ino）+ 同一尾偏移（tailOffset）的首见时刻 keep 住不动，
    // 只有 now - tailFirstSeenAt >= stallMs（一个实际巡检周期）才允许判 tail_stalled；
    // 尾巴一动（偏移变了）或没有尾巴，首见时间立即清零重记。不跨重启持久化（files 活在实例内）。
    let tailFirstSeenAt = Number(prev?.tailFirstSeenAt ?? 0);
    let tailKey = String(prev?.tailKey ?? '');
    // 2026-11-28 0.3.5.3（Codex 第三条）：上次观察到「这个尾巴有进展」的时刻，以及本轮是否观察到进展。
    // 判停不再只看 key 变没变：尾帧在慢慢长的时候 tailOffset 一直不动，key 也就一直不变，
    // 首见时间不重记，熬到 stallMs 就误报 tail_stalled。现在任一进展都把观察窗重置。
    let tailProgressAt = Number(prev?.tailProgressAt ?? 0);
    let tailProgressed = false;
    const nowMs = now();
    /**
     * 按「ino + 尾偏移」绑定首见时间；换了键就重记。
     * 2026-11-28 0.3.5.3：再加一层——尾部未完成区的字节数变长、或本轮又解出了新帧，也算进展，
     * 首见/进展时间一起重置。三项（偏移没动 / 尾部字节数没增 / 本轮新增可解帧为 0）全没进展才算真停住。
     * 注意：首次绑定（key 变或还没有首见时间）不算「有进展」，那是新尾巴首见，仍报 incompleteTail。
     */
    const bindTail = (d) => {
      if (!d || d.state !== 'incompleteTail') return { key: '', firstSeenAt: 0, progressAt: 0, progressed: false };
      const key = String(cur.ino) + ':' + String(d.tailOffset ?? 0);
      const tailLen = Number(d.tailLen ?? 0);
      const grew = Number.isFinite(prev?.tailLen) && tailLen > Number(prev.tailLen);
      const progressed = grew || framesDecodedThisRound > 0;
      if (key !== tailKey || !tailFirstSeenAt) return { key, firstSeenAt: nowMs, progressAt: nowMs, progressed: false };
      if (progressed) return { key, firstSeenAt: nowMs, progressAt: nowMs, progressed: true };
      return { key, firstSeenAt: tailFirstSeenAt, progressAt: tailProgressAt || tailFirstSeenAt, progressed: false };
    };
    if (unchanged) {
      // 文件确实没动：直接复用，零解压（本轮解压帧数恒为 0，这是「零成本」的显式证据）。
      tailRounds = diag && diag.state === 'incompleteTail' ? tailRounds + 1 : 0;
      const bound = bindTail(diag);
      tailKey = bound.key;
      tailFirstSeenAt = bound.firstSeenAt;
      tailProgressAt = bound.progressAt;
      tailProgressed = bound.progressed;
      // 旧状态（升级前）没有 tailKey/tailFirstSeenAt：补记一次并写回，否则永远累不到观察窗。
      if (tailKey && (!prev.tailKey || !prev.tailFirstSeenAt)) {
        files.set(item.id, { ...prev, tailKey, tailFirstSeenAt, tailProgressAt, tailLen: Number(diag?.tailLen ?? 0), lastSeenRound: round });
      } else if (prev && prev.lastSeenRound !== round) {
        // 2026-11-28 0.3.5.3（P1）：安静会话（文件没变、也没有未完成尾帧 → tailKey === ''）也要刷新入选轮次。
        // 不然它每轮都被扫到，却因为 lastSeenRound 停在第一次写入那一轮，被 trimCache 当成「20 轮没入选」删掉，
        // 下一轮重新入选时 prev 为 undefined，又从头全量重解一遍。prev 就是缓存里那个对象，就地改即改缓存，不必整项浅拷贝。
        prev.lastSeenRound = round;
      }
    } else {
      // 字节来自上面那个 fd（并已截到首见尺寸），这里绝不再读一次盘——那样又退回「两个操作」。
      const buf = opened ? opened.buf : null;
      if (!opened) {
        // unreadable：读不了 ≠ 没数据。I/O 失败单独一档，有旧统计就保留旧行并标陈旧，
        // 没旧行也要出现在失败摘要里，不能静默少一个会话。
        const e = openError;
        failed.push({ id: item.id, ws: item.ws, reasonCode: 'unreadable', message: String((e && e.message) || e) });
        log('读会话失败 ' + item.id.slice(0, 8) + '：' + ((e && e.message) || e));
        stale = true;
        if (!st) continue;
      }
      if (buf) {
        // 只有「同一文件 + 确实变长 + 已处理前缀指纹对得上」才续解，其余一律从头解。
        // readSessionFile 校验前缀后只留尾部。注入的旧读盘实现仍可返回整块。
        const start = opened.from ?? 0;
        let from = 0;
        if (opened.from == null && sameFile && prev.size < cur.size && prev.offset > 0 && prev.offset <= buf.length) {
          // 2026-11-28 0.3.5：校验整个已解前缀，不再用两段抽样指纹（抽样证明不了中间没被改）。
          // 旧状态没有 prefixCrc（typeof !== 'number'）时一律从头解：升级后第一轮变长会话全量重扫一次，
          // 之后恢复增量。宁可多解一轮，也不给出错数字。
          const prefixOk =
            typeof prev.prefixCrc === 'number' && zlib.crc32(buf.subarray(0, prev.offset)) === prev.prefixCrc;
          if (prefixOk) from = prev.offset;
        }
        const resumed = start + from > 0;
        if (!st || !resumed) st = blankStat();
        const out = decodeFrames(buf, from, { hasPrefix: start > 0 });
        diag = out.diag;
        if (diag.state === 'incompleteTail') diag.tailOffset += start;
        tailRounds = diag.state === 'incompleteTail' ? 1 : 0;
        framesDecodedThisRound = diag.decodedFrames ?? 0;
        framesSkippedThisRound = diag.skippedFrames ?? 0;
        // 全量重解（from === 0）以本次为准，增量则累加：中间坏帧的账不能因为后来追加了正常帧就被抹掉。
        skippedTotal = (resumed ? skippedTotal : 0) + (diag.skippedFrames ?? 0);
        decodedTotal = (resumed ? decodedTotal : 0) + (diag.decodedFrames ?? 0);
        const bound = bindTail(diag);
        tailKey = bound.key;
        tailFirstSeenAt = bound.firstSeenAt;
        tailProgressAt = bound.progressAt;
        tailProgressed = bound.progressed;
        ingest(out.text, st);
        files.set(item.id, {
          size: cur.size,
          offset: start + out.next,
          stat: st,
          mtimeMs: cur.mtimeMs,
          ctimeMs: cur.ctimeMs,
          ino: cur.ino,
          prefixCrc: zlib.crc32(buf.subarray(0, out.next), opened.prefixCrc ?? 0),
          diag,
          tailRounds,
          tailKey,
          tailFirstSeenAt,
          tailProgressAt,
          // 尾部未完成区占的字节数：下一轮靠它判「尾巴还在长」，只比偏移分不出来。
          tailLen: Number(diag?.tailLen ?? 0),
          skippedTotal,
          decodedTotal,
          lastSeenRound: round,
          // R3-12 / t2-F3，2026-12-06：本轮只读了一段（超过 MAX_SESSION_BYTES），
          // 下一轮即使文件没变也要从 offset 继续。
          partialRead: opened.partialRead === true,
        });
        changed += 1;
      } else if (prev) {
        // 读不了但缓存里有旧记录：把 tailRounds 的推进也记下来，别让状态漂走。
        files.set(item.id, { ...prev, diag, tailRounds, tailKey, tailFirstSeenAt, tailProgressAt, skippedTotal, decodedTotal, lastSeenRound: round });
      }
    }
    // 2026-11-28 0.3.5.1（Codex 第六条）：判定要分两层看。
    //   ①「还有没有可用数据」看累计（decodedTotal 与已算出的轮次），不能只看这一轮增量——
    //     增量那一轮 decodedFrames 天然是 0，照它判会把「有一轮好数据 + 坏尾巴」的会话误判成 corrupt。
    //   ②「已消费前缀里的坏帧」与「当前尾巴的状态」分开：尾巴补齐了，中间坏帧的账照样要报 partial。
    // 2026-12-04 修 M6：turns 是 Map（blankStat），Map > 0 恒为 false，旧判据实际只看 decodedTotal。
    // 看 turns.size：前缀里已有解析出的轮次就算「有可用数据」，升级后旧状态 decodedTotal=0 时不再误报 corrupt。
    const hasUsable = (st?.turns?.size ?? 0) > 0 || decodedTotal > 0;
    // 停滞 = 同一「文件身份 + 尾偏移」已经熬过一个完整巡检周期（默认 300 秒）。
    // 首见那一轮 nowMs - tailFirstSeenAt === 0，天然不会立刻判停。
    const tailAgeMs = tailFirstSeenAt ? Math.max(0, nowMs - tailFirstSeenAt) : 0;
    // 2026-11-28 0.3.5.3（Codex 第三条）：判停 = 三项同时没进展（尾偏移没动 / 尾部字节数没增 /
    // 本轮新增可解帧为 0）且熬过一个巡检周期。任一有进展时 bindTail 已把首见与进展时间重置，
    // 于是 progressAgeMs 归零，这里天然不会判停。
    const lastProgressAt = tailProgressAt || tailFirstSeenAt;
    const progressAgeMs = lastProgressAt ? Math.max(0, nowMs - lastProgressAt) : 0;
    const stalled = diag && diag.state === 'incompleteTail' && tailFirstSeenAt > 0 && progressAgeMs >= stallMs;
    let reason = 'ok';
    if (diag) {
      if (diag.state === 'ok') reason = skippedTotal > 0 ? 'partial' : 'ok';
      else if (diag.state === 'incompleteTail') {
        // 两档：这一轮明明有进展（尾巴变长 / 又解出新帧）但还没成帧 → tail_progressing；
        // 真停住（三项都没进展且熬满观察窗）→ tail_stalled；一帧都解不出来还停住 → corrupt（坏文件，不是慢）。
        if (!stalled) reason = tailProgressed ? 'tail_progressing' : 'incompleteTail';
        else reason = hasUsable ? 'tail_stalled' : 'corrupt';
      } else if (diag.state === 'partial') reason = 'partial';
      // noFrames：非空却一个帧都没有，永远不是「还在写」——直接按坏文件报，别等观察窗。
      else if (diag.state === 'noFrames') reason = hasUsable ? 'partial' : 'corrupt';
      else reason = hasUsable ? 'partial' : 'corrupt'; // 本次一帧没解出，但前缀里有能用的数据
    }
    if (reason !== 'ok') {
      diagnostics.push({
        id: item.id,
        ws: item.ws,
        state: diag.state,
        reasonCode: reason,
        skippedFrames: skippedTotal,
        decodedFrames: decodedTotal,
        // 本轮实际解压/跳过帧数：纯追加 1 帧 → framesDecoded === 1；文件没动 → 0。
        framesDecoded: framesDecodedThisRound,
        framesSkipped: framesSkippedThisRound,
        tailOffset: diag.tailOffset ?? 0,
        tailBytes: diag.tailBytes ?? 0,
        tailRounds,
        // 首见时间与已等候时长（毫秒），判停依据自己出证，别让调用方再猜一遍。
        tailFirstSeenAt,
        // 绑定键 =「文件身份 ino : 尾偏移」。判停依据自己出证：换了文件身份或尾偏移变了，
        // 这里就会变、首见时间随之重记，调用方不用再猜一遍。
        tailKey,
        tailAgeMs,
        // 最后一次有进展的时刻与距今时长：判停依据自己出证，调用方不用再猜。
        tailProgressAt: lastProgressAt,
        tailProgressMs: progressAgeMs,
        // 尾部未完成区的字节数：下一轮靠它判「尾巴还在长」，只比偏移分不出来。
        tailLen: Number(diag.tailLen ?? 0),
        tailStallMs: stallMs,
        // 行标记与诊断必须同源：以前诊断说 corrupt、行还说 incompleteTail，自己跟自己打架。
        rowState: reason,
      });
    }
    // 2026-11-28 0.3.5.2（审计 F9）：帧级账单独记，读不了盘的那一轮不记（没真解压，不该冒充「解过 0 帧」）。
    // 放在 turns 过滤之前：一帧都没解出来的坏文件也要能看见「这轮解了 0 帧」，那正是回归的信号。
    if (!stale) {
      frames.push({
        id: item.id,
        ws: item.ws,
        framesDecoded: framesDecodedThisRound,
        framesSkipped: framesSkippedThisRound,
        decodedTotal,
        skippedTotal,
      });
    }
    const r = summarize(st);
    if (r.turns < 1 && !r.body && !st.jsonlOversizeLines) continue;
    const row = {
      id: item.id,
      ws: item.ws,
      size: cur.size,
      mtime: cur.mtimeMs,
      turns: r.turns,
      level: r.level,
      peak: r.peak,
      last: r.last,
      firstConsecutive: r.firstConsecutive,
      hard: r.hard,
      rep: r.rep,
      repShort: r.repShort,
      tiny: r.tiny,
      emptyTurn: r.emptyTurn,
      recent: r.recent,
      ...(r.body ? { body: r.body } : {}),
      ...(st.jsonlOversizeLines ? { jsonlOversizeLines: st.jsonlOversizeLines } : {}),
    };
    if (stale) row.stale = true;
    // 行标记与诊断同源（上面算出的 reason），别再各算各的。
    if (reason !== 'ok') {
      row.diagState = reason;
      row.skippedFrames = skippedTotal;
    }
    sessions.push(row);
  }
  trimCache(files, round);
  return { scanned: list.length, changed, sessions, failed, diagnostics, frames, fileIssues, scannedDirs: list.scannedDirs ?? 0, limitedSessions: list.limitedSessions ?? 0, rootState };
}

/**
 * 估算一条缓存项占的「容量单位」。
 * 计算两条统计通道的 Map 大小与尚未完整的 JSONL 尾部。
 */
export function cacheCost(entry) {
  const stat = entry?.stat;
  let cost = 1 + (stat?.tail?.length ?? 0);
  for (const turns of [stat?.turns, stat?.bodyTurns]) {
    if (!turns || typeof turns.size !== 'number') continue;
    for (const row of turns.values()) cost += 1 + (row?.cnt?.size ?? 0);
  }
  return cost;
}

/**
 * 有界保留（2026-11-28 0.3.5.3，Codex 第二条）。
 *
 * 以前 files 只增不减：limit=1 轮转 15 个会话就留 15 项，且每项随轮数线性长。
 * 但也不能每轮直接淘汰「不在本轮 list 里」的项 —— 那会丢增量状态，下一轮它们一入选就全量重解。
 * 所以：先按 lastSeenRound 淘汰超过 CACHE_KEEP_ROUNDS 轮没入选的，再按条目上限 /
 * 估算容量上限淘汰「最久没入选」的（同 lastSeenRound 时保持插入顺序，结果可复现）。
 *
 * @returns {number} 淘汰后的条目数
 */
export function trimCache(files, round) {
  if (!files || typeof files.entries !== 'function') return 0;
  for (const [id, e] of files.entries()) {
    const seen = Number(e?.lastSeenRound ?? 0);
    if (round - seen > CACHE_KEEP_ROUNDS) files.delete(id);
  }
  const sorted = [...files.entries()].sort((a, b) => Number(a[1]?.lastSeenRound ?? 0) - Number(b[1]?.lastSeenRound ?? 0));
  // 2026-11-28 0.3.5.4（Codex 第五条）：单项自身就超 CACHE_MAX_UNITS 的条目先剔除。
  // 否则下面的 LRU 循环会为了给它腾位置，先按最久未入选的顺序把本来可以共存的小项全清掉，
  // 减完仍然超限，最后它自己也留不下 —— 一个大项连坐清空整个缓存。
  // 被剔除的条目仍参与当轮扫描结果，只是不进入增量缓存；下次入选会从 from=0 全量重解。
  const entries = [];
  const cost = new Map();
  let total = 0;
  for (const [id, e] of sorted) {
    const c = cacheCost(e);
    if (c > CACHE_MAX_UNITS) {
      files.delete(id);
      continue;
    }
    entries.push([id, e]);
    cost.set(id, c);
    total += c;
  }
  let idx = 0;
  while (idx < entries.length && (entries.length - idx > CACHE_MAX_ENTRIES || total > CACHE_MAX_UNITS)) {
    const id = entries[idx][0];
    files.delete(id);
    total -= cost.get(id) ?? 0;
    idx += 1;
  }
  return files.size;
}

/**
 * @param {object} opts
 * @param {Function} [opts.impl.scan]     替换同步扫描（仅测试用：真扫全盘 25 秒）
 * @param {Function} [opts.impl.scanAsync] 替换线程扫描（同上）
 *
 * 为什么要留注入点：refresh 的「取消不退回同步」与「in-flight 共享」只能在
 * 可控的扫描上验证；直接给 engine.scanAsync 赋值没用——refresh 走的是闭包里的
 * 函数声明，属性覆盖根本影响不到它（2026-11-28 实测踩过）。
 */
export function createSessionHealth({
  wsDir,
  home,
  log = () => {},
  maxAgeDays = 3,
  limit = 60,
  cacheDir = '',
  loadTitles = async () => new Map(),
  impl = {},
  // 2026-11-28 0.3.5.2：尾停观察窗（毫秒）。判定要「同一尾偏移熬过一个实际巡检周期」，
  // 所以这个值必须等于定时器周期（registerSessionHealth 传 healthIntervalMs(cfg)）：
  // 用户把周期改成 1 分钟，观察窗要跟着变 1 分钟；写死 300 秒会让短周期配置永远判不出停滞。
  // 默认 300 秒 = healthIntervalMs 的默认周期（sessionHealthMinutes 缺省 5 分钟）。
  stallMs = DEFAULT_TAIL_STALL_MS,
  // 时钟可注入：测试要推进时间才能验「熬过一个周期」，真睡 5 分钟不现实。
  now = Date.now,
}) {
  // 2026-11-27 P2 修：状态文件、复读台账、tick 日志统一走缓存目录一处（README 也是这么写的）。
  const cacheRoot = cacheDir ? String(cacheDir) : path.join(wsDir, '.cache');
  const statePath = path.join(cacheRoot, STATE_NAME);
  const files = new Map(); // sessionId -> { size, offset, stat }
  let titles = new Map();
  let lastResult = null;
  let lastRootFailure = null;
  // 2026-11-28 0.3.3（Codex 复核建议）：诊断元数据。
  // 为什么放这里而不是快照顶层：/session-health 列表路径展开整份快照、按 sessionId 路径
  // 显式挑字段，顶层加字段会让两种响应不一致；所以只从 debug.lastScan 出，列表与单查都能拿到。
  // generation 用进程内递增编号 + 短随机，两个实例同一毫秒装配也不会撞号。
  const generation = 'g' + process.pid.toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  let lastScan = null;
  let scanSeq = 0;
  // 0.3.4：卸载标记要在 refresh 上面就声明，refresh 与 dispose 都读它。
  let disposed = false;

  /** 拉一次 id→标题表（失败保持上一份，判档不依赖它）。 */
  async function refreshTitles() {
    try {
      const next = await loadTitles();
      if (next instanceof Map) titles = next;
    } catch {
      /* 保持旧表 */
    }
  }

  function loadState() {
    try {
      const j = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      lastResult = j && typeof j === 'object' ? j : null;
    } catch {
      lastResult = null;
    }
  }

  function publishScan(base, via, t0) {
    if (disposed) return { cancelled: true };
    if (base.rootState === 'sessionRootUnreadable') {
      const at = Date.now();
      const failure = { ok: false, rootState: base.rootState, fileIssues: base.fileIssues };
      // 报告本次失败，保留上份快照和它原来的时间戳。
      lastRootFailure = failure;
      lastScan = { generation, scanId: ++scanSeq, via, at, tookMs: at - t0, scanned: 0, changed: 0, ok: false };
      return failure;
    }
    const guard = readGuardHits(cacheRoot, { days: maxAgeDays });
    const sessions = [];
    for (const r of base.sessions) {
      const h = guard.get(r.id) ?? { loop: 0, sent: 0, cooldownPass: 0, toolHits: 0, toolSuppressed: 0, truncated: 0, fusedTruncated: 0, passed: 0, unknownFuse: 0, dedupPass: 0, folded: 0, foldError: 0, suppressed: 0, total: 0, lastAt: 0 };
      const title = titles.get(r.id) || '';
      const body = r.body;
      sessions.push({
        id: r.id,
        title,
        ws: r.ws,
        size: r.size,
        mtime: r.mtime,
        turns: r.turns,
        level: r.level,
        peak: Number(r.peak.ratio.toFixed(3)),
        peakTurn: r.peak.turn,
        lastRatio: r.last ? Number(r.last.ratio.toFixed(3)) : 0,
        firstConsecutive: r.firstConsecutive,
        hardTurn: r.hard ? r.hard.turn : null,
        rep: r.rep,
        repShort: r.repShort,
        tiny: r.tiny,
        emptyTurn: r.emptyTurn,
        recentTurns: r.recent.turns,
        recentLevel: r.recent.level,
        recentPeak: Number(r.recent.peak.ratio.toFixed(3)),
        recentPeakTurn: r.recent.peak.turn,
        recentRep: r.recent.rep,
        recentRepShort: r.recent.repShort,
        recentTiny: r.recent.tiny,
        recentEmptyTurn: r.recent.emptyTurn,
        ...(body ? { body: {
          turns: body.turns,
          level: body.level,
          peak: Number(body.peak.ratio.toFixed(3)),
          peakTurn: body.peak.turn,
          lastRatio: body.last ? Number(body.last.ratio.toFixed(3)) : 0,
          rep: body.rep,
          repShort: body.repShort,
          tiny: body.tiny,
          recentTurns: body.recent.turns,
          recentLevel: body.recent.level,
          recentPeak: Number(body.recent.peak.ratio.toFixed(3)),
          recentPeakTurn: body.recent.peak.turn,
          recentRep: body.recent.rep,
          recentRepShort: body.recent.repShort,
          recentTiny: body.recent.tiny,
        } } : {}),
        ...(r.jsonlOversizeLines ? { jsonlOversizeLines: r.jsonlOversizeLines } : {}),
        ...(r.stale ? { stale: true } : {}),
        ...(r.diagState ? { diagState: r.diagState, skippedFrames: r.skippedFrames ?? 0 } : {}),
        loop: h.loop,
        sent: h.sent,
        cooldownPass: h.cooldownPass,
        toolHits: h.toolHits ?? 0,
        toolSuppressed: h.toolSuppressed ?? 0,
        // 2026-11-27 0.2.9：与 knight_repeat_stats 逐项对应的档位，前端缺字段按 0。
        guardTruncated: h.truncated ?? 0,
        guardFusedTruncated: h.fusedTruncated ?? 0,
        guardPassed: h.passed ?? 0,
        guardUnknown: h.unknownFuse ?? 0,
        guardTotal: h.total ?? 0,
        // 0.3.5.2 F6：折叠出错单列。前端按真值判断，0 时不显示。
        guardFoldError: h.foldError ?? 0,
        // 0.3.4.1 H-4：净命中（分类器口径），徽章读它，不再另算。
        guardHits: h.hits ?? 0,
        // 0.3.1：时间窗内被排除的「无时间戳」条数（面板可不显示，但数据要能拿到）。
        guardUndated: guard.undatedCount ?? 0,
      });
    }
    const rank = { warn: 0, watch: 1, ok: 2 };
    sessions.sort((a, b) => rank[a.recentLevel] - rank[b.recentLevel] || b.mtime - a.mtime);
    const summary = {
      total: sessions.length,
      warn: sessions.filter((s) => s.level === 'warn').length,
      watch: sessions.filter((s) => s.level === 'watch').length,
      ok: sessions.filter((s) => s.level === 'ok').length,
      recentWarn: sessions.filter((s) => s.recentLevel === 'warn').length,
      recentWatch: sessions.filter((s) => s.recentLevel === 'watch').length,
      recentOk: sessions.filter((s) => s.recentLevel === 'ok').length,
      bodyRecentWarn: sessions.filter((s) => s.body?.recentLevel === 'warn').length,
      bodyRecentWatch: sessions.filter((s) => s.body?.recentLevel === 'watch').length,
    };
    // 0.3.5.1：failed（读不了的会话）与 diagnostics（坏帧/半帧）随快照一起出，
    // 前端与统计工具都读它。以前这两类事被静默吞掉，面板永远是「一切正常」。
    const failedList = base.failed ?? [];
    const diagList = base.diagnostics ?? [];
    // 本轮帧级账（审计 F9）：判「有没有悄悄全量重扫」看它，别看累计值。
    const frameList = base.frames ?? [];
    // 2026-11-29 0.3.5.6（Codex 第四条）：文件级问题（stat 读不了 / 文件名版本不认识）单独一个字段。
    // 不并进 diagnostics：那是「第几帧坏了」，这是「这个文件根本没进来」，混一起前端没法分开计数。
    const issueList = base.fileIssues ?? [];
    const result = { ok: true, at: Date.now(), tookMs: Date.now() - t0, scanned: base.scanned, changed: base.changed, failed: failedList, diagnostics: diagList, frames: frameList, fileIssues: issueList, scannedDirs: base.scannedDirs ?? 0, limitedSessions: base.limitedSessions ?? 0, guardLedger: guard.ledger, rootState: base.rootState, summary, sessions };
    // 2026-11-28 0.3.5.3（Codex 第一条）：卸载闸不能只挡「下一次」，在途的这一轮也要拦住。
    // 已经放下了插件的进程不该再写任何状态文件（宿主卸载/热重载都是这个路径）。
    if (disposed) return { cancelled: true };
    lastResult = result;
    lastRootFailure = null;
    lastScan = { generation, scanId: ++scanSeq, via, at: result.at, tookMs: result.tookMs, scanned: result.scanned, changed: result.changed, ok: true };
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const tmp = statePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(result), 'utf8');
      fs.renameSync(tmp, statePath);
    } catch (e) {
      log('写状态文件失败：' + ((e && e.message) || e));
    }
    return result;
  }

  function scan() {
    if (disposed) return { cancelled: true };
    const t0 = Date.now();
    // 2026-11-28 0.3.2：解压 + 解析 + 每轮汇总挪进 scanSessions（工作线程里也调这一份），
    // 主线程只补「标题」（要宿主 ctx）与「复读台账」（6ms）——两者合计约 6ms，不值得搬。
    const base = scanSessions({ home, maxAgeDays, limit, files, log, now, stallMs, readdirSync: impl.readdirSync });
    return publishScan(base, 'sync', t0);
  }

  // 2026-11-28 0.3.2：工作线程扫描器。懒启动 —— 只有第一次 scanAsync 才拉线程，
  // 巡检关掉的人完全不产生线程。线程崩了 scanAsync 返回 null，调用方退回同步 scan()。
  const workerScanner = createWorkerScanner({ log });

  async function scanAsync() {
    const t0 = Date.now();
    const base = await workerScanner.scan({ home, maxAgeDays, limit, stallMs });
    // R3-10 / t2-F1，2026-12-06：worker 里攒的日志随回包带上来，主线程补记。
    // 函数不能结构化克隆，log 传不进去；不回放的话 worker 路径的「归档名单读失败 /
    // 读会话失败 / 超上限」全丢——同一份 scanSessions 在主线程同步路径是有日志的。
    if (Array.isArray(base?.logs)) {
      for (const line of base.logs) {
        try {
          log(String(line));
        } catch {
          /* 日志失败不影响扫描 */
        }
      }
      delete base.logs;
    }
    // 卸载期间的取消不写快照，也不触发同步兜底。
    if (disposed || base?.cancelled) return { cancelled: true };
    if (!base) return null;
    return publishScan(base, 'async', t0);
  }

  // 2026-11-28 0.3.2：定时 tick 与请求补扫共用这一条入口（Codex 复核建议）。
  // 以前两边各写各的「先调 scanAsync、失败退回 scan」，改一处漏一处就会分叉。
  //
  // 2026-11-28 0.3.4（Codex 复核追加两条，均已实测复现）：
  // ①in-flight 必须收在引擎层。HTTP handler 那段 inflight 只合并请求，拦不到定时 tick
  //   （tick 不经 handler）——同一引擎连调两次 refresh 会各起一轮，白扫一遍全盘。
  // ②卸载后不能退回同步。以前 dispose 把挂起请求 resolve(null)，refresh 见 null 以为线程坏了，
  //   于是同步扫 6.2 秒并把快照写脏；现在取消返回 via:'cancelled'，直接停手。
  //
  // 2026-11-28 0.3.4.1（五路审计 H3，Codex 复核同样指出）：
  // ③**线程不可用时不再无条件同步扫**。以前最后一行是
  //   `return { via:'sync', result: doScan() }`，只要 scanAsync 返回 null（退避期/崩溃/terminated）
  //   就在主线程全量扫，实测 12626ms / 60 会话 —— 线程刚崩的那几轮每轮都卡十几秒。
  //   而 README:29 与 :80 都写着「默认不自动回同步」「同步兜底默认关闭」，
  //   那个开关（sessionHealthFallbackScan）只喂给请求 handler，管不到这条路。
  //   现在改成：退避期返回 via:'degraded' + 旧快照，由前端显示「巡检暂不可用」；
  //   同步扫描只留给显式的兼容入口（manualSyncScan），不再自动触发。
  // 返回值 via：'async' 线程扫完 / 'sync' 显式同步（仅 manualSyncScan）/
  //            'degraded' 线程不可用但保留旧快照 / 'cancelled' 已卸载，什么都没做。
  let refreshing = null;
  let coalescedRefresh = 0;
  let refreshCount = 0;
  let lastRefresh = null;
  // 降级状态：前端据此显示「巡检暂不可用」而不是无限转圈。
  let degradedSince = 0;
  let lastOkAt = 0;
  let degradeReason = '';

  const doScanAsync = typeof impl.scanAsync === 'function' ? impl.scanAsync : scanAsync;
  const doScan = typeof impl.scan === 'function' ? impl.scan : scan;

  /** 线程池的退避状态（拿不到就当没有：老版本或测试替身）。 */
  function workerState() {
    try {
      return workerScanner.stats?.() ?? null;
    } catch {
      return null;
    }
  }

  async function runRefresh(trigger) {
    const r = typeof doScanAsync === 'function' ? await doScanAsync() : null;
    // 2026-11-28 0.3.5.3（Codex 第一条）：第二道闸。替换过的扫描实现（impl 注入 / 测试替身）
    // 不会自己判 disposed，这里必须复查一遍，否则「卸载后仍在跑」在最需要拦的路径上漏掉。
    if (disposed) return { via: 'cancelled', trigger, result: null };
    if (r && r.cancelled) return { via: 'cancelled', trigger, result: null };
    if (r?.rootState === 'sessionRootUnreadable') {
      return { via: 'degraded', trigger, result: null, reasonCode: r.rootState };
    }
    if (r) {
      degradedSince = 0;
      degradeReason = '';
      lastOkAt = Date.now();
      return { via: 'async', trigger, result: r };
    }
    // 线程不可用：不自动同步扫。保留旧快照，把降级状态显式交给调用方。
    const ws = workerState();
    if (!degradedSince) degradedSince = Date.now();
    degradeReason = (ws && ws.lastError) || '工作线程不可用';
    return {
      via: 'degraded',
      trigger,
      result: null,
      degradedSince,
      lastOkAt,
      retryInMs: ws ? Math.max(0, Number(ws.nextAttemptAt || 0) - Date.now()) : 0,
      reasonCode: ws && ws.failures > 0 ? 'worker_backoff' : 'worker_unavailable',
    };
  }

  /**
   * 刷新入口。并发调用合并到同一个 Promise（coalescedRefresh 记合并次数）。
   * 已卸载直接返回 cancelled，不扫、不写盘。
   */
  function refresh(trigger = 'manual') {
    if (disposed) return Promise.resolve({ via: 'cancelled', trigger, result: null });
    if (refreshing) {
      coalescedRefresh += 1;
      return refreshing;
    }
    refreshCount += 1;
    refreshing = (async () => {
      try {
        const out = await runRefresh(trigger);
        lastRefresh = { trigger, via: out.via, at: Date.now(), ok: out.via !== 'cancelled' && out.via !== 'degraded' };
        return out;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  /** 卸载：先置标记（refresh 立刻停手），再收线程。 */
  function dispose() {
    disposed = true;
    workerScanner.dispose();
  }

  loadState();
  return {
    scan,
    scanAsync,
    refresh,
    dispose,
    build: () => lastResult,
    rootFailure: () => lastRootFailure,
    statePath,
    refreshTitles,
    titleCount: () => titles.size,
    lastScan: () => lastScan,
    generation: () => generation,
    // 0.3.4 诊断：in-flight 是否在跑、合并过几次、每轮走的哪条路。
    refreshStats: () => ({ inflight: refreshing !== null, coalesced: coalescedRefresh, count: refreshCount, last: lastRefresh, disposed, worker: workerScanner.stats?.() ?? null }),
  };
}

/**
 * 快照新鲜度阈值兜底值：超过它就当作过期 → 排队后台刷新（不再同步扫）。
 *
 * 2026-11-28 0.3.1（Codex 复核）：以前这里写死 60 秒，而后台是 5 分钟一轮——
 * 页面开着时每 60 秒就会判一次过期、排一次后台刷新，等于用前端轮询替后台定时器打工。
 * 现在默认跟随巡检周期（healthStaleMs），这个常量只作为拿不到配置时的兜底。
 */
export const HEALTH_STALE_MS = 60_000;

/**
 * 快照新鲜度阈值：**一个完整巡检周期 + 迟到余量**。
 *
 * 2026-11-28 0.3.1 第一版写成「周期的 0.8 倍减 15 秒」（默认 225 秒），被 Codex 复核否掉：
 * 定时器周期 300 秒，而页面在第 240 秒轮询时快照已超 225 秒 → 判过期 → 排一次后台 scan，
 * 等于让前端抢在定时器前面触发刷新，并发合并只合并请求端、压根管不到定时 tick。
 * 阈值必须 ≥ 周期，否则「过期」就不是「定时器没按时来」，而是「还没到点」。
 *
 * 现在取周期 + slack（默认 60 秒，允许一次定时调度迟到），下限 45 秒（周期被配得极短时兜底）。
 */
export function healthStaleMs(cfg, intervalMs) {
  const period = Number.isFinite(intervalMs) ? intervalMs : healthIntervalMs(cfg);
  const slack = 60_000;
  // 周期本身顶到上限时 period + slack 会越过位宽，阈值跟着收敛（否则调试面板里
  // 会显示一个比定时器还离谱的数）。
  // T4-06，2026-12-06：period 已保证有限，第三参（曾是 360_000）永远命中不了，删掉。
  return clampIntervalMs(Math.max(45_000, period + slack), 45_000);
}

/**
 * 同步兜底阈值：10 分钟。为什么是 10 分钟（不是拍脑袋）：
 *   - 后台定时器默认 5 分钟一轮（healthIntervalMs，下限 60 秒），正常两轮之间快照最老约
 *     5 分钟 + 一次扫描耗时（首次冷启动实测 6.3 秒）；
 *   - 10 分钟 = 两个定时器周期，只有真的漏了两轮（休眠唤醒、时钟跳变、进程挂起后恢复）
 *     才会命中，平峰期永远走不到同步分支；
 *   - 反过来若取 60 秒：前端 60 秒轮询每次都会判过期，等于把同步扫盘原封不动搬回来，
 *     本次「巡检移出请求路径」直接作废。
 */
export const HEALTH_FALLBACK_MS = 10 * 60_000;

/** 兜底阈值（毫秒），可被配置 sessionHealthFallbackMinutes 覆盖；下限 60 秒。 */
export function healthFallbackMs(cfg) {
  const raw = Number(cfg?.sessionHealthFallbackMinutes ?? 10);
  // 0 是合法值（原语义：0 分钟 → 落 60 秒下限），负数/NaN 才回默认 10 分钟。
  const minutes = Number.isFinite(raw) && raw >= 0 ? raw : 10;
  // 同一个上限病（审查 H1 时一并对齐）：这个值只参与比较、不进 setInterval，
  // 但超过位宽上限后 staleMs 也会溢出成怪异数字，一并收敛。
  // T4-06，2026-12-06：minutes 已保证有限，第三参（曾是 600_000）永远命中不了，删掉。
  return clampIntervalMs(minutes * 60_000, 60_000);
}

/**
 * 会话健康 HTTP 处理器（2026-11-28 0.3.0：巡检移出请求同步路径）。
 *
 * 病灶：旧实现在 GET 里 `if (!result || age > 60_000) result = engine.scan()`，
 * 前端每 60 秒轮询一次 → 每次都过期 → 每次都在请求线程里同步扫盘（冷启动实测 6331ms）。
 *
 * 新约定：
 *   1. 请求路径只返回 engine.build() 的**已有快照**，绝不在这里同步扫；
 *   2. 快照缺失/过期 → 排一次后台刷新（fire-and-forget；用 defer 把 scan 推到响应之后，
 *      并发请求共用同一个 inflight，正在扫就不再起第二次），立即返回快照或 {pending:true}；
 *   3. 兜底：有快照但距今超过 fallbackMs 且当前无扫描在跑 → 同步补扫一次。这条专门对付
 *      「休眠/时钟跳变后定时器迟滞」，由 fallbackEnabled 控制（配置 sessionHealthFallbackScan，默认关）。
 *      无快照（首次）不走兜底——注册时已经 void tick() 立即扫过一次，让首屏等 6 秒才是要消灭的体验。
 *
 * @param {{engine:{build:Function,scan:Function}, enabled?:Function, fallbackEnabled?:Function|boolean,
 *   staleMs?:number, fallbackMs?:number, now?:Function, log?:Function, defer?:Function, debug?:Function}} opts
 * @returns {Function} async (req,res) 处理器；另挂 stats / isRefreshing / whenIdle / refreshInBackground。
 */
export function createHealthRequestHandler({
  engine,
  enabled = () => true,
  fallbackEnabled = () => false,
  staleMs = HEALTH_STALE_MS,
  fallbackMs = HEALTH_FALLBACK_MS,
  now = () => Date.now(),
  log = () => {},
  defer,
  debug,
} = {}) {
  const stats = { requests: 0, background: 0, coalesced: 0, sync: 0 };
  const ms = (v, def) => {
    const n = typeof v === 'function' ? Number(v()) : Number(v);
    return Number.isFinite(n) && n > 0 ? n : def;
  };
  // 推后到响应之后再扫：scan 是同步的，放在请求里就会堵住返回。
  const schedule =
    typeof defer === 'function'
      ? defer
      : (fn) => {
          if (typeof setImmediate === 'function') setImmediate(fn);
          else setTimeout(fn, 0);
        };
  let inflight = null;
  // 0.3.4：tick 不经 handler，只看这里的 inflight 会漏判「引擎里正有一轮在跑」。
  // 两者取或：请求自己排的 + 引擎层共享的（引擎 refresh 本身已合并）。
  const engineBusy = () => {
    try {
      return engine?.refreshStats?.()?.inflight === true;
    } catch {
      return false;
    }
  };
  const isRefreshing = () => inflight !== null || engineBusy();
  const whenIdle = () => inflight || Promise.resolve();
  const fallbackOn = () => (typeof fallbackEnabled === 'function' ? fallbackEnabled() !== false : fallbackEnabled !== false);

  /** 排一次后台刷新（并发合并：已有一个在跑就复用，不重复起）。 */
  function refreshInBackground() {
    if (inflight) {
      stats.coalesced += 1;
      return inflight;
    }
    if (!enabled()) return null;
    stats.background += 1;
    inflight = new Promise((resolve) => {
      schedule(async () => {
        try {
          // 2026-11-28 0.3.2：后台刷新与定时 tick 共用同一条 refresh 入口。
          // 0.3.4：真正合并靠引擎层的 refreshing（请求与 tick 都会命中同一个 Promise），
          // 这里的 inflight 只负责「请求自己别连排两次」。
          if (typeof engine.refresh === 'function') await engine.refresh('request');
          else engine.scan();
        } catch (e) {
          log('后台刷新失败：' + ((e && e.message) || e));
        } finally {
          inflight = null;
          resolve(true);
        }
      });
    });
    return inflight;
  }

  const handler = async (req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') return send(405, { ok: false, error: 'method-not-allowed' });
    stats.requests += 1;
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const want = url.searchParams.get('sessionId');
      const dbg = typeof debug === 'function' ? debug() || {} : {};
      dbg.backend = { requests: stats.requests, background: stats.background, coalesced: stats.coalesced, sync: stats.sync, refreshing: isRefreshing() };
      // R3-13 / t2-F9，2026-12-06：引擎卸载后旧 handler 还会走 fallback/scan 分支，
      // 一路把 result 置 null，最后返回 pending:true —— 卸载是终态，不是「首轮还没扫完」。
      // 这里直接短路成空态：不再排队刷新、不再等一个永远不会来的快照。
      let engineDisposed = false;
      try {
        engineDisposed = engine?.refreshStats?.()?.disposed === true;
      } catch {
        /* 替身没有 refreshStats：按未卸载处理 */
      }
      if (engineDisposed) {
        return send(200, {
          ok: true, at: 0, disposed: true, pending: false, stale: true, scanning: false,
          syncScanned: false, rootState: null, session: null, missing: 'disposed',
          summary: { total: 0, warn: 0, watch: 0, ok: 0 }, sessions: [], debug: dbg,
        });
      }
      let result = engine.build();
      let rootFailure = engine.rootFailure?.();
      let stale = false;
      let syncScanned = false;
      if (enabled()) {
        const age = result ? now() - Number(result.at || 0) : Infinity;
        stale = !result || age > ms(staleMs, HEALTH_STALE_MS);
        // 故障期间由巡检定时器重试，避免每次页面请求都重扫读不了的目录。
        if (stale && !rootFailure) {
          if (result && age > ms(fallbackMs, HEALTH_FALLBACK_MS) && fallbackOn() && !isRefreshing()) {
            // 兜底：定时器真的迟了（休眠/时钟跳变），这一次同步补扫；否则请求会一直拿到旧数。
            const scanned = engine.scan();
            rootFailure = engine.rootFailure?.();
            // 2026-12-06（审查 M-03）：engine 已 dispose 时 scan() 返回 {cancelled:true}，
            // 它不是快照。以前直接赋给 result，下面 result.sessions.find / {...result} 会抛错，
            // 单查落 500、列表返回缺 sessions/summary 的畸形 200。按「这轮没拿到快照」处理，
            // 走下面的 !result 分支（200 + sessions:[] + summary）。
            if (scanned?.cancelled) result = null;
            else if (!rootFailure) result = scanned;
            syncScanned = true;
            stats.sync += 1;
            // 补扫完快照就是新的，别把"过期"标在新数据上
            stale = !result || now() - Number(result.at || 0) > ms(staleMs, HEALTH_STALE_MS);
          } else {
            refreshInBackground();
          }
        }
      }
      // pending 只在「巡检开着、但还没有任何快照」时成立：巡检关掉是「没有数据」，不是「加载中」，
      // 前端据此区分转圈与 —，两者不能混。
      const state = {
        pending: !result && !rootFailure && enabled(),
        stale: stale || !!rootFailure,
        scanning: isRefreshing(),
        syncScanned,
        rootState: rootFailure?.rootState ?? result?.rootState ?? null,
      };
      const rootIssues = rootFailure?.fileIssues ?? [];
      if (!result) {
        const issues = rootFailure ? { fileIssues: rootIssues } : {};
        const data = want && rootFailure
          ? { session: null, missing: rootFailure.rootState }
          : { sessions: [] };
        return send(200, { ok: true, at: 0, ...state, summary: { total: 0, warn: 0, watch: 0, ok: 0 }, ...data, ...issues, debug: dbg });
      }
      if (want) {
        const hit = result.sessions.find((s) => s.id === want) ?? null;
        // 2026-11-29 0.3.5.7（Codex 复核第四条）：单查以前只回 session，会话不在列表里时
        // 「宿主没有这个会话」与「文件名版本不认识」回的是同一个 null，前端分不出来。
        // 这里带上该会话的文件级诊断，并用 missing 说明三态：notFound / unsupportedFormat / readError。
        const issues = Array.isArray(result.fileIssues) ? result.fileIssues.filter((x) => x && x.id === want) : [];
        // 读文件阶段出错（open/read EACCES 等）不进 fileIssues，而是进 failed 摘要——它是会话级失败。
        // 单查若只看 fileIssues，这类会话仍会回 notFound，跟「根本没这个会话」混在一起。
        const failedHit = Array.isArray(result.failed) ? result.failed.find((x) => x && x.id === want) : null;
        const missing = hit
          ? null
          : rootFailure
            ? rootFailure.rootState
            : issues.length
              ? issues[0].kind
              : failedHit
                ? String(failedHit.reasonCode || 'readError')
                : 'notFound';
        return send(200, { ok: true, at: result.at, summary: result.summary, session: hit, fileIssues: [...rootIssues, ...issues], limitedSessions: result.limitedSessions ?? 0, guardLedger: result.guardLedger, missing, ...state, debug: dbg });
      }
      const issues = rootFailure ? { fileIssues: [...rootIssues, ...(result.fileIssues ?? [])] } : {};
      return send(200, { ...result, ...issues, ...state, debug: dbg });
    } catch (e) {
      return send(500, { ok: false, error: String((e && e.message) || e) });
    }
  };
  handler.stats = stats;
  handler.isRefreshing = isRefreshing;
  handler.whenIdle = whenIdle;
  handler.refreshInBackground = refreshInBackground;
  return handler;
}

/**
 * 落盘日志器：与 index.js 的 makeLogger 同文件、同格式（R3-13 / t2-F5，2026-12-06）。
 * 为什么不在 health.js 里直接要一个 log：插件入口只把 log 传给复读拦截那几个模块，
 * 会话健康的 log 一直是 console.log，重启就没了。这里自建一份，轮转口径与
 * knight-health-tick.log 一致（>2MB 挪成 .1，失败则截断），主文件永远有界。
 * 轮转检查 30 秒节流：告警可能每轮几十条，不该每条都 stat。
 */
export function createHealthLog(cacheDir, wsDir) {
  const dir = cacheDir || path.join(wsDir || process.cwd(), '.cache');
  const file = path.join(dir, 'mmy-knight.log');
  let lastRotateAt = 0;
  return (msg) => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const now = Date.now();
      if (now - lastRotateAt > 30_000) {
        lastRotateAt = now;
        try {
          if (fs.statSync(file).size > 2 * 1024 * 1024) {
            try {
              fs.renameSync(file, file + '.1');
            } catch {
              fs.writeFileSync(file, '');
            }
          }
        } catch {
          /* 文件还不存在：直接追加 */
        }
      }
      fs.appendFileSync(file, '[' + new Date(now).toISOString() + '] ' + msg + '\n', 'utf8');
    } catch {
      /* 诊断日志失败不能影响巡检 */
    }
  };
}

/**
 * 巡检间隔（毫秒）。
 * 2026-11-27 P2 修：原式是 Math.max(60, 分钟) * 60000 —— 60 被当成分钟再乘 60000，
 * 默认 5 分钟的巡检实际变成 60 分钟一次。下限 60 秒应作用在毫秒上。
 */
export function healthIntervalMs(cfg) {
  const raw = cfg?.sessionHealthMinutes;
  // 2026-11-30 0.3.8（审查 H1）：以前只用 Math.max 兜下限，没有上限。
  // minutes ≥ 35792 时 minutes * 60000 超过 2^31-1，Node 的 setInterval 会打印
  // TimeoutOverflowWarning 并把延迟**强制截成 1 毫秒**（实测 minutes=35792 →
  // 2147520000 → effective delay 1），健康巡检从「每 5 分钟一次」变成空转。
  // 缺省/空值/0 按 5 分钟；负数兜到 60 秒下限；存量配置不经
  // schema 校验也能被这一层夹住。
  const minutes = Number(raw ?? 5) || 5;
  // T4-06，2026-12-06：minutes 已保证有限，第三参（曾是 300_000）永远命中不了，删掉。
  return clampIntervalMs(minutes * 60_000, MIN_HEALTH_INTERVAL_MS);
}

/**
 * 挂进插件：装配后立刻扫一次（重启后马上有数据），10 秒后再补一次绕开宿主定时器迟滞，
 * 之后每 N 分钟一次；定时器与首次的 setTimeout 都在 ctx.effect 里清理，且 unref。
 * 同时注册 /api/mmy-knight/session-health（webServer 是可选能力，缺就跳过）。
 */
export function registerSessionHealth(ctx, cfg, wsDir, cacheDir = '') {
  // 2026-11-28 0.3.5.2：观察窗与定时器必须同一个装配值（下面那段注释说了为什么），
  // 所以周期先算出来，引擎装配时就把 stallMs 定死。
  const intervalMs = healthIntervalMs(cfg);
  // 2026-12-06（审查 F10）：会话数上限可配（缺省 60）；超限由 tick 显式告警，
  // 避免被截断的会话毫无声息地消失。
  // R3-13 / t2-F7，2026-12-06：sessionHealthLimit 的 config schema 由 r4 补（config.js + client.js），
  // 这里保持「读得到就用、读不到用 60」，limit 至少 1（0 个会话没有意义）。
  const limit = Math.max(1, Number(cfg?.sessionHealthLimit) || 60);
  // R3-13 / t2-F8，2026-12-06：0 是合法配置（= 不限天龄，listSessionFiles 按 maxAgeDays>0 分流）；
  // 旧写法 ||3 把 0 静默抬成 3。只有 NaN / 非数字才兜回默认 3，负数夹到 0。
  const sessionHealthDays = () => {
    const n = Number(cfg?.sessionHealthDays);
    return Number.isFinite(n) ? Math.max(0, n) : 3;
  };
  // R3-13 / t2-F5，2026-12-06：tick 的「超上限 / 扫描摘要」告警必须落盘，不能只 console.log。
  const fileLog = createHealthLog(cacheDir, wsDir);
  const log = (m) => {
    console.log('[mmy-knight] 会话健康：' + m);
    fileLog(m);
  };
  const engine = createSessionHealth({
    wsDir,
    cacheDir,
    log,
    // 2026-12-06（审查 F8）：负数 / NaN 都夹回默认 3；-5 天会让 cutoff 落到未来、
    // 把所有会话都滤掉，而面板只表现为「突然全空」。
    maxAgeDays: sessionHealthDays(),
    limit,
    // 尾停观察窗 = 实际巡检周期，与下面的定时器同一个值。
    stallMs: intervalMs,
    loadTitles: () => loadSessionTitles(ctx, process.env.DSH_HOME || path.join(os.homedir(), '.dsh')),
  });
  const enabled = () => Number(cfg?.sessionHealthEnabled ?? 1) !== 0;
  // 2026-11-28 0.3.1：周期在装配期读一次定死。setInterval 装配时只读一次，
  // 若过期阈值每次现读 cfg，改设置后会出现「阈值跟新周期、定时器还按旧周期」的脱节；
  // 两边用同一个装配值，改周期要重载插件才生效——这与定时器的实际行为一致。
  // （intervalMs 已在装配引擎前算好，这里不再重算。）

  let ticks = 0;
  let lastTickError = '';
  const tick = async () => {
    if (!enabled()) return;
    ticks += 1;
    try {
      const tickLogPath = path.join(cacheDir || path.join(wsDir, '.cache'), 'knight-health-tick.log');
      // 2026-12-06（审查 F9）：每轮一行、无轮转 = 无界增长。超过 512KB 挪成 .1（只留一代），
      // 重命名失败就截断，保证主文件永远有界。
      try {
        if (fs.statSync(tickLogPath).size > 512 * 1024) {
          try {
            fs.renameSync(tickLogPath, tickLogPath + '.1');
          } catch {
            fs.writeFileSync(tickLogPath, '');
          }
        }
      } catch {
        /* 文件还不存在：直接追加 */
      }
      fs.appendFileSync(tickLogPath, new Date().toISOString() + ' tick=' + ticks + '\n');
    } catch {
      /* 日志写不进不影响巡检 */
    }
    try {
      await engine.refreshTitles();
    } catch (e) {
      lastTickError = 'titles: ' + ((e && e.message) || e);
    }
    try {
      // 2026-11-28 0.3.2：解压+解析走工作线程；线程不可用时**不自动同步扫**（见 runRefresh），
      // 只保留旧快照并把降级原因交给调用方——同步兜底只由请求路径按开关决定。
      // 这里是兜底路径，不是常规路径。
      const { via, result: r, reasonCode } = await engine.refresh('tick');
      // 0.3.4：卸载后的取消不是错误，别在日志里报「线程不可用」骗人。
      if (via === 'cancelled') return;
      // 0.3.4 起 refresh 只有 async / degraded / cancelled 三条通道，'sync' 已不存在。
      lastTickError = '';
      if (!r) {
        lastTickError = reasonCode === 'sessionRootUnreadable' ? '会话目录读取失败' : '本轮没有拿到扫描结果';
        return;
      }
      const { recentWarn, recentWatch, bodyRecentWarn, bodyRecentWatch } = r.summary;
      if (Number(r.limitedSessions) > 0) {
        log('会话数超过上限 ' + limit + '，本轮只纳入 ' + r.scanned + ' 个，另有 ' + r.limitedSessions + ' 个未纳入');
      }
      if (recentWarn || recentWatch || bodyRecentWarn || bodyRecentWatch) {
        log('扫描 ' + r.scanned + ' 个（解 ' + r.changed + ' 个）→ 近期思考 warn ' + recentWarn
          + ' / watch ' + recentWatch + '；正文 warn ' + bodyRecentWarn + ' / watch ' + bodyRecentWatch);
      }
    } catch (e) {
      lastTickError = String((e && e.message) || e);
      log('巡检失败 ' + lastTickError);
    }
  };
  // 注册后立刻跑一次：重启后马上有一份新数据，也绕开「定时器在某些宿主里不触发」的死角
  void tick();
  const first = setTimeout(tick, 10_000);
  first.unref?.();
  let timer = setInterval(tick, intervalMs);
  timer.unref?.();
  // 2026-11-27 P2 修：只 unref 不清理，插件被卸载/重载时定时器会叠加。
  // 正确写法照 schedule-retry.js:39 —— effect 传的是「返回清理函数的函数」，
  // 装配期只注册不执行，清理时才跑；以前误把 clearInterval 直接塞进 effect，
  // 才会出现「刚设好就被清掉」的假象。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      clearTimeout(first);
      clearInterval(timer);
      // 引擎由插件持有，webServer 路由重绑时只注销路由。
      try {
        engine.dispose?.();
      } catch {
        /* 卸载期报错不影响别的插件 */
      }
    }, 'dsh-mmy-knight: session health timer');
  } else {
    process.once('exit', () => clearInterval(timer));
  }

  try {
    ctx.inject(['webServer'], (httpCtx) => {
      httpCtx.effect(() => {
        // 2026-11-28 0.3.0：请求路径只读快照，扫描全部交给后台（含可配置的同步兜底）。
        const handler = createHealthRequestHandler({
          engine,
          enabled,
          fallbackEnabled: () => Number(cfg?.sessionHealthFallbackScan ?? 0) !== 0,
          // 2026-11-28 0.3.1：新鲜度跟随巡检周期，不再固定 60 秒（Codex 复核指出）。
          // 阈值用装配期定死的周期算，跟 setInterval 用的是同一个数字。
          staleMs: () => healthStaleMs(cfg, intervalMs),
          fallbackMs: () => healthFallbackMs(cfg),
          debug: () => ({
            enabled: enabled(),
            maxAgeDays: sessionHealthDays(),
            home: String(process.env.DSH_HOME || ''),
            ticks,
            lastTickError,
            titles: engine.titleCount(),
            fallbackScan: Number(cfg?.sessionHealthFallbackScan ?? 0) !== 0,
            fallbackMs: healthFallbackMs(cfg),
            staleMs: healthStaleMs(cfg, intervalMs),
            intervalMs,
            // 0.3.3：最后一轮扫描的诊断元数据（快照顶层不加字段，两条响应路径都从这里读）。
            lastScan: typeof engine.lastScan === 'function' ? engine.lastScan() : null,
            generation: typeof engine.generation === 'function' ? engine.generation() : null,
            // 0.3.4：刷新通道状态（tick 与请求共享的 in-flight、合并次数、线程退避）。
            refresh: typeof engine.refreshStats === 'function' ? engine.refreshStats() : null,
          }),
        });
        const disposer = httpCtx.webServer.register({ kind: 'exact', path: '/api/mmy-knight/session-health', handler });
        return () => {
          try {
            disposer?.();
          } catch {
            /* 卸载期报错不影响别的插件 */
          }
        };
      });
    });
  } catch (e) {
    console.log('[mmy-knight] 会话健康：路由注册跳过（' + ((e && e.message) || e) + '）');
  }

  console.log('[mmy-knight] 会话健康巡检已装备（启用时立即扫描，10 秒后补扫，之后每 ' + intervalMs + ' 毫秒调度一次；只记录不拦截）');
  return engine;
}
