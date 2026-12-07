# 单会话视图 + 侧边活动面板 实施计划

**目标：** Group 变成不限容量的纯 UI 分组，一次只看一个会话；会话 Tab 条横跨工作区顶部；右侧活动面板承载概览、Git、文件、任务、搜索、设置、资源预览和终端，取代所有面板内弹窗。

**决策记录：** [`.agents/notes/implemented/architecture/2026-12-07-single-session-group-with-side-panel.md`](../../../.agents/notes/implemented/architecture/2026-12-07-single-session-group-with-side-panel.md)

**设计草图：** [`docs/session-workspace-mockup.html`](../../session-workspace-mockup.html)

## 全局约束

- 每个阶段一个 PR，阶段内每个任务一个提交；只 `git add` 任务列出的文件。
- 每个任务先跑相关测试（`npx vitest run <files>`）；阶段结束跑 `npm run typecheck`、`npm run test`、`npm run lint`、`npm run verify:agent-notes`。机器内存紧张时只跑相关测试，全量放到资源允许时。
- 不新增运行时依赖。
- `session-manager.ts` 保持 provider 无关；新帧只在 `shared/ws-protocol.ts` 定义一次。
- 临时流（`fs-changed`）不进 history ring，不加进 `BROADCAST_SYSTEM_SUBTYPES`。
- 路径类接口一律 `realpath` + `isPathInside`；复用插件 workspace adapter 的实现，不另写。
- 每个阶段结束都能独立发布：中间状态不能让已有功能消失（入口迁走前旧入口保留）。

## 阶段总览

| 阶段 | 主题 | 主要产出 | 依赖 |
|---|---|---|---|
| P0 | 数据模型与单会话视图 | ui-state v2、会话 Tab 条、状态点、删多列 | — |
| P1 | 侧边面板外壳 | 活动栏、停靠资源窗格、概览页、入口改道 | P0 |
| P2 | 弹窗迁入面板 | 设置 / 任务 / 搜索页，`useAppOverlays` 退役 | P1 |
| P3 | Git 与文件 | 插件 `session.side`、`fs/list`、dormant 读、`fs-changed`、文件树 | P1 |
| P4 | 终端、响应式、收尾 | 终端停靠区、三档宽度、快捷键、文档与记录转 implemented | P2、P3 |

P2 和 P3 互不依赖，可以并行。

---

## P0 数据模型与单会话视图

> **执行记录（P0a 已做）：** 行为先落地、删代码后做，P0 拆成两个 PR。
> - **P0a**：`maxOpen` 固定为 1、`maxGroupSize` 为无穷，复用现有（移动端已在用的）单面板路径；组记住 `activeSessionId`（`src/utils/group-active.ts`）；关闭视图不再把会话移出分组；标题栏 Tab 列出当前组成员，只有显示中的会话带 ×；"Max group panels" 设置行移除（值仍随保存往返）。
> - 与原计划的偏差：`activeSessionId` 是可选的新增字段，旧数据无需迁移，所以**没有加 `version` 字段**，也没有 `activeGroupId`（当前视图已由 URL hash 恢复）。`SessionInfo` 已有 `pendingPermissionCount`，侧栏也已有未读点，T0.5 的服务端改动不需要。
> - **P0b（已做）**：删列宽调整（`usePanelColumnResize`、面板分隔条及其键盘调整、`.panel-divider` 样式、`PANEL_MIN_RATIO_DEFAULT`、`clampMaxOpen`），主区固定单列；旧 localStorage 键只留给"重置配置"清理。
> - **移到 P1**：T0.4 的 `WorkspaceLayout`（没有侧边面板时它是空壳），以及只在多个可见面板时才触发、现已休眠的代码——幸存面板 FLIP（`animatePanels`）、面板头拖拽互换、`closeGroupPanels`。P1 重写主区布局时一并删除。

### T0.1 ui-state v2（服务端）

**文件：** `server/ui-state-store.ts`、`server/ui-state-store.test.ts`、`server/routes/ui-state-routes.ts`

- [ ] `UiState` 加 `version: 2`、`activeGroupId: string | null`；`StoredSessionGroup` 加 `activeSessionId?: string`，删 `panelRatios`。
- [ ] `coerceUiState`：无 `version` 视为 v1，迁移为 `activeSessionId = sessionIds[0]`；丢弃 `panelRatios`；`activeSessionId` 不在 `sessionIds` 里时纠正为首个。
- [ ] `importFromLegacy` 走同一迁移。
- [ ] 测试：v1 文件迁移、损坏字段、空组、`activeSessionId` 越界、往返写读一致。

