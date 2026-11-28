# dsh-mmy-knight

DSH 的「小伊的守护骑士」：拦住模型复读打转、催它别闷头干活、盯住思考语言，顺手把调度器的投递失败捞回来。

四件事，一个插件：

| 模块 | 干什么 |
| --- | --- |
| 复读拦截 | 挂在 `llm/stream` 上实时看思考段（可选正文），发现碎嘴短句、整段重复、句子复读、原地打转、工具调用重复就打住，经 `agent/turn-stopping` 推一条带证据的续跑指令；连续熔断会先静默冷却，再不行就转强制交接。**思考段不足 `THOUGHT_MIN_CHARS`（600 字）时不做整段判据**——门槛从初版就在，代价是短思考里的反复「写。」「跑。」不会拦（正文通道不受此限） |
| 过程纪律 | 挂在 `agent/pre-step` 上，连续 N 步「只调工具没说话」就注入一条提醒，催模型用 mmy_say 语音播报进度（默认关，`progressNudgeSteps` 调） |
| 思考语言 | 每轮注入中文思考约束；流式检测思考段里的英文，strict 模式经 `agent/turn-stopping` 推「用中文重来」 |
| 调度器重试 | `dsh-schedule` 在「到点任务全失败」时不再排下一次 timer，任务会永久休眠；每 60 秒调一次 `requestDrive()` 让它重新扫描 |

## 0.3.5：续解前缀改全量 crc32（2026-11-28）

0.3.4.2 的第二道关是两段抽样指纹（头 1 KiB + 接缝前 64 字节）。Codex 在复核 8e81da2 时构造出一个仍会漏的边界：
**80 个等长帧里覆写中间某一帧、同时再追加一帧** —— 两段指纹都不变，于是从旧 offset 续解，中间那帧的改动被永久漏掉。
我用 `.cache/probe-midframe.mjs` 在本机复现：`{sizeBefore:5111, sizeAfter:5176, grew:true, headOk:true, seamOk:true, wouldResume:true}`。

**根因**：抽样指纹只能证明「抽样点没被改」，证明不了「中间没被改」。只要文件变大，中间任意一段都可能被换掉。

**做法**：**发现文件增长后**，续解前校验**整个已解前缀**的 `zlib.crc32` —— `typeof prev.prefixCrc === 'number' && zlib.crc32(buf.subarray(0, prev.offset)) === prev.prefixCrc`。

**覆盖范围要说准**（Codex 复核时点出）：「任意原地改写都能发现」是过度承诺。`size + mtimeMs + ino` 三者全等的快路在读文件之前就 return，
所以「同 inode、同 size、把 mtime 恢复成原值」的外部覆写**走不到**前缀校验——这一条已知未覆盖，见 `.cache/pending-tasks-031.md`（候选做法：同盘 `ctimeMs`，本机 NTFS 可用且恢复 mtime 改不动它，但尚未量化各种改写来源的可靠性）。
另外 `statSync` 与 `readFileSync` 是两个操作，活跃文件若在中间被替换或截短，可能保存互不匹配的 size/offset；候选修法是同一 fd 的 `fstatSync` 绑定身份，也已记待办。
成本可接受：本机最大会话 29.5 MiB 全量 crc32 实测 13.4 ms，而该文件整轮解压本身要 1.6 秒（约 1/120）。
哈希跑在本轮本来就要读的 `buf` 上，不额外读盘。旧状态没有 `prefixCrc` 字段时一律从头解 —— 升级后第一轮变长会话全量重扫一次，之后恢复增量。

**前提**：crc32 是完整性校验，不是密码学签名。防恶意构造（故意凑巧碰撞）得换 sha256；这里要挡的是「日志轮转、外部改写」这类正常场景。

**测试**（`test/fixes-20261128-035.test.mjs`，3 例）：中间帧等长覆写 + 追加 → 增量结果必须与全量重扫 `deepEqual`；纯追加仍走增量且结果一致；旧状态无 `prefixCrc` 一律从头解。
**这条测试做过反例验证**：把前缀校验临时改成 `true`（关掉），第一条立刻变红 —— 说明它真能抓住回归，不是空断言。

**测试**：186 → **189 例**全绿（2 秒）。

### 0.3.5 一并带上的文档与测试债（2026-11-28）

0.3.4.2 修完「数字会错」的四条后，把审计清单里 C 类（文档/UI 不一致）与 D 类（测试自身不可信）清完。
这部分**不改任何运行判据**，改的是「读的人会被误导」和「测试拦不住回归」两件事。
**它与本节的 crc32 改动一起，以 0.3.5 一个版本发布**（中间不再单独发 0.3.4.3）。

### 一、文档与代码对齐

- **兜底开关的默认值写反了**：README:223 写「开关 `sessionHealthFallbackScan`（默认开）」，而 `lib/config.js:41` 是 `default(0)`，
  同文件 :316 表格又写 0 —— 同一份文档三方打架。现在统一写「默认关」，并在设置页 hint 里补上「关着时请求永远只读快照」。
- **设置页缺一项**：`sessionHealthFallbackMinutes` 在 `config.js` 有 schema、在 `client.js` 的 FIELDS 里没有（两表差集恰好是它），
  所以设置页看不到、也没法改阈值。现在补上，label 与 hint 写清「只在上面那个开关打开时才有意义」。
- **`outputCompleteness` 没有 schema**：`lib/thinking.js:241` 读它、`config.js` / `client.js` 都没有这个字段，
  等于隐式常开、用户关不掉、也没测试。现在补进 schema 与设置页（默认 1）。
