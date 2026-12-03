# DSH「每轮结果摘要线」调研 —— 兼一项重要更正：该线实为 CRW 自有组件

> 2026-11-30。对象：`D:\codes\deepseek-harness`（下称 **DSH**）Web UI 中"每轮结果摘要线"
> （形如 `ok 10 turns · 87.7s · 289k in · 717 out` 的居中分隔线）的渲染组件、数据来源、
> 格式化规则与生命周期；并按任务要求对照本仓（claude-react-web，下称 **CRW**）的 SDK `result` 渲染。
>
> **版本记录**：本次为只读调研，未对 DSH 仓库做任何修改，未执行 pull / 构建 / 测试 / UI。
> HEAD 固定在 **`841f76d3c51966375ebed9b25512ebce4ac02079`**
> （2026-11-28，merge PR #9462，`worktree-release-dsh-0.2.3-alpha.3`）。DSH 路径与行号均以该 commit 为准。
>
> **方法**：静态源码调研。DSH 事实只引用其 checkout 内源码与仓库内文档；CRW 对照引用本仓源码，
> 明确标注为分析而非 DSH 事实。每条结论标注 **【CONFIRMED】**（直接读到源码）或 **【INFERRED】**（推断）。
>
> **⚠ 核心更正（先读这里）**：任务描述的那条线 **不是 DSH 组件**。逐字逐样式比对后确认，
> `ok 10 turns · 87.7s · 289k in · 717 out` 正是 **CRW 自己的 result footer**
> （`src/components/message-list/MessageView.tsx:756-818` + `src/styles/messages.css:75-139`）。
> DSH 在该 pin 下**没有**任何等价的"ok + 轮数 + 时长 + in/out token"复合分隔线。
> 下文 §1 给出逐字匹配证据，§2 如实记录 DSH 真正的轮末 UI，§3 详解 CRW 这条线，§4 对照。

---

## 0. 一句话结论（TL;DR）

**【CONFIRMED】用户描述的线是 CRW 原生组件，不是 DSH 的。** 匹配精确到每个词与每条样式：

| 用户描述的视觉 | CRW 实现（本仓） | DSH 是否有等价物 |
|---|---|---|
| 状态词 `ok`（绿色/强调色） | `MessageView.tsx:805` `{isInterrupted ? '!' : 'ok'}`；`messages.css:94-98` `.result-mark{color:var(--ok-text,…);font-weight:700}` | **无**。DSH 无小写 `ok` 状态词（仅对话框按钮 `OK`，`client/locale/src/locales/en.ts:5`） |
| `10 turns` | `MessageView.tsx:762-763` `${msg.num_turns} turn${…}` | **无**。DSH 轮末不显示轮数；`N turns` 只在会话级 StatsPills（=用户轮数） |
| `87.7s`（一位小数） | `MessageView.tsx:761` `${(durMs/1000).toFixed(1)}s` | 形似但不同：DSH 用整数秒/分/时（`formatRunDuration`）或 `45.2s`/`2m42s`（`formatDuration`） |
| `289k in · 717 out`（小写 k） | `MessageView.tsx:782` `${formatTokens(inTok)} in · ${formatTokens(outTok)} out`；`format.ts:2-5` 小写 k | **无**。DSH token 格式是大写 K（`{value}K`），且 in/out 不作为后缀词 |
| 全宽分隔线 + 居中等宽字 + 两侧细线 | `messages.css:75-93` flex + `::before/::after{flex:1;height:1px}` + `font-family:var(--mono)` | DSH 聊天里唯一的"居中题注+两侧横线"分隔线是 **InheritedHistoryNodeView**（内容是"继承历史"，非统计） |
| 其余文字变暗 | `messages.css:82` `.msg.result{color:var(--fg-muted)}` | — |

**【CONFIRMED】DSH 真正的轮末 UI** 是另一套设计：`turn-process` 时长披露按钮
（"Completed in 1m 27s"）+ `turn-tail` 动作行（复制/分支/用量 pill）+ changed-files 卡片，
没有把状态/轮数/时长/token 合成一条居中分隔线。详见 §2。