### T0.2 ui-state v2（客户端）

**文件：** `src/types.ts`、`src/hooks/useUiState.ts`（及其测试）

- [ ] `SessionGroup` 同步字段；新增 `setActiveSession(groupId, sessionId)`、`setActiveGroup(groupId)`。
- [ ] "未分组"作为隐式组：其 active 会话存在 `UiState` 的 `ungroupedActiveSessionId`（与 T0.1 一起加）。
- [ ] 测试：切换、删除当前会话后回落、会话移组后 active 修正。

### T0.3 `useActiveSession` 取代 `openIds`

**文件：** 新增 `src/app/useActiveSession.ts`（+ 测试）；改 `src/App.tsx`、`src/utils/panel-cache.ts`、`src/utils/open-target.ts`

- [ ] 当前视图 = `(activeGroupId, activeSessionId)`；所有"打开会话"路径（侧栏点击、命令面板、深链、新建、fork、`/clear` 换会话、服务端删除）改为调它。
- [ ] `panel-cache` 的 cap 改为常量 5（删 `maxOpen + PANEL_CACHE_EXTRA`）；keep-alive 行为不变。
- [ ] `open-target.ts` 删分组打开分支，只剩"选中会话 + 所在组"。
- [ ] 测试：`open-target.test.ts`、`panel-cache.test.ts` 改写；新 hook 覆盖删除 / 移组 / 服务端移除。

### T0.4 `WorkspaceLayout` + 会话 Tab 条

**文件：** 新增 `src/app/WorkspaceLayout.tsx`、`src/components/SessionTabStrip.tsx`（+ 测试）；`src/components/DesktopTitlebarTabs.tsx` 抽共享部件；样式进 `src/styles/`

- [ ] 布局：左栏 │ 工作区（顶行 Tab 条横跨；下行 Chat │ 活动栏占位 │ 侧边面板占位）。P0 先只渲染 Chat。
- [ ] Tab 显示状态点、标题、`cwd · 分支` 标签；拖拽排序复用 `src/dnd/`；`+` 在当前组新建会话（默认 cwd = 当前会话 cwd）。
- [ ] 测试：渲染、选中、排序回写 `sessionIds`。

### T0.5 侧栏状态点与组操作

**文件：** `src/components/SessionList.tsx`、`src/components/session-list/{SessionCard,groupMenuItems}.tsx`；服务端 `shared/session-info.ts`、`server/session-manager.ts`

- [ ] 调查：现有 `SessionInfo` 是否已有"等待授权"信号（permission-broker 状态）；没有则加 `pendingPermission: boolean`，随 `session-update` 推送。
- [ ] 加 `lastActivityAt`；未读由客户端按 `LAST_SEEN_TURN_KEY` 计算。
- [ ] 组标题加"＋"；去掉组容量提示和满员禁用逻辑。
- [ ] 测试：`SessionList.*.test.tsx`、`groupMenuItems.test.tsx`、session-update 帧携带新字段。

### T0.6 删除多列

**文件：** `src/App.tsx`、`src/components/PanelSlot.tsx`、`src/components/panel-transition.ts`、`src/constants/storageKeys.ts`、`server/config.ts`、`server/routes/config-routes.ts`、设置页对应项

- [ ] 删 `openIds` 多元素逻辑、`panelRatios`、列宽拖拽、closing-ghost、多可见面板的 `snapshotPanelScrolls` 分支。
- [ ] `maxGroupPanels` 仍可读、不生效；设置 UI 移除；`clampMaxOpen` 删除。
- [ ] 测试：`App.default-session.test.tsx`、`PanelSlot.test.tsx`、`panel-transition.test.ts` 改写或删除；`streaming-render-isolation.test.tsx` 保持 0 次重渲染。
- [ ] 浏览器 E2E：`tests/browser/panel-reshow.spec.ts`、`app-panel-reshow.spec.ts` 改为"切会话再切回，滚动与跟随不丢"。

**P0 验收：** 组可放任意数量会话；中间只渲染一个 Chat；旧 `ui-state.json` 无损迁移；切换会话滚动 / 流式不丢；全量测试通过。

