# Agent Note: 上下文 Tab 结构化构成与原始检查器

Status: implemented

## Problem

侧栏「上下文」页最初只有窗口占比、按英文 category 名粗分组的列表和整包 JSON（见 [侧栏上下文页](2026-12-21-side-panel-context-page.md)）。与 opencode 的 Context tab 对照后，差距集中在数据模型而非样式：`Messages` 是残差，所有工具调用/结果、思考、图片、通知都混在一起；没有 per-step 历史、缓存汇总、媒体元数据或任何可点击定位的 item；`Raw` 只是一段不可检查的 JSON；页面只在挂载时拉一次详细数据，回合结束后分类可能过期。窗口估算还漏计了实际发送的 Team policy / Sandbox 段。

## Decision

1. **服务端产出结构化 breakdown（additive）**：新增 `shared/context-usage.ts` 契约与 `native/context-usage{,-classify}.ts`。从一个共享的 active-epoch 事件迭代器（`replay.ts` 抽出，与 `historyFromEvents` 同一 floor / sidechain / local-command / supplement 去重规则）投影 wire 项，归属到稳定桶 id：Session（`compaction, chat, reasoning, files, shell, agents, other_tools, media, notices`）与 Setup（`baseline, tool_catalog, mcp_tools, mcp_instructions, skills, memory_files, memory, connector`）。工具调用与结果（文本块）按 `toolCallId` 合并为一项并保留 wire 顺序 raw parts，工具结果里的媒体块单独归 `media`；指令文件按 `Instructions from:` 块拆项；`session/skill` 事件条目直接归入 `skills`（模型历史重建保持普通 user 文本，不新增来源类型）。
2. **逐步校准 + 对账**：从主线程 `assistant/message` 事件取每轮 `usage`（`prompt = input + cacheRead + cacheWrite`）形成 `steps`（最近 200 步）；首步提交原始估算，后续步在该步新增项估算与实测 delta 比例落在 `[0.3, 3]` 时按 delta 缩放（余数给最后一项）；负 delta 按 opencode 方式缩减 reasoning 桶；`cache.last/session/misses`、`media` 与 `reconcile`（`no_request/under/tolerance/drift/mismatch`）随 payload 下发。`getContextUsage` 的 legacy 字段与 `categories`、auto-compact 闸门语义保持不变，summary 探针仍跳过 breakdown；detailed 结果按日志/历史/模型/window 修订做实例内 memo。
3. **修正固定段漏计**：`turnSystemParts` 成为请求拼接、`priceContextSections`、breakdown 与 raw 的唯一系统提示词投影；Team policy / Sandbox 计入 `fixedTokens` 的 System prompt 行（no-team/no-sandbox 时数值不变）。
4. **Raw 接口**：`getContextUsageRaw({ includePrompt })` 返回 wire 顺序 parts（system → tools → messages），`includePrompt` 附带 system/tools 正文，消息正文按需经 `getContextUsagePart(ref)` 按 ref 解析 system/tools/system 文本、消息块、工具 `Input/Output/Error` 分节、压缩检查点、指令/技能/连接器分节与图片/媒体预览（120k 字符 / 4MB 上限），manager + `/sessions/:id/context-usage/raw`、`/raw/part` 路由（live-only、ref 校验 400）。
5. **客户端页面**：`ContextPage` 拆为 Header（圆环、缓存命中切换、Raw/导出/刷新、rail）、Map（squarified treemap，小桶折叠、未归属纹理块）、Temporal（Added/Total/Cache）、Ledger（分组、item 下钻、Show more、`Largest N of M · View all in Raw`、未归属/媒体行）与 Raw 弹窗（过滤 Tab、wire tape、窗口化 rail、reader、tool 分页、图片预览、prev/next、复制）。focus 在四块视图间共享；选中桶与时间模式按 session 存 `sessionStorage`；详细数据新增 `refreshSignature` 驱动的 350ms 尾随刷新（同 session 单次请求、切会话/卸载中止），手动刷新绕过 TTL 缓存。
6. **相邻界面统一**：`ContextComposition`（ContextOrb 浮层；设置面板的 Context 子页已在 2026-12-24 移除）在结构化 payload 存在时改读 `buildContextView` 的桶行（无 buckets 的旧快照保留 categories 回退）；ContextOrb 浮层增加「查看上下文详情」打开侧栏 Context 页，点击输入框的圆环本身也直接打开该页（无 resource-pane host 时回退为钉住浮层）；侧栏 Context 页签标签显示圆环。

## Alternatives considered

**只增强旧 `categories` 行。** 旧结构把一切对话内容压进 `Messages` 残差，也没有 refs/steps/cache；继续在其上加列只能得到更花的表格，无法做下钻定位与原始检查。

**客户端自行按消息估算。** 客户端拿不到完整 wire 历史与每轮 provider 实测 prompt，估算无法校准；服务端事件流已经拥有全部输入。

**新增持久化事件保存 steps/items。** 不必要且会增加日志格式风险：steps 可从 `assistant/message` 的既有 usage 重建，items 可从 active-epoch 事件重放，重启/resume 后自然一致。

**直接照搬 opencode 的 `codemode` 桶与 cost。** 我们没有 `execute` 工具，统一归入 `other_tools`；native 无定价表，不显示成本。

## Consequences

- 得到：与 opencode 同档的上下文审计能力（比例 Map、时间线、逐项 Ledger、Raw 检查器、缓存/对账/对账告警）、点击 item 定位原文、回合后自动刷新、页签圆环与 Orb 跳转；legacy 消费者迁移到统一桶模型后不再有新旧口径。
- 放弃/边界：分类依赖 native 工具名与事件来源（未知工具落 `other_tools`）；Raw 与 detailed 仍仅 live 会话可用；`reconcile` 的 `mismatch` 抑制 Map 并展示未缩放计数；team/sandbox 固定段修复会让启用它们的新会话 seed 估算上调（正确行为，已有测试锁定）；窄屏无侧栏时仍只有 ContextOrb 浮层表格，不提供 Map/Raw。