- **判据描述漏了两条**：README:319 原写「另有三个补充信号」，实际是五个（整句复读、2–6 字短词口癖、中文单字行、空答复、峰值只在 ≥50 行的轮里取），
  且漏了「单轮 >0.25 **且 ≥100 行**」与「单轮峰值 >0.1 报黄」两个阈值。现在逐条对 `judgeRows` 重写。
- **「启动 90 秒后扫一次」是假的**：`lib/health.js` 的注释这么写，实际是装配后立刻扫一次 + 10 秒再补一次 + 每 N 分钟。改成事实。
- **`S.cardActions` 未定义**：`lib/client.js:202` 引用了它，S 对象里没有这条样式 → 传 `props.actions` 时渲染出 undefined style。补上。

### 二、思考段 600 字门槛终于写进文档

`repeat.js` 里 `thought.length >= 600` 这道门槛从插件初版（17b28b6）就在，代码无注释、README 无说明。
代价是**短思考里的复读完全不查**：实测 30 行「写。」共 89 字，`analyzeRepeat` 本身能命中（`{kind:'echo',evidence:'写。',count:3}`），
但被门外这道 if 挡住、整段放行。现在提成 `export const THOUGHT_MIN_CHARS = 600` 并写清取舍，README 模块表也标了。

### 三、正文兜底默认值与声明相反

`repeat.js` 的 `bodyGuard: Number(cfg.repeatGuardBody ?? 0) !== 0` —— 兜底写 0，而 `config.js:16`、设置页、README 都写默认 1。
配置代理异常读不到值时，正文拦截会静默失效。对齐成 1。

### 四、测试自身的四处债

- `health-worker-fixture.test.mjs` 用 `test('cleanup')` 当 after —— 那是「多一个用例」不是「跑完清理」，用例顺序一变就漏删。改 `test.after()`。
- `thinking-perf` 的短路耗时阈值 2000ms 过宽（实测十几毫秒），收紧到 500ms。
- `WINDOW_CHARS` 没 export，测试手抄 6000 —— 现在导出，测试可以引用真值。
- 新增两例锁住 600 字门槛：短样本「判据本身命中但门槛挡住」、过门槛后「同一段文本被判据接住」，并断言门槛数字 = 600（改数字必须同步改文档）。

**测试**：185 → **186 例**全绿（2 秒）。
## 0.3.4.2：审计剩余四条（2026-11-28）

0.3.4.1 修完三条高危后，把审计清单里剩下的「数字会错」与「会悄悄退化」四条补上。仍然只修 bug，不动判据。

### 一、增量复用判据：只看大小会读到旧数据（审计 A2/A3）

**问题**：`scanSessions` 原来只有 `if (prev && prev.size === item.size)` 一条——文件大小没变就复用上次的统计结果。
两个真错：①**同尺寸原地重写**（日志轮转、外部改写）永远读到旧轮次；②**原地变长重写**（整体重写而非追加）
从旧 offset 续解，zstd 帧边界错位，实测 12 轮只读到 11 轮。后者比卡顿严重得多：它给出的是**错的数字**。

**做法**：两道关。
- 第一道：`size + mtimeMs + ino` 三者全等才算「没动」，零读盘零解压。`ino` 抓同名换文件，`mtimeMs` 抓同尺寸改写。
- 第二道（只在变长时才走）：续解要证明已处理前缀没被改。本版先用了两段抽样指纹（头 1 KiB + 接缝前 64 字节），
  但这个做法在 0.3.5 被 Codex 的反例推翻（覆写中间等长帧照样漏），已改为**整个已解前缀的 `zlib.crc32`**，见上节。

**效果**：`test/fixes-20261128-0342.test.mjs` 两例锁住——同尺寸但时间戳不同必须重扫、原地变长重写必须读满 3 轮。

### 二、退避闸门提到任务级（Codex 复现）

**问题**：`ensure()` 里的 `if (now() < nextAttemptAt) return null` 写在 `if (!worker)` 分支内，
只有**没有线程**时才查。活线程上一轮 `{ok:false}` 之后退避记下了，但下一轮照样能立刻 `postMessage` 再投，退避形同虚设。

**做法**：把闸门提到 `ensure()` 开头，任何一轮投递前都先查。活线程失败后同样进退避期，到期才恢复。
**效果**：测试断言「失败后 posted 次数不增、退避到期后恢复投递」。

### 三、未闭合围栏不再退化成全文剥离（审计 B3）

**问题**：`stripCodeTail` 的扩张循环里，只要窗口切点落在围栏内部就把切点前移到围栏开头，
目的是让窗口里的围栏成对、剥离结果与全文一致。但**未闭合围栏**这根回退线一路退到 0 →
等于全文剥离，0.3.0 修掉的 O(n²) 又回来了（实测切点 881/42006，几乎全文）。

**做法**：回退只在「该围栏在全文里确实能闭合」时做。未闭合围栏在全文剥离里本来就匹配不到、一个字符都不删，
强制回退毫无收益。
**效果**：切点从 881 恢复到 24869（只剥 18018 字尾窗）；等价性探针四例全过（仍是全文剥离的后缀、尾窗逐字符一致）。

### 四、剪枝按最近活动时间淘汰（审计 F5）

**问题**：`pruneMap` 用 `for (const key of map.keys())` 删**最早插入**的——长期在用的老会话反而最先被删，
熔断额度与冷却预算跟着清零，等于给最该管的会话开了后门。

**做法**：`pruneMap(map, max, getTs)`。传了 `getTs` 就按「最近活动时间」升序删最旧的；不传保持旧语义。
去重/冷却/恢复/熔断/lastSteerAt/escalated 六处都传了时间取值函数；`toolNoticed` 保持插入序（外层已是 Map）。
**效果**：测试断言最活跃的 `busy` 不被删、被淘汰的是最久没动的。