---

## P1 侧边面板外壳

> **执行记录（P1a 已做，`213798d3`、`390bca76`）：**
> - T1.1：`crw-resource://page/<kind>`（`pageResource` / `parsePageResource`，当前只有 `overview`）；tab-store 新增 `ensureLeading`（插到最前、不抢焦点、不触发 reveal）。
> - T1.2：`src/side-panel/`（`SidePanel`、`useSidePanelLayout`、`dock-context`）+ `src/styles/side-panel.css`；主区改为 `.main-workspace` 行（Chat │ 活动栏 │ 面板），顶栏横跨其上。宽度 280–720 拖拽 / 键盘 / 双击复位，开合与宽度存 localStorage。
> - T1.3：宽屏由 dock 渲染资源 Tab，`ResourceModal` 在 `SidePanelDockContext` 为真时不渲染；store 的 `expanded` 作为"揭示请求"被 dock 消费后清零。顶部眼睛按钮只在窄屏出现。
> - T1.5：所有已走 `openResource` 的入口自动改由 dock 承载，无需逐个改。
> - T1.6：`SubagentCard` 与工作栏 swarm 弹层点击 → subagent Tab；skill 钻取仍走浮层。
> - **P1b（已做）**：T1.4 其余卡片——上下文、Todo（复用 `TodoChecklist` 的 `extractTodos`）、运行中（任务 + 无任务记录的同步子代理，点开对应 Tab）、最近一轮改动（`useTurnChanges`）、引用文件（与已发送消息 chip 同一切分）；读数逻辑在 `src/side-panel/overview-data.ts`（有单测）。`WorkflowOverlay` → task Tab（按 toolUseId 查 `tasks` 得 taskId，查不到仍走浮层）。dock 补上模态头部的两个动作：上传 Tab 的 Download、HTML 文件的"在系统浏览器打开"。`SidePanelDockContext` 提到 App 根部，上传管理器在 dock 模式下点"查看"后自动关闭（否则预览压在模态下面）。删掉面板头拖拽互换（`swapPanels`）。`useTaskList` 对缺少 `tasks` 数组的响应降级为 null。三个浏览器 E2E 改为断言 `.side-panel`（**未运行**，机器内存不足）。
> - **留到 P4**：`animatePanels` FLIP 与 `openAtSlot` 的互换分支——调用点都有守卫、单面板下不触发，删除要动 8 处，随 P4 收尾；活动栏子代理计数徽标随 P2 任务页。

### T1.1 页面类型进 tab-store

**文件：** `shared/resource-address.ts`（+ 测试）、`src/resources/tab-store.ts`（+ 测试）、`src/resources/registry.ts`

- [ ] 页面地址 `crw-resource://page/<kind>`，kind ∈ `overview | git | files | tasks | search | settings`；插件页 `crw-resource://plugin/<qualifiedId>`。
- [ ] 页面 Tab：`pinned`（overview、git 固定不可关）、按 kind 去重、导航参数照旧走 `params` + `revision`。
- [ ] localStorage key 不变（`crw.resource-pane.v1.<sessionId>`），旧数据无页面 Tab 时补默认 `overview`。

### T1.2 `SidePanel` + `ActivityRail`

**文件：** 新增 `src/side-panel/{SidePanel,ActivityRail,SidePanelTabs,useSidePanelLayout}.tsx`（+ 测试）；接入 `WorkspaceLayout`

- [ ] 活动栏图标：概览、Git、文件、任务、搜索、设置；底部终端（P4 接线）。再点当前图标收起。
- [ ] 宽度 280–720px 拖拽，宽度 / 收起状态存 localStorage（全局）。
- [ ] 面板内容从外部 store 按 selector 订阅，`Chat` 不因面板变化重渲染（扩展 `streaming-render-isolation.test.tsx` 断言）。

### T1.3 资源窗格停靠宿主

**文件：** `src/resources/ResourcePaneProvider.tsx`、`src/resources/ResourceModal.tsx`、新增 `src/side-panel/ResourceDock.tsx`

- [ ] 同一个 `useResourcePaneStore`，宽屏由 `ResourceDock` 渲染、窄屏（<768px）由 `ResourceModal` 渲染；同一时刻只有一个宿主挂载 body。
- [ ] 保留"只有活动 Tab 订阅"的内存规则；`hub-invalidations.ts` 照旧。
- [ ] 测试：`ResourceModal.test.tsx` 按宿主拆分；切会话时面板切到该会话的 Tab 集。