**【INFERRED】关于任务前提**：用户很可能在 CRW 里看到了这条线，误以为它源自 DSH
（CRW 确实移植了大量 DSH 设计）。因此"把这条线从 DSH 移植到 CRW"是伪命题——它已在 CRW 中。
若真实意图是"参照 DSH 风格重设计 CRW 这条线"，§2/§4 给出 DSH 的可借鉴点。

---

## 1. 证据：描述的线与 CRW result footer 逐字匹配

**【CONFIRMED】** CRW 渲染 SDK `result` 帧的完整分支在 `src/components/message-list/MessageView.tsx:756-818`。
关键行（本仓路径）：

```tsx
// MessageView.tsx:757-782（节选）
const cost = typeof msg.total_cost_usd === 'number' ? `$${msg.total_cost_usd.toFixed(4)}` : ''
const durMs = typeof msg.duration_ms === 'number' ? Math.round(msg.duration_ms) : null
const dur = durMs == null ? '' : durMs >= 1000 ? `${(durMs / 1000).toFixed(1)}s` : `${durMs}ms`
const turns = typeof msg.num_turns === 'number' ? `${msg.num_turns} turn${msg.num_turns === 1 ? '' : 's'}` : ''
const inTok = usage ? (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0)
  + (usage.cache_creation_input_tokens ?? 0) : 0
const outTok = usage?.output_tokens ?? 0
const tokens = inTok > 0 || outTok > 0 ? `${formatTokens(inTok)} in · ${formatTokens(outTok)} out` : ''
// :791-798  meta = [localCommand, resumeReason, turns, dur, tokens, cost].filter(Boolean).join(' · ')
// :805      <span className="result-mark">{isInterrupted ? '!' : 'ok'}</span>
// :806      {meta && <span className="result-meta">{meta}</span>}
```

- `formatTokens`（`src/utils/format.ts:2-5`）：`n>=1000` 时 `(n/1000).toFixed(n>=10_000?0:1)+'k'`，
  即 `1234→"1.2k"`、`289000→"289k"`、`717→"717"`。**小写 k**，与用户示例完全一致。
- 分隔符 ` · `（U+00B7），`meta.join(' · ')`（`:798`）。
- 样式（`src/styles/messages.css:75-93`）：`.msg.result{display:flex;align-items:center;font-family:var(--mono);color:var(--fg-muted)}`，
  `::before/::after{content:'';flex:1;height:1px;background:var(--border);min-width:var(--size-12px)}`
  ——即"两侧细线 + 居中等宽字"。`.result-mark{color:var(--ok-text,var(--accent-text));font-weight:700}`（绿色 ok）。

**【CONFIRMED】** 在 DSH 全仓（`packages/**`，排除 node_modules/lib）检索不到该复合线：
- 无任何 locale 值同时含 `turns` + 时长 + `in`/`out` token 后缀；含 `{turns}` 的只有
  `ui-chat/src/client/locale.ts:314`（`'{turns} turns {steps} steps'`，会话级）与
  `experimental/client-ui-stats/src/client/locales.ts:303`（`'{turns} turns · {steps} steps'`，统计视图窗口合计）。
- DSH 无小写 `ok` 状态词、无 `num_turns`/`duration_ms` 结果帧、token 简写为大写 K（`client/locale/src/locales/en.ts:44`）。
- DSH 聊天节点渲染器全集（`ui-chat/src/client/chat/register-node-renderers.ts:43-103`）中无"turn-result"分隔线节点。

---

## 2. DSH 真正的轮末 UI（主调研）

### 2.1 轮末节点簇

**【CONFIRMED】** DSH 把一轮结束拆成几个独立 Chat 节点（`register-node-renderers.ts:82-101`）：

| 节点 kind | 渲染器 | 职责 |
|---|---|---|
| `turn-process` | `TurnProcessNodeView.tsx` | 时长披露按钮（"Completed in …"），可折叠整轮过程 |
| `turn-tail` | `TurnTailNodeView.tsx` | 轮末动作行：复制/分支/用量 pill + `conversation.chat.turnTail` 插槽（changed-files 等） |
| `turn-error` | `TurnErrorNodeView`（`MessageItem.tsx:447-449`） | 终态错误卡 |
| `turn-max-tokens` | `TurnMaxTokensNodeView`（`MessageItem.tsx:452-454`） | 输出触顶提示 |