**测试**：186 例全绿（`node --test test/*.test.mjs`，2 秒）。
## 0.3.4.1：五路审计后的三条修复（2026-11-28）

这一版只修 bug、不动判据。起因是主人说「更新版本太快了，我怕出问题」，于是开了四路只读审计 + 一路独立复核，
终版统计 **high 5 / medium 20 / low 24**，我按「先修数字会错的、再修会打断人的」的顺序做。

### 一、思考语言守卫：代码块不再被当成英文（HIGH-1）

**问题**：`stripCodeForLang` 用成对的三反引号剥围栏，但**流式过程中围栏必然是未闭合的**，
正则匹配不到任何东西，代码里每个字母都计进 `latin` → 中文散文 + 一段 JS 被判成「英文思考」，
strict 模式下真的 steer 打断生成，还告诉用户「刚才这一步的推理写成了英文」。
审计探针 24 组里 9 组真 steer；前缀中文越长命中率越低（0 字 7/7 → 200 字 0/7），与分块粒度强相关，不是必现。

**做法**：新增 `cutOpenFence(text)`，围栏未闭合时只拿**围栏之前**的自然语言判定，闭合后恢复全文，流末仍未闭合同样不把代码当散文。
判据用「三反引号出现次数奇偶」而不是按行首扫描——行首扫描认不出「说明```js」这种挤在同一行的开标记，
反倒会把后面的闭标记当开标记、切掉正文（自己写测试时撞到）。`~~~` 围栏同样处理（审计 F-4）。

**效果**：七条正反例 `bad=0 / 7`——未闭合代码块 `latin` 归零、纯英文仍检出、英文说明段 + 闭合代码块仍检出。
新增 `test/thinking-fence.test.mjs` 8 例锁住。

### 二、复读命中口径统一（HIGH-4）

**问题**：同一个「命中」有三套算法——统计工具用净命中（扣掉折叠/熔断/冷却/去重等九档）、
健康面板按 `kind` 直数、提示条取 `loop + sent`。一条折叠记录只要带 `kind` 就被算成拦截命中。实测旧口径 3 条、真命中 2 条。

**做法**：`lib/repeat.js` 新增 `NON_HIT_CLASSES` 常量与 `tallyRepeatRows` 返回的 `hits` 字段，
三处消费点全部读同一个数（`repeatGuardStats`、`readGuardHits`、`client.js` 提示条）。
新增 `test/guard-hit-consistency.test.mjs` 3 例，其中一例专门断言「旧口径算 3、新口径算 2」，防止再退回去。

### 三、测试不再读真实环境（HIGH-5）

**问题**：`test/health-worker.test.mjs` 四例不传 `home`，直读真实 `~/.dsh`。本机会话在长就红——
审计连跑三次拿到 `164/163/162`，**红的个数每次都不同**。`test/apply.test.mjs` 更糟：三处装配测试不传 `cacheDir`，
每跑一次就往 `~/.dsh/cache/mmy-knight.log` 追加 9 行（实测 2162 行 / 184070 B）。

**做法**：两个文件全部改用 `fs.mkdtempSync` 临时目录 + 自造 zstd 夹具，断言换成硬值
（`scanned === 2`、`changed === 0`、`deepEqual(r, {cancelled:true})`）。连跑三遍 `175/175/0` 不再漂移，
并实测跑完全量后 `mmy-knight.log` 字节数不变。

### 四、台账三处数字会错的地方

- **读写阈值差 4 倍**：写侧 `logHit` 在 2 MiB 轮转成 `.1`，读侧却写「超过 8 MiB 才截尾」——截尾分支在生产上永远走不到，README 这条也一直写错。现在读侧对齐 2 MiB / 尾部 1 MiB。
- **`days=0` 被静默改成 1 天**：原来 `Math.max(1, days)`，调用方以为「不过滤」却拿到最近一天的数字。现在 0 与负数都当「不看时间」。
- **截尾白丢第一条**：原来无条件丢掉第一行，可偏移量正好落在换行后时第一行是完整记录。现在先判断像不像完整 JSON 对象，能解析就保留。

三条都在 `test/guard-rows.test.mjs` 补了用例（含「整行开头」与「半行开头」两种截尾）。

**测试**：164 → **178 例**全绿，连跑三遍无漂移。

## 0.3.4：工作线程生命周期（卸载/失败/超时三条分开）（2026-11-28）

**起因**：0.3.2 把解压+解析搬进 `worker_threads` 后主线程延迟从 11386ms 降到 12ms，但线程的生命周期没写全。Codex 复核指出三条，我逐条实测都成立。

**一、`error` 事件让线程功能永久瘫痪**。`health-worker-pool.js` 原来 `w.on('error')` 置 `broken = true`，`ensure()` 是 `if (disposed || broken) return null` —— 抛错一次就再也不 spawn，而 `exit` 路径只清 worker 能重建，两条失败路径行为不一致。现在两者都只是「本代结束」，重建统一受退避闸控制。

**二、取消与失败塌成同一种返回值**。`dispose()` 原来把挂起请求 `resolve(null)`，与「线程坏了」完全同形，调用方 `refresh()` 见 null 就退回同步扫 —— 实测卸载后仍同步扫 6176ms 并写快照。现在取消返回 `{cancelled:true}`，`refresh` 见它直接返回 `via:'cancelled'`，**不扫、不写盘**；普通失败仍是 null，可退回同步。

**三、没有超时**。线程卡死在一次 `postMessage` 上调用方永远等不到。现在 `timeoutMs`（默认 120 秒，正常一轮 1.7–3 秒）兜底：超时记一次失败、终止该代、返回 null。

**另两处（同一根因：`in-flight` 放错了层）**：

- HTTP handler 自己的 `inflight` 只合并**请求**，拦不到定时 tick（tick 不经 handler），同一引擎连调两次 `refresh` 会各起一轮、白扫全盘。现在 `inflight` 收进引擎，`refresh()` 返回的 Promise 对象身份相同，`refreshStats().coalesced` 记合并次数。
- handler 的 `isRefreshing()` 只看自己的 inflight，引擎里正跑着一轮也会判「没在扫」。现在两者取或。

**退避口径**（Codex 定）：按单调时钟记 `nextAttemptAt = now + min(上限, 基数 × 2^(n-1))`，基数 30 秒、上限 10 分钟；GET 轮询次数不消耗退避，扫描成功即清零重置；到上限仍按上限间隔重试，**默认不自动回同步** —— 同步扫描只留给显式开启的兜底。

**测试**：154 → **164 例**全绿（0.3.4 当时；0.3.4.1 起 178 例、0.3.4.2 起 185 例）。新增两个文件：

- `test/health-lifecycle.test.mjs` 六例：退避按 2 的幂增长并封顶；`error` 后不进永久瘫痪、退避到期能重建；`exit` 与 `error` 同路径；**取消返回 cancelled 而失败返回 null**（对照断言）；超时真的等过阈值并终止线程；成功清零退避闸。
- `test/health-refresh.test.mjs` 四例：并发两次 `refresh` 拿到**同一个 Promise 对象**、只起一轮；卸载后 `via:'cancelled'` 且 `scan`/`scanAsync` 都没被调用、状态文件不存在；卸载后正在飞的那轮结束后后续一律 cancelled；成功一轮记下 `last.trigger`。

**为什么必须留 `impl` 注入点**：这两条只能在可控扫描上验证，而真扫全盘 25 秒。踩到的坑是「直接给 `engine.scanAsync` 赋值」根本没用 —— `refresh` 走的是闭包里的函数声明，属性覆盖影响不到，测试会静默测到真实现上去。

**诊断**：`debug.refresh` 输出 `{inflight, coalesced, count, last:{trigger,via,at,ok}, disposed, worker:{failures,nextAttemptAt,lastError,spawns,hasWorker,backoffMs}}`。

## 0.3.3：诊断元数据 + 夹具测试替换空断言（2026-11-28）

**起因**：0.3.2 上线后我拿「GET 7–10ms + 响应体 tookMs=2809」当「扫描在后台跑所以没卡请求」的证据，Codex 复核指出这个因果链是假的——handler 只返回**已有快照**，那 7ms 只证明读快照快，跟该轮扫描走线程还是同步兜底毫无关系。更关键的是快照里**根本没有 `via` 字段**，从响应体读不出这轮在哪跑的。

**做法一：诊断元数据不从快照顶层出**。`createSessionHealth` 新增实例级 `generation`（`g<pid36>-<随机6位>`，两个实例同一毫秒装配也不撞号）与 `lastScan`（`{generation, scanId, via, at, tookMs, scanned, changed, ok}`），`scan()` 记 `via:'sync'`、`scanAsync()` 记 `via:'async'`，`scanId` 逐轮递增。

为什么**不加到快照顶层**：`/session-health` 有两条响应路径——列表路径 `{...result}` 展开整份快照，按 `sessionId` 查询只显式挑字段。往顶层加字段会让两种响应不一致。所以统一走 `debug.lastScan`，两条路径都能拿到。

为什么不加 `elapsedMs`：`tookMs` 已经是扫描耗时，再加同义字段只会让人算错。

**做法二：把空断言换成真夹具**。`test/health-worker.test.mjs` 前两例在空目录下也能通过——`assert.equal(viaWorker.scanned, viaSync.scanned)` 两边都是 0、`assert.ok(r2.changed <= 1)` 全零也满足，等于什么都没证明。

新增 `test/health-worker-fixture.test.mjs`：用 `zlib.zstdCompressSync` 在临时 `DSH_HOME` 下写两份真实多帧会话，锁三段——**首扫 `changed=2` → 热扫 `changed=0` → 只追加一份后 `changed=1`**，并断言追加的那份 `turns` 从 1 变 2（证明是从旧偏移续解，不是重头丢数据）。另两例锁「线程结果与同步逐字段一致（非空）」与「线程内增量状态跨两轮保持」——后者是 0.3.2 生产数据 `changed:0` 走热路径、没证到的那件事。

旧的两例保留形状但改了名字与诊断输出：环境无会话时 `t.diagnostic()` 明说「本机没有近两天会话，这一例退化为形状检查」，不再假装通过就是证明。

**测试**：149 → **154 例**全绿（15.6 秒；0.3.4 起 164 例、0.3.4.2 起 185 例）。
## 0.3.2：会话巡检搬进工作线程（2026-11-28）

**为什么搬**：分段计时（55 会话 / 131.9MB / 3 天）——目录枚举 39.1ms、台账 5.9ms、读盘 113ms(1%)、**解压 6514ms(61%)、JSONL 解析 4002ms(38%)**，合计 10630ms。读盘只占 1%，所以「按偏移只读」这个方向被实测否决；该搬的是解压+解析这 99%。

**为什么是线程而不是增量读**：100ms 采样的主线程事件循环延迟——静止时 max 22.4ms；扫描期间只采到 8 个样本、p95/p99/max 全是 **11386ms**，主线程被整体卡死 11.4 秒。省 IO 不解决这个，只有搬出主线程才解决。

**做法**：
- `lib/health-worker.js`：常驻一个线程（不每轮新建——增量状态要跨轮活着），只做「列文件 + 读盘 + 解压 + 解析 + 按轮汇总」。增量状态 `files` 由线程自己持有，文件没长就零解压。标题要宿主 ctx、复读台账只要 6ms，都留主线程补。
- `lib/health-worker-pool.js`：`createWorkerScanner()` → `{scan, dispose, isBroken}`。线程起不来 / 崩了 / 投递失败，`scan` 一律 resolve(null) **绝不抛**，让调用方退回同步——回退路径必须比主路径更简单，不能自己也会失败。
- `lib/health.js`：抽出 `export function scanSessions()` 作为唯一扫描实现，主线程与线程共用同一份判据（两套实现迟早会分叉）；`createSessionHealth` 新增 `scanAsync()` 与统一入口 `refresh()`，定时 tick、请求补扫、卸载清理全走它。

**实测（同批 49 会话）**：同步 12037ms / 线程 9501ms；**逐字段零差异**、汇总相同；主线程最大延迟 **12ms（旧 11386ms）**。线程整体并不比同步快多少（少一次 JSON 序列化开销而已），收益全在「不挡主线程」。

**代价与边界**：①线程重启会丢增量状态，下一轮全量重扫一次（可接受）；②测试里线程用例会真扫盘，`limit` 已收到 8；③`apply.test.mjs` 必须带 `sessionHealthEnabled: 0`，否则装配测试会真去扫全盘 25 秒。
## 0.3.1：台账时间口径与兜底默认关（2026-11-28）

0.3.0 上线后由 Codex 复核，三条边界收口，判据一律不动：

1. **无时间戳记录不再混进任何时间窗**（`lib/repeat.js` `readGuardRows`）。旧口径是「缺 `at` 的行保留在任何窗口里」，结果同一条老记录同时计入今天/近三天/近七天——窗口越窄失真越大。现在：不传 `days` 时全量纳入；传了时间窗就剔除，用返回数组上的 `undatedCount` 报出条数，`knight_repeat_stats` 输出一句「另有 N 条无时间戳记录未计入时间窗」。面板侧 `readGuardHits` 也带出 `undatedCount`（`guardUndated`），两个入口同一口径。
2. **快照新鲜度跟随巡检周期**（`lib/health.js` `healthStaleMs`）。旧实现写死 60 秒，而后台是 5 分钟一轮——页面开着时每 60 秒就判一次过期、排一次后台刷新，等于用前端轮询替后台定时器打工。新算法取 **周期 + 60 秒迟到余量**（下限 45 秒）；默认 5 分钟周期 → 360 秒。
   - 第一版写的是「周期的 0.8 倍减 15 秒」（225 秒），被 Codex 复核否掉：周期 300 秒时页面在第 240 秒轮询就已判过期 → 排后台 scan，等于前端抢在定时器前面触发刷新（并发合并只合并请求端，管不到定时 tick）。**阈值必须 ≥ 周期**，否则「过期」的含义就不是「定时器没按时来」而是「还没到点」。
   - 周期在装配期读一次定死，`setInterval` 与过期阈值用同一个数字；改周期需重载插件才生效，两个数字不会脱节。
   - `HEALTH_STALE_MS` 降级为拿不到配置时的兜底常量。
3. **同步兜底默认关闭**（`sessionHealthFallbackScan` 默认 1 → 0）。后台定时器本来就在跑（实测 `knight-health-tick.log` 连续 300 秒一条），兜底只对付休眠/时钟跳变；开着它等于给请求线程留一个随时会踩的同步扫盘入口。设置页仍可手动打开，阈值 `sessionHealthFallbackMinutes` 默认 10 分钟不变。

测试 130 → 135 例。

### 两条既有检测债：先锁行为，不改语义（`test/find-behavior.test.mjs`）

复核时记下两条，语义暂时不动，但先用样本把「现在到底是什么行为」钉住，以后谁改判据都得让测试说话：

- **FIND-1 中途转英文检出更晚**：`classifyThinking` 用的是全文比例判据（`chars >= 200 && latin >= 150 && cjk/chars < 0.05`），中段写一段英文再切回中文时，英文被后文中文稀释，**永远过不了 5% 阈值**。测试锁了四种形态（中文 3000 后接英文 40000、中段 2000 英文字后切回中文、中文 20000 后接英文 40000、不同 delta 切分）全为「不检出」，同时保留「纯英文能检出」作对照，证明判据本身没坏。理论上限约等于「前缀中文长度 / 0.05」，中文越多越不可能检出。
- **FIND-2 未闭合围栏内代码不剥**：`stripCode` 的 `/```[\s\S]*?```/g` 要求围栏配对，流到一半还没闭合时围栏内代码会整段进复读判据。测试锁了「闭合会剥 / 未闭合不剥」，另加一条「闭合标记横跨 delta 时终态与整段一致」（delta 5/7/11/20/40 五种切分）。

测试 135 → 143 例。

## 0.3.0：四处性能与口径修复（2026-11-28）

这一版不动判据，只动「怎么算」。四条都来自实测的阻塞点，逐条讲清解决什么、代价是什么。

### 1. 语言守卫改几何扩步（`lib/thinking.js`）

**问题**：旧实现每 200 字就把累积的思考全文整篇扫一遍，长度 n 的流要扫 n²/400 字，是 O(n²)。120k 字的思考实测阻塞 773.6 ms，再长就到几十秒量级——守卫自己把思考流卡住了。

**做法**：检查点改几何扩步——前 5 次步长 200，之后每次 ×1.6（`CHECK_STEP=200` / `CHECK_KEEP=5` / `CHECK_GROWTH=1.6`），检查点数量随长度对数增长；流末尾再补一次终判，`lastCheckedLen` 记的是「上一次真正扫过的长度」，所以终判不会漏掉最后一段。

**效果**：累计扫描量稳定在正文的 3.07–4.53 倍（线性常数倍，不再平方）；120k 从 773.6 ms 降到 14.8 ms，500k 只用 74.7 ms。一旦命中，后续 chunk 走 `stopped` 短路只透传不累积——6.48 MB 纯英文流命中后走完全程仅 10.5 ms。

**代价**：检查点变稀，**短暂混进思考的英文前缀可能被后面的中文稀释、达不到 `MAX_CJK_RATIO` 而漏报**。换回来的是守卫不再阻塞长思考流（strict 模式下最多多花一次生成）。判据阈值一个字没动。

### 2. 流式守卫先截尾窗再剥代码（`stripCodeTail`）

**问题**：`analyzeRepeat` 只看 6000 字尾窗，但流式守卫每个 chunk 都把**全文**送进 `stripCode()` 剥代码块——围栏配对要扫全文，长思考同样 O(n²)。

**做法**：新增 `stripCodeTail()`：先截 `STRIP_TAIL_FACTOR(3) × WINDOW_CHARS(6000) = 18000` 字尾窗，切点对齐行首；切点若落在围栏内部（`fenceOpenAt` 判定），前移到围栏开头行首，避免把代码块从中间切开导致剥离错位；剥完不足 6000 字就把窗口翻倍重来（最多 8 轮，兜底退回全文剥离）。流式守卫三处调用（思考段 `stripCode(thought)`、思考段 body 兜底、正文段 `stripCode(body)`）都改成尾窗剥离，正文两条判据共用一次剥离结果。

**等价性**：剥离结果是 `stripCode(全文)` 的后缀，6000 字尾窗逐字符不变，判据输入完全一样（`test/stripcode-window.test.mjs` 用 200 组 fuzz + 60 组长文本随机切点守这条不变量）。**每 chunk 的扫描量从 O(n) 变成 O(18000) 常数**。

### 3. 台账读取纳入轮转卷、两个入口共用一份实现（`readGuardRows`）

**问题**：台账是追加型 jsonl，按 2 MiB 轮转成 `repeat-guard.jsonl.1`；`knight_repeat_stats` 和健康面板的 `readGuardHits` 各写一套「读活跃卷 + 尾部 2 MiB」，轮转后只看得到新卷，历史全丢（实测：轮转前 26000 行滚走，旧口径只剩 9000 条，新口径 35000 条）。

**做法**：`lib/repeat.js` 新增 `readGuardRows(cacheDir, {days, now, maxBytes, tailBytes})`，作为台账**唯一读取入口**——活跃卷与 `.1` 轮转卷都读，坏行 / 半行 / 非对象跳过不抛，按 `at` 升序（缺 `at` 的排最前且保留）。分类仍走原有的 `classifyRepeatRow()` / `tallyRepeatRows()`，两个入口都调它，口径不可能再分叉。

**代价**：单卷超过 2 MiB 时按尾部 1 MiB 截断读（0.3.4.1 起；此前写的是 8 MiB / 2 MiB，比写侧轮转阈值大 4 倍，截尾分支根本走不到），统计的是「最近的一段」而不是完整台账；文案会显式标注「本次为截尾读取…不是完整台账」，别把截尾数字当全量。

### 4. 巡检移出 HTTP 请求路径（`lib/health.js`）

**问题**：`/api/mmy-knight/session-health` 旧实现在请求里同步 `engine.scan()` 扫会话事件流（冷启动实测 6.3 s），前端每次轮询都卡在扫盘上。

**做法**：请求只读内存快照（`engine.build()`），过期就 `refreshInBackground()` 排队（`setImmediate` + fire-and-forget；并发请求合并进同一个 inflight，记 `stats.coalesced`）。返回体新增 `pending / stale / scanning / syncScanned`，`debug.backend` 带 `{requests, background, coalesced, sync, refreshing}`。前端 `useHealthData` 从 `setInterval` 改自调度 `setTimeout`（pending 3 秒、请求失败 5 秒、有快照 60 秒），面板 loading 显示「正在后台扫描会话，稍等几秒…」。

**兜底**：真漏了两轮（休眠唤醒、时钟跳变、进程挂起后恢复）才在请求里同步补扫一次——阈值 `HEALTH_FALLBACK_MS = 10 分钟`（= 两个默认巡检周期），可配 `sessionHealthFallbackMinutes`（下限 60 秒）、开关 `sessionHealthFallbackScan`（**默认关**；关着时请求永远只读快照，最坏情况一直显示旧快照）。为什么不取 60 秒：那正好等于前端轮询间隔，每次轮询都会判过期，等于把同步扫盘原样搬回来、修复作废。

**代价**：面板首次打开或刚重启时可能先看到「正在后台扫描」或「数据可能不是最新（后台正在刷新）」，比旧实现晚几秒才有数——这正是不阻塞请求换来的。

## 安装

```bash
dsh plugin --profile desktop add file:<本仓库绝对路径>
```

或者从源码目录（复制安装，最稳）：

```bash
cd dsh-mmy-knight
dsh plugin --profile desktop add file:$(pwd)
```

装完重启 DSH。

## 配置

全部字段都有默认值，装完即用。想调就在设置页改，或者写进 `cordis.patch.yml`：

```yaml
- id: dsh-mmy-knight
  config:
    repeatGuardEnabled: 1
    repeatGuardEchoMin: 2
    scheduleRetryIntervalSec: 60