### T1.4 概览页

**文件：** 新增 `src/side-panel/pages/OverviewPage.tsx` 及卡片组件

- [ ] 卡片：环境、上下文、Todo、运行中、最近一轮改动、引用文件（数据源见决策记录）。Chat 内原位置保留。
- [ ] 卡片折叠状态存 localStorage（全局）。

### T1.5 入口改道

**文件：** `src/utils/mention-resource.ts`、`src/components/message-list/MentionCardRow.tsx`、ToolCard 文件按钮、`src/components/TurnChangesPanel.tsx`、`src/components/UploadsManagerDialog.tsx`、`src/resources/ResourcePreviewButton.tsx`

- [ ] 全部调用 `resourcePane.open(...)`，由 T1.3 决定宿主；`ResourcePreviewButton`（顶部眼睛）改为打开面板。
- [ ] E2E：`file-reference.spec.ts`、`preview-polish.spec.ts`、`pdf-preview.spec.ts`、`turn-changes.spec.ts` 改为断言面板内渲染。

### T1.6 子代理在侧边面板查看

**文件：** `src/components/Chat.tsx`（`openSubagent`、`SubagentOverlay` / `WorkflowOverlay` 挂载）、`src/components/message-list/{SubagentSwarm,WorkingBubble}.tsx`、`src/components/SubagentCard.tsx`、`src/components/TasksPanel.tsx`（`SubagentTranscriptDialog`）、`src/resources/ResourceSubagentBody.tsx`、`src/resources/ResourceTaskBody.tsx`

- [ ] `openSubagent(toolUseId)` 宽屏改为 `resourcePane.open(subagentResource(sid, toolUseId))`；`WorkflowOverlay` 入口改为 `taskResource(sid, taskId)`；窄屏保留浮层。
- [ ] subagent Tab 标题：描述 + 状态点（运行中脉冲 / 完成 / 失败）+ 耗时；同步子代理随主流实时增长（mirror 过滤），异步读磁盘 transcript。
- [ ] 不自动开 Tab：派出子代理时只在活动栏"任务"图标上显示在飞计数。
- [ ] 测试：`SubagentOverlay.test.tsx`、`SubagentTranscriptDialog.test.tsx` 按宿主拆分；新增"swarm 行点击 → 面板 Tab、重复点击只聚焦"的组件测试。

**P1 验收：** 宽屏下文件 / diff / PDF / 上传 / 任务 / 子代理预览都在侧边面板，与对话并排；窄屏行为不变。

---

## P2 弹窗迁入面板

> **执行记录（P2 已做）：** 采用"Chat 拥有、dock 承载"：dock 为 `settings` / `tasks` / `search` 页渲染一个空槽（`src/side-panel/page-slots.ts`），**可见的** Chat 用 `createPortal` 把原有的 `SettingsPanel` / `TasksPanel` / `SessionSearchPanel` 放进去——组件、数据、深链（`settingsTabRequest`）都不变，只换宿主；窄屏仍走原浮层。`useAppOverlays` 新增 `routeToDock`：宽屏下这三类打开请求改为打开页 Tab，并关掉当时开着的浮层；`worktree`（P3 并入 Git 页）和 `terminal`（P4 停靠区）暂留在联合里，所以联合本身还没删。活动栏加了任务 / 搜索 / 设置图标，任务图标带在飞计数徽标。面板内的关闭按钮关闭对应页 Tab。
> - 与原计划的偏差：没有把 `SettingsPanel` 拆成与容器无关的 body（portal 让它原样可用）；12 个子页里全局项的审计当时未做（P5 完成，见 P5 记录）；页面切走后面板会卸载，不再保留浮层模式下的 keep-alive 状态。

### T2.1 设置页

**文件：** 新增 `src/side-panel/pages/SettingsPage.tsx`；改 `src/components/SettingsPanel.tsx`、`src/components/SettingsTabNav.tsx`