`turn-tail` 的数据 `TurnTailChatData`（`contract/chat-nodes.ts:97-108`）携带 `closing`（最后一条有文本的
finalized assistant）、`branchUnavailable`、以及可选 `tokenUsage`（`TurnTokenUsage`）。

### 2.2 TurnProcessNodeView —— 时长披露（不是分隔线）

**【CONFIRMED】** `ui-chat/src/client/chat/TurnProcessNodeView.tsx:10-62`：
- 仅当 `turn.status === 'closed'` 才渲染（`:18`）。
- 时长 `elapsedMs = max(1000, turn.end.time - turn.start.time)`（`:22-23`）；
  **stopped（aborted/interrupted）或 error 时不显示时长**（`:24`）。
- 状态词（`:27-30`）：`stopped`→`message.stopped`（"Stopped"）；`error`→`message.turnProcess.failed`（"Failed"）；
  有时长→`message.turnProcess.took`（"Completed in "）；否则→`message.turnProcess.worked`（"Completed"）。
- 时长经 `formatRunDuration`（`message-chrome.ts:54-64`）拆成"数字+本地化单位"片段：
  **整数秒/分/时**，`>=60s` 进位分、`>=60min` 进位时（en 单位 `s`/`m `/`h `，`locale.ts:447-449`）。
  即 87.7s 会显示为 "1m 27s"，**不是** "87.7s"。
- 它是一个 `<button>`（可折叠），带 `aria-expanded`、隐藏 `role="status"` 播报（`:36-59`），
  **不是**居中分隔线。工具/消息/subagent 计数在 data 属性与过程组标题（`step-process.ts:28-45` 的活动摘要）里。

### 2.3 TurnTailNodeView + TurnUsagePanel —— 用量 pill

**【CONFIRMED】** `TurnTailNodeView.tsx:57-79` 渲染 `MessageIconActions`（复制/分支），
仅当 detailed 模式且 `data.tokenUsage !== undefined` 时挂 `TurnUsagePanel`（`:74-76`）。

`TurnUsagePanel.tsx:31-105`：
- 触发器是一个数据库图标 + `message.turnUsage.consumed`（"Usage {total}"）的 pill（`:48-50`），
  total = `formatTokens(usage.totalTokens)`（大写 K）。
- 点击打开 portal 对话框（`role="dialog"`），行（`:68-104`）：
  Provider/model（routes）、Cache hit %、**Uncached input**（`uncachedInputTokens`）、
  Cached input（`cacheReadTokens`，可选）、Cache write（`cacheWriteTokens`，可选）、
  Output（`outputTokens`，含 reasoning 子集）。数值用 `formatExactTokens`（千分位精确值）。

**【CONFIRMED】关键差异**：DSH 的 per-turn "输入"展示是 **未缓存输入**（`uncachedInputTokens`），
**缓存读取单列一行**，不并入"输入"。这与 CRW 把三个输入桶求和成 "in" 不同（§4）。

### 2.4 数据来源：deriveTurnTokenUsage（跨 attempt 求和、fail-closed）

**【CONFIRMED】** `tokenUsage` 由 `deriveTurnTokenUsage` 计算
（`packages/llm/token-meter/src/turn-usage.ts:178-274`，经 `ui-chat/.../conversation-nodes/turn-tail.ts:90-92` 调用）：
- 输入是**一轮的 durable 事件**（`turn/start` → `turn/end`，含 `step/start`、`step/end`、
  `assistant/message`、`assistant/attempt`、`llm/retry`、`llm/retry-started`）。
- **跨该轮所有 attempt（每个 step 的每次 API 调用 + 重试）求和**（`aggregateAttempts`，`:126-159`）：
  `uncachedInputTokens` = Σ 各 attempt 的 `inputTokens`；`outputTokens`、`totalTokens` 同理。
  **不是只取最后一次调用**。
- 缓存桶（`cacheReadTokens`/`cacheWriteTokens`/`reasoningTokens`）**仅当每个 attempt 都报告了该桶**才出现
  （`:136-138`，`every(isCount)`）；routes 仅当每个计费 attempt 都有 provider/model 归属才出现（`:142-148`）。
