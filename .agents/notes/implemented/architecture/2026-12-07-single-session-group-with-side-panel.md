# Agent Note: 一组多会话、单会话视图与侧边活动面板

Status: implemented

## Problem

原来一个 Group 最多装 `maxGroupPanels`（默认 3）个 session，切到 Group 就把它们并排成多列（`App.tsx` 的 `openIds` / `maxOpen` / `panelRatios` / 列宽拖拽 / closing-ghost）。这带来三个问题：

1. **组容量被屏幕宽度绑死。** 一个任务的 6 个 session 放不进一组；`clampMaxOpen` 让分组既是"收藏"又是"布局"。
2. **每列都太窄，装不下会话上下文。** Git、文件预览、设置、任务、终端、worktree、会话搜索全是"面板内弹窗"（`useAppOverlays` 的五元互斥联合 + 插件 `chat.overlay` + 门户式 `ResourceModal`）。弹窗盖住对话，一次只能看一样。
3. **`App.tsx` 近 6000 行，多列逻辑占大头。** keep-alive、滚动快照、移动面板时的 Chromium 滚动丢失补偿，都因"多个可见面板"而复杂。

参考实现：DSH 的 `packages/client/ui-sidebar-right`（每会话一个右侧停靠栏，按地址开 Tab）、KiroCrew 的 `website/src/pages/chat/SidePanel.tsx`（固定 TabKind + 按会话持久化）、opencode 的 `packages/app/src/runtime/plugin/side-region.tsx`（侧栏上下分割，下格放终端，关闭后内容保持挂载）。

## Decision

实施记录：[single-session-side-panel](../../../../docs/superpowers/plans/2026-12-07-single-session-side-panel.md)（每阶段的执行记录与偏差）；设计草图：`docs/session-workspace-mockup.html`（本地文件，被 `/docs/*.html` 忽略规则排除）。

### 模型

- **Group 是纯 UI 分组，不绑定目录，容量不限**（`maxGroupSize = Infinity`）。一个 session 最多属于一个组。组记住上次显示的成员（`SessionGroup.activeSessionId`，经 `ui-state.json` 持久化；`server/ui-state-store.ts` 的 `coerceUiState` 丢弃不再是成员的指针与旧的 `panelRatios`）。工具函数在 `src/utils/group-active.ts`。分组标题的文案用「打开」而不是「激活」（单会话视图下就是切换视图）。空组（侧栏里没有会话成员）没有可显示的会话：侧栏标题与导航条 chip 的悬停/无障碍文案改为「在分组中新建会话」，点击 / Enter 与 `Alt+1..9` 一样走 `handleActivateGroup`，由它在空组上打开预选该组的新建会话对话框；空组标题的折叠箭头换成加号（没有可折叠的内容）。
- **一次只看一个 session**（`maxOpen = 1`，复用原先移动端的单面板路径）。关闭视图不改变组成员。标题栏 Tab 列出当前组成员，只有显示中的那个带 ×。Mod+1..3 显示组内第 N 个成员；Mod+Alt+B 开合侧边面板。
- **`maxGroupPanels` 不再生效**：设置页移除该行，保存时原值照常往返。列宽调整（`usePanelColumnResize`、分隔条、`PANEL_MIN_RATIO_DEFAULT`、`clampMaxOpen`）与面板头拖拽互换已删除。

### 侧边面板（宽于 768px）

