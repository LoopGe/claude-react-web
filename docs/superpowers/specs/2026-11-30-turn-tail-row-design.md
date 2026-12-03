# 轮末行（turn-tail）重设计 —— 分割线全族退场

> 2026-11-30。来源：用户需求（改造 result 消息）+ DSH 调研
> （`docs/research/2026-11-30-dsh-turn-result-line.md`，DSH pin `841f76d3`）。
> 排布方案经浏览器 mockup 选定（A · 左对齐动作行）。状态：设计已定稿待实现。

## 意图

现在的轮末是一条全宽分割线，铺一行低价值统计（`ok · N turns · 时长 · in/out · 花费`）。
用户裁决：这些信息常驻价值不大，分割线视觉与 app 其余部分不统一。改为 DSH turn-tail
同构的**左对齐动作行**：动作按钮 + 用量指示器（hover 看明细）+ 上下文占用环；
统计数字全部按需出现。分割线家族（result / error / rate-limit / permission-denied）
在转录里彻底退场，统一为同族 pill 行。

DSH 调研确认：DSH 没有复合统计分割线；本设计借的是它的 turn-tail 结构、
未缓存输入口径与 fail-closed 用量原则，视觉词汇全部用本仓自己的。

## 已决定（用户拍板）

1. **排布 A**：`[复制] [分叉] [回滚本轮改动]` 三个 ghost 图标按钮 + 用量指示器 + ctx 环形，
   左对齐常驻。位置：本轮最后一个 assistant 内容之后、`TurnChangesCard` 之前（现 result 帧原位）。
2. **用量指示器**：常驻只有数据库图标，**不显示任何 token 文字**（早期「常驻 `290k tok`」
   的表述已作废，见文末「口径修订」）。图标是**非点击**的可聚焦 span（`aria-label`
   "Turn usage details"），hover / Tab 聚焦弹明细卡：
   缓存命中率、未缓存输入、缓存读取、缓存写入、输出（千分位精确值）、时长、API 往返数。
   **「输入」口径 = 仅未缓存部分**，缓存读/写单列（DSH 语义），不再三桶求和成一个 in。
3. **花费退场**：native-only 方向下无可靠计费来源，`total_cost_usd` 不再渲染。
4. **状态变体**：正常轮无状态词（安静即成功，绿色 `ok` 退场）；打断 = warn 色 pill
   `! interrupted`；错误 = danger 色 pill `✕ error` + 截断错误文案（hover 看全文）。
   打断轮保留动作按钮与用量指示器（有数据时）。
5. **范围 = 分割线全族**：SDK `result`、`system/error`（含 429/rate-limit 变体）、
   `rate_limit_event` 卡、`permission_denied` 卡四种全部改为 pill 行；
   `.msg.result` 分割线 CSS 族删除。
6. **Fail-closed**（DSH 原则）：input/output 本身缺失 → 不显示用量指示器；ctx 数据缺失 →
   不显示 ctx 环形。缓存桶是**可选行**（DSH 同构）：非缓存传输不报 cache read/write 时，
   指示器照常出现，明细卡显示 input+output 合计并省略缓存行与命中率。绝不猜测/兜底数字。
7. **不做过程折叠**（用户明确排除 DSH 的 turn-process 披露按钮交互）。

## 默认决定（设计者拍板，实现者可按事实推翻并记录）

- 时长格式沿用现有 `87.7s` / `123ms`（不采用 DSH 的分/时进位）；token 简写沿用小写 k。
  两者只出现在 hover 明细里。
- 轮 provenance 信息保留为行内小 pill：`/cmd`（localCommand）、`resumed`（resume_reason）、
   startup failure（warn 色 + hover 全文）。它们是轮的来源标记，不是统计，不进明细卡。
- ctx 环形常驻只有环（填充弧长编码占用比例），百分比与精确 `totalTokens / maxTokens`
  在默认折叠、hover/focus 向右展开的明细里；容器 `aria-label` 承
  `Context usage 45 percent, 450,000 of 1,000,000 tokens`（明细本身 `aria-hidden`）。
- **回滚按钮**仅当本轮 user 消息满足 Chat 现有 `isRewindableWithSnapshot` 时渲染，
  否则整个按钮不出现（不是置灰）。点击走现有 `openRewindConfirm(messageId)` 确认流。