- **Fail-closed**：任何生命周期边界缺失、usage 不完整、计数非安全整数、或精确 total 自相矛盾，
  整个 `tokenUsage` 返回 `undefined`（`:173-176,273`）——pill 直接不显示，绝不猜测/兜底。
- `normalizeUsage`（`:81-124`）校验 `totalTokens - outputTokens >= knownPrompt`（knownPrompt = uncached+cacheRead+cacheWrite），
  即 **totalTokens = 全部 prompt 桶 + output**。

事件词汇（`packages/core/session/src/types.ts:309-322`）：`turn/start{turn}`、`turn/end{turn,reason}`、
`step/start{turn,step}`、`step/end{turn,step}`。**DSH 的 "step" = 一次模型调用 + 其工具执行**，
对应用户问题里的"API round-trip"；DSH 的 "turn" = 一个用户轮。

### 2.5 会话级 StatsPills ——"N turns" 真正出现的地方

**【CONFIRMED】** `ui-chat/src/client/chat/StatsPills.tsx`：
- `ActivityPill`（`:251-294`）detailed 模式显示 `stats.counts`（`'{turns} turns {steps} steps'`，`locale.ts:314`）+ 速度。
  这里的 `turns` 来自 `deriveStats`（`:53-84`）：`turns.add(node.turn); turns.size`——
  **当前窗口内不同用户轮的数量**，steps = assistant 节点数（API 调用数）。
- 数字优先读 durable `sessionStats` 投影，无投影时才用窗口折叠 `deriveStats`（`:166-170`）。
- `UsagePill`（`:297-348`）显示整段日志 token 总量 + 缓存命中；
  `billedInputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens`（`:118-120`）。
- `formatDuration`（`:91-99`）：`<60s`→`{seconds}s`（一位小数，`Math.round(s*10)/10`）；
  `>=60s`→`{minutes}m{seconds}s`（整数）。即 "45.2s" / "2m42s"。

**【CONFIRMED】** 所以 DSH 的 "N turns" 是**会话级用户轮计数**，不是单轮内的 API 往返数；
单轮内 DSH 根本不显示"轮数"。

### 2.6 DSH 唯一的"居中题注 + 两侧横线"分隔线：InheritedHistoryNodeView

**【CONFIRMED】** `ui-chat/src/client/chat/MessageItem.tsx:423-435`：

```tsx
<div className={css.inheritedHistoryRow} role="separator" aria-label={t('message.inheritedHistory')}>
  <span className={css.inheritedHistoryLine} aria-hidden />
  <span className={css.inheritedHistoryCaption} aria-hidden>…IconBranch… {t('message.inheritedHistory')}</span>
  <span className={css.inheritedHistoryLine} aria-hidden />
</div>
```

CSS（`MessageItem.module.css:34-57`）：`.inheritedHistoryRow{display:flex;align-items:center;gap:12px}`，
`.inheritedHistoryLine{flex:1 1 0;min-width:16px;border-top:0.5px solid var(--dsw-alias-border-l2)}`，
题注 `color:var(--dsw-alias-label-tertiary)`。**结构上与用户描述的"两侧细线+居中题注"一致，
但内容是"继承历史"（fork 会话的分界），不是统计线**。这是 DSH 聊天里最接近该视觉的组件。

### 2.7 claude-code-mods Band（等宽 + 终端色，但 turn.complete 不进聊天）

**【CONFIRMED】** `experimental/client-ui-claude-code-mods/src/client/Band.tsx:104-130` +
`Band.module.css:1-13,55-64`：输入框上方的模组绘制带，`font-family:var(--dsw-font-mono,…)`，
终端色映射（green→`--dsw-alias-state-success-primary`、dim→`--dsw-alias-label-tertiary`）。
**视觉调性（等宽+绿/暗）与用户描述吻合**，但它是通用模组渲染器，内容由模组自绘。

**【CONFIRMED】** 仓库内文档 `docs/subsystems/claude-code-mods.md`（Events 表 `turn.start, turn.complete` 行）明确：
"`turn.complete`'s `{ text }` reaches the host log, **not a line under the answer**"。
即 Claude Code 模组里"答案下方的轮末线"这一行为，DSH 桥接层**刻意不渲染**，只进宿主日志。
这进一步佐证 DSH Web UI 没有该复合线。

