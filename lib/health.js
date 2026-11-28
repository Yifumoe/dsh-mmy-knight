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

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
/** 工作区根：lib/health.js → dsh-mmy-knight → 上一层（profile 里是 symlink，路径即源码位置）。 */
export function defaultWsDir() {
  return path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
}

export const MIN_LINES = 50;
export const RATIO_WARN = 0.15;
export const RATIO_HARD = 0.25;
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
// 容量单位 = turns 数 + 每一轮逐句计数 Map 的大小累加（不是条目数 × 常数：
// st.turns 是 Map<turn,{lines,short,total,cnt}>，cnt 又是 Map<word,count>，单会话随轮数线性增长）。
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

/** 会话目录：$DSH_HOME/sessions/<workspace>/<sessionId>/session.v4.jsonl.zstd */
function sessionRoot(home) {
  return path.join(home || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions');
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
 * @returns {Array} 原返回数组；另挂两个**非枚举**属性：
 *   .fileIssues 文件级问题（每条 {id, ws, file, kind, reasonCode, code, message}，格式那条多 name/version/expected）
 *   .scannedDirs 扫到几个「当前版本文件存在」的会话目录（分母，用来区分「真没有会话」与「全都不认」）
 *   为什么非枚举：数组既有语义（forEach / map / 逐字段 deepEqual）一个字都不能变。
 */
export function listSessionFiles(home, { maxAgeDays = 3, limit = 60, diagnostics, statSync = fs.statSync } = {}) {
  const root = sessionRoot(home);
  // 文件级问题（读不了 / 格式不认识）。帧级诊断在 scanSessions 的 diagnostics 里，两码事。
  const issues = Array.isArray(diagnostics) ? diagnostics : [];
  /** 扫到几个当前版本文件存在的会话目录（不含格式不认、不含读不了）。 */
  let dirs = 0;
  /** 收口：把文件级问题与分母挂到返回数组上（非枚举，不改数组既有语义）。 */
  const finish = (list) => {
    Object.defineProperty(list, 'fileIssues', { value: issues, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(list, 'scannedDirs', { value: dirs, enumerable: false, configurable: true, writable: true });
    return list;
  };
  if (!fs.existsSync(root)) return finish([]);
  const cutoff = Date.now() - maxAgeDays * 86400000;
  const out = [];
  for (const ws of fs.readdirSync(root)) {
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
      entries = fs.readdirSync(wsDir);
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
  return finish(out.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit));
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
 *   → readFileSync(fd) 读同一 fd → 再 fstatSync 复核 → closeSync
 * 复核只用一条：读到的字节是否短于首见尺寸。短了 = 两次 fstat 之间被截短过，整份重读；
 * 长了（纯追加，活跃会话的常态）不算问题——按首见尺寸截断，前缀与记下的 size 仍出自同一个 fd。
 * 为什么不用「ctimeMs 变没变」判复用：Windows 上追加也会刷新 ctime，那样每轮都得整份重读。
 *
 * @param {string} file
 * @param {object} [opts]
 * @param {(st:object)=>boolean} [opts.wantBytes] 拿到首见身份后决定要不要读字节（返回 false 则 buf 为 null）
 * @param {number} [opts.attempts] 并发改写时整份重读的次数上限
 * @returns {{buf:Buffer|null,size:number,mtimeMs:number,ctimeMs:number,ino:number}}
 */
export function readSessionFile(file, { wantBytes = () => true, attempts = 2 } = {}) {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    let fd = -1;
    try {
      fd = fs.openSync(file, 'r');
      const st1 = fs.fstatSync(fd);
      if (!wantBytes(st1)) {
        // 快路径：只取身份，零字节 IO。unchanged 判定与「读多少」用的是同一套 fd 语义。
        return { buf: null, size: st1.size, mtimeMs: st1.mtimeMs, ctimeMs: st1.ctimeMs, ino: st1.ino };
      }
      const raw = fs.readFileSync(fd);
      // 只有「读到的比首见尺寸还短」才算不同源：说明两次操作之间文件被截短过。
      // 纯追加（读到的更长）不算问题——按首见尺寸截断，前缀与记下的 size 仍出自同一个 fd、同一个版本。
      // 活跃会话本来就在被追加，若把「变长」也判成要重读，等于每轮都整份重解，还会把正常写入误报成读失败。
      if (raw.length < st1.size) {
        lastError = new Error('读会话时文件被截短，重读');
        continue;
      }
      const buf = raw.length === st1.size ? raw : raw.subarray(0, st1.size);
      return { buf, size: st1.size, mtimeMs: st1.mtimeMs, ctimeMs: st1.ctimeMs, ino: st1.ino };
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
export function decodeFrames(buf, from) {
  // 2026-11-28 0.3.5.3（Codex 第四条）：多记一个 tailLen —— 尾部未完成区占的字节数。
  // 判停要看它有没有变长，只比 tailOffset 分不出「尾帧在慢慢长」和「真停住」。
  const diag = { state: 'ok', skippedFrames: 0, tailOffset: 0, tailBytes: 0, tailLen: 0, decodedFrames: 0 };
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
    if (from === 0) {
      diag.state = 'noFrames';
      diag.tailOffset = 0;
      diag.tailBytes = 0;
      diag.tailLen = buf.length;
    }
    return { text: '', next: buf.length, diag };
  }
  const parts = [];
  let next = buf.length;
  let sawTailStop = false;
  for (let k = 0; k < starts.length; k++) {
    const start = starts[k];
    const end = k + 1 < starts.length ? starts[k + 1] : buf.length;
    try {
      parts.push(zlib.zstdDecompressSync(buf.subarray(start, end)));
      diag.decodedFrames += 1;
    } catch {
      if (k === starts.length - 1) {
        // 最后一帧还没写完：停在这一帧头，下次从这儿重来。这是「尾部未完成」，不是坏帧。
        next = start;
        sawTailStop = true;
        break;
      }
      // 中间坏帧：先记账，别让一个坏帧挡住后面全部
      diag.skippedFrames += 1;
    }
  }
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

/** 空统计结构。2026-11-28 0.3.2：导出供工作线程（lib/health-worker.js）复用同一份实现。 */
export function blankStat() {
  return { turns: new Map(), tail: '', lastTurn: 0 };
}

/** 把一段 JSONL 文本按轮累积到 stat（跨调用的半行先存 tail，下次拼上）。 */
export function ingest(text, st) {
  if (!text) return;
  const all = (st.tail || '') + text;
  const lines = all.split('\n');
  // 末段没有换行符 = 可能被切了一半，留着下次
  st.tail = lines.pop() ?? '';
  let cur = st.lastTurn || 0;
  for (const line of lines) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const type = e?.type;
    if (type === 'turn/start') {
      const t = e?.data?.turn;
      if (typeof t === 'number') cur = t;
      continue;
    }
    if (type !== 'assistant/message') continue;
    const blocks = e?.data?.message?.content;
    if (!Array.isArray(blocks)) continue;
    const t = typeof e?.data?.turn === 'number' ? e.data.turn : cur;
    // 空答复计数（2026-11-13 加）：把 [] / {} 当正文输出、同时还挂着工具调用 = 自认「已结束」却继续跑的死循环
    let empty = 0;
    for (const b of blocks) {
      if (b && b.type === 'text' && typeof b.text === 'string') {
        const s = b.text.trim().replace(/\s+/g, '');
        if (!s || s === '[]' || s === '{}' || s === 'null') empty += 1;
      }
    }
    if (empty) {
      const re = st.turns.get(t) ?? { lines: 0, short: 0, total: 0, cnt: new Map() };
      re.empty = (re.empty || 0) + empty;
      st.turns.set(t, re);
    }
    let rtxt = '';
    for (const b of blocks) {
      if (b && b.type === 'reasoning' && typeof b.text === 'string') rtxt += b.text + '\n';
    }
    if (!rtxt.trim()) continue;
    const row = st.turns.get(t) ?? { lines: 0, short: 0, total: 0, cnt: new Map() };
    for (const ln of rtxt.split('\n')) {
      const s = ln.trim();
      if (!s) continue;
      row.lines += 1;
      if (s.length <= 2) row.short += 1;
      // 单字行口癖（2026-11-21 加）：去掉标点后只剩 1 个字（「跑。」「写。」），
      // 分句计数会因 n.length<2 跳过，单独记一笔（31407479 的 T22 就是这种）。
      const bare = s.replace(/[\s，。、！？,.!?"'“”‘’《》()（）:：;；\-—…]/g, '');
      // 只算中文单字：代码块里的 } + - 也是 1 字符，不能当口癖（T2 实测有 17 个这种）。
      if (bare.length === 1 && /[\u4e00-\u9fa5]/.test(bare)) row.tiny = (row.tiny || 0) + 1;
      // 分句级计数：整行复读时短行占比可能很低，但同一句会反复出现上百次
      for (const raw of s.split(/[。！？!?；;]/)) {
        const n = raw.replace(/[\s，。、！？,.!?"'“”‘’《》()（）:：;；\-—…]/g, '');
        if (n.length < 2) continue;
        row.total += 1;
        row.cnt.set(n, (row.cnt.get(n) || 0) + 1);
      }
    }
    st.turns.set(t, row);
  }
  st.lastTurn = cur;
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
  const repShort =
    rows.find(
      (r) =>
        r.maxRepeat >= 50 &&
        r.maxRepeatLen >= 2 &&
        r.maxRepeatLen <= 6 &&
        /^[\u4e00-\u9fa5]+$/.test(r.maxRepeatWord || ''),
    ) ?? null;
  const rep = repHard ?? repWatch ?? null;
  // 单字行口癖（2026-11-21 加）：单轮 ≥30 行、单字行 ≥10 次、占比 ≥0.15 = 口癖型短行
  // （31407479 的 T22：74 行里 14 个「跑。写。发。」，占比 0.24）。
  const tinyHard = rows.find((r) => r.lines >= 30 && r.tiny >= 10 && r.ratio >= 0.15) ?? null;
  // 空答复（基线：8 个会话除故障那个外全部为 0，故障会话单轮 37 次）
  const emptyHard = rows.find((r) => r.empty >= 3) ?? null;
  let level = 'ok';
  if (hard || firstConsecutive !== null || repHard || repShort || tinyHard || emptyHard) level = 'warn';
  else if ((peak.lines >= MIN_LINES && peak.ratio > 0.1) || repWatch) level = 'watch';
  return {
    level,
    firstConsecutive,
    hard,
    peak,
    rep: rep ? { turn: rep.turn, dedup: Number(rep.dedup.toFixed(2)), maxRepeat: rep.maxRepeat, maxRepeatLen: rep.maxRepeatLen, hard: rep === repHard } : null,
    repShort: repShort ? { turn: repShort.turn, word: repShort.maxRepeatWord, count: repShort.maxRepeat } : null,
    tiny: tinyHard ? { turn: tinyHard.turn, short: tinyHard.tiny, ratio: Number(tinyHard.ratio.toFixed(2)) } : null,
    emptyTurn: emptyHard ? emptyHard.turn : null,
    emptyCount: emptyHard ? emptyHard.empty : 0,
  };
}

/** 把累积的 turns 表折成判定结果（口径同 tools/session-health.mjs）；recentTurns 只取最近 N 轮另算一档。 */
export function summarize(st, { recentTurns = 10 } = {}) {
  const rows = [...st.turns.entries()]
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
  } catch {
    return hits; // 台账只做辅证：读不了就当没有，不能炸掉调用方
  }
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
export async function loadSessionTitles(ctx, home) {
  const next = new Map();
  const base = path.resolve(home || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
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
 * @returns {{ scanned:number, changed:number, sessions:object[], failed:object[], diagnostics:object[], frames:object[], fileIssues:object[], scannedDirs:number }}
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
} = {}) {
  // 2026-11-29 0.3.5.6（Codex 第四条）：文件级问题单独归口，不混进帧级 diagnostics。
  // 帧级 diagnostics 的语义是「这个文件里第几帧坏了」，塞进「文件根本 stat 不到」
  // 或「文件名是 v5 不是 v4」会把两种事搅成一种，前端也没法分开计数。
  // 这里把同一个数组既传给 listSessionFiles、又挂进返回值：前者往里写，后者往外带。
  const fileIssues = [];
  const list = listSessionFiles(home, { maxAgeDays, limit, diagnostics: fileIssues, statSync });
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
    // listSessionFiles 的 stat 只负责「挑文件 + 排序」；判「变没变」和「读多少」一律用这一个 fd 的 fstat，
    // 否则 stat 与 readFile 之间文件被替换/截短，就会存下互不匹配的 size/offset，下一轮从错位置续解。
    let opened = null;
    let openError = null;
    try {
      opened = readSession(item.file, { wantBytes: (st1) => !isUnchanged(prev, st1) });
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
        let from = 0;
        if (sameFile && prev.size < cur.size && prev.offset > 0 && prev.offset <= buf.length) {
          // 2026-11-28 0.3.5：校验整个已解前缀，不再用两段抽样指纹（抽样证明不了中间没被改）。
          // 旧状态没有 prefixCrc（typeof !== 'number'）时一律从头解：升级后第一轮变长会话全量重扫一次，
          // 之后恢复增量。宁可多解一轮，也不给出错数字。
          const prefixOk =
            typeof prev.prefixCrc === 'number' && zlib.crc32(buf.subarray(0, prev.offset)) === prev.prefixCrc;
          if (prefixOk) from = prev.offset;
        }
        if (!st || from === 0) st = blankStat();
        const out = decodeFrames(buf, from);
        diag = out.diag;
        tailRounds = diag.state === 'incompleteTail' ? 1 : 0;
        framesDecodedThisRound = diag.decodedFrames ?? 0;
        framesSkippedThisRound = diag.skippedFrames ?? 0;
        // 全量重解（from === 0）以本次为准，增量则累加：中间坏帧的账不能因为后来追加了正常帧就被抹掉。
        skippedTotal = (from === 0 ? 0 : skippedTotal) + (diag.skippedFrames ?? 0);
        decodedTotal = (from === 0 ? 0 : decodedTotal) + (diag.decodedFrames ?? 0);
        const bound = bindTail(diag);
        tailKey = bound.key;
        tailFirstSeenAt = bound.firstSeenAt;
        tailProgressAt = bound.progressAt;
        tailProgressed = bound.progressed;
        ingest(out.text, st);
        files.set(item.id, {
          size: cur.size,
          offset: out.next,
          stat: st,
          mtimeMs: cur.mtimeMs,
          ctimeMs: cur.ctimeMs,
          ino: cur.ino,
          prefixCrc: zlib.crc32(buf.subarray(0, out.next)),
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
    const hasUsable = (st?.turns ?? 0) > 0 || decodedTotal > 0;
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
    if (r.turns < 1) continue;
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
  return { scanned: list.length, changed, sessions, failed, diagnostics, frames, fileIssues, scannedDirs: list.scannedDirs ?? 0 };
}

/**
 * 估算一条缓存项占的「容量单位」。
 * 2026-11-28 0.3.5.3（Codex 第二条）：单会话缓存不是固定尺寸元数据 ——
 * st.turns 是 Map<turn,{lines,short,total,cnt}>，每个 cnt 又是 Map<word,count>，
 * 所以容量要按 turns.size 与各 cnt.size 累加，不能按条目数 × 常数拍。
 */
export function cacheCost(entry) {
  const turns = entry?.stat?.turns;
  if (!turns || typeof turns.size !== 'number') return 1;
  let cost = 1;
  for (const t of turns.values()) {
    cost += 1;
    const cnt = t?.cnt;
    if (cnt && typeof cnt.size === 'number') cost += cnt.size;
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

  function scan() {
    const t0 = Date.now();
    // 2026-11-28 0.3.2：解压 + 解析 + 每轮汇总挪进 scanSessions（工作线程里也调这一份），
    // 主线程只补「标题」（要宿主 ctx）与「复读台账」（6ms）——两者合计约 6ms，不值得搬。
    const base = scanSessions({ home, maxAgeDays, limit, files, log, now, stallMs });
    const guard = readGuardHits(cacheRoot, { days: maxAgeDays });
    const sessions = [];
    for (const r of base.sessions) {
      const h = guard.get(r.id) ?? { loop: 0, sent: 0, cooldownPass: 0, toolHits: 0, toolSuppressed: 0, truncated: 0, fusedTruncated: 0, passed: 0, unknownFuse: 0, dedupPass: 0, folded: 0, foldError: 0, suppressed: 0, total: 0, lastAt: 0 };
      const title = titles.get(r.id) || '';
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
    sessions.sort((a, b) => (a.level === b.level ? b.mtime - a.mtime : (a.level === 'warn' ? -1 : b.level === 'warn' ? 1 : 0)));
    const summary = {
      total: sessions.length,
      warn: sessions.filter((s) => s.level === 'warn').length,
      watch: sessions.filter((s) => s.level === 'watch').length,
      ok: sessions.filter((s) => s.level === 'ok').length,
      recentWarn: sessions.filter((s) => s.recentLevel === 'warn').length,
      recentWatch: sessions.filter((s) => s.recentLevel === 'watch').length,
      recentOk: sessions.filter((s) => s.recentLevel === 'ok').length,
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
    const result = { ok: true, at: Date.now(), tookMs: Date.now() - t0, scanned: base.scanned, changed: base.changed, failed: failedList, diagnostics: diagList, frames: frameList, fileIssues: issueList, scannedDirs: base.scannedDirs ?? 0, summary, sessions };
    // 2026-11-28 0.3.5.3（Codex 第一条）：卸载闸不能只挡「下一次」，在途的这一轮也要拦住。
    // 已经放下了插件的进程不该再写任何状态文件（宿主卸载/热重载都是这个路径）。
    if (disposed) return { cancelled: true };
    lastResult = result;
    lastScan = { generation, scanId: ++scanSeq, via: 'sync', at: result.at, tookMs: result.tookMs, scanned: result.scanned, changed: result.changed, ok: true };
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

  // 2026-11-28 0.3.2：工作线程扫描器。懒启动 —— 只有第一次 scanAsync 才拉线程，
  // 巡检关掉的人完全不产生线程。线程崩了 scanAsync 返回 null，调用方退回同步 scan()。
  const workerScanner = createWorkerScanner({ log });

  /**
   * 异步扫描：解压 + 解析跑在工作线程，回来后主线程只补标题与台账。
   * 拿不到结果（线程起不来/崩了/被卸载）返回 null，**绝不抛**，让调用方退回同步路径。
   */
  async function scanAsync() {
    const t0 = Date.now();
    // 观察窗随参数带给工作线程：判据只该有一份，周期也只能有一个来源。
    const base = await workerScanner.scan({ home, maxAgeDays, limit, stallMs });
    // 2026-11-28 0.3.5.3（Codex 第一条）：等线程这几秒里插件可能已经卸载了。
    // 不加这道闸，在途的扫描回来照旧写盘 —— dispose 只置了标记，挡不住已经在飞的这一轮。
    if (disposed) return { cancelled: true };
    if (!base) return null;
    // 0.3.4：取消（卸载）与失败必须分开——取消时**不写快照、不回退同步**。
    if (base.cancelled) return { cancelled: true };
    const guard = readGuardHits(cacheRoot, { days: maxAgeDays });
    const sessions = [];
    for (const r of base.sessions) {
      const h = guard.get(r.id) ?? { loop: 0, sent: 0, cooldownPass: 0, toolHits: 0, toolSuppressed: 0, truncated: 0, fusedTruncated: 0, passed: 0, unknownFuse: 0, dedupPass: 0, folded: 0, foldError: 0, suppressed: 0, total: 0, lastAt: 0 };
      const title = titles.get(r.id) || '';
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
        loop: h.loop,
        sent: h.sent,
        cooldownPass: h.cooldownPass,
        toolHits: h.toolHits ?? 0,
        toolSuppressed: h.toolSuppressed ?? 0,
        guardTruncated: h.truncated ?? 0,
        guardFusedTruncated: h.fusedTruncated ?? 0,
        guardPassed: h.passed ?? 0,
        guardUnknown: h.unknownFuse ?? 0,
        guardTotal: h.total ?? 0,
        guardFoldError: h.foldError ?? 0,
        guardHits: h.hits ?? 0,
        guardUndated: guard.undatedCount ?? 0,
      });
    }
    sessions.sort((a, b) => (a.level === b.level ? b.mtime - a.mtime : (a.level === 'warn' ? -1 : b.level === 'warn' ? 1 : 0)));
    const summary = {
      total: sessions.length,
      warn: sessions.filter((s) => s.level === 'warn').length,
      watch: sessions.filter((s) => s.level === 'watch').length,
      ok: sessions.filter((s) => s.level === 'ok').length,
      recentWarn: sessions.filter((s) => s.recentLevel === 'warn').length,
      recentWatch: sessions.filter((s) => s.recentLevel === 'watch').length,
      recentOk: sessions.filter((s) => s.recentLevel === 'ok').length,
    };
    const failedList = base.failed ?? [];
    const diagList = base.diagnostics ?? [];
    // 本轮帧级账（审计 F9）：与同步路径同一口径，worker 那条也照传。
    const frameList = base.frames ?? [];
    // 2026-11-29 0.3.5.6：与同步路径同一口径，文件级问题照传。
    const issueList = base.fileIssues ?? [];
    const result = { ok: true, at: Date.now(), tookMs: Date.now() - t0, scanned: base.scanned, changed: base.changed, failed: failedList, diagnostics: diagList, frames: frameList, fileIssues: issueList, scannedDirs: base.scannedDirs ?? 0, summary, sessions };
    // 2026-11-28 0.3.5.3（Codex 第一条）：上面判过一次，这里再判一次不算多余 ——
    // 拼装 title/台账这段也可能耗时，卸载正好落在这中间。写盘前必须复判。
    if (disposed) return { cancelled: true };
    lastResult = result;
    lastScan = { generation, scanId: ++scanSeq, via: 'async', at: result.at, tookMs: result.tookMs, scanned: result.scanned, changed: result.changed, ok: true };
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
        lastRefresh = { trigger, via: out.via, at: Date.now(), ok: out.via !== 'cancelled' };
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
  return Math.max(45_000, period + slack);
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
  const minutes = Number(cfg?.sessionHealthFallbackMinutes ?? 10) || 10;
  return Math.max(60_000, minutes * 60_000);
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
 *      「休眠/时钟跳变后定时器迟滞」，由 fallbackEnabled 控制（配置 sessionHealthFallbackScan，默认开）。
 *      无快照（首次）不走兜底——注册时已经 void tick() 立即扫过一次，让首屏等 6 秒才是要消灭的体验。
 *
 * @param {{engine:{build:Function,scan:Function}, enabled?:Function, fallbackEnabled?:Function|boolean,
 *   staleMs?:number, fallbackMs?:number, now?:Function, log?:Function, defer?:Function, debug?:Function}} opts
 * @returns {Function} async (req,res) 处理器；另挂 stats / isRefreshing / whenIdle / refreshInBackground。
 */
export function createHealthRequestHandler({
  engine,
  enabled = () => true,
  fallbackEnabled = () => true,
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
      let result = engine.build();
      let stale = false;
      let syncScanned = false;
      if (enabled()) {
        const age = result ? now() - Number(result.at || 0) : Infinity;
        stale = !result || age > ms(staleMs, HEALTH_STALE_MS);
        if (stale) {
          if (result && age > ms(fallbackMs, HEALTH_FALLBACK_MS) && fallbackOn() && !isRefreshing()) {
            // 兜底：定时器真的迟了（休眠/时钟跳变），这一次同步补扫；否则请求会一直拿到旧数。
            result = engine.scan();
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
      const state = { pending: !result && enabled(), stale, scanning: isRefreshing(), syncScanned };
      if (!result) {
        return send(200, { ok: true, at: 0, ...state, summary: { total: 0, warn: 0, watch: 0, ok: 0 }, sessions: [], debug: dbg });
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
          : issues.length
            ? issues[0].kind
            : failedHit
              ? String(failedHit.reasonCode || 'readError')
              : 'notFound';
        return send(200, { ok: true, at: result.at, summary: result.summary, session: hit, fileIssues: issues, missing, ...state, debug: dbg });
      }
      return send(200, { ...result, ...state, debug: dbg });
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
 * 巡检间隔（毫秒）。
 * 2026-11-27 P2 修：原式是 Math.max(60, 分钟) * 60000 —— 60 被当成分钟再乘 60000，
 * 默认 5 分钟的巡检实际变成 60 分钟一次。下限 60 秒应作用在毫秒上。
 */
export function healthIntervalMs(cfg) {
  const minutes = Number(cfg?.sessionHealthMinutes ?? 5) || 5;
  return Math.max(60_000, minutes * 60_000);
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
  const engine = createSessionHealth({
    wsDir,
    cacheDir,
    log: (m) => console.log('[mmy-knight] 会话健康：' + m),
    maxAgeDays: Number(cfg?.sessionHealthDays ?? 3) || 3,
    limit: 60,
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
      fs.appendFileSync(path.join(cacheDir || path.join(wsDir, '.cache'), 'knight-health-tick.log'), new Date().toISOString() + ' tick=' + ticks + '\n');
    } catch {
      /* 日志写不进不影响巡检 */
    }
    try {
      await engine.refreshTitles();
    } catch (e) {
      lastTickError = 'titles: ' + ((e && e.message) || e);
    }
    try {
      // 2026-11-28 0.3.2：解压+解析走工作线程；线程不可用时 refresh 内部退回同步，
      // 这里是兜底路径，不是常规路径。
      const { via, result: r } = await engine.refresh('tick');
      // 0.3.4：卸载后的取消不是错误，别在日志里报「线程不可用」骗人。
      if (via === 'cancelled') return;
      if (via === 'sync') lastTickError = '工作线程不可用，退回同步扫描';
      else lastTickError = '';
      if (!r) {
        lastTickError = '本轮没有拿到扫描结果';
        return;
      }
      if (r.summary.warn || r.summary.watch) {
        console.log('[mmy-knight] 会话健康：扫描 ' + r.scanned + ' 个（解 ' + r.changed + ' 个）→ warn ' + r.summary.warn + ' / watch ' + r.summary.watch);
      }
    } catch (e) {
      lastTickError = String((e && e.message) || e);
      console.log('[mmy-knight] 会话健康：巡检失败 ' + lastTickError);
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
      // 2026-11-28 0.3.5.3（Codex 第一条）：卸载闸以前只挂在 webServer 那条路上
      // （httpCtx.effect 里调 engine.dispose），宿主没有 webServer 时永远不调 ——
      // 线程与状态文件在卸载后照样活着。清理函数是唯一必然执行的收口，必须在这里收。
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
            maxAgeDays: Number(cfg?.sessionHealthDays ?? 3) || 3,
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
          // 0.3.2：卸载时把工作线程一起收掉，别留幽灵线程。
          try {
            engine.dispose?.();
          } catch {
            /* 同上 */
          }
        };
      });
    });
  } catch (e) {
    console.log('[mmy-knight] 会话健康：路由注册跳过（' + ((e && e.message) || e) + '）');
  }

  console.log('[mmy-knight] 会话健康巡检已装备（启动 90s 后扫一次，之后每 ' + Math.round(intervalMs / 60000) + ' 分钟；只记录不拦截）');
  return engine;
}