- [ ] `SettingsPanel` 拆出与容器无关的 body；面板宽度 < 400px 时子导航变下拉。
- [ ] 审计 12 个子页：只属于全局的项（候选：appearance、diagnostics、performance）若 `GlobalSettingsModal` 已有则从会话设置移除，否则记入决策记录的待定项，不在本阶段搬。
- [ ] `openSettingsTab(id, tab)` → `open(page/settings, { params: { tab } })`，靠 `revision` 重新应用。
- [ ] 测试：`SettingsPanel.*.test.tsx` 迁移；header 上 model / mode chip 照旧直改。

### T2.2 任务页、T2.3 搜索页

**文件：** 新增 `src/side-panel/pages/{TasksPage,SearchPage}.tsx`；改 `src/components/TasksPanel.tsx`、`src/components/SessionSearchPanel.tsx`

- [ ] 任务行点击开已有 task / subagent 资源 Tab。
- [ ] 搜索结果点击滚动中间对话（复用现有跳转）。
- [ ] 测试：`TasksPanel.test.tsx`、`SessionSearchPanel.test.tsx` 迁移。

### T2.4 `useAppOverlays` 退役

**文件：** `src/app/useAppOverlays.ts`（+ 测试）、`src/App.tsx`、`src/components/Chat.tsx`、`src/components/ChatPanel.tsx`、命令面板与快捷键注册

- [ ] 删 `settings | tasks | worktree | search` 分支；`terminal` 留到 P4。帮助对话框状态保留。
- [ ] `Chat.tsx` 移除 `SettingsPanel` / `TasksPanel` 懒挂载；header 齿轮改为打开设置页。
- [ ] `layered-floating-surface` 的 Escape 栈：面板不是浮层，Esc 不关面板（与对话焦点规则一致）。

**P2 验收：** 设置、任务、搜索都从活动栏打开且不遮挡对话；代码中不再有这三类面板内弹窗。

---

## P3 Git 与文件

> **执行记录（P3 已做，`af45f8bf`）：**
> - T3.1/T3.2：**没有新增插件位置 `session.side`**。宿主在宽屏下把 git-panel 的面板直接挂进 dock 的 Git 页（与 P2 同一 portal 机制，`PluginPanelHost` + 相同 services），header chip 当时也打开这个页（之后 `ceb65617` 删掉了 Git / worktree 头部 chip，入口只剩活动栏 Git 图标）。插件契约、schema、SDK 都不用动；第三方插件面板仍是浮层，等有第二个需要侧栏的插件再定契约。Worktree 分段当时未做，P5 补上（`WorktreeChanges docked`，见 P5 记录）。
> - T3.3/T3.6：`GET /sessions/:id/fs/list`（`server/workspace-list.ts`，有单测：目录优先、隐藏 `.git`、`..` / 绝对路径 400、指向 cwd 外的符号链接 403、不存在 404、git 忽略项标记）+ Files 页（懒加载树、复用 composer 文件搜索、点文件开预览 Tab）。
> - T3.5 **取消**：`git-snapshot` 帧对任何带 cwd 的 live 会话都会在变更类工具结果后推送（非仓库目录也推，`isRepo:false`），Files 页订阅它即可刷新，不需要新的 `fs-changed` 帧。
> - T3.4 **暂缓**：live 会话的读文件走 `NativeSession.readFile`，里面是完整的 `decidePermission('Read')`——权限规则、hooks、模式，必要时还会弹授权卡；另有工具 profile 与 memory 额外根。休眠会话没有可弹卡的会话，在主机侧另写一份等价判定容易与 live 结果分叉，属于本记录列为最高风险的那一类。现状：休眠会话的 Files 页能浏览，点开文件显示已有的"读取失败"帧，恢复会话后可读。要做的话应先把 Read 判定抽成 live / dormant 共用的纯函数，再接路由。

### T3.1 插件位置 `session.side`

**文件：** `shared/app-plugins/contributions.ts`、`schemas/app-plugin-v2.json`、`docs/plugin-api/`、`packages/plugin-api`（类型镜像）、`src/app-plugins/` 面板宿主

- [ ] `PluginPanelLocation = 'chat.overlay' | 'session.side'`；`session.side` 面板注册为 `crw-resource://plugin/<id>` 页面。
- [ ] SDK 版本门：按 plugin-effect-scope 计划的版本常量规则递增 minor，并加测试钉住宿主 / SDK 一致。

### T3.2 Git 页

**文件：** `plugins/git-panel`（manifest + 客户端）、新增 `src/side-panel/pages/GitPage.tsx`