### 2.8 状态词汇（TurnEndReasonMap）

**【CONFIRMED】** `packages/core/session/src/types.ts:221-250`，轮末原因是一个可合并扩展的和类型：
`completed` / `aborted{reason}` / `blocked` / `error{error:LlmFailure}` / `max-tokens` /
`interrupted`（崩溃孤儿轮事后关闭）/ `forked`（fork 种子关闭）。
**没有 `ok`**；UI 侧把 completed 映射为 "Completed"、aborted/interrupted 映射为 "Stopped"、error 映射为 "Failed"（§2.2）。

### 2.9 格式化规则汇总（DSH）

**【CONFIRMED】**
- Token 简写 `formatTokens`（`token-format.ts:9-15`）：`<1000` 原值；`<1e6`→`{value}K`；否则 `{value}M`。
  缩放值 `>=100` 取整、否则一位小数（`:10-11`）。**大写 K/M**（`number.thousand='{value}K'`，`client/locale/src/locales/en.ts:44`）。
  例：517 / 12.2K / 517K / 1.2M。
- 精确 token `formatExactTokens`（`:23-30`）：千分位分组（`number.groupSeparator`）。
- 时长两套：`formatRunDuration`（整数 s/m/h，轮过程用）与 `formatDuration`（`45.2s`/`2m42s`，StatsPills 用）。
- 缓存命中 `formatCacheHitPercent`（`:67-98`）：整数百分比，部分命中绝不四舍五入成 100%（自动增加精度）。
- 分隔符：StatsPills 用 `·`（`StatsPills.tsx:154`）；过程标题用 `message.turnProcess.separator=' · '`（`locale.ts:412`）。

### 2.10 生命周期（DSH）

**【CONFIRMED】** 轮末数据全部来自 **durable session log**（`turn/start`…`turn/end` 事件），
经投影/折叠在客户端重建，因此**分页、压缩、重连重放都不丢失**（StatsPills 注释 `:44-49,162-165`；
turn-tail 由 `turn/end` 触发 `publication:'immediate'`，`turn-tail.ts:124`）。
`turn-process` 仅在轮关闭后出现；`tokenUsage` 仅在证据完整时出现（fail-closed）。
changed-files 卡片由 `ui-deliverables` 经 `conversation.chat.turnTail` 插槽贡献（`register-node-renderers.ts:97-99`）。

---

## 3. CRW result footer 详解（用户描述的实际组件）

> 本节为本仓源码事实，标注为 CRW 分析对象而非 DSH 事实。

### 3.1 数据字段（SDK result 帧）

**【CONFIRMED】** `src/types.ts:377-398` 声明 result 帧字段：`total_cost_usd`、`num_turns`、`duration_ms`、
`terminal_reason`（枚举含 `aborted_streaming`/`aborted_tools`/`max_turns`/`completed`/`model_error` 等）、`stop_reason`。
usage 在 `MessageView.tsx:768-775` 读取：`input_tokens`、`output_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`。
另有 wrapper 字段 `resume_reason`、`startup_failure_reason`（`:784-790`）与 `localCommandOf(msg)`（`:788`）。

### 3.2 渲染与格式化

**【CONFIRMED】** `MessageView.tsx:756-818`：
- `meta = [localCommand('/cmd'), resumeReason('resumed after restart'), turns, dur, tokens, cost].filter(Boolean).join(' · ')`（`:791-798`）。
- 时长（`:758-761`）：`>=1000ms`→一位小数秒（`87.7s`）；`<1000ms`→整数毫秒（`123ms`）。**无分钟进位**（与 DSH 不同）。
- 轮数（`:762-763`）：`num_turns` + 单复数 `turn/turns`。**SDK `num_turns` = 一个用户轮内的 API 往返数**（agent turn）。
- token（`:776-782`）：**`in` = input_tokens + cache_read_input_tokens + cache_creation_input_tokens（含缓存）**；
  `out` = output_tokens。注释（`:764-767`）明确 input_tokens 是"turn-accumulated prompt total"（整轮累计，非最后一次）。
  格式 `formatTokens`（小写 k，§1）。