- 布局：`.main-workspace` 行 = Chat │ 面板；顶栏（会话 Tab）横跨两者。所有非移动端宽度都并排停靠——**2026-12-08 去掉了 768–1280px 的浮层抽屉**：用户要求开合动画与左侧边栏统一（布局宽度补间而不是面板自身淡入滑出），抽屉模式无法用宽度动画，所以取消。代价：窄桌面（769–1024px 左栏被压到 240px）对话列会被压到约 250–400px（面板保底 280px），不再是浮层盖住对话。
- **所有页面共用一个宽度**（`crw.side-panel.width`）。绘制宽度会缩到给对话留 400 px（参照 opencode 的 `SESSION_PANEL_WIDTH_MIN`）；拖动从绘制宽度起算。曾试过"按页面类型记宽度"（2026-12-08，补齐计划 Q3：预览 / Git / 文件 / 设置 / 终端 / 插件页各一组，参照 opencode 按面板记宽度），用户试用后要求改回：切 Tab 时面板宽度会跳，比"预览要宽、设置要窄"的好处更扰人。所以插件 `session.side` 也不提供 `width` 字段。
- **入口（2026-12-08 改，[补齐计划](../../../../docs/superpowers/plans/2026-12-08-side-panel-parity.md) Q2）**：去掉竖排活动栏。面板顶部只有一行 Tab：左边固定 Tab（只显示图标、没有 ×），中间普通 Tab，末尾 `+` 与切换标签页下拉。`+` 菜单分组列出所有页（含终端页）、最近关闭（最多 5 条）；下拉列出全部已开 Tab（当前项打勾），Tab 多到横向滚动时不用拖滚动条即可切换。Tab 右键可固定 / 取消固定、关闭、重开。开合按钮放在会话头部（`chat-panel-header-row1`）最右端，带在飞计数，侧栏收起时也看得到；`Mod+Alt+B` 开合、`Mod+Alt+T` 重开最近关闭的 Tab。参照 KiroCrew 的 `+` 菜单、固定视图和标题行开关。代价：开一个页要两次点击（`+` 再选），换来侧栏少占一列宽度。概览始终固定、不能取消；其他页都能固定。store 新增 `pinned`（持久化，固定的排最前）和 `closed`（最多 10 条，只存地址；固定 Tab 不入栈；再次 `open()` 同地址会移出）。开合与宽度（280–720）是全局 localStorage（`src/side-panel/useSidePanelLayout.ts`）。
- **Tab 模型复用资源窗格**：`shared/resource-address.ts` 的 `crw-resource://` 地址与 `src/resources/tab-store.ts`（`(kind, address)` 身份、按会话持久化）。页面是 `crw-resource://page/<kind>`（`overview` 固定，用 `ensureLeading` 插到最前；`git` / `files` / `tasks` / `search` / `settings`），与 file / diff / task / subagent / upload 资源 Tab 同条。store 的 `expanded` 作为"揭示请求"：每次 `open()` 置位，dock 打开后清零。
- **宿主切换**：`SidePanelDockContext`（App 根部）为真时 `ResourceModal` 不渲染，窄屏它仍是宿主。上传管理器在 dock 模式下"查看"后自动关闭，避免预览被模态挡住。dock 补上模态头部的 Download 与"在系统浏览器打开"。
- **dock 自己渲染的页**：概览（环境、上下文、Todo、运行中、最近一轮改动、引用文件；读数在 `src/side-panel/overview-data.ts`）与文件（懒加载树，后端 `GET /sessions/:id/fs/list`，见 `server/workspace-list.ts`：只列名字 / 类型 / 大小，≤2000 项，`.git` 隐藏，git 忽略项标记，`..` / 绝对路径 400、realpath 逃出 cwd 403；收到 `git-snapshot` 帧刷新）。
- **Chat 拥有、dock 承载的页**（`src/side-panel/page-slots.ts`）：Git（内置 `GitPanel`，数据来自 ChatPanel 的共享 `useGitStatus`）、任务、搜索、设置、侧聊、终端。dock 只渲染空槽，**可见的** Chat 用 `createPortal` 把原有组件放进去，组件、数据、深链不变。`useAppOverlays({ routeToDock })` 把设置 / 任务 / 搜索 / 终端的所有打开入口改到 dock，并关掉当时开着的浮层。worktree 视图在 Git 页里：agent 处于隔离 worktree 时 Git 页显示 `Repository | Worktree` 分段，Worktree 段渲染 `WorktreeChanges docked`（无浮层的裸面板）。**终端是单独的页**（2026-12-08，补齐计划 Q4，取代原来的"侧栏下格"）：`crw-resource://page/terminal`，以 `<TerminalOverlay docked>` 渲染裸面板；槽随 Tab 存在，切页、收起侧栏都不卸载 xterm，× 关掉 Tab。Ctrl+` 在终端页上时回到上一个页（`focusPrevious`），Tab 与 shell 都不动。Esc 在面板根部截住，不触发应用级中断。为什么不留下格：下格和上面的页抢高度，又让侧栏变成两层；终端当普通页后侧栏只有一层 Tab（参照 DSH、opencode 的终端 Tab）。代价：不能一边看文件一边看终端；终端开合 / 高度的全局状态删掉，旧的 `crw.side-panel.terminal-open` / `terminal-height` 不再读取。
- **子代理 / 工作流**：子代理卡片与工作栏 swarm 弹层打开 `subagent` Tab；工作流卡片按 toolUseId 找到任务记录后打开 `task` Tab，找不到仍走浮层。在飞计数显示在开合按钮和任务 Tab 上。资源 Tab 的宿主体必须给出**确定高度**：`.side-resource` 用 `height: 100%`（不是 `min-height`），否则子代理 / 任务对话的 Virtuoso 滚动器（`height: 100%`）会解析成 0，页面上只剩标题行。子代理页头显示本地化状态、工具数、计时；模型生成的 `progressSummary` 已端到端去掉（2026-12-15：生成端、子代理页、浮层头部、行内卡片、任务面板等所有展示面都不再显示；决策见 [移除子代理进度摘要](../simplification/2026-12-15-remove-subagent-progress-summary.md)）。
- **侧聊**：宽屏下新建的侧聊打开在 Side chat 页（Chat 拥有的页，由可见的 `ChatPanel` portal `SideChatDrawer docked`）。docked 头部显示来源会话而不是返回箭头，提供"隐藏"（离开该页，线程保留）与"删除"；没有侧聊时该页提供新建入口。窄屏仍是抽屉。
- **动效**：面板开合与左侧边栏同一套机制——宽度补间（`transition: width`，240ms standard ease）驱动整行重排，收起时宽度归 0、面板保持挂载并 `inert` + `aria-hidden`（页面槽 / 终端因此不卸载），内容和左栏一样被边缘裁切，没有淡入或位移；`useExitPresence`（240ms）只在收起后延迟把页面体标为不在屏。拖动改宽时用 `body.resizing-col` 关掉过渡（与左侧 grid 过渡同样处理）。页面与 Tab 切换淡入上移、在飞徽标弹出、悬停与选中态渐变不变；全部使用共享 motion token，Off 预设与系统减少动态都会停掉。docked 的 `SettingsPanel` 不做高度补间（没有浮层上限可量）。

## Alternatives considered

**保留多列，只加侧边面板。** 三列各带面板时，1440px 屏上每列不到 300px，面板只能做成浮层，又回到原状。用户明确不保留分屏。

**保留多列作为可选"分屏"开关。** 要同时维护多可见面板的滚动快照、列宽、closing-ghost，正是要删的复杂度。用户选择不保留。

**Group 绑定项目目录。** 能让文件树 / Git 在组级共享，也能给新会话一个确定的 cwd。但用户按任务分组，一个任务常跨两个仓库。用户选择不绑定，面板因此按会话而非按组。

**另起一套 URI Tab 模型（`file://…`、`panel://…`）。** 初稿如此。但 `crw-resource://` 语法、tab-store 和 providers 已实现并测试，研究文档也预留了停靠宿主；重造会出现两套身份规则。

