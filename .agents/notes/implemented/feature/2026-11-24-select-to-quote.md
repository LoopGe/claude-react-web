# Agent Note: 选中即引用（占位符 + 侧表 + 发送时展开 + 原子 chip）

Status: implemented

## Problem

读转录时常想回应某一段——助手的代码片段、解释的一句、工具输出、或自己早先的话。
手动复制重打繁琐。选中即引用：选中转录文本→浮出 Quote 按钮→composer 得一个原子
quote chip，以 Markdown blockquote 传输；模型当普通引用上下文读，已发送消息渲染成紧凑 chip。

## Decision

> **2026-12-30 部分取代**：composer 端改为 opencode 式引用卡片（输入框上方卡片条，
> 正文纯文本，`[Quote #N]` 占位符/侧表/chip 删除），见
> [composer quote cards](2026-12-30-composer-quote-cards.md)。本 note 中选区投影、
> Quote 工具栏、已发送 blockquote 渲染仍有效；占位符模型、侧表 quote kind、
> 复制/剪切替换、`[Quote #N]` 草稿迁移等描述已被取代。

移植 DSH 的机制到我们的**文本字符串驱动** composer，用聚焦 Quote 工具栏而非 DSH 通用插件框架。
**用户选定**：DSH 式原子 chip（解码 excerpt 显示）；选区源 = prose + 工具输出 + thinking；
直接在 main 上做。

**2026-12-01 设计变更：占位符模型**（取代首版的"值即精确 run"）。首版里 quote token 携带精确
blockquote run，`joinTokens` 用行首 + 空行两条组合保护维持 Markdown 行级约束。保护对 `tokenize`
输出结构性 inert，但 **live DOM 的 `serializeTokens` 输出不是 tokenize 输出**：chip 紧贴用户敲的
空格时保护触发，往值里插 `\n\n`，reconcile 重建 DOM——表现为"chip 后敲空格直接跳行"。
用户拍板改占位符模型，并明确接受两项能力损失：**放弃手写 `> …` 的 composer chip 化**、
**quote chip 不可进入编辑**（原子，同粘贴 chip）。

现行设计：

- **传输即 Markdown blockquote**（`> line`，`formatQuoteText`），零服务端协议改动；
  现有 `POST /messages` 文本路径承载，模型读普通 Markdown。
- **占位符 token 模型**：quote 与 paste ref 同构——`{ kind:'quote', id, label }`，label
  `[Quote #N]`（`formatQuoteRef`/`parseQuoteReferences`，`src/utils/pastedText.ts`）。
  精确 run 存侧表（`PastedTextMap` 条目带 `kind?: 'paste'|'quote'`，缺省 paste，旧持久化兼容；
  `usePastedTexts` 一张 map 一个 id 计数器，`add(content, kind)`/`contentOf(id)`）。
  `joinTokens` 无任何组合保护，所有 kind 原样拼接，round-trip 不变量平凡成立。
  手写 `> …` 是普通 text。
- **行级约束挪到发送时展开**：`expandPastedTextRefs` 单次逆序合并展开两种占位符（偏移基于
  原始输入，splice 内容永不重扫 → 双向 opacity）。quote splice 读原始输入邻居补保护：
  前邻非换行符 → 前置 `\n`（行首）；后邻非空且首字符非换行符 → `\n\n`、是换行符 → `\n`
  （空行隔离，防 Markdown lazy continuation 吞并后续 prose）。`composeOutgoing` 简化为
  `expand(input.trim())`——label 是非空白行内 token，trim 自然停在边界、碰不到存储内容。
- **DOM→text 桥**：chip 携带 `data-quote-ref`（id），值贡献 = label（`collectSegments` 从 id
  推导，非 textContent）；显示 = `quoteTextOf(content)`，经 `renderTokens` 的 `quoteContentOf`
  解析参数从侧表取（缺失时显示 label 本身，仍原子仍 round-trip）。quote **不参与光标门降级**
  （永远原子）；stop 落 chip 内部解析到 chip 起点。`valueOffsetOf` 已删除——保护消失后 value
  空间与 raw 空间处处相等，统一 `offsetOf`。`insertQuoteAtCaret` 存 run 进侧表、在光标处 splice
  label（live caret → `lastCaretRef` 记忆 → 草稿末尾三级回退），**不插行分隔符**，附一个尾随空格，光标落空格后。空格规则抽成共享 `chipTrailingSpace(after)`（mention-pick 惯例；后邻已以空白开头则跳过，避免 mid-draft 插入双倍间隙），**粘贴 chip 折叠插入走同一规则**（`usePastedTextEditing.placePastedText` 收 `after` 参数）——quote/paste 是同一组件，插入行为不允许分叉（用户明确反馈）。空格在发送展开时随空行保护进入下一段段首（Markdown 惰性，与 mid-line 插入既有 ' world' 同类 artifact）或被 trim 吃掉。
  草稿恢复 = tokenize label + 侧表（`readDraft` 剔除不可解析的两种 ref；`writeDraftBodies`
  同 key 持久化带 kind 的 map）。
- **复制路径**：选区触碰 quote chip 时扩展到整 chip，`substituteQuoteRefs` 把 label 换回存储
  run 写 clipboard（无行级保护）；context menu 的 Copy/Cut 同样替换。
- **解析器不透明**：`splitUserContentSegments`（`src/utils/file-blocks.ts`，先认 blockquote run，
  bash-mode XML 豁免）作用于**发送后**文本——展开产物仍是真实 `> …`，渲染路径不变。
  引用里的 file-handle/paste-ref 保持字面（splice 内容不重扫），不复活附件、不拼接粘贴。