- 成本（`:757`）：`$X.XXXX`（4 位小数），仅当 `total_cost_usd` 为 number。
- 状态标记（`:805`）：`isInterrupted ? '!' : 'ok'`；`isInterrupted` 来自 `terminal_reason ∈ {aborted_streaming, aborted_tools}`（`:173-175`）。
- 其后紧跟 `<TurnChangesCard sessionId resultUuid>`（`:815`）——changed-files 卡片。

### 3.3 样式与变体

**【CONFIRMED】** `src/styles/messages.css:75-139`：
- 基础（`:75-93`）：flex 居中、等宽 `var(--mono)`、`var(--fs-sm)`、暗色 `var(--fg-muted)`；
  `::before/::after` 两侧细线（`flex:1;height:1px;background:var(--border)`）。
- `.result-mark`（`:94-98`）：`var(--ok-text,var(--accent-text))`、粗体——绿色 ok。
- `.result-meta`（`:99-104`）：`tabular-nums`、`white-space:nowrap`。
- **interrupted**（`:108-111`）：整体 warn 色，两侧线 `color-mix(warn 45%, border)`，mark `var(--warn-text)`。
- **error**（`:117-126`）：红色分隔线（`✕ error`，`MessageView.tsx:827-830`，由 `system/error` 触发），
  meta 可收缩省略（`flex-shrink:1;overflow:hidden;text-overflow:ellipsis`），全文在 HoverHint。
- rate-limit / permission-denied 复用同一 `.msg.result` 分隔线词汇（`frame-views.tsx:205-207,261-264,610-612`）。

### 3.4 生命周期

**【CONFIRMED】**
- SDK **从不把 result 帧写进磁盘 JSONL**（`server/history-reader.ts:463-464`："result lines don't exist on disk"）。
- CRW 用自己的**无上限 seq store** 持久化 result 帧，重放时经 `mergeResultFrames`
  （`server/session-manager.ts:388-417`）按 `assistantUuid` 插回对应 assistant 之后，**最后一条非空 result 胜出**（`:399`）。
  因此 reload/重连能恢复该线（与 DSH 的 durable-log 重放等效，但机制不同）。
- 每个有内容的用户轮结束都渲染；`transcript-rows.ts:369-380` 守卫：若该 result 之前没有 user/assistant 内容则丢弃（避免孤儿 footer）。
- 客户端 `message-pipeline.ts:176-177,277-299`：result 帧清 thinking 估计、冻结未完成 text draft、收尾 live turn。

---

## 4. DSH vs CRW 对照（分析，非 DSH 事实）

| 维度 | DSH（该 pin） | CRW |
|---|---|---|
| 是否有"ok+轮数+时长+in/out"复合分隔线 | **无** | **有**（`MessageView.tsx:756-818`） |
| 轮末时长 | `turn-process` 披露按钮，整数 s/m/h（"1m 27s"） | footer 内一位小数秒（"87.7s"），无分进位 |
| 轮数 | 单轮不显示；会话级 StatsPills 显示**用户轮数** | footer 显示 `num_turns`=**单轮 API 往返数** |
| "输入" token 口径 | **未缓存输入**单列，缓存读/写各一行（pill 对话框） | **三输入桶求和**成 "in"（含缓存） |
| token 求和范围 | 跨整轮所有 attempt（含重试），fail-closed | SDK result.usage 整轮累计 |
| token 简写 | 大写 K/M（12.2K） | 小写 k（1.2k / 289k） |
| 状态词 | Completed / Stopped / Failed（无 ok） | ok / !（interrupted）/ ✕ error |
| 视觉形态 | 披露按钮 + 用量 pill + changed-files；无统计分隔线 | 全宽居中分隔线 + 两侧细线 + 等宽字 |
| 持久化/重放 | durable session log 事件投影 | seq store + mergeResultFrames（SDK 不写盘） |
| 成本 | 不在轮末线（route-pricing 另处） | footer 可选 `$X.XXXX` |

**【INFERRED】可借鉴点（若目标是重设计 CRW 这条线）**：
1. DSH 的 **fail-closed 用量**（证据不全就不显示，绝不猜）比 CRW 直接读 usage 更严谨，值得在 native provider 侧借鉴。
2. DSH 把**缓存读/写单列**而非并入"输入"，对计费口径更诚实；CRW 的 "in" 含缓存可能让用户误判全价输入量。
3. DSH 的**状态词本地化 + 颜色双通道**（Stopped/Failed + warn/error 色）与 CRW 的 ok/!/✕ 思路一致，可互相参照。
4. 但"居中分隔线"这一视觉本身是 **CRW 原创**，DSH 无可移植源；最接近的 DSH 分隔线（InheritedHistoryNodeView）只用于 fork 分界。