**把 SettingsPanel 等拆成与容器无关的 body，由 dock 直接渲染。** 这些面板依赖只在 Chat 里的状态（commands、agents、上下文用量、搜索种子、刷新回调）。拆分要把这些状态上提或复制；portal 让组件原样换宿主，改动面小得多。

**新增插件位置 `session.side`。** 当初暂缓：要改插件契约、schema 和 SDK，而只有 git-panel 需要侧栏。**2026-12-08 已做（补齐计划 Q5）**：对照的三个项目都允许插件加侧栏页，这是唯一缺的扩展点。`PluginPanelLocation = 'chat.overlay' | 'session.side'`（没有 `width` 字段：侧栏所有页共用一个宽度）；插件 API 2.1.0 → 2.2.0（宿主与 SDK 同步升，`^2.0.0` / `^2.1.0` 的插件照常加载）。宽屏下是 `crw-resource://plugin/<pluginId>/<panelId>` 页，进 `+` 菜单插件组，可固定、进关闭记录；由可见的 Chat 用 `PluginSidePages` portal 进槽，宿主与服务和浮层相同。窄屏没有侧栏，退回浮层（经插件自己的 header chip）。插件被禁用时页内显示"Not available"，不自动关 Tab——注册表没有"已加载"信号，启动时插件列表还是空的，自动关会把所有插件页误关。git-panel 改声明 `session.side`，但仍由宿主的 Git 页（`page/git`，附加 Worktree 分段）承载，不在插件组里重复出现。没做：窄屏 Git 入口（git-panel 已无 header chip，窄屏仍没有 Git UI）；插件页的 `when` 过滤。

**新增 `fs-changed` WS 帧刷新文件树。** `git-snapshot` 已对任何带 cwd 的 live 会话在变更类工具结果后推送（非仓库目录推 `isRepo:false`），文件页订阅它就够了。