- **选区投影**：`src/utils/text-selection.ts`（移植 DSH 可见文本投影）；源标
  `data-text-interaction-source`（prose `.msg-body`/工具输出 `.tool-input`/thinking），
  chrome 标 `data-text-interaction-exclude`（工具卡 header/fold summary/附件 chip；
  `.msg-mention-chip` 豁免——是 `@path` 内容）。`QuoteSelectionToolbar`（lazy、portal）读单源
  非折叠选区、投影、定位（上方优先、夹可见滚动边界、避 composer）、clear/Escape/pointerdown/blur dismiss。
- **已发送渲染**：quote 段渲染 inert `QuotePreview` chip（无 ×；截断 excerpt 开 portalled
  HoverPopover），inline 于 `UserProseRun`，面向段落分隔符塌成一个空格。composer chip 是纯 DOM
  （桥 React-free、每次 reconcile 重建）配 native `title`；已发送 chip 是 React——共享 `.chip-inline`
  基础 anatomy（见 [pill unification](../simplification/2026-11-28-message-pill-unification.md)）+
  `.quote-chip*` 主题变量类与 mark。

完整接口、桥扩展、不透明 threading、测试见
[选中即引用设计](../../../../docs/superpowers/specs/2026-11-24-select-to-quote-design.md)
（首版设计文档，占位符变更以本 note 为准）。

## Alternatives considered

- **特殊 quote content block / 服务端协议。** 模型原生读 Markdown blockquote；否决。
- **composer 放可编辑 blockquote 文本（chip 仅在已发送）。** 更轻（无桥扩展），但用户选 DSH 式原子 chip；否决。
- **raw-blockquote-textContent chip（CSS 截断显示 `>`）。** 保 textContent===序列化（无桥），但显示带 `>` 非解码 excerpt 外观；用户选解码外观；否决。
- **移植 DSH 通用插件框架 / Lexical。** 开销/错误编辑器；聚焦工具栏 + 我们的 chip 模型。
- **裸 textContent 切片。** 带 chrome/丢结构；否决，用可见文本投影。
- **QuoteSummary 来源摘要首版。** 暂缓（YAGNI）。
- **composer chip 用 React HoverPopover。** 桥是 React-free（layout effect 每次 reconcile 重建），
  不能挂 React root；native title 是当下接受的 UX 选择（非技术必需——HoverPopover portal 到 body，
  ancestor overflow:hidden 不夹它）。已发送 chip 用 HoverPopover。未来 editor 级 delegated-hover popover 不排除。
- **（2026-12-01）保留 run-in-value，给光标门/保护打补丁修空格跳行。** 空格若吸收进 run，
  光标落 run 末尾触发 end-inclusive 降级，chip 打字时散开；若豁免尾空白则保护与光标门语义
  互相纠缠。占位符把行级约束整体挪到发送时，是架构修法而非分支堆积；用户选定，接受手写识别
  与可编辑性两项损失。

## Consequences

- chip 后打字（含空格）留在同一行；发送布局与 composer 显示的差异由展开承担——粘贴 chip
  已有"一行占位符展开成多行"先例，属可接受类。
- 行级保护读**原始输入**邻居：相邻占位符互相展开时可能多一个空行（纯外观，接受）。
- quote 不可编辑、手写 `> …` 不 chip 化（用户明确接受）；发送侧渲染识别保留，手写 run 发出后
  仍渲染 inert chip。
- 草稿持久化从"纯字符串自足"变为"字符串 + bodies map"（复用粘贴侧表基础设施）；旧草稿里的
  字面 `> …` 恢复为普通文本，不迁移。
- 桥正确性（显示≠序列化 + 原子 stop）由 round-trip 测试钉死；value 空间 caret 机制随保护删除。
- 零服务端改动；模型读普通 Markdown。不透明覆盖三条发送路径（主/scheduled/side-chat）+ snippet
  保存，统一走 composeOutgoing chokepoint。
- 首版的 paste-into-quote 插入特判（`offsetInQuoteLine`）随占位符模型删除：quote 是原子占位符，
  粘贴不可能落进 run；手写 `> ` 行是普通文本，长粘贴正常折叠。首版记录的 U+2028/2029 孤儿化
  边缘随之消失。
- composer chip native title（非样式 popover）是接受的 UX 降级；已发送 chip 有 HoverPopover。
- 启动 bundle 不增长（QuoteSelectionToolbar lazy；QuotePreview 依赖已 eager）；两主题 CSS 变量。
- 已知接受例外：inert chip 不画 search mark（ordinal 仍前进）；嵌套 `>>` 客户端解码一层 vs 服务端
  markdown index 的计数微差（同 searchable LaTeX 例外类）。

## Testing

- 单元（node）：quote-text util、tokenize/joinTokens round-trip（label 模型）、合并展开行级保护
  各分支、kind 不匹配/不可解析原样、双向 opacity、substituteQuoteRefs、usePastedTexts kind/contentOf。
- 客户端（happy-dom）：投影、工具栏 show/dismiss/placement、桥（data-quote-ref/label 值贡献/
  content 缺失 fallback）、原子整删/方向键跨/不降级、chip 后同行打字、草稿恢复、已发送 inert chip。
- 浏览器 E2E（`tests/browser/select-to-quote.spec.ts`，app-config fixture harness）：鼠标拖拽 +
  物理点击 Quote 按钮（hit target）、prose/多行+CJK/代码块/工具输出代码引用→chip→发送→seq-store oracle
  断言 line-leading blockquote→inert chip；file-handle/paste-ref 不透明；草稿 reload 经 label+bodies
  恢复；× 整删、方向键原子跨、chip 后同行打字 + 发送时空行隔离、mid-draft caret 记忆、手写 `>` 不 chip 化。
  quote session 的 fixture handle 每轮 settle（发 success result + drain input queue），使 send 落
  seq store 供 oracle 读。
