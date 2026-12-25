# Agent Note: 侧栏上下文页（opencode 风格上下文 Tab）

Status: implemented

## Problem

上下文用量原先只出现在三个位置：输入框旁的 ContextOrb 圆环（悬停浮层）、设置面板的 Context 子页（窄表格）和概览页的一张小卡。想看一份完整、可读的构成——窗口用了多少、会话消息占多少、系统提示词 / 工具 / MCP / 技能 / 记忆文件各占多少——需要打开设置再切子页，且表格是扁平的英文 category 列表。opencode 的侧栏「上下文」Tab 提供了一个更直观的形态：顶部圆环 + 分段条，下面按「会话」与「配置与规则」分组，每行一组图标 / 迷你条 / token 数 / 占已用上下文的百分比。

## Decision

新增 dock 自己渲染的侧栏页 `crw-resource://page/context`（`src/side-panel/ContextPage.tsx`），挂在 `+` 菜单的「概览」之后，并在概览的上下文卡片标题右侧加一个进入按钮。页面复用侧栏既有的 `.side-card` 纸面与 `.side-page` 布局；wire 协议形状不变，只在 native context composition 的既有 `categories` 数组里 additive 地多出一行 `Compaction checkpoint`。

> 后续结构化升级（稳定桶 id、items/steps/cache/media/reconcile、Raw 检查器、Map/Temporal/Ledger 与新刷新策略）见 [上下文 Tab 结构化构成与原始检查器](2026-12-21-context-tab-structured-breakdown.md)。本记录保留最初的侧栏页决策与取舍；本记录中的 `src/utils/context-breakdown.ts`（含测试）与 `contextPage.category.*` 文案已在该升级中删除，分别由 `src/utils/context-{view,treemap,temporal}.ts` 与 `contextPage.bucket.*` 取代。

- **数据来源**：`useSessionField(session.id, 'contextUsage')` 的 WS 轻量快照提供窗口、阈值和实时总量；`useDetailedContextUsage` 在页面可见且会话 live 时按需拉取 `GET /sessions/:id/context-usage` 的 detailed categories。合并顺序与 SettingsPanel / ContextOrb 一致（`{ ...detailed, ...lite }`），手动刷新走 hook 的 `retry()` 绕过 TTL 缓存。
- **检查点单独计价（native server）**：`vocabulary/source.ts` 增加 `compaction-checkpoint`（`part: 'context' | 'summary'`）模型历史来源标记。`compactInPlace` 给 floor 的 context 快照与摘要分别打标；`enqueueControl` / `seedCompactSummary` 给 manual seed 摘要打标；`historyFromEvents` 对 `session/compact` floor 与 durable `isCompactSummary` 种子做同样的重建标记（持久事件本身仍保持普通 user source，wire 投影忽略 source）。`priceContextSections()` 汇总这些消息的 `estimateMessage` 为 `checkpointTokens`，`contextComposition()` 在 memory / skills 之后从 Messages 残差里用 `min` 扣出 `Compaction checkpoint` 行（`kind: 'used'`，为 0 时省略）；所有 used 行之和仍等于 `totalTokens`，无 sample（压缩刚完成）与实测 sample 两条路径一致。
- **纯计算在 `src/utils/context-breakdown.ts`**：按 provider 的 canonical category 名（不按本地化显示名）分类；上一行服务端输出映射为 `checkpoint`，与 `Messages` 一起归「会话」，其余归「配置与规则」，未知行回退为 `other` 保留原名；零 token 行隐藏；`free`/`buffer` 不进列表，进顶部圆环与分段条的窗口余量。行百分比 = token / 已用上下文，圆环与分段条 = token / 完整窗口，与 ContextBar 的窗口口径一致。
- **下钻不新增数据**：`Skills` 行展开 `skills.skillFrontmatter`，`MCP tools` / `MCP server instructions` 行按 server 大小写不敏感合并 `mcpTools` / `mcpInstructions`，`Memory Files` 行展开 `memoryFiles[]` 的文件名与来源；没有对应数组的行不出现展开按钮。旧版 `{ tokenCount }` 聚合形态在 categories 缺失时作为回退行。
- **原始视图**：标题栏的「原始」按钮切换并展示合并后的 usage JSON（`formatJson`），便于排查 provider 数字。
- **状态**：dormant 会话只读已缓存的 lite 摘要并显示恢复提示；loading / failed / 空数据各有提示，错误状态在有旧行时保留旧数字并给重试行。
- **非 Chat 拥有的页**：上下文数据都在 session store / REST hook 里，不需要 Chat 状态，因此像 OverviewPage 一样由 dock 直接渲染、显示时挂载；切走再回来重新挂载并按 TTL 刷新。侧栏整体语义沿用 [单会话组与侧边活动面板](../architecture/2026-12-07-single-session-group-with-side-panel.md)。

## Alternatives considered

**只增强设置面板的 Context 子页。** 设置页在窄屏也可达，但它是设置语境、信息密度高且是英文扁平表；用户要的是像 opencode 那样与对话并排看的独立 Tab，增强旧表并不能替代。

**把 Context 做成 Chat 拥有的 slot 页。** Chat 当前并不持有 detailed usage 的独立副本（ContextOrb 自己调 hook，SettingsPanel 从 props 拿 lite、自己调 hook），放进 slot 只会多一层 portal，且页面不需要 Chat 的 commands/agents 等状态。dock 直接渲染更简单。

**只在客户端猜检查点，不改 server。** 客户端拿到的 categories 只有 `Messages` 残差和总量，既不知道压缩摘要文本也不做 token 估算；按位置或文本前缀猜无法跨 resume/fork/manual seed 可靠工作。给模型历史消息加来源标记后直接对真实 `this.history` 求和，与下一次请求实际发送的内容一致。

**用日志事件单独计价而不改消息 source。** 可以用 `getCompactionBoundary()` 对 `session/compact` 的 text/context 估算，但 manual seed/handoff 没有 `session/compact` 事件，且日志投影与内存历史可能不一致；source 标记统一覆盖 in-place compact、manual seed、resume 重放与 fork。

**只在客户端给类别加稳定 key 而不在 server 派生根类别。** 加 key 解决的是分类稳定性，不解决 `Messages` 残差里摘要/上下文无法单独计价的问题；两者相互独立，若未来类别扩充再考虑加 `key`。

## Consequences

- 得到：侧栏一键打开完整上下文构成，含分段条、分组、检查点行、下钻、原始 JSON 与刷新；现有 ContextOrb 浮层保持不变（设置面板的 Context 子页已在 2026-12-24 移除，上下文构成统一走侧栏页与 ContextOrb 浮层），刻度数学共用 `contextUsageStats` / `contextWindowTokens`，不会漂移；摘要/检查点的 token 被单独呈现且 used 行总和仍与栏位总量一致。
- 放弃：客户端依赖 provider 的英文 category 名做分类映射，provider 改名会使该行退化为原名显示；检查点 token 是与其他固定段相同的估算值（总量仍由 API 实测锚定，sample 不足时会被夹到 0，与 memory/skills 同语义）；来源标记只存在于模型历史重建层，不进入持久事件或 wire 协议；页面不持久化展开状态（切页重挂载后收起）；窄屏没有侧栏，只能通过 ContextOrb 浮层查看构成。