**终端作为普通 Tab。** 当初没选：终端常和文件 / diff 同时看，做成 Tab 就只能二选一，于是照搬 opencode 的上下分割。**2026-12-08 按用户要求改为单独的页**（补齐计划 Q4，见上文"终端是单独的页"），接受"不能同时看"的代价。

## Consequences

- 得到：组可放任意数量 session；对话与 Git、文件、设置、任务、搜索、终端、子代理可以并排看；资源 Tab、页面 Tab 共用一套身份与持久化规则；`App.tsx` 删掉了列宽和面板互换。
- 放弃：不能同屏对比两个会话；组内 cwd 不同时文件树 / Git 不跨会话共享，切会话时面板整体切换。
- 会话设置只留会话级子页。审计结果：`appearance`（本会话覆盖，可"继承全局"）、`diagnostics`（按 sessionId）、`skills`（本会话策略）、`usage`、`tools`、`mcp`、`plugins`、`hooks`、`general` 都是会话级，留在侧栏设置页（`context` 子页于 2026-12-24 移除，上下文构成改走侧栏 Context 页与 ContextOrb 浮层）；`agents`（全应用共用的定义库）与 `performance`（服务器级指标，组件不带 sessionId）移到 `GlobalSettingsModal`（Extensions / System 组）。没有深链指向这两页（`SettingsTabName` 不含它们）。
- 页面保活（2026-12-08，[补齐计划](../../../../docs/superpowers/plans/2026-12-08-side-panel-parity.md) Q1）：dock 为每个**已打开**的 Chat 页 Tab 保留一个槽，非活动的只加 `hidden`，侧栏收起时槽也不卸载；关掉 Tab 才卸载。所以设置子页、任务、搜索词、Git、侧聊在切页后状态不丢。`useDockPageShown(page)` 告诉面板自己是否在屏上：任务页隐藏时停掉输出订阅，搜索页重新显示时再聚焦输入框；带种子词的打开（`openSearch(query)`）换 key 重挂搜索面板以换新词。代价：已打开的页一直占内存（数量由用户开的 Tab 决定）；dock 自己渲染的页（概览、文件、资源）仍只在显示时挂载。切换显示的会话仍会重挂这些面板和终端主体，终端内容由服务端快照重新播种。
- Git 入口收敛到侧栏 Git 页：git-panel 的 `headerChips` 已从清单删除，会话头部不再有 Git chip；窄屏没有侧栏，因此没有 Git UI（`PluginHeaderChipSlot` 的挂载点保留给第三方插件）。
- Worktree 的头部指示也全部移除（隔离徽标与可点击的 agent-worktree chip，组件一并删除）。`WorktreeChanges` 浮层与 `ChatPanel → Chat` 的数据链、App 的 `handleOpenWorktree` 都保留。宽屏的入口是 Git 页的 Worktree 分段。**2026-12-10 补**：composer 底部的分支位在 Agent 进入 EnterWorktree 工作树后改为显示该工作树的分支（fork 图标；git 尚未确认时先按 `worktree-<name>` 的创建约定显示），点击在宽屏展开侧栏 Git 页的 Worktree 分段（页面已打开且停在 Repository 时也会切回），没有侧栏时打开 `WorktreeChanges` 浮层——窄屏浮层由此有了入口。进入工作树时还会主动刷新一次 git 快照：EnterWorktree 不在 pump 的变更工具集里，本身不会触发快照广播。
- 部分取代：[嵌入式终端](../feature/2026-11-21-embedded-terminal.md)的"per-panel overlay"落点（宽屏改为侧栏的终端页）、[文件引用](../feature/2026-11-23-file-reference.md)的"点击 → ResourceModal"（宽屏改为 dock）、[ResourceModal 高度动画](../feature/2026-11-24-resource-modal-height-animation.md)与[上传资源预览](../feature/2026-11-28-uploads-resource-preview.md)的宽屏宿主。窄屏下这些记录仍成立。

## Deferred

- **休眠会话读文件内容。** live 读文件走 `NativeSession.readFile` 的完整 `decidePermission('Read')`（规则、hooks、模式、可能弹授权卡），另有工具 profile 与 memory 额外根。主机侧另写一份容易与之分叉而绕过拒绝规则。现状：休眠会话的文件页可浏览，点开文件显示"读取失败"，恢复会话后可读。要做应先把 Read 判定抽成 live / dormant 共用的纯函数。
- 浏览器 E2E：`file-reference` / `pdf-preview` / `preview-polish` 已改为断言 `.side-panel`，但尚未运行；三档宽度截图未做。
