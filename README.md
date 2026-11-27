# dsh-mmy-knight

DSH 的「小伊的守护骑士」：拦住模型复读打转、催它别闷头干活、盯住思考语言，顺手把调度器的投递失败捞回来。

四件事，一个插件：

| 模块 | 干什么 |
| --- | --- |
| 复读拦截 | 挂在 `llm/stream` 上实时看思考段（可选正文），发现碎嘴短句、整段重复、句子复读、原地打转、工具调用重复就打住，经 `agent/turn-stopping` 推一条带证据的续跑指令；连续熔断会先静默冷却，再不行就转强制交接 |
| 过程纪律 | 挂在 `agent/pre-step` 上，连续 N 步「只调工具没说话」就注入一条提醒，催模型用 mmy_say 语音播报进度（默认关，`progressNudgeSteps` 调） |
| 思考语言 | 每轮注入中文思考约束；流式检测思考段里的英文，strict 模式经 `agent/turn-stopping` 推「用中文重来」 |
| 调度器重试 | `dsh-schedule` 在「到点任务全失败」时不再排下一次 timer，任务会永久休眠；每 60 秒调一次 `requestDrive()` 让它重新扫描 |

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

宿主侧零 token 读会话事件流（后台增量扫描），按轮统计 reasoning 里「短行（≤2 字）占比」和分句重复率。判据：至少 50 行起算，连续两轮 >0.15 报黄、单轮 >0.25（每 100 行）报红；分句 dedup 正常 ≥0.90、0.78–0.88 轻度、0.54–0.71 明显退化。另有三个补充信号：2–6 字分句单轮 ≥50 次、中文单字行单轮 ≥10 次且占比 ≥0.15、复读台账命中次数。**峰值只在 ≥50 行的轮里取**，否则一个 8 行的小轮会盖住真问题轮。

复读台账从 `<cacheDir>/repeat-guard.jsonl` 读（和拦截写的是同一份），不是插件目录下的 `.cache`。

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
npm test          # 判据 / 熔断 / 流截断 / 折叠 / 工具循环 / 过程纪律 / 调度重试 / 分帧 / 巡检周期 / 台账口径（83 例）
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

## License

MIT