- [ ] git-panel 声明 `session.side`；Worktree 分段由宿主渲染 `WorktreeChanges` body。
- [ ] 删除 `useAppOverlays` 的 `worktree`（若 T2.4 未删）和 git header chip 的浮层入口。
- [ ] 测试：插件面板宿主、Worktree 分段、`git-snapshot` 驱动刷新。

### T3.3 `fs/list` 路由

**文件：** 新增 `server/routes/workspace-fs.ts`（+ 测试）；`server/routes/index.ts` 注册；共享类型进 `shared/`

- [ ] `GET /api/sessions/:id/fs/list?path=` → `{ entries: [{ name, type, size, mtime, ignored }], truncated }`，≤2000 项，目录优先排序。
- [ ] cwd 由 `sm.get` 取（live / dormant）；根集合 = cwd、repoRoot、worktree 根。
- [ ] `ignored` 优先用 git（`check-ignore` 批量），非仓库回退为无。
- [ ] 安全测试：`..`、符号链接逃逸、Windows 盘符大小写、UNC、`\\?\` 前缀、不存在的路径。

### T3.4 dormant 可读 `read-file`

**文件：** `server/routes/sessions.ts`、`server/session-manager.ts`（`readFile`）、权限规则读取处

- [ ] 调查：Read 权限规则在 dormant 时持久化在哪里（会话 meta / settings 文件），给出主机侧求值函数。
- [ ] live 路径不变；dormant 路径主机直读，**先过同一套 Read 规则**，再做根集合包含检查。
- [ ] 测试：dormant 读成功；被拒规则命中返回 `available:false`；规则与 live 结果一致的对照测试。

### T3.5 `fs-changed` 帧

**文件：** `shared/ws-protocol.ts`、`server/session-pump.ts`、`server/git-broadcast.ts`、`src/hooks/useWsHub.ts` 消费侧

- [ ] 从 Edit / Write / NotebookEdit 的输入取路径（Bash 只发"未知路径"信号）；与 git 广播共用 repoGroup 去抖。
- [ ] 不进 history ring；新订阅者不补发（文件树打开时自己拉一次）。
- [ ] 测试：去抖合并、跨会话同仓库扇出、非仓库目录按 cwd 分组。

### T3.6 文件页

**文件：** 新增 `src/side-panel/pages/FilesPage.tsx`、`src/side-panel/FileTree.tsx`（+ 测试）

- [ ] 懒加载目录；git 状态着色来自 `git-snapshot`；`fs-changed` 只刷新受影响目录。
- [ ] 顶部搜索复用 `useFileSearch`；点击文件开 `file` 资源 Tab。
- [ ] 测试：展开 / 折叠、刷新、搜索、dormant 会话可用。

**P3 验收：** Git 和文件都在面板内；dormant 会话可浏览和预览；所有路径安全用例通过。

---

## P4 终端、响应式、收尾

> **执行记录（P4 已做，`67252368`、`6a2a5c32`、`9812bd0d`、`25b678ad`）：**
> - T4.1：终端是侧栏下格（不是 Tab），可拖高，开合与高度全局存储；活动栏开关、`Ctrl+\``、命令面板、composer 按钮都改到这里。下格在隐藏时保持挂载，xterm 不丢；面板内 Esc 留给 PTY，不触发应用级中断。
> - T4.2：≥1280px 并排；768–1280px 面板浮在对话上作抽屉；<768px 保留浮层、`ResourceModal` 与抽屉。三档截图**未做**（内存不足）。
> - T4.3 与计划的偏差：沿用已有的槽位快捷键，`Mod+1..3` 改为显示当前组第 N 个会话（已显示则聚焦 composer）；新增 `Mod+Alt+B` 开合面板。`Ctrl+Tab` 组内切换、`Mod+Shift+E` / `G` 没有做。
> - T4.4：文档更新、决策记录转 implemented、被部分取代的记录加交叉链接。`fs-changed`（T3.5 已取消）与 `session.side`（T3.1 未做）没有对应文档。

### T4.1 终端停靠区

**文件：** `src/components/terminal/TerminalOverlay.tsx`（改为停靠容器）、新增 `src/side-panel/TerminalDock.tsx`、`src/app/terminal-shortcut.ts`、`src/app/useAppOverlays.ts`