```

### 复读拦截

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `repeatGuardEnabled` | 0 | 总开关（1 开 / 0 关） |
| `repeatGuardEchoMin` | 2 | 碎嘴短句连续几次算复读（单字项固定 3 次） |
| `repeatGuardParaMin` | 3 | 整段重复：连续几行全等 |
| `repeatGuardSentMin` | 5 | 句子复读：同一句出现几次（窗口 40 句，去重率 ≤50% 才算循环；工具调用前导语自动跳过） |
| `repeatGuardLoopMin` | 4 | 原地打转：短行重复多少次 |
| `repeatGuardMaxRun` | 10 | 最长连续相同句数：连续几句一模一样算复读（实测正常思考最多 6 连、异常最少 45 连，10 落在空隙里；0 = 关） |
| `repeatGuardShortRepeat` | 8 | 口头禅：同一极短句出现几次 |
| `repeatGuardTinyRepeat` | 5 | 两字行口癖：≤2 字的行（「跑。」）在 40 行窗口里出现几次算打转（还要占窗口 ≥10%；正文不翻倍） |
| `repeatGuardBody` | 1 | 也查正文（默认开；正文重复是真实事故） |
| `repeatGuardNudgeRun` | 3 | 系统提醒复读：连续几行含提醒标记算复读 |
| `repeatGuardDedup` | 1 | 同指纹去重：截断后续流再命中只放行不重复 steer |
| `repeatGuardDedupWindow` | 10 | 去重窗口（分钟） |
| `repeatGuardDedupMaxPasses` | 2 | 同指纹每窗口最多放行几次（0 = 关） |
| `repeatGuardDedupText` | 0 | 正文也参与去重（默认关） |
| `repeatGuardFuse` | 2 | 熔断窗口内最多拦几次 |
| `repeatGuardFuseWindow` | 15 | 熔断统计窗口（分钟） |
| `repeatGuardCooldownMin` | 10 | 熔断后静默冷却（分钟） |
| `repeatGuardMaxRecoveries` | 1 | 熔断后自动恢复几次 |
| `repeatGuardHandoff` | 1 | 恢复后仍熔断就强制交接（默认开，开了会新建会话） |
| `repeatGuardCooldownMax` | 8 | 冷却期放行预算：同一会话命中超过这么多次就截断终止本轮（0 = 不限） |
| `repeatGuardFold` | 0 | 退化步折叠（默认关） |
| `repeatGuardFoldDryRun` | 1 | 折叠先只观察 |
| `repeatGuardFoldMinChars` | 300 | 折叠：思考段最短多少字才处理 |
| `repeatGuardToolLoop` | 3 | 工具调用重复：同参数重复几次算打转 |
| `repeatGuardToolWindow` | 20 | 工具调用重复：看最近多少步 |

### 过程纪律

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `progressNudgeSteps` | 0 | 连续几步「只调工具、没出声（正文或 mmy_say 语音）」就催一次语音播报（0 = 关） |

话术池 10 条随机挑，避免连续重复；每条以「（过程纪律提醒）」开头、以「不要复述本句。」结尾，防止被复读判据当成正文复读。2026-11-11 起改为「用 mmy_say 语音播报进展，不必写正文」，沉默判据也认语音调用。

2026-11-17 起，每轮的多条重申（思考语言 / 时区 / 交流习惯 / 行动锚 / 完整度）由多条 user message 合并成一条注入：内容不变、条数减少，省掉每轮重复的框架开销；`thinkingLangGuard`、`progressNudgeSteps` 的开关逻辑不受影响。

### 思考语言

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `thinkingLangGuard` | 1 | 思考语言守卫（1 开 / 0 关；每轮注入中文约束 + 检测英文思考） |
| `thinkingLangStrict` | 1 | 检测到英文思考就强制中文重来（1 开 / 0 关；会多花一次生成的 token） |
| `timeZoneHint` | 1 | 每轮注入时区基准：固定 UTC+8 / Asia/Shanghai，并带注入时刻的当前时间；防止把 UTC 当本地时间（2026-11-26 加） |

### 调度器重试

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `scheduleRetryEnabled` | 1 | 总开关 |
| `scheduleRetryIntervalSec` | 60 | 心跳间隔（秒，最小 5） |

### 会话健康

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `sessionHealthEnabled` | 1 | 巡检总开关（1 开 / 0 关） |
| `sessionHealthMinutes` | 5 | 巡检间隔（分钟） |
| `sessionHealthDays` | 3 | 只看最近几天的会话 |
| `sessionHealthFallbackScan` | 0 | 兜底同步扫盘的开关（0 关 / 1 开）；默认关，关着时请求永远只读快照 |
| `sessionHealthFallbackMinutes` | 10 | 兜底阈值（分钟，下限 60 秒）：快照距今超过它、且当前没在扫，才在请求里同步补扫一次 |

宿主侧零 token 读会话事件流（后台增量扫描），按轮统计 reasoning 里「短行（≤2 字）占比」和分句重复率。判据（`judgeRows`）：至少 50 行起算，连续两轮 >0.15 报**红**、单轮 >0.25 且 ≥100 行也报**红**；单轮峰值 >0.1 报**黄**（watch）。分句 dedup 正常 ≥0.90、0.78–0.88 轻度、0.54–0.71 明显退化。另有**五个**补充信号：①整句复读（dedup<0.75 且 8 字以上片段，或同句 ≥50 次）；②2–6 字纯中文短词单轮 ≥50 次（口癖）；③中文单字行单轮 ≥10 次且占比 ≥0.15（还要单轮 ≥30 行）；④空答复单轮 ≥3 次；⑤峰值只在 ≥50 行的轮里取，否则一个 8 行的小轮会盖住真问题轮。复读台账命中是第六个参考量，不单独定档。**峰值只在 ≥50 行的轮里取**，否则一个 8 行的小轮会盖住真问题轮。

复读台账从 `<cacheDir>/repeat-guard.jsonl` 读（和拦截写的是同一份），不是插件目录下的 `.cache`。**轮转卷 `repeat-guard.jsonl.1` 一起读**——0.3.0 起统一走 `lib/repeat.js` 的 `readGuardRows()`，`knight_repeat_stats` 与健康面板是同一个读取入口，轮转不再丢历史。

台账分类只有一份实现：`lib/repeat.js` 的 `classifyRepeatRow()` / `tallyRepeatRows()`，健康面板（`readGuardHits`）与 `knight_repeat_stats` 共用。2026-11-27 之前两边各写一套 if，同一条 `tool:'fused'` 记录面板报「工具提醒被抑制」、统计工具报「熔断截断」，数字对不上。

档位共十一种：`fold`（折叠）｜`suppressed`（限流暂存）｜`toolHit`（工具循环提醒）｜`toolSuppressed`（工具提醒被抑制）｜`dedupPass`（去重放行）｜`cooldownPass`（冷却放行）｜`truncated`（普通拦截截断，fused:false，**算命中**）｜`fusedTruncated`（熔断截断，fused:true，**不算命中**）｜`passed`（流式放行）｜`unknownFuse`（历史熔断·结果未知）｜`unknown`。

**为什么两种截断要分开**：混成一档时，普通拦截（命中后按阈值截断）会被从「命中」里扣掉，真台账实测命中数从 140 掉到 0，而它本来是命中过的。`fused:true` 的熔断截断才是「没命中却截了」，两者对外的含义完全不同。

**判定顺序**：折叠 / 限流暂存 / 工具事件 / 去重 → `recover` 终态 → `streamOutcome`（0.2.9 起新行显式记录 `'truncated'` 或 `'passed'`，仅 fused:false 归普通截断）→ 旧行推断。旧行只认能确认的字段：`cooldown-pass`/`cooldown` 计冷却放行、`cooldown-cap` 计熔断截断；**`fused:false` 加有限的非负 `used` 就是旧普通拦截的证据**（0.2.5–0.2.8 思考段只写 `{kind, fused:false, used}`，不带 `where`，真台账有 133 条这种形状）；**正文终处理那条（`where:'text'` 的 `recovery`/`handoff`/`exhausted`）在 0.2.8 其实没有截断却写了 `fused:true`，且台账跨版本无版本号，一律归「历史熔断·结果未知」，不冒充截断**。缺 `where` 的旧行同理——缺省是最不可信的信号，不能凭它判成思考段截断。

前端经 `/api/mmy-knight/session-health` 取两个槽位（输入框右侧「健康」徽章），状态落 `<cacheDir>/knight-health.json`。定位：复读拦截管事前拦，这里管事后观测，判据同源、不分两处；要换会话前先看一眼这个徽章。

### 公共

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `cacheDir` | `$DSH_HOME/cache` | 日志与状态目录 |

日志：`<cacheDir>/repeat-guard.jsonl`（每次命中一行）、`<cacheDir>/mmy-knight.log`（加载与诊断）、`<cacheDir>/thinking-lang.log`（思考语言检测）。宿主侧的 `startup-catchup` 与 `mmy_repeat_guard` 会同时读工作区 `.cache` 和 `$DSH_HOME/cache`，默认配置下两边都能看到。

## 开发

```bash
npm test          # 判据 / 熔断 / 流截断 / 折叠 / 工具循环 / 过程纪律 / 调度重试 / 分帧 / 巡检周期 / 台账口径 / 尾窗剥离 / 几何扩步 / 请求路径 / 工作线程 / 阈值边界 / 增量指纹（189 例，本机实测 2–20 秒）
node --check lib/index.js
```

测试需要本地有 `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-tools` 与 `@deepseek-ai/schemastery`（peer 依赖）。
本地开发时可以把它们 junction 到 `node_modules/`（该目录已 gitignore），别把依赖提交进仓库。

## 已知边界

- 判据是启发式的：宁可漏判，不误伤清单与代码块
- 句子复读判据看「窗口内同一句出现次数 + 去重率」：4 种说法循环时窗口 40 句里每种 10 次，稳过门槛；正常长文本同一句偶尔出现 5 次不会被误伤
- 熔断后强制交接**默认开启**：它会写 `memory/交接.md` 并调 `mmy_new_chat` 新建会话；不想要就设 `repeatGuardHandoff: 0`
- 过程纪律默认关：注入成 user message 会被模型当正文引用，nudge 判据再把它当复读截断，形成死循环（2026-11-09 实测注入 546 次把输出切碎）
- 调度器重试依赖 `ctx.root.get('schedule')`；宿主没有 schedule 服务时静默跳过
- 思考语言守卫 0.3.0 起是几何扩步：检查点稀疏，**短暂混进思考的英文（几百字就被中文盖回去）可能漏报**；宁可漏判也不阻塞流，strict 模式下要更稳就得把 `repeatGuard` 之外的成本算进去
- 会话健康面板的数据来自后台快照：`pending / stale` 时数字会比真实情况旧几秒到几分钟；兜底同步扫盘只在漏两轮后才触发，别把它当实时接口
- 台账超过 2 MiB 的卷按尾部 1 MiB 截断读：`knight_repeat_stats` 与面板在这种情况下都是「最近一段」的统计，不是全量

## License

MIT