- **分叉按钮**：`POST /sessions/:id/fork { resumeSessionAt }`，复用 App 现有 fork→打开
  新面板的处理路径。**锚点走现有 safe-fork 机制**（pump 只在 success result 上提升
  `lastSafeResumeUuid`，session-pump.ts:1882）：成功轮 = 本轮最后 assistant uuid；
  打断/错误轮的最后 assistant 可能悬着无 tool_result 的 tool_use，直接 fork 会产生
  非法续写——此时解析到 ≤ 本轮终点的最近 safe anchor（即上一完成轮），tooltip 注明
  「Fork from last completed turn」（现有崩溃恢复按钮的同款语义）；无 safe anchor →
  按钮不渲染。打断轮保留复制/回滚按钮。
- **复制按钮**：复制本轮最后一条 assistant 消息的文本，复用
  `exportConversation.ts` 的 `extractText`（需导出）+ `useCopy`（copied 绿 ink 现成）。
- error / rate-limit / permission-denied 三种状态行是**纯状态行**：pill + 文案，
  无动作按钮——它们不是轮 footer，没有可靠的轮锚点。rate_limit_event 的
  ok/warn/danger 三 tone 映射为 pill 变体，parts 文案保留；permission_denied 的
  `tool — reason` 文案与 hover detail 保留。

## 数据与持久化

服务端共三项工作（builder-check 核实后从「仅一项」修正）：

- **ctx 戳记**：pump 在 result 帧上已经无 IPC 地派生
  `LiteContextUsage`（`server/session-pump.ts:1784` `liteContextUsageFromResult`，
  含 `percentage/totalTokens/maxTokens`）。要求：把派生结果在 result 帧进入
  history ring / live broadcast / seq store **之前**戳到帧上（新字段，如
  `context_usage_lite`），使 live、重连增量回放、重启后 `mergeResultFrames`
  （`server/session-manager.ts:388-417`）三条路读到同一个值。
  派生失败（aggregate-reporting wire 等，见 pump 1746-1816 的守卫）→ 不戳 →
  客户端隐藏 ctx 环形。旧持久化 result 无戳记 → 同样隐藏，不回填。
  **pump 是戳记的唯一写者**；不做 append 后的异步补戳。
- **native result 帧补齐派生输入**：`liteContextUsageFromResult` 在
  `!usage || !modelUsage` 时直接返回 null（pump:2842），且把 iterations 空/null
  判为 aggregate wire 拒绝——native 的 result 帧两者皆无
  （`native-host-frame-adapter.ts:373-387`），所以**现状下 native 每一轮都派生失败**，
  ctx 环形在 native-only 方向下等于永不可见。修正方向：native **host adapter**
  在投影 result 帧时补齐 SDK 形状的真实事实——turn 累计 usage、逐轮 iterations、
  `modelUsage` 的 contextWindow——全部来自 core 自己的 in-process  accounting
  （`getContextUsage` 应答的同一份事实），不造猜测值。这是 host-frame 投影，
  **中性 session log 不进入容量元数据**（既有契约不变），中性 result 事件的
  字段集合是否扩展由 plan 定。claude 路径与非 aggregate wire 不受影响。
- **native 成功 result 的 usage 改为 turn 累计**：现状 loop 每轮把 `usage` 重赋为
  最后一轮（`native/loop.ts:338,687`），turn 累计器在 `deps.turnStats.usage`
  （loop.ts:341）却只用于错误/打断路径——多轮成功轮的用量指示器会少报，且与
  claude（turn 累计）和 DSH（跨 attempt 求和）口径都不一致。修正：成功 result
  携带 turn 累计 usage，与错误路径对齐。**约束**：`res.usage` 的现有消费者
  （`native-session.ts` 的 lastUsage/endUsage、subagent 报告、上下文 accounting）
  逐个审计——上下文口径继续用**最后一轮**的 prompt 事实，不得被 turn 累计污染；
  plan 阶段列出每个消费者的取数变化。
- **轮锚点**：`transcript-rows.ts:378-389` 的孤儿 result 守卫已向后扫描本轮
  user/assistant；扩展同一次扫描捕获本轮 user uuid（rewind 锚）与最后 assistant
  uuid（fork/copy 锚），随 row 传给 tail 行组件。扫描不到（历史页头部截断）→
  对应动作不渲染（fail-closed）。
- **rewind 可用性**：Chat.tsx 已有 `rewindAnchors` 状态、`isRewindableWithSnapshot`、
  `openRewindConfirm`（dry-run 预览 + ConfirmDialog）。tail 行走同一回调，
  经 MessageList 现有 prop 链下传；不新建第二套 rewind 状态。

