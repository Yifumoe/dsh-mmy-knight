# dsh-mmy-knight

**小伊的守护骑士**是一个 DeepSeek Harness（DSH）插件，提供复读拦截、思考语言守卫、会话巡检和调度器重试，也可按需提醒模型汇报进度。

**版本 0.3.8** · **Node.js ≥ 22.15** · [MIT 许可](LICENSE)

[安装前评估](#装之前先评估) · [安装](#安装) · [配置](#配置) · [判据详解](#判据详解) · [故障排查](#故障排查) · [已知边界](#已知边界) · [开发](#开发) · [版本历史](#版本历史)

## 装之前先评估

1. **宿主兼容性。** 确认 DSH 提供 `llm/stream`、`agent/pre-step` 和 `agent/turn-stopping`。巡检还需要宿主的 Node.js 运行时支持 Zstd。安装后需重启 DSH，重启会中断正在运行的任务，请安排在空闲时段。
2. **生成行为。** 思考语言守卫、每轮提示和严格模式默认开启，检测到英文思考时可能要求模型重新生成。复读拦截默认关闭，启用后也会检查正文，命中时可能截断输出。开启拦截并达到熔断交接条件时，默认会提示模型写 `memory/交接.md` 并新建会话；该步会先确认本轮清单里有没有可点名的建会话工具，有才点名，缺工具或无法确认时不点名、改为把交接摘要交给你自行开新会话。只想拦截时设 `repeatGuardHandoff: 0`。
3. **后台行为。** 巡检默认每 5 分钟读取最近 3 天活跃的会话，每轮最多 60 个（`sessionHealthLimit` 可调），并保存本地快照。调度器重试默认每 60 秒发一次驱动请求。介意读取会话日志，可先设 `sessionHealthEnabled: 0`。

**播报可选。** 过程纪律提醒默认关闭。开启后，确认工具可用时才点名播报工具。工具缺失或清单不可读时，过程提醒使用文字。默认开启的每轮交流提示也只在确认工具可用时点名，并保留文字备选。

拿不准时，可在测试 profile 按需启用。完整默认值与限制见[配置](#配置)和[已知边界](#已知边界)。

## 安装

以下命令以 `desktop` 为例，请使用实际运行 DSH 的 profile。

### 从源码安装

首次使用时克隆仓库。已有源码时，从仓库目录执行最后一行。

```bash
git clone https://github.com/Yifumoe/dsh-mmy-knight.git
cd dsh-mmy-knight
dsh plugin --profile desktop add "file:$(pwd)"
```

### 从 tarball 安装

在源码目录打包，再将生成的文件交给对应 profile。示例文件名对应当前版本。

```bash
npm pack
dsh plugin --profile desktop add file:./dsh-mmy-knight-0.3.8.tgz
```

### 确认安装

1. 重启 DSH，在「设置 → 插件」找到「小伊的守护骑士」。
2. 确认巡检已开启，等待首次后台扫描，查看输入框旁的「健康」徽章或[巡检接口](#巡检接口)。
3. 要验证复读拦截，可在测试 profile 显式开启 `repeatGuardEnabled`、关闭 `repeatGuardHandoff`，观察模型生成的内容和 `knight_repeat_stats`。总开关关闭时，流式拦截不会产生新的命中。

## 配置

可在设置页修改，也可写进 `cordis.patch.yml`。以下示例仅开启复读拦截，并显式关掉熔断交接。

```yaml
- id: dsh-mmy-knight
  config:
    repeatGuardEnabled: 1
    repeatGuardHandoff: 0
```

### 复读拦截

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `repeatGuardEnabled` | 0 | 总开关（1 开 / 0 关） |
| `repeatGuardEchoMin` | 2 | 碎嘴短句连续几次算复读（单字项固定 3 次） |
| `repeatGuardParaMin` | 3 | 整段重复：连续几行全等 |
| `repeatGuardSentMin` | 5 | 句子复读：同一句出现几次（窗口 40 句，去重率 ≤50% 才算循环；工具调用前导语自动跳过） |
| `repeatGuardLoopMin` | 4 | 原地打转：短行重复多少次 |
| `repeatGuardMaxRun` | 10 | 最长连续相同句数（实测正常思考最多 6 连、异常最少 45 连，10 落在空隙里；0 = 关） |
| `repeatGuardShortRepeat` | 8 | 口头禅：同一极短句出现几次 |
| `repeatGuardTinyRepeat` | 5 | 两字行口癖：≤2 字的行（「跑。」）在 40 行窗口里出现几次（还要占窗口 ≥10%；正文不翻倍；受「也查正文」`repeatGuardBody` 总开关约束：关掉时这条也不跑） |
| `repeatGuardBody` | 1 | 也查正文（默认开；正文重复是真实事故） |
| `repeatGuardNudgeRun` | 3 | 系统提醒复读：连续几行含提醒标记算复读 |
| `repeatGuardDedup` | 1 | 同指纹去重：截断后续流再命中只放行不重复 steer |
| `repeatGuardDedupWindow` | 10 | 去重窗口（分钟） |
| `repeatGuardDedupMaxPasses` | 2 | 同指纹每窗口最多放行几次（0 = 关） |
| `repeatGuardDedupText` | 0 | 正文也参与去重 |
| `repeatGuardFuse` | 2 | 熔断窗口内最多拦几次 |
| `repeatGuardFuseWindow` | 15 | 熔断统计窗口（分钟） |
| `repeatGuardCooldownMin` | 10 | 熔断后静默冷却（分钟） |
| `repeatGuardMaxRecoveries` | 1 | 熔断后自动恢复几次 |
| `repeatGuardHandoff` | 1 | 恢复后仍熔断时提示模型写交接文件并新建会话（工具不可确认时只给摘要，请用户自行开） |
| `repeatGuardCooldownMax` | 8 | 冷却期放行预算：同会话命中超过这么多次就截断终止本轮（0 = 不限） |
| `repeatGuardFold` | 0 | 退化步折叠（默认关，见[已知边界](#已知边界)） |
| `repeatGuardFoldDryRun` | 1 | 折叠先只观察 |
| `repeatGuardFoldMinChars` | 300 | 折叠：思考段最短多少字才处理 |
| `repeatGuardToolLoop` | 3 | 工具调用重复：同参数重复几次算打转 |
| `repeatGuardToolWindow` | 20 | 工具调用重复：看最近多少步 |

### 过程纪律

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `progressNudgeSteps` | 0 | 连续几步只调工具、没有文字或播报时提醒一次 |

提醒会按本轮的工具清单选择话术。确认有可用播报工具时才点名，工具缺失或清单不可读时改用文字。文字回复和可识别的播报调用都计作已汇报。

2026-11-17 起，每轮的多条重申（思考语言 / 时区 / 交流习惯 / 行动锚 / 完整度）由多条 user message 合并成一条注入：内容不变、条数减少，省掉每轮重复的框架开销。

### 思考语言

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `thinkingLangGuard` | 1 | 思考语言守卫（每轮注入中文约束 + 检测英文思考） |
| `thinkingLangStyle` | 1 | 控制每轮交流提示（含播报与文字备选）；关闭此项可单独去掉交流提示 |
| `thinkingLangStrict` | 1 | 检测到英文思考就强制中文重来（会多花一次生成） |
| `timeZoneHint` | 1 | 每轮注入时区基准：固定 UTC+8 / Asia/Shanghai + 注入时刻的当前时间 |
| `actionAnchor` | 1 | 每轮注入行动锚：一步只做一件事、调用工具前不加引导句、不原地复述；与语言约束分开开关 |
| `outputCompleteness` | 1 | 每轮注入完整度要求（结论 / 依据 / 过程齐全，不许为了利落砍验证步骤） |

### 调度器重试

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `scheduleRetryEnabled` | 1 | 总开关 |
| `scheduleRetryIntervalSec` | 60 | 心跳间隔（秒）。设置范围 0~2,147,483 秒，运行时最短 5 秒（0 与 1~4 也按 5 秒跑；负数由配置 schema 拒绝，存量配置运行时同样夹到 5 秒） |

这个钩子**只发出驱动请求，不等待也不消费结果**：`requestDrive()` 在当前宿主返回 `undefined`（不是 thenable），
所以调用返回不代表任务已执行成功；任务结果与内部异步错误以宿主调度日志为准。
实测（2026-11-29，临时 `DSH_HOME` + `dsh-base`/`dsh-web-app` 隔离实例，报告见 `.cache/probe-requestdrive.md`）：
①方法确为函数，但**在插件 `apply` 那一刻 `ctx.root.get('schedule')` 还是 `undefined`**，服务是之后才挂到根域的——所以每次都现取是必需的，不是保守写法；
②返回 `undefined`，等待其返回值无法得知任务结果；
③隔离环境中同一 tick 连调三次，`runtime.running` 只进入运行态一次，约 1.2 秒后回落。

### 会话健康

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `sessionHealthEnabled` | 1 | 巡检总开关 |
| `sessionHealthMinutes` | 5 | 巡检间隔（分钟），设置上限 35,791 分钟。修改后需重载插件，定时器与快照过期阈值在装配时计算 |
| `sessionHealthDays` | 3 | 只看最近几天的会话 |
| `sessionHealthLimit` | 60 | 每轮最多纳入的会话数（至少 1；超限在 tick 日志告警） |
| `sessionHealthFallbackScan` | 0 | 同步兜底扫盘开关（默认关；关着时请求永远只读快照） |
| `sessionHealthFallbackMinutes` | 10 | 兜底阈值（分钟，下限 60 秒、上限 1440 分钟）：快照距今超过它、且当前没在扫，才同步补扫一次 |

### 公共

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `cacheDir` | 留空（= `$DSH_HOME/cache`） | 日志与状态目录 |

日志都在 `<cacheDir>` 下：

| 文件 | 内容 |
| --- | --- |
| `repeat-guard.jsonl` | 每次命中一行（超过 2 MiB 轮转成 `.1`，只留一卷） |
| `mmy-knight.log` | 加载与诊断 |
| `thinking-lang.log` | 思考语言检测 |
| `knight-health.json` | 会话巡检快照 |
| `knight-health-tick.log` | 每次定时巡检一行（用来确认定时器还在跑） |

## 判据详解

### 复读拦截判据

启用复读拦截后，下列判据用于识别重复。是否截断取决于当前通道、去重和熔断状态。

| 判据 | 触发条件 |
| --- | --- |
| **碎嘴短句** | 整行等于 `ok.` / `好的。` 这类短句，连续出现 `repeatGuardEchoMin` 次（单字项固定 3 次）。白名单内的「好。好的。对。是的。嗯。行。可以。收到。明白。」放行 |
| **整段重复** | 至少 8 字的同一行连续出现 `repeatGuardParaMin` 次。正文阈值放宽，代码或纯符号另有更高门槛 |
| **句子复读** | 同一长句在 40 句窗口里达到 `repeatGuardSentMin` 次，且窗口近半数可归为重复。短句保留上下文位置，避免长短句交替时误报 |
| **原地打转** | 短行在窗口里重复 `repeatGuardLoopMin` 次 |
| **最长连续相同句** | 句子级最长连续相同 `repeatGuardMaxRun` 句（`0` = 关；行首编号/缩进不同时行级判据会漏，这条补上） |
| **口头禅** | 同一极短句出现 `repeatGuardShortRepeat` 次 |
| **两字行口癖** | ≤2 字的行在 40 行窗口出现 `repeatGuardTinyRepeat` 次且占比 ≥10%（受「也查正文」`repeatGuardBody` 总开关约束：关掉时这条也不跑） |
| **系统提醒复读** | 含「（过程纪律提醒）」标记的行连续 `repeatGuardNudgeRun` 行；单行里该标记出现 ≥5 次也直接命中 |
| **工具调用重复** | 同参数同工具在最近 `repeatGuardToolWindow` 步里重复 `repeatGuardToolLoop` 次 |

**思考段有 600 字门槛**（`THOUGHT_MIN_CHARS`）：不足 600 字不做整段判据。门槛从初版就在，代价是短思考里反复的「写。」「跑。」不会被拦 —— 正文通道不受此限。这个数字有常量、有注释、有测试（改数字必须同步改文档）。

流式输出中，尚未闭合的代码围栏内容会跳过自然语言判据。拦截时仅清理能定位到的重复行，找不到可清理的行则完整保留已生成的文本。可见提示区分续跑与本轮结束。

**动作阶梯**：

1. **提醒** —— 截断当前流，推一条带证据的续跑指令（证据 = 原文片段 + 次数）。
2. **熔断** —— 同会话在窗口内被拦超过 `repeatGuardFuse` 次，进静默冷却 `repeatGuardCooldownMin` 分钟，冷却期只放行不打断。
3. **恢复** —— 冷却后自动恢复 `repeatGuardMaxRecoveries` 次。
4. **强制交接** —— 恢复后仍熔断，向模型发出写 `memory/交接.md` 并新建会话的交接指令（`repeatGuardHandoff: 0` 可关）。文案里的工具名不再是写死的：插件会拿本轮可用工具清单去匹配建会话工具，命中才点名真名；清单为空或读不到时只要求写交接文件并把摘要交给用户，请用户自行开新会话。

冷却期还有放行预算 `repeatGuardCooldownMax`：同会话命中超过这么多次就截断终止本轮，不再无休止放行。

### 思考语言守卫

每轮注入一句中文约束；流式过程中按**几何扩步**检查（前 5 次步长 200 字，之后每次 ×1.6），一旦判成英文思考就停下：

- 判据：`chars >= 200 && latin >= 150 && cjk / chars < 0.05`
- 非 strict：记一条日志（`thinking-lang.log`）
- strict：经 `agent/turn-stopping` 推「［语言纠正］刚才这一步的推理写成了英文。请改用简体中文重写这一步。」

**围栏与诊断输出**：只用自然语言判定。未闭合的代码围栏从起点起跳过，围栏位于文本开头时也是如此。闭合围栏中的代码、有明确格式的日志和堆栈，以及完整的独立 JSON 都排除在语言计数之外。

### 过程纪律

挂在 `agent/pre-step`。连续 `progressNudgeSteps` 步只有工具调用、没有文字或可识别的播报时，就注入一条提醒。默认关，因为它注入的是 user message，模型可能把它当正文引用，然后被复读判据当成复读截断（2026-11-09 实测注入 546 次把输出切碎）。

### 会话健康徽章

宿主侧零 token 读会话事件流（后台增量扫描，跑在 `worker_threads` 里），按轮分别统计思考段与正文的短行占比和分句重复率。现有徽章沿用最近思考段的档位；正文档位只有在异常（危险/留意）时才在会话行上单独标出，正常时不显示——正常时它和主档同义，纯属刷屏。

**档位判据**（`judgeRows`）：

| 条件 | 档位 |
| --- | --- |
| 连续两轮短行占比 > 0.15 | **红**（退化） |
| 单轮 > 0.25 且 ≥100 行 | **红** |
| 单轮峰值 > 0.1 | **黄**（watch） |
| 其余 | 绿 |

至少 50 行起算。**峰值只在 ≥50 行的轮里取** —— 否则一个 8 行的小轮会盖住真问题轮。

**五个补充信号**（任一命中就单独标出）：

1. **整句复读**：去重率 < 0.75 且 8 字以上片段重复，或同句 ≥50 次
2. **2–6 字纯中文短词**：单轮 ≥50 次（口癖型退化）
3. **中文单字行**：单轮 ≥10 次且占比 ≥0.15（还要单轮 ≥30 行）
4. **空答复**：单轮 ≥3 次
5. **峰值取法**：只在 ≥50 行的轮里取

复读台账命中数是**第六个参考量，不单独定档** —— 没有证据表明台账命中频次与会话退化相关（同一个 MCP 工具反复调用会被记成工具循环，但那不代表会话在退化）。

分句去重率参考：正常 ≥0.90、0.78–0.88 轻度、0.54–0.71 明显退化。

### 台账分类

复读台账的分类只有一份实现：`lib/repeat.js` 的 `classifyRepeatRow()` / `tallyRepeatRows()`，健康面板（`readGuardHits`）与 `knight_repeat_stats` 共用。2026-11-27 之前两边各写一套 if，同一条 `tool:'fused'` 记录面板报「工具提醒被抑制」、统计工具报「熔断截断」，数字对不上。

| 档位 | 含义 | 算命中吗 |
| --- | --- | --- |
| `fold` | 退化步折叠 | 否 |
| `foldError` | 折叠/预扫自身出错（`fold:'error'` / `'sweep-error'`） | 否 |
| `suppressed` | 限流暂存 | 否 |
| `toolHit` | 工具循环提醒 | 否 |
| `toolSuppressed` | 工具提醒被抑制 | 否 |
| `dedupPass` | 去重放行 | 否 |
| `cooldownPass` | 冷却放行 | 否 |
| `truncated` | **普通拦截截断**（fused:false） | **是** |
| `fusedTruncated` | 熔断截断（fused:true） | 否 |
| `passed` | 流式放行 | 否 |
| `unknownFuse` | 历史熔断·结果未知 | 否 |
| `unknown` | 无法判定 | 否 |

**为什么两种截断要分开**：混成一档时，普通拦截会被从「命中」里扣掉，真台账实测命中数从 140 掉到 0，而它本来是命中过的。`fused:true` 的熔断截断才是「没命中却截了」，两者对外含义完全不同。

**为什么折叠出错要单列一档**：`fold:'error'` / `fold:'sweep-error'` 是折叠自己失败时写的行，以前一律落进 `fold`，面板上看着「折叠成功」，其实一次也没折 —— 拿故障冒充正常行为。单列后它仍不算命中，`repeatGuardStats` 会多给一个 `foldError` 计数和「折叠出错 N」的文案。

**判定顺序**（旧行也要能读懂）：折叠出错 → 折叠 / 限流暂存 / 工具事件 / 去重 → `recover` 终态 → `streamOutcome`（新行显式记 `'truncated'` 或 `'passed'`）→ 旧行推断。

旧行只认能确认的字段：`cooldown-pass` / `cooldown` 计冷却放行、`cooldown-cap` 计熔断截断；**`fused:false` 加有限的非负 `used` 就是旧普通拦截的证据**（0.2.5–0.2.8 思考段只写 `{kind, fused:false, used}`，不带 `where`，真台账有 133 条这种形状）；正文终处理那条（`where:'text'` 的 `recovery` / `handoff` / `exhausted`）在 0.2.8 其实没截断却写了 `fused:true`，且台账跨版本无版本号，一律归「历史熔断·结果未知」。**缺 `where` 的旧行同理 —— 缺省是最不可信的信号。**

**读取规则**：活跃卷与轮转卷 `.1` 一起读，按 `at` 升序、按 `days` 过滤。**无时间戳的行不进任何时间窗**（否则同一条老记录会同时计入今天、近三天、近七天），条数用 `undatedCount` 单列。单卷超 2 MiB 按尾部 1 MiB 截断读，此时统计是「最近一段」不是全量，文案会显式标注。

## 故障排查

### 看不到插件设置

- 确认 profile 对：`dsh plugin --profile desktop list`
- 看 `<cacheDir>/mmy-knight.log` 有没有 loading 记录，语法错会在这里报

### 复读拦截未生效

- `repeatGuardEnabled` 默认是 **0**，要去设置页打开
- 思考段不足 600 字不做整段判据，短思考里的「写。」本来就不拦
- 用 `knight_repeat_stats` 查看截断、放行和冷却等分类，或检查 `repeat-guard.jsonl`

### 健康徽章暂无数据

- 首次扫描由工作线程读取符合时间范围的会话，最多 60 个。扫描完成后才会发布快照
- 之后每 5 分钟一次增量；`knight-health-tick.log` 末尾有没有新行能确认定时器活着
- 快照过期时检查后台刷新状态。出现「巡检暂不可用」时，看接口的 `rootState` 和 `fileIssues`

### 台账数字偏少

- `knight_repeat_stats` 默认按天过滤，无时间戳的行不计入
- 单卷超过 2 MiB 时是截尾统计，文案里有标注

### 巡检线程持续失败

- `debug.refresh.worker` 里有 `failures` / `lastError` / `nextAttemptAt`
- 退避 30 秒起、每次翻倍、封顶 10 分钟；GET 轮询不消耗退避，扫描成功即重置
- 持续失败时保留上一份快照（`degraded`），**不会自动退回同步扫盘** —— 那会把主线程卡十几秒

### 修改配置后未生效

- `sessionHealthMinutes` 一类装配期读取的字段，**要重载插件**
- 其他字段下一轮就生效

## 已知边界

- 判据是启发式的。长清单、代码块和正常重复内容仍可能误判，建议用自己的会话样本验证。
- 句子复读看「窗口内同一句次数 + 去重率」：4 种说法循环时窗口 40 句里每种 10 次，稳过门槛；正常长文本同一句偶尔出现 5 次不会被误伤
- **思考段 600 字门槛**：短思考里的口癖不拦（正文通道不受限）
- 开启复读拦截后，连续熔断达到条件会提示模型交接。交接依赖宿主提供的工具，可用 `repeatGuardHandoff: 0` 关闭。
- **过程纪律默认关**：注入成 user message 会被模型当正文引用，nudge 判据再把它当复读截断，形成死循环
- **几何扩步的代价**：检查点稀疏，短暂混进思考的英文（几百字就被中文盖回去）可能漏报；换回来的是守卫不再阻塞长思考流
- **中途转英文检出更晚**：`classifyThinking` 用全文比例判据（`cjk/chars < 0.05`），中段写英文再切回中文时英文被后文稀释，理论上限约等于「前缀中文长度 / 0.05」。已用测试锁住当前行为（`test/find-behavior.test.mjs`），没有改语义
- **未闭合围栏内代码不剥**：`stripCode` 要求围栏配对，流到一半还没闭合时围栏内代码会整段进复读判据。同样已锁行为
- **增量扫描的三道关**：①`ino + size + mtimeMs + ctimeMs` 全等才复用；②文件变长时分块校验**整个已解前缀**的 `crc32`，校验通过后仅把新增部分留在缓冲区。校验失败则从头解；③身份与字节同源：打开文件描述符，读取并复核同一个描述符，再关闭。扫描时发生追加按首见尺寸读取，截短时整份重读一次。
- **ctimeMs 的边界**（它补的是「同 inode + 同 size + mtime 被精确恢复」的覆写缺口，实测这种覆写后 ctimeMs 仍前进约 60ms，见 `.cache/probe-ctime.md`）：①有提权能力的备份/同步工具理论上可连 ctime 一起伪造，本机无法验证，**未量化**；②FAT32 等文件系统上 ctime 精度可能降到 2 秒，等于只能抓到间隔 >2 秒的覆写；③复制/移动会产生新 inode，走 `ino` 判据，不依赖 ctime。旧状态没有 ctimeMs（升级后首轮）时该字段不参与比较，避免把一切判成「变了」而全量重解。
- `crc32` 是完整性校验不是密码学签名：挡的是日志轮转、外部改写这类正常场景，挡不了故意凑巧碰撞
- **折叠默认关**：开启前要先在真实宿主上验成对 tool-call/tool-result 跨度遮蔽、上下文可见性、重载重扫三个场景
- 调度器重试依赖 `ctx.root.get('schedule')`；宿主没有 schedule 服务时静默跳过。它只发驱动请求，**同步 throw 会被接住并限流记录，但 `requestDrive` 内部的异步异常调用方收不到**（没有 promise、没有回调），只能看宿主自己的调度日志——这不是本插件能补的层级
- 健康面板数据来自后台快照：`pending / stale` 时比真实情况旧几秒到几分钟，别当实时接口
- **`lib/index.js:72` 的可选链守卫无需改动**：`typeof ctx?.tools?.register !== 'function'` 只是能力探测、本身不抛；`ctx.tools` 的可用性由同文件 `export const inject = ['tools']` 保证（可选链挡不住 cordis 的 Proxy，所以用 inject 声明而不是靠可选链兜底），真正的 `register` 调用另在 `try` 里。审计 C8 的「守卫写在 try 外」不构成缺陷
- **坏帧诊断只救「还读得到」的文件**：整个文件 open/read 失败（权限、文件变成目录、盘掉了）只能进 `failed` 摘要；该会话若之前有统计行会标 `stale` 保留旧数字，但那之后的新轮次一概看不到

## 开发

从源码检出目录运行下列命令。发布的插件包仅包含运行文件，测试用例随源码提供。

运行插件需要 DSH 提供 `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-tools` 和 `@deepseek-ai/schemastery`。在宿主外运行源码测试时，可将同版本的本地 DSH 依赖链接到 `node_modules/`。

```bash
npm test            # 全绿，本机 3–20 秒（例数打印在末行，以实测为准）
node --check lib/index.js
```

覆盖面：判据 / 熔断 / 流截断 / 折叠 / 工具循环 / 过程纪律 / 调度重试 / 分帧 / 巡检周期 / 台账口径 / 尾窗剥离 / 几何扩步 / 请求路径 / 工作线程 / 阈值边界 / 增量指纹。

**测试必须能抓回归**：写完新用例，先把被测逻辑临时关掉跑一遍，确认它会变红。这一步做过和没做过，可信度差一个数量级 —— 本仓库有两条测试在空环境下 `0 === 0` 也能过，就是这么找出来的。

**性能断言要在空载时看**：耗时类判据按相对系数（大/小规模比值）判定，并带一次重试；并行跑全量时 CPU 争抢偶尔抬高绝对值，真退化表现为比值明显超限，而不是单次毫秒数。

**测试不读真实环境**：一律 `fs.mkdtempSync` 临时目录 + 自造 zstd 夹具。读真实 `~/.dsh` 的用例会随本机会话增长而随机变红（实测连跑三次 `164/163/162`，红的个数每次都不同）。

### 巡检接口

| 请求 | 返回 |
| --- | --- |
| `GET /api/mmy-knight/session-health` | 会话列表、汇总、快照时间和诊断字段 |
| `GET /api/mmy-knight/session-health?sessionId=<会话ID>` | 指定会话及 `missing` 原因（若有） |

两条路径都返回 `rootState`。`ok` 表示根目录可读，`empty` 表示根目录尚未建立或为空，`sessionRootUnreadable` 表示读取失败。首次扫描尚未返回时可能为 `null`。读取失败时，`fileIssues` 会带上原因，`at` 保留上一次有效快照的时间（从未成功时为 0）。

`session.body` 单列正文档位。`limitedSessions` 是本轮因巡检上限未纳入的会话数，`guardLedger` 标明复读台账的读取状态。遇到超出预算的单条 JSONL 事件时，巡检跳过该行，在后续行继续，并通过 `jsonlOversizeLines` 报告。

调试字段

- `debug.lastScan` = `{generation, scanId, via, at, tookMs, scanned, changed, ok}` —— `via` 是 `async`（工作线程）或 `sync`（兜底），`generation` 每实例不同，用来分辨「重启了」还是「定时器没跑」
- `debug.refresh` = `{inflight, coalesced, count, last, disposed, worker}`
- `debug.backend` = `{requests, background, coalesced, sync, refreshing}`

<details>
<summary>帧级诊断与增量扫描字段</summary>

同步与工作线程的帧级诊断都随快照写入 `<cacheDir>/knight-health.json`。

- `diagnostics[]` —— 每个「尾巴有半帧 / 中间有坏帧 / 一帧都解不出」的会话一行：`id`、`ws`、`state`、`reasonCode`、`skippedFrames` / `decodedFrames`（累计）、`framesDecoded` / `framesSkipped`（**本轮**实际解压 / 跳过帧数）、`tailOffset` / `tailBytes` / `tailRounds`（尾巴连续未补齐的轮数，只作参考，判停不看它）、`tailFirstSeenAt` / `tailKey` / `tailAgeMs` / `tailStallMs` / `tailProgressAt` / `tailProgressMs` / `tailLen`（判停与进展记账，见下一节）、`rowState`（行标记与诊断同源，免得诊断说坏、行还标半帧）。
- `frames[]` —— 本轮逐文件的帧级账，与会话行分开记：`{id, ws, framesDecoded, framesSkipped, decodedTotal, skippedTotal}`。**判据在 `framesDecoded`**：纯追加一帧必须恰好 1，文件没动必须恰好 0；累计值分不清「只扫了一个文件」和「从头重解了一遍」，所以抓「偷偷全量重扫」只看本轮值。读不了盘的那一轮不进 `frames`（没真解压，不冒充「解过 0 帧」），一帧都没解出来的坏文件照进。
- 尾停记账：`tailKey` = `ino + ':' + tailOffset`（文件身份 + 尾偏移的绑定键）、`tailFirstSeenAt` = 这个键首次出现的毫秒时间戳（键一变就重记）、`tailAgeMs` = 首见至今的毫秒数、`tailStallMs` = 观察窗（= 装配时的实际巡检周期）、`tailLen` = 尾巴上那截字节数、`tailProgressAt` / `tailProgressMs` = 最后一次**有进展**的时刻与距今毫秒数。
- 判停看的是**进展**，不是键变没变：尾偏移没动，但尾巴还在变长（`tailLen` 比上一轮大）或本轮解出了新帧，都算有进展——`tailProgressAt` 重置，计时归零。这三项（尾偏移 / 尾巴字节数 / 本轮新解帧数）**同时不动**才开始累计观察窗。所以长文件末尾半帧边写边涨时不会再被误判停住，改报 `tail_progressing`；真停住（一字节不加）才会熬到 `tail_stalled`。`progressing` / `stalled` 是上层观察结论，只出现在 `reasonCode` 里；`diag.state` 仍只描述解码器看到的事实。

列表接口在快照顶层返回 `diagnostics` 和 `frames`。

</details>

## 版本历史

<details>
<summary>查看版本历史和实现复盘</summary>

### 0.3.8 后续（2026-12-06）两轮审计收口：12-04 P0–P2 + 12-06 二轮 43 条

**12-04（`6f970d8`）P0–P2。** 工具调用参数绕过截断（H1：只对正文做截断，流式 chunk 按类型逐段判）；归档会话不参与巡检（H2，不占 `limit` 名额）；多轮归因（M5）；五项开关解耦（M9）；布尔配置容错（M10：`true/false`、`1/0`、`"1"/"0"` 都认）；阈值与裁剪窗（M1/M2）；健康面板 F1–F4（深色主题、轮询退避、有限次重试、文案）。

**12-06 二轮（五维只读审查 + 独立复核，43 条）。**

- **复读（`lib/repeat.js`）**：H-01 去重第二次 run 不再吞正文，放行文本与原始流逐字节一致（独立复现 662/662）；M-01 指纹口径；M-02 回归用例；12 条 low（含 R-14 的类型防御、R-15 的 `purpose: null` 判据）。
- **会话健康（`lib/health.js`）**：M-03 卸载后 `scan` 返回 `cancelled` 不落 500，仍带 `sessions` + `summary`；M-06 `sessionHealthFallbackMinutes = 0` 收敛到 60 秒下限（不再被 `|| 10` 吞成 10 分钟）；8 条 low（归档名单坏 JSON 留痕、`allocUnsafe` 说明、tick 日志截断、`limit` 走配置（`sessionHealthLimit`，默认 60）、worker 透传、pool `messageerror`、`maxAgeDays` 下限）。
- **思考语言 / 过程纪律（`lib/thinking.js`、`lib/progress.js`）**：M-04 尾窗剥离只统计尾部 3000 字，长思考不再整段误判；M-05 每轮注入精简（去掉与其它注入重叠的重复句）；T3-03/06/07/08 文案与三态口径。
- **契约与设置页（`lib/client.js`、`lib/config.js`、`lib/schedule-retry.js`）**：M-07 `scheduleRetryIntervalSec = 0` 落 5 秒（与 README 一致）；M-06 兜底分钟字段加 `min/max/step` 并允许 0；T4-F3 提示改 40 句窗口；T4-F6/F7 分区与分组名对齐；T3-04/05 文案三态；T5-F1 性能断言改相对系数 + 一次重试；新增 `test/client-smoke.test.mjs`。
- **补遗**：`repeatGuardStats` 的 `days = 0` 不再被 `|| 1` 吞；尾窗测试改断言 3000 字窗口；设置页深色主题变量化、健康轮询指数退避（5s→60s）、`getScope` 有限次重试。

**验证。** 全量 363 例通过（45 个测试文件；补遗核对原始记录后新增 R-14/R-15 两个回归用例）。t1/t2 的原始报告在补遗时找回：t1 全文在会话 `6273e7f3` 的最终答复、t2 全文在 team.json 的 task output，43 条因此全部可对账（42 ✅ / 1 ◐ / 0 ✗ / 0 ?）。

### 0.3.8（2026-12-01）0.3.7 审查的 26 条修复落地

上游是 2026-11-30 对 0.3.7 的五路只读审查（26 条：high 7 / medium 11 / low 8）。修复主体由 Codex 在隔离仓库完成，我逐段复核后又补了一处它漏掉的退化。

**复读判据（lib/repeat.js）。** 整段重复加最短行长门槛（正文不足 8 字的行不再单独触发）；句子复读只统计长句，短句保留位置不计数，去重率条件改成「窗口近半数可归为重复」；A/B 交替加同类条件，长短句交替不再误判；`trimRepeated` 在证据定位不到可删行时**完整保留原文**，不再砍半；代码围栏判据重写为 `stripInlineCode` + `scanFences` + `stripFencedSlice` + `openFenceStart` 三件套，支持 `~~~`、0–3 空格缩进、以及未闭合围栏（此前会把围栏后的散文一起吞掉）。

**语言守卫（lib/thinking.js）。** 改为复用 `repeat.js` 的围栏实现，单一真相；新增 `stripDiagnostics` 剔除有明确格式的日志行、堆栈行和合法的独立 JSON，自然语言照常参与判定。

**会话巡检（lib/health.js）。** 思考段与正文分两条通道统计（此前正文完全不进统计）；单行超过 256 KiB 的 JSONL 事件整行跳过并计数，不再撑爆解析；`st.tail` 改用 `Buffer.from(...).toString('utf16le')` 拷贝，避免一个小尾巴钉住整个大缓冲；`cacheCost` 把未完成尾部也算进容量单位；续解前缀改为分块累计 `zlib.crc32` 全量校验，校验不过就从头解，宁可多解一轮也不给错数字。

**设置页（lib/client.js）。** 4 个 1/0 字段改 `switch`；带上下限的数值字段在保存前本地拦截，不再把越界值发给宿主后只看到一句「宿主拒绝了这次写入」；面板新增未扫描会话数、台账问题；正文档位只在异常时单独标出（正常时与主档同义，不重复显示）。

**我补的一处。** Codex 版 `stripDiagnostics` 对未闭合 JSON 没有早退，每遇到一个形似 JSON 开头的行都要向后重扫整段剩余文本，块数一多就是 O(n²)：实测 400 个未闭合块 113 ms，早退版 0.8 ms。补了 `if (end === -1) { return kept.join('\n') + ... }` 早退，并把这条写成回归测试（`test/fixes-20261201-unclosed-json.test.mjs`，6 例，含 400 块不得超 50 块 6 倍的耗时判据）。

**验证。** 全量 361 例通过（0.3.8 当时为 328 例，此后用例随修复持续增加）。行为对比用同一组样本喂新旧两版 `analyzeRepeat`：中文 6 字行重复 12 次旧判 `para:3`、新放过；长短交替 20 次旧判 `sent:20`、新放过；但 22 字长行重复 3 次仍判 `para:3` —— 放宽的是误判，真复读还拦得住。流式性能 12000 轮追加到 23.6 万字，单次 `stripCodeTail` 0.047–0.444 ms，不随长度增长。

### 0.3.7（2026-11-29）交接文案不再写死 mmy_new_chat

第三方评测指出：熔断交接的提示词把 `mmy_new_chat` 写死在字符串里（`lib/repeat.js:1610`）。那是本机才有的工具，插件分发出去后别人装上，模型会照着去调一个不存在的名字——一句话的事，但分发场景下是硬伤。

**改法。** 把「本轮可用工具清单」的探测从 `lib/progress.js` 抽成 `lib/tool-probe.js`（`normalizeNameList` / `readToolNameSet` / `probeToolNames` / `findToolInList`），播报与交接共用同一份实现，免得两处各补一处、漂移出「话术说没能力、交接却点名」的自相矛盾。交接分支 `handoffNotice(payload)` 现探一次、不缓存，分两档：

- 清单里有建会话工具 → 点名**清单里的真名**，裸名优先，只有命名空间形态时唯一候选才认，多候选消歧不了就不点名；
- 清单为空、读不到、或宿主拒绝访问 → 只保留「写交接文件」这半句，改成请用户自行开新会话。

**刻意没做的事。** 不写「找一个类似工具」：建会话有副作用，诱导模型乱调比让它停下来更糟。也不复用播报那套「剥前缀还原裸名」——播报是只读提醒，写错最多哑火；交接会真去建会话，名字必须与清单逐字一致。

**验证。** 新增 `test/fixes-20261129-037-handoff.test.mjs` 8 例（本轮可用 / 明确空清单 / 拿不到清单三态，加裸名优先、命名空间唯一、多候选消歧、空清单不继续外扩、命名空间名原样保留）。四个变异逐项验证真红：多候选改成取第一个挂 1 例、裸名不再优先挂 2 例、空清单继续往下找挂 1 例、交接分支反转挂 5 例，还原后逐字节一致。全量 299 例通过。

### 0.3.5.7（2026-11-29）Codex 复查 0.3.5.6 抓到的三处漏

0.3.5.6 推上去之后请 Codex 独立看了一遍，它认可四条主体修复，但指出三处真漏。这三处都不是新功能写错，是**做对了大半、边界没兜住**。

**① 播报名被削短：点号只占一个字符，却被当两个字符切。** `lib/progress.js` 的 `bareNarratorName()` 原来统一用 `cut + 2` 砍命名空间前缀。`pkg__mmy_say` → `mmy_say` 是对的（`__` 两字符），但 `vendor.mmy_say` → `my_say` 是错的（`.` 只占一字符），而清单里真正能调用的名字是 `vendor.mmy_say`。**提示里写一个不存在的工具名，比不写更糟**——模型会照着调、失败，还以为是自己操作错了。

现在：内置三形态（`mmy_say` / `__mmy_say` / `.mmy_say`）与 `包名__mmy_say` 还原成裸名，其余带点号命名空间的名字**原样保留**（那是宿主给的可调用真名）。

**② 能力探测只赌 `agent` 一个位置。** `agent/pre-step` 的两个钩子原来都写 `resolveNarrator(agent ?? ctx, cfg)`，而 `agent = payload?.agent`。宿主若把「本轮可用工具清单」挂在外层 payload（而不是 agent 对象上），两个钩子都会判 `unknown` 悄悄退回纯文字。现在改 `resolveNarrator(payload ?? agent ?? ctx, cfg)`，探测候选也补齐了 `agent.toolNames` / `agent.availableTools` / `agent.session.tools`，两个位置都查。

**③ 巡检单查丢文件级诊断。** `/api/mmy-knight/session-health?sessionId=xxx` 走的是 `:1650` 那条分支，只回 `session`；而文件级诊断在列表路径里才带出。后果：会话不在列表里时，「宿主根本没有这个会话」与「文件名版本不认识」回的是同一个 `session: null`，前端分不出来——0.3.5.6 刚加的 `fileIssues` 在单查路径上等于白做。

现在单查会带上该会话的 `fileIssues`，并用 `missing` 说清三态：`notFound`（确实没这个会话）/ `unsupportedFormat`（文件在，但版本名不认识）/ `readError`（读盘出错）。

**回归**：`test/fixes-20261129-0357.test.mjs` 七例，全量 **284/284**。其中 ③b 守「列表路径也要带 `fileIssues` 与 `scannedDirs`」，③c 守「读文件阶段失败进的是 `failed` 摘要、不进 `fileIssues`，单查也得说清它不是不存在」——**两条读法、两条失败路径都得暴露，只测一条等于半条腿**。

其中 ② 的用例特意分成「直接调 `resolveNarrator`」和「走真钩子」两条——第一版只有前者，把接线改回 `agent ?? ctx` 后**全绿**，等于没锁住；补了真钩子那条才在同样变异下变红。这条教训值得记：**测分类标签不等于测接线，钩子级行为必须走钩子**。

三处变异验证（改回去→跑→还原→校验字节一致）：① 退回 `cut + 2` → 挂 2 例；② 接线退回 `agent ?? ctx` → 挂真钩子那 1 例；③ 单查退回只回 `session` → 挂 1 例。

### 0.3.5.6（2026-11-29）四条：兜底对齐 / tiny 随总开关 / 播报能力三态 / 巡检错误码分档

前两条是「文档和实现打架」的收尾，后两条是 Codex 评审里「静默吞掉信息」的两处：**配置兜底与 Schema 默认值不一致**（把守卫关着的用户悄悄拖进守卫）、**播报文案写死工具名**（没装那个工具时模型照着做、失败还以为是自己的错）、**巡检 stat 一个 catch 全吞**（宿主换会话文件格式后，面板永远显示「一切正常」）。

**① 总开关兜底 1 → 0。** `lib/repeat.js:1666` 原来是 `Number(cfg.repeatGuardEnabled ?? 1)`，与 `lib/config.js:11` 的 `Schema.natural().default(0)`、`lib/client.js:32` 的 `def: 0`、README:51「装完总开关是关的」三处都相反 —— 只在「配置对象里根本没这个键」时才会走到这个兜底（老版本快照、被清空的 settings、测试里只给 `cacheDir` 的 ctx），恰恰是那几种情况最需要「默认关」。改后 `?? 0`。补两条断言：空配置（只给 `cacheDir`）时复读样本原样透传、显式 `repeatGuardEnabled: 1` 时守卫真挂上并截断。

**② 正文两字行判据不再绕开总开关。** `lib/repeat.js:1458`（`1454-1462` 区）原来是 `cfg.bodyGuard || cfg.tinyRepeatMin > 0` 两道闸，等于「只把 tiny 调大」就能绕过 `repeatGuardBody` 这个总开关去查正文，与 :116「也查正文（默认开）」、:202「受总开关约束」两处文档矛盾。现在收成单一闸门：`const strippedBody = cfg.bodyGuard ? stripCodeTail(body, { cursor: bodyFence }) : '';`，`bodyGuard = 0` 时正文通道整条不跑（tiny 判据、`analyzeRepeat` 都不跑）。做法与 :1309 同一处闸门保持一致，并同步改了 `repeat.js:366 / :389 / :569` 三处与实现矛盾的注释。

**③ 播报与交流文案按能力三态现算（`lib/progress.js` `resolveNarrator`）。** 以前话术池和 `thinking.js` 的交流习惯直接写死 `mmy_say` / `sticker_send` / `qq_send_voice` / `mmy_restart`，模型照做但本机没装就成了「叫它做一件做不到的事」。新增 `lib/progress.js:179 resolveNarrator(ctx, cfg)`，返回 `{ names, state: 'available'|'unavailable'|'unknown', known, available, toolNames, tool }`：

- **判据只看「宿主给不给本轮可用工具清单」**（`scope.toolNames` / `availableTools` / `agent.tools` / `session.tools` / `tools.available`，属性访问抛错也在同一个 try 里），**故意不看全局工具注册表** —— 全局已注册 ≠ 本轮可用，写进文案就会指一条走不通的路。
- 拿不到清单、形状不对、抛错 → `unknown`：退回纯文字话术，一个工具名都不出现，措辞用「尝试播报 / 做不到就用一句话写清进展」，不承诺成功。
- 十句话术在调用时（不是模块加载时）按能力现算、随机且不连续重复；`lib/progress.js:290-291` 每步只算一次，同时喂给 `lastStepWasSilent(agent, narrator.names)` 与 `pickProgressNudge(narrator)`，避免「判沉默认三种形态、生成话术只认一种」的口径漂移。`lib/thinking.js:54 styleReminder(narrator)` 同源。
- 可选别名 `cfg.narratorTools`（数组或逗号分隔字符串）并进 names，**这是只读别名、不写进 `lib/config.js` 的 Schema**，所以本版配置表没有新行。

**④ 会话文件读取按错误码分档，新增文件级诊断 `fileIssues`。** `lib/health.js:207-243` 原来 `statSync` 一个 catch 全吞，ENOENT（没写盘，正常）和 EACCES（读不了）长得一模一样，宿主把文件名从 `session.v4.jsonl.zstd` 换成 v5 之后面板上也是一片「一切正常」。现在：**只有 `ENOENT` / `ENOTDIR`** 才用 `findFormatCandidate()`（`lib/health.js:110`，白名单 `/^session\.v(\d+)\.jsonl\.zstd$/`，排除当前版本、按版本升序取第一个）探「是不是换了格式」——有候选就报 `kind: 'unsupportedFormat'`（带实际文件名与期望名），没候选安静跳过；**其他错误码一律报 `kind: 'readError'`**，不再静默。诊断单列 `fileIssues` 字段（文件级，**不塞进帧级 `diagnostics`**），扫描时同时记 `scannedDirs` 当分母；面板 (`lib/client.js:601-603` 汇总行 + `:653-669` 橙色卡) 最多列 5 条、其余折叠成「…还有 N 条」。`listSessionFiles` 用 `Object.defineProperty` 挂非枚举的 `fileIssues`/`scannedDirs`，数组本身的排序、`slice`、长度语义一个没动，旧快照没有这个字段也不会炸。

**验证。** 全量 `node --test test/*.test.mjs` → **274 / 274 全绿**（基线 250 → 0.3.5.5 期 250 → 本期新增 `test/fixes-20261129-0356-repeat.test.mjs` 4 例、`-health.test.mjs` 6 例、`-narrator.test.mjs` 14 例，合计 274）。三处改动各自做过故意改坏的变异验证：把 `?? 0` 改回 `?? 1` → ①那条必红；去掉 tiny 的 `bodyGuard` 条件 → ③必红；把 `ENOENT` 分支改回裸 `continue` → ④必红。均确认「测试真的会咬住」，改回后全绿。

**已知边界。** `resolveNarrator` 拿不到工具清单时只能退到 `unknown`（退回纯文字），这对「宿主给了清单但清单形状变了」是保守的正确做法，但也意味着某天宿主真换了字段名时不会报错、只会静默降级成不点名 —— 判断依据是面板与测试都不会红，需要靠 `narratorTools` 别名手动补。

### 0.3.5.5（2026-11-28）容量上限从 200000 提到 1000000：实测证明原来拍错了

0.3.5.3 引入的有界缓存里，`CACHE_MAX_UNITS = 200_000` 是凭感觉拍的，当时文档里就标了「无真实分布依据」。这次按 Codex 的建议做了实测，结论是这个值**低到会让缓存抖动、把增量解压的收益几乎全部吃掉**。

**怎么量的。** 直接调同一个 `scanSessions`，但一个会话一份 `files` Map，各自单独扫一轮（`.cache/probe-cache-cost3.mjs`）——这样每项都不受总量闸影响，量到的是真实需求而不是被裁剪后的残值。容易踩的坑：拿「一轮全扫」的结果去统计，总量会精确贴着上限（实测 198306/200000 = 0.992），那不是自然分布，是上限削完的形状。

**分布**（本机，最近 60 个 / 最近 200 个会话）：

| | p50 | p90 | p99 | max | 合计 |
| --- | --- | --- | --- | --- | --- |
| 60 会话 units | 2851 | 7831 | 35933 | 35933 | 266000 |
| 200 会话 units | 1475 | 5004 | 17679 | 35933 | 531494 |
| 60 会话字符数 | 122423 | 314519 | 1150805 | 1150805 | 10524903 |

units 不是字节：`cost = 1 + turns.size + Σ每轮 cnt.size`，与缓存内容字符数的比值 p50 约 39、max 88。

**抖动证据**（`.cache/probe-cache-roll.mjs`，同一份数据连跑五轮，文件几乎没变）：

| 上限 | 每轮解出的帧数 | 耗时 |
| --- | --- | --- |
| 200000 | 83788 / 48038 / 8398 / 16210 / 37643 | 9.97 / 3.78 / 1.23 / 2.17 / 3.66 秒 |
| 500000 | 83788 / 4 / 0 / 0 / 0（60 会话档） | 9.40 / 0.10 / 0.04 / 0.04 / 0.04 秒 |
| 1000000 | 83788 / 4 / 0 / 0 / 0（60 会话档） | 11.0 / 0.07 / 0.04 / 0.04 / 0.04 秒 |
| 1000000 | 134450 / 1 / 0（200 会话档，合计 531742） | 15.9 / 0.08 / 0.05 秒 |

第二行是最刺眼的一处：第二轮只有 3 个文件真变了（`changed = 3`），却解了 48038 帧——被挤出缓存的会话在下一轮全量重解。

**改法。** `CACHE_MAX_UNITS` 提到 `1_000_000`，留约一倍余量（本机 200 会话合计 531742 占 53%）；同时把两条夹具从写死数字改成按常量反算（`test/fixes-20261128-0353-tail-cache.test.mjs` 的容量用例、`test/fixes-20261128-0354.test.mjs` 的 LRU 用例），否则调上限后它们会「超不动」而静默变绿。容量用例还加了一条自检：条数必须低于 `CACHE_MAX_ENTRIES`，不然测的是条目闸不是容量闸（改的时候当场撞到：反算出 3620 条，先被条目上限删到 1000 条）。

放宽不等于无界：`CACHE_MAX_ENTRIES = 1000` 仍在，单项超限闸（0.3.5.4）仍在，续解前缀整体 crc32 校验仍在。

### 0.3.5.4（2026-11-28）单项超容量上限时不再连坐清空缓存

Codex 第五封信的构造：一个较旧的 3 单位小会话 + 一个较新的 200003 单位大会话同时入缓存，`trimCache` 跑完 `retained = 0`。

根因在 LRU 循环的判据里：`while (idx < entries.length && (entries.length - idx > CACHE_MAX_ENTRIES || total > CACHE_MAX_UNITS))` 只看「剩余条目数」和「总容量」，**不看单项自身是否已经放不下**。所以最久没入选的小项先被删，减完 4 个单位仍然超限，继续删到空，最后那个大项自己也留不下——一个大项连坐清空整个缓存。若它连续入选，其余会话会反复失去增量缓存、下轮全部重解。

现在按 TTL 淘汰之后、LRU 之前加一道单项闸：`cacheCost(e) > CACHE_MAX_UNITS` 的条目直接剔除出增量缓存（当轮扫描结果不受影响，只是不进入 `files`，下次入选从 `from = 0` 全量重解）。淘汰只在「进得来、但整体挤」的条目之间发生。

三条回归（`test/fixes-20261128-0354.test.mjs`）：大项 + 一个小项共存时小项必须留下；大项 + 五个小项全部保留；大项剔除后余下小项总和仍超限时照常按 LRU 淘汰（证明新闸没有把总量约束架空）。把剔除逻辑去掉，前两条变红、第三条保持绿。

### 0.3.5.3（2026-11-28）四条复核修复：卸载闸 / 尾停误报 / 无魔数 / 缓存有界

Codex 复核留下的四条，全在 `lib/health.js`。

**卸载闸补全。** 以前 `engine.dispose` 只挂在 `httpCtx.effect` 里，宿主没有 webServer 那一路就永不调用；而 `dispose` 本身只置 `disposed = true`，在途那轮扫描照样写盘。现在插件级 `ctx.effect` 的清理函数里补 `engine.dispose?.()`；`scan()` / `scanAsync()` 在 `lastResult = result` 之前各判一次 `disposed`，命中直接返回 `{cancelled: true}`、不写状态文件；`runRefresh` 在 `await doScanAsync()` 之后复查一次（挡测试注入的替身）。

**尾停不再误报。** 旧判据只看 `tailKey = ino + ':' + tailOffset`：长文件末尾半帧「在长但没补齐」时偏移不动、键不变，熬满观察窗就误报 `tail_stalled`。现在三项同时不动才判停——尾偏移没变、尾部字节数没增（`diag.tailLen`）、本轮新增可解帧为 0；任一有进展就把 `tailFirstSeenAt` 与新增的 `tailProgressAt` 一起重置。`reasonCode` 分 `tail_progressing` / `tail_stalled` 两档，`diag.state` 仍只描述解码器看到的事实。

**无魔数文件不再静默消失。** 非空、整段没有魔数、也不是 1~3 字节魔数前缀的文件，以前 `diag.state` 停在 `ok`，会话照进 `sessions`，`diagnostics` 与 `failed` 都没有。现在新增解码状态 `noFrames`，上层无可用数据时直接判 `corrupt` 进诊断、不等观察窗。空文件（0 字节）仍是 `ok`，真魔数前缀仍是 `incompleteTail`。

**缓存有界保留。** `files` Map 以前只增不减。现在不每轮淘汰（会丢增量状态、下轮全量重解），改为记 `lastSeenRound`、保留 `CACHE_KEEP_ROUNDS = 20` 轮，入选时先校 ino、不符整项丢；另设 `CACHE_MAX_ENTRIES = 1000` 与估算容量 `CACHE_MAX_UNITS = 200_000` 的绝对上限，超限按 `lastSeenRound` 升序淘汰最久没入选的。容量由 `cacheCost()` 按 `turns.size` 与各轮 `cnt.size` 逐项累加——单会话缓存随轮数线性长，不按条目数×常数估。

面板口径同步：`lib/client.js` 的汇总行与行徽章原先把「不是 `incompleteTail`」一律算坏帧，新的 `tail_progressing` 会被标橙；现在两者都按灰「半帧」，其余才算坏帧。
### 0.3.5.1（2026-11-28）坏帧不再被静默吞掉

以前 `decodeFrames` 遇到解不开的帧就跳过去，末帧坏了就停在原地：扫描层拿到的永远是「两轮、一切正常」。中间坏一帧、尾巴只写了一半、整个文件读不了，面板上全是绿的。

现在按「错误发生在哪里」+「还有没有可用数据」分四档，不看错误码——真截短帧和「魔数+垃圾」坏尾，`zstdDecompressSync` 报的都是 `Z_BUF_ERROR / unexpected end of file`，单看错误码分不开。

| 档位 | 含义 | 怎么处理 |
| --- | --- | --- |
| `incompleteTail` | 尾部只有不完整的一帧（正在写 / 追加中途） | 停在该帧起点，下一轮补齐能接着解；**不算坏**。首见那一轮 `tailAgeMs` 为 0，天然判不了停 |
| `tail_progressing` | 尾部半帧还没补齐，但**还在长**（`tailLen` 变大）或本轮解出了新帧 | 算进行中，不判停；`tailProgressAt` 随进展重置，`tailProgressMs` 归零 |
| `tail_stalled` | 尾偏移、尾巴字节数、本轮新解帧数三项**同时不动**，熬满一个巡检周期（默认 300 秒）还没补齐 | 半帧升级为坏尾，偏移仍保留；判停依据自己出证（`tailKey` / `tailFirstSeenAt` / `tailProgressMs` / `tailStallMs`） |
| `partial` | 中间有帧解不开，但后面确实解出过有效帧 | 好帧全部留下，坏帧计 `skippedFrames` |
| `noFrames` | 非空文件里**一帧魔数都没有**、也不是 1~3 字节的魔数前缀（长的像别的格式、或整段乱码） | 当场按 `corrupt` 进诊断，不等观察窗；空文件（0 字节，新建会话还没写）仍算 `ok`，真魔数前缀仍算 `incompleteTail` |
| `corrupt` | 一帧都解不出来，且前缀里没有任何可用数据（尾巴熬满观察窗仍不补齐，坏帧之后再没解出过好帧，或整段没有魔数） | 该会话不产出统计行 |
| `unreadable` | open/read 等 I/O 失败 | 进失败摘要；有旧行就标 `stale` 保留 |

判定顺序的关键一条：**单次解码不敢定罪，也不数「第几轮」**。现在按**首见时间 + 进展**判停：给每个尾巴绑一个键 `tailKey = ino + ':' + tailOffset`（文件身份 + 尾偏移），`tailFirstSeenAt` 记这个键第一次出现的时刻，键一换（文件被替换、或尾巴往前走了）就立即重记；键没换但尾巴变长或本轮解出新帧，同样把 `tailProgressAt` 与首见时间一起重记。只有 `progressAgeMs = now - (tailProgressAt || tailFirstSeenAt)` 熬满 `tailStallMs`（= 一个实际巡检周期 `healthIntervalMs(cfg)`，默认 300 秒，即 `sessionHealthMinutes` 缺省 5 分钟）才允许判停；没熬满一律留在 `incompleteTail`。所以「启动扫一次 + 10 秒后补扫」这两轮隔得太短，**不再够格定罪**——按轮数判会在重启后当场误判。熬满后还要看前缀有没有可用数据（`turns > 0` 或 `decodedTotal > 0`）：有才升 `tail_stalled`，没有就是 `corrupt`；中间帧全坏、后面再没解出过好帧的，不等观察窗就按 `corrupt` 处理。`decodeFrames` 只报事实（半帧 / 坏帧 / 读不了），分档与判停都在上层 `scanSessions` 做；首见时间不跨重启持久化（`files` 活在实例内），升级前的老状态没有 `tailKey` / `tailFirstSeenAt`，会补记一次并写回，否则永远累不满观察窗。

面板三处都能看到：汇总行「坏帧 N / 半帧 N / 读不了 N」，会话列表每行一个灰「半帧」或橙「坏帧」小标，徽章提示里也有一句。坏帧是文件层面的问题，不混进健康档位和复读命中数。

夹具四例（`test/fixes-20261128-0351.test.mjs`）：追加半帧后补齐、永久坏尾、坏中间帧后接好帧、不可读文件旁仍有正常会话，另加一例断言线程与同步两条路径的诊断逐字段一致。

### 0.3.5（2026-11-28）续解前缀改全量 crc32

0.3.4.2 的第二道关是两段抽样指纹（头 1 KiB + 接缝前 64 字节）。Codex 构造出仍会漏的边界：**80 个等长帧里覆写中间某一帧、同时再追加一帧** —— 两段指纹都不变，于是从旧 offset 续解，中间那帧的改动被永久漏掉。

根因：抽样指纹只能证明「抽样点没被改」，证明不了「中间没被改」。改为**发现文件增长后**校验整个已解前缀的 `zlib.crc32`。成本：本机最大会话 29.5 MiB 全量 crc32 实测 13.4 ms，而该文件整轮解压本身要 1.6 秒（约 1/120），哈希跑在本轮本来就要读的 `buf` 上，不额外读盘。

**这条测试做过反例验证**：把前缀校验临时改成 `true`（等于关掉），用例立刻变红 —— 说明它真能抓回归。

同一版还带上审计 C/D 类十项（文档与代码对齐、设置页补 `sessionHealthFallbackMinutes`、`outputCompleteness` 补 schema、正文拦截默认值从 0 改回 1、`THOUGHT_MIN_CHARS` 常量化、`WINDOW_CHARS` 导出、两处测试债）。**这些与本节一起以 0.3.5 一个版本发布**（中间不再单独发 0.3.4.3）。

### 0.3.4.2 审计剩余四条

1. **增量复用只看大小**：原来只有 `if (prev && prev.size === item.size)` 一条，同尺寸原地重写永远读到旧轮次，原地变长重写从旧 offset 续解、zstd 帧边界错位（实测 12 轮只读到 11 轮）。加上 `mtimeMs + ino`，再加强制校验（见 0.3.5）。
2. **退避闸位置错**：`if (now() < nextAttemptAt) return null` 写在 `if (!worker)` 分支里，只有没有线程时才查；活线程失败后下一轮照样能立刻投递。提到 `ensure()` 开头。
3. **未闭合围栏让尾窗剥离退化**：回退切点一路退到 0 等于全文剥离，O(n²) 又回来了（实测切点 881/42006）。现在只在「该围栏在全文里确实能闭合」时才回退（切点恢复到 24869）。
4. **剪枝按插入序淘汰**：`pruneMap` 删最早插入的，长期在用的老会话反而先被删、熔断额度与冷却预算跟着清零。改为按最近活动时间淘汰。

### 0.3.4.1 五路审计后的三条修复

起因是「更新版本太快了，怕出问题」，于是开了四路只读审计 + 一路独立复核，终版统计 **high 5 / medium 20 / low 24**，按「先修数字会错的、再修会打断人的」顺序做。

1. **思考语言守卫把代码块当成英文（HIGH-1）**：`stripCodeForLang` 用成对三反引号剥围栏，流式时围栏必然未闭合、正则匹配不到，代码里每个字母都计进 `latin` → 中文散文 + 一段 JS 被判成「英文思考」，strict 下真的 steer 打断生成，还告诉用户「刚才这一步的推理写成了英文」。审计探针 24 组里 9 组真 steer；前缀中文越长命中率越低（0 字 7/7 → 200 字 0/7），与分块粒度强相关。修法：新增 `cutOpenFence()`，用「三反引号出现次数奇偶」判未闭合（行首扫描认不出「说明」两个字后面直接跟开标记、挤在同一行的写法）—— 实测七条正反例 `bad=0 / 7`。
2. **「命中」有三套口径（HIGH-4）**：统计工具算净命中（扣九档）、面板按 `kind` 直数、提示条取 `loop + sent`，一条折叠记录只要带 `kind` 就算成拦截命中。实测旧口径 3 条、真命中 2 条。新增 `NON_HIT_CLASSES` 与 `tallyRepeatRows().hits`，三处消费点读同一个数。
3. **测试读真实环境（HIGH-5）**：四个用例不传 `home` 直读 `~/.dsh`，本机会话在长就红；`apply.test.mjs` 每跑一次往 `mmy-knight.log` 追加 9 行（实测 2162 行 / 184070 B）。全部改临时目录 + 夹具。

另外三处台账数字：读写阈值差 4 倍（写侧 2 MiB 轮转、读侧写 8 MiB，截尾分支生产上永远走不到）、`days=0` 被静默改成 1 天、截尾无条件丢掉第一条完整记录。

### 0.3.4 工作线程生命周期

0.3.2 把解压+解析搬进 `worker_threads` 后主线程延迟从 11386ms 降到 12ms，但生命周期没写全：

1. **`error` 事件让线程功能永久瘫痪**：`broken = true` 抛错一次就再也不 spawn，而 `exit` 路径只清 worker 能重建。两条失败路径统一成「本代结束」，重建受退避闸控制。
2. **取消与失败塌成同一个返回值**：`dispose()` 把挂起请求 `resolve(null)`，调用方见 null 就退回同步扫 —— 实测卸载后仍同步扫 6176ms 并写快照。现在取消返回 `{cancelled:true}`，`refresh` 见它直接返回 `via:'cancelled'`，**不扫、不写盘**。
3. **没有超时**：线程卡死在一次 `postMessage` 上调用方永远等不到。加 `timeoutMs`（默认 120 秒，正常一轮 1.7–3 秒）。
4. **`in-flight` 放错层**：HTTP handler 自己的 `inflight` 只合并请求、拦不到定时 tick（tick 不经 handler），同一引擎连调两次 `refresh` 会各起一轮白扫全盘。收进引擎，两次拿到的 Promise 对象身份相同。

退避口径：`nextAttemptAt = now + min(10 分钟, 30 秒 × 2^(n-1))`；GET 轮询不消耗退避，扫描成功即清零；**默认不自动回同步**，同步扫描只留给显式开启的兜底。

### 0.3.3 诊断元数据 + 夹具测试

0.3.2 上线后我拿「GET 7–10ms + 响应体 tookMs=2809」当「扫描在后台跑」的证据，Codex 指出这个因果链是假的 —— handler 只返回**已有快照**，那 7ms 只证明读快照快；更关键的是快照里**根本没有 `via` 字段**，从响应体读不出这轮在哪跑的。

新增实例级 `generation`（`g<pid36>-<随机6位>`，两个实例同一毫秒装配也不撞号）与 `lastScan`；`scan()` 记 `via:'sync'`、`scanAsync()` 记 `via:'async'`。不放快照顶层，统一走 `debug.lastScan`（两条响应路径都能拿到）。不加 `elapsedMs` —— `tookMs` 已经是扫描耗时。

同时把空断言换成真夹具：`assert.equal(viaWorker.scanned, viaSync.scanned)` 在空目录下两边都是 0、`assert.ok(r2.changed <= 1)` 全零也满足，等于什么都没证明。新增 `test/health-worker-fixture.test.mjs` 用真 zstd 夹具锁「首扫 changed=2 → 热扫 0 → 只追加一份后 1」。

### 0.3.2 会话巡检搬进工作线程

**为什么搬**：分段计时（55 会话 / 131.9MB / 3 天）——目录枚举 39.1ms、台账 5.9ms、读盘 113ms(**1%**)、**解压 6514ms(61%)、JSONL 解析 4002ms(38%)**。读盘只占 1%，所以「按偏移只读」被实测否决；该搬的是解压+解析这 99%。

**为什么是线程**：100ms 采样的主线程事件循环延迟 —— 静止时 max 22.4ms；扫描期间只采到 8 个样本、p95/p99/max 全是 **11386ms**，主线程被整体卡死 11.4 秒。省 IO 不解决这个。

**做法**：常驻一个线程（增量状态要跨轮活着），只做「列文件 + 读盘 + 解压 + 解析 + 按轮汇总」；标题要宿主 ctx、台账只要 6ms，都留主线程补。线程起不来 / 崩了 / 投递失败，`scan` 一律 `resolve(null)` **绝不抛** —— 回退路径必须比主路径更简单。

**实测（同批 49 会话）**：同步 12037ms / 线程 9501ms，逐字段零差异，主线程最大延迟 **12ms（旧 11386ms）**。线程整体并不比同步快多少，收益全在「不挡主线程」。

### 0.3.1 台账时间口径与兜底默认关

1. **无时间戳记录不再混进时间窗**：旧口径「缺 `at` 的行保留在任何窗口里」，同一条老记录会同时计入今天/近三天/近七天。现在不传 `days` 才全量纳入，传了就剔除并用 `undatedCount` 报条数，两个入口同口径。
2. **快照新鲜度跟随巡检周期**：旧实现写死 60 秒而后台 5 分钟一轮，页面每 60 秒判一次过期、排一次后台刷新，等于用前端轮询替定时器打工。新算法取 **周期 + 60 秒余量**（下限 45 秒）。第一版写的「周期的 0.8 倍减 15 秒」（225 秒）被否掉 —— **阈值必须 ≥ 周期**，否则「过期」的含义变成「还没到点」。
3. **同步兜底默认关闭**（1 → 0）：后台定时器本来就在跑（实测 tick 日志连续 300 秒一条），兜底只对付休眠/时钟跳变；开着它等于给请求线程留一个随时会踩的同步扫盘入口。

### 0.3.0 四处性能与口径修复

1. **语言守卫改几何扩步**：旧实现每 200 字把累积全文扫一遍，是 O(n²)（120k 字阻塞 773.6 ms）。改成前 5 次步长 200、之后每次 ×1.6，流末补一次终判。累计扫描量稳定在正文的 3.07–4.53 倍；120k 从 773.6 ms 降到 14.8 ms，500k 只用 74.7 ms。一旦命中后续 chunk 只透传不累积（6.48MB 流命中后走完仅 10.5 ms）。
2. **流式守卫先截尾窗再剥代码**：`analyzeRepeat` 只看 6000 字尾窗，但每个 chunk 都把全文送进 `stripCode()`，围栏配对要扫全文。新增 `stripCodeTail()`：先截 18000 字尾窗、切点对齐行首、落在围栏内前移到围栏行首、剥完不足 6000 字窗口翻倍（最多 8 轮）。**每 chunk 扫描量从 O(n) 变成 O(18000) 常数**，等价性由 200 组 fuzz 守住。
3. **台账读取纳入轮转卷、两个入口共用一份实现**：原来轮转后只看得到新卷（实测轮转前 26000 行滚走，旧口径只剩 9000 条，新口径 35000 条）。
4. **巡检移出 HTTP 请求路径**：旧实现在请求里同步 `engine.scan()`（冷启动 6.3 s）。现在请求只读内存快照，过期就排后台刷新；返回体新增 `pending / stale / scanning / syncScanned`，前端从 `setInterval` 改自调度 `setTimeout`（pending 3 秒、失败 5 秒、有快照 60 秒）。

</details>

## License

MIT