- [ ] 面板下格，可拖高，`keepMounted` 不变；从 `useAppOverlays` 删 `terminal`，该 hook 只剩帮助对话框状态（或整体删除）。
- [ ] `Ctrl+\`` 切换停靠区；Esc 聚焦规则（`escapeRequiresFocus`）不变；面板收起时终端仍可单独展开（面板自动打开到上次的页）。
- [ ] E2E：`tests/browser/terminal.spec.ts` 全流程改走停靠区。

### T4.2 三档响应式

- [ ] ≥1280px 并排；768–1280px 面板为覆盖抽屉（点外部收起）；<768px 全屏 sheet + `ResourceModal`。
- [ ] 截图三档（明 / 暗）存 `docs/screenshots/`。

### T4.3 快捷键

**文件：** `src/hooks/useKeyboardShortcuts.ts`、`src/components/ShortcutHelp.tsx`、命令面板

- [ ] `Ctrl+Tab` / `Ctrl+Shift+Tab` 组内切会话；`Mod+1..9` 跳第 N 个；`Mod+Alt+B` 收起面板；`Mod+Shift+E` / `G` 文件 / Git。
- [ ] 检查与现有快捷键冲突，冲突项在本任务内决定并写进帮助页。

### T4.4 文档与决策记录

- [ ] `.agents/docs/client.md`、`git.md`、`terminal.md`、`ws-rest-protocol.md`（`fs-changed`、`fs/list`）、`plugins.md`（`session.side`）、`AGENTS.md` 架构表更新。
- [ ] 决策记录从 `proposed/` 移到 `implemented/`：`## Proposal` 改写为现在时 `## Decision`，`## Acceptance criteria` / `## Risks` 并入 `## Consequences`。
- [ ] 被部分取代的记录加交叉链接：嵌入式终端、文件引用、ResourceModal 高度动画、上传资源预览。
- [ ] `npm run verify:agent-notes` 通过。

**P4 验收：** 决策记录里的全部验收条件满足；三档截图齐全；文档与代码一致。

---

## P5 收尾（追加）

原计划没有 P5；这里收拢 P4 之后的追加需求与决策记录 Deferred 里的项。

> **执行记录（已做）：**
> - 修复：宽屏 Settings 页抛出 `measureSettingsPanelBodyHeight: body is not inside a .settings-overlay > .settings-panel layout`——高度补间按浮层布局测量，portal 进 dock 后没有 `.settings-overlay`；docked 时跳过补间（`fea1ef35`）。
> - 删除单面板下不再触发的 `animatePanels` FLIP 及其调用点、`handleReorderInGroup` 的 `animate` 选项、`openAtSlot` 的 `swapped` 标记（`fea1ef35`）。
> - 动效：面板滑入 / 滑出、页面与 Tab 切换、终端下格、在飞徽标、悬停 / 选中态（`fea1ef35`）。
> - 侧聊进侧边栏：Side chat 页 + `SideChatDrawer docked`，头部按并排场景重做（来源会话、隐藏、删除），空页提供新建（`3feca9cc`）。
> - Git 页 Worktree 分段：agent 处于隔离 worktree 时 Git 页显示 `Repository | Worktree`，Worktree 段渲染 `WorktreeChanges docked`（`6f07953d`）。
> - 设置子页审计：`agents`（全应用定义库）与 `performance`（服务器级指标）移到 `GlobalSettingsModal`；其余 10 个子页都按会话生效，留在侧栏设置页。
>
> **未做：** 休眠会话读文件内容（需先抽出 live / dormant 共用的 Read 判定）、浏览器 E2E 与三档截图（内存不足）。

---

## 风险与对策

| 风险 | 对策 |
|---|---|
| P0 改 `App.tsx` 面大，测试成批失效 | T0.3 / T0.6 先列失效清单再动；每删一块跑一次相关测试 |
| dormant 读绕过 Read 拒绝规则 | T3.4 先调查规则来源，对照测试钉住 live / dormant 一致 |
| 两个宿主同时挂载资源 body | T1.3 由断点单一决定宿主，测试钉住 |
| 插件 API 变更破坏第三方 | `chat.overlay` 保留；SDK minor 版本门 |
| 内存（keep-alive 5 + 面板） | 只活动 Tab 订阅；后台 Tab 只存地址；P1 末测一次常驻内存 |