## UI / CSS 契约

- 新 `.turn-tail` 行：flex 左对齐。按钮复用 `.icon-btn`（26×26 ghost，hover 三元组）；
  用量/ctx 两个指示器各骑同尺寸 26×26 slot、15px glyph，`.turn-tail-pills` 的 gap 与按钮簇
  统一为 `--gap-actions`（五个图标等距）。不写 bespoke 按钮几何。
- 状态 / provenance pill 走三层 anatomy：`.pill` base + 语义色类（warn / danger 变体
  只携带颜色 delta，几何全部来自 base）。颜色全部现有 token，dark/light 双主题
  自动跟随；不新增 hex。
- 用量明细卡复用 `HoverPopover`（`src/components/HoverPopover.tsx`，triggerRef API，
  side top，非交互）；错误全文继续用 `HoverHint`。
- 删除 `messages.css:75-145` 的 `.msg.result` 族与四处渲染点的引用；
  `pill-anatomy` / `radius-roles` / `card-btn-anatomy` 测试按新成员更新。
- `TurnChangesCard` 不动，仍在 tail 行之后。WorkingBubble 的 transient retry pill 不受影响。

## 搜索与导出 parity

现分割线的 meta 文本可能进入搜索索引与导出。要求：plan 阶段核实
`server/search` 与 `exportConversation.ts` 对 result / error / rate-limit /
permission-denied 帧的文本提取，状态词与 provenance 不得静默丢失；
明细数字是否可搜索沿用索引对 result 帧的现有策略，任何偏离要记录。

## 测试要求

- 单元：行渲染、三种状态变体、fail-closed 隐藏（无 usage / 无 ctx / 无锚点）、
  缓存桶缺失时指示器仍渲染（可选行）、锚点 gating（含打断轮 fork 降级到 safe anchor）、
  明细卡内容与格式、ctx 戳记在 live/回放/重启三路一致、**native 成功轮 usage =
  turn 累计**、native result 帧派生 ctx 成功。
- 更新 `MessageList.test.tsx` 等现有分割线断言；CSS anatomy pins 同步。
- 新 pill 的 light-theme 对比度过 `status-ink-contrast` 既有测试。
- E2E 是否新增由实现者定。

## 反目标

- 不做过程折叠；不显示花费；不改 `TurnChangesCard`；不用 DSH 的点击对话框（用 hover）；
  不用大写 K/M；不在常驻面显示轮数/时长。

## 留给实现者 / plan 阶段

- 戳记的精确插入点（ring append 前）与 `mergeResultFrames` 的字段兼容。
- 搜索/导出 parity 的核实与处理。
- tail 行组件的 prop 穿线路径（MessageList 现有 callback prop 链的具体接法）。
- 触屏/键盘：HoverPopover 已有 focus 打开路径，验证两个指示器可 Tab 聚焦即可
  （用量是 `tabIndex={0}` 的 span，ctx 同）。

## 口径修订（2026-12-01）

`12164062 refactor(ui): turn-tail usage/ctx as hover-reveal icon indicators` 把用量与 ctx
从胶囊降为图标级指示器，并同步更新 `TurnTailRow.test.tsx`、`pill-anatomy.test.ts` 与
`.agents/notes/implemented/simplification/2026-11-28-message-pill-unification.md`。此后
**以实现为准**，本文上面任何「pill 常驻显示 `290k tok` / `ctx 45%`」式表述均按此修订理解：

- 用量：`.turn-tail-usage`（`DatabaseGlyph`，26×26 slot，`aria-label="Turn usage details"`，
  `tabIndex={0}`，**无点击行为**，cursor default、hover 只改 ink）。静息面没有文字，
  精确会计（含 `exact(total)`）只在 `HoverPopover` 的 `.turn-tail-detail` 里。
- ctx：`.turn-tail-ctx`（用量比例填充弧 + 15px glyph），`.turn-tail-ctx-detail` 常驻挂载、
  默认折叠且 `aria-hidden="true"`，hover/focus 向右展开；容器 aria-label 承载百分比语义。
- 两个指示器与 copy/fork/rewind 共用 `--gap-actions` 间距，不再是独立的 `.pill` 成员。
- `MessageList.test.tsx` 中遗留的 `340k tok` / `5.1k tok` 文本断言已改为断言
  `.turn-tail-usage` 的存在（`93db3a8b`），不再回改实现。