---

## 5. 未验证 / 开放问题

- **【INFERRED】用户意图**：本文假定用户把 CRW 自有线误认为 DSH 来源。若用户实际指的是**另一个 DSH 版本/分支**
  或**某个模组自绘的 band**，需另行核对——本 pin（841f76d3）下确无该复合线。
- **【未验证】DSH 运行时渲染**：未运行 DSH UI，§2 的视觉描述（按钮/pill/分隔线形态）来自源码与 CSS 静态推断，
  未截图核对实际像素。
- **【未验证】CRW native provider 的 result 帧**：本文 CRW 侧以 SDK（claude provider）result 帧为准；
  native provider 是否产出同形 result 帧、`num_turns`/`usage` 如何填充，未在本次调研中核对
  （`server/providers/native-host-frame-adapter.ts` 有 result 相关逻辑，留待后续）。
- **【未验证】DSH `sessionStats` 投影的服务端聚合细节**：§2.5 引用了客户端 `deriveStats` 折叠与投影优先策略，
  投影本身（`dsh-session-stats`）的服务端实现未展开读。
- **【开放】成本口径**：DSH 轮末不显示成本，CRW 显示 `total_cost_usd`；两者计费来源（route-pricing vs SDK）未对照。

---

## 6. 关键文件索引

| 关注点 | 文件（仓库相对路径 + 行号） |
|---|---|
| **CRW** result footer（用户描述的线） | `src/components/message-list/MessageView.tsx:756-818`（isInterrupted `:173-175`） |
| **CRW** footer 样式 | `src/styles/messages.css:75-139` |
| **CRW** token 简写（小写 k） | `src/utils/format.ts:2-5` |
| **CRW** result 帧字段 | `src/types.ts:377-398` |
| **CRW** footer 孤儿守卫 / 收尾 | `src/components/message-list/transcript-rows.ts:369-380`；`src/session-store/message-pipeline.ts:176-177,277-299` |
| **CRW** result 不写盘 / 重放 | `server/history-reader.ts:463-464`；`server/session-manager.ts:388-417` |
| **DSH** 轮末节点注册 | `packages/client/ui-chat/src/client/chat/register-node-renderers.ts:82-101` |
| **DSH** 时长披露 | `packages/client/ui-chat/src/client/chat/TurnProcessNodeView.tsx:10-62`；`message-chrome.ts:54-64` |
| **DSH** 轮末动作行 / 用量 pill | `packages/client/ui-chat/src/client/chat/TurnTailNodeView.tsx:57-79`；`TurnUsagePanel.tsx:31-105` |
| **DSH** 用量契约 / 聚合 | `packages/client/ui-chat/src/client/contract/chat-nodes.ts:80-108`；`packages/llm/token-meter/src/turn-usage.ts:81-274`；`ui-chat/.../conversation-nodes/turn-tail.ts:90-92` |
| **DSH** 会话级 StatsPills / 时长 | `packages/client/ui-chat/src/client/chat/StatsPills.tsx:53-120,166-348` |
| **DSH** token/缓存格式 | `packages/client/ui-chat/src/client/chat/token-format.ts:9-98` |
| **DSH** 居中分隔线（继承历史） | `packages/client/ui-chat/src/client/chat/MessageItem.tsx:423-435`；`MessageItem.module.css:34-57` |
| **DSH** 轮末原因词汇 / 事件 | `packages/core/session/src/types.ts:221-250,309-322` |
| **DSH** mods band / turn.complete 路由 | `packages/experimental/client-ui-claude-code-mods/src/client/Band.tsx:104-130`；`Band.module.css:1-13,55-64`；`docs/subsystems/claude-code-mods.md`（Events 表） |
| **DSH** locale（turns/时长/单位/ok） | `packages/client/ui-chat/src/client/locale.ts:301-314,412-449`；`packages/client/locale/src/locales/en.ts:5,44` |