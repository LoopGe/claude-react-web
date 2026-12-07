# Agent Note: 一组多会话、单会话视图与侧边活动面板

Status: proposed

## Problem

现在一个 Group 最多装 `maxGroupPanels`（默认 3）个 session，切到 Group 就把它们并排成多列（`App.tsx` 的 `openIds` / `maxOpen` / `panelRatios` / 列宽拖拽 / closing-ghost）。这带来三个问题：

1. **组容量被屏幕宽度绑死。** 想把一个任务的 6 个 session 放在一组里做不到；`clampMaxOpen` 让分组既是"收藏"又是"布局"。
2. **每列都太窄，装不下会话上下文。** Git、文件预览、设置、任务、终端、worktree、会话搜索全是"面板内弹窗"（`useAppOverlays` 的 `settings | tasks | worktree | search | terminal` 互斥联合 + 插件 `chat.overlay` + 门户式 `ResourceModal`）。弹窗盖住对话，一次只能看一样，看文件就看不到对话。
3. **`App.tsx` 近 6000 行，多列逻辑占大头。** keep-alive、滚动快照、移动面板时的 Chromium 滚动丢失补偿，都因"多个可见面板"而复杂。

参考实现：DSH 的 `packages/client/ui-sidebar-right`（每会话一个右侧停靠栏，按地址开 Tab）、KiroCrew 的 `website/src/pages/chat/SidePanel.tsx`（固定 TabKind + 添加菜单 + 按会话持久化）、opencode 的 `packages/app/src/runtime/plugin/side-region.tsx`（侧栏上下分割，下格放终端，关闭后内容保持挂载）。

## Proposal

实施计划：[single-session-side-panel](../../../../docs/superpowers/plans/2026-12-07-single-session-side-panel.md)；设计草图：[session-workspace-mockup](../../../../docs/session-workspace-mockup.html)。

### 模型

- **Group 是纯 UI 分组，不绑定目录。** 组内 session 可以在不同 cwd；容量不限。一个 session 最多属于一个组（不变）。"未分组"是隐式组，行为相同。
- **一次只看一个 session。** 当前视图 = `(activeGroupId, activeSessionId)`；每组记住自己的 `activeSessionId`。不保留分屏。
- **右侧活动面板跟随当前 session**，不跟随组：文件树根 = 该 session 的 cwd，Tab 列表按 session 持久化。
- 组内"+ 新会话"默认用组内当前 session 的 cwd，对话框里可改。

### 布局

```
左栏（组 → 会话，状态点） │ 会话 Tab 条（含 cwd·分支标签），横跨右侧整个工作区
                          ├──────────────────────────┬──────┬──────────────────────────
                          │ 单个 Chat                 │ 活动栏 │ 侧边面板（上：Tab；下：终端）
```

- 会话 Tab 条横跨 Chat、活动栏和侧边面板：Tab 选中的是整个会话，下面三列都属于它。侧边面板不占顶栏，开合和拖宽都不会挤压 Tab 条。

- 活动栏图标：概览、Git、文件、任务、搜索、设置；底部终端开关。再点当前图标收起面板。
- 宽度三档：≥1280px 并排可拖宽（280–720px）；768–1280px 面板为覆盖抽屉；<768px 全屏 sheet，文件预览回退到 `ResourceModal`。

### 复用现有资源窗格，而不是另起一套 Tab 模型

`docs/resource-tabs-research.md` 已落地地址语法与 Tab 存储，第一阶段实现说明明确"停靠窗格可以后加，不改它们"。侧边面板就是那个停靠宿主：

- 地址：`shared/resource-address.ts` 的 `crw-resource://<protocol>/…`，构建器是唯一规范化生产者。
- Tab 存储：`src/resources/tab-store.ts`（`(kind, address)` 身份、重复打开即聚焦、导航参数不持久化、`revision` 单调递增）。按会话 localStorage key `crw.resource-pane.v1.<sessionId>` 不变。
- 已有内容类型：`file`、`diff`、`snapshot-diff`、`upload`、task、subagent（`src/resources/providers/`、`Resource*Body.tsx`）。
- 新增**页面类型**（按 kind 打开，不是资源）：`crw-resource://page/<kind>`，kind ∈ `overview | git | files | tasks | search | settings`，外加插件页 `crw-resource://plugin/<pluginId>.<panelId>`。页面 Tab 固定、不可关闭重复。

### 面板内弹窗 → 侧边面板页面

| 现在 | 位置 | 侧边面板 |
|---|---|---|
| `SettingsPanel`（会话设置，12 个子页） | `useAppOverlays` `'settings'` | `page/settings?tab=<SettingsTab>`；窄宽下子导航改为顶部下拉。`openSettingsTab` 的 nonce 改用 tab-store 的 `revision` |
| `TasksPanel` | `'tasks'` | `page/tasks`；行点击开已有 task / subagent 资源 Tab |
| `WorktreeChanges` | `'worktree'` | 并入 `page/git` 的"Worktree"分段 |
| `SessionSearchPanel` | `'search'` | `page/search`；结果点击滚动中间对话 |
| `TerminalOverlay` | `'terminal'` | 面板下格停靠区（不是 Tab），沿用 `keepMounted`，xterm 不重挂 |
| 插件面板（git-panel） | `PluginPanelLocation = 'chat.overlay'` | 新增位置 `'session.side'`；git-panel 改声明它。`chat.overlay` 保留兼容第三方 |
| `ResourceModal` | 门户模态 | 宽屏改由停靠宿主渲染；窄屏仍用模态 |
| `SubagentOverlay`、`SubagentTranscriptDialog` | Chat / TasksPanel 内浮层 | 已有的 subagent 资源 Tab `crw-resource://subagent/<sid>/<toolUseId>`（`ResourceSubagentBody`）；入口见下 |
| `WorkflowOverlay` | Chat 内浮层 | 已有的 task 资源 Tab `crw-resource://task/<sid>/<taskId>`（`ResourceTaskBody`） |

### 子代理在侧边面板查看

- **入口改道**：`SubagentSwarmPill` 弹出层里的每一行、transcript 里的 `SubagentCard`、任务页的子代理行、`WorkingBubble` 的钻取，全部改为 `resourcePane.open(subagentResource(sid, toolUseId))`，不再开浮层。同一子代理重复点击只聚焦已有 Tab（tab-store 的 `(kind, address)` 身份）。
- **Tab 内容**：沿用 `ResourceSubagentBody` 的两种来源——同步子代理从主会话 mirror 按 `parent_tool_use_id` 过滤（随主流式实时增长），异步子代理从磁盘 transcript 读（`ActiveSubagent.taskId`）。Tab 头显示子代理描述、状态点（运行中 / 完成 / 失败）和耗时；运行中的子代理在 Tab 条上带脉冲点。
- **与任务页联动**：任务页的"运行中"分组列出所有在飞子代理，点击即开 Tab；子代理 Tab 头有"在任务页定位"按钮，task ⇄ agent 交叉链接沿用 Phase 3 的实现。
- **不自动打开**：主会话派出子代理时不自动开 Tab，只在活动栏"任务"图标上显示计数徽标；避免多路并发时 Tab 爆炸。
- **窄屏**：<768px 时仍走 `SubagentOverlay`（与 `ResourceModal` 同一回退规则），P4 收尾时再评估是否删掉浮层。
- **删除**：宽屏不再挂载 `SubagentOverlay` / `SubagentTranscriptDialog` / `WorkflowOverlay`；P4 若窄屏也改用 sheet 承载资源 Tab，三者整体删除。

`useAppOverlays` 的五元互斥联合随之删除：互斥性由"面板只有一个活动 Tab"天然承担。仍是真正模态的保持不变：`GlobalSettingsModal`、权限 / 提问 / 计划审批对话框、确认框、`Lightbox`。`SideChatDrawer` 不在本提案范围内。

### 概览页卡片

环境（cwd、分支、ahead/behind、worktree 隔离）、上下文（`ContextBar`/`ContextComposition`）、Todo（`TodoChecklist`）、运行中（任务、Monitor、子代理）、最近一轮改动（`/turn-changes` → `turn` 资源）、引用文件（`useMentionStatValue`）。卡片是数据的第二视图，Chat 内原位置先保留。

### 服务端改造点

1. **ui-state v2**（`server/ui-state-store.ts`、`server/routes/ui-state-routes.ts`、`src/types.ts`）：加 `version: 2`、`activeGroupId`、组级 `activeSessionId`；删 `panelRatios`。`coerceUiState` 迁移旧数据：`activeSessionId = sessionIds[0]`。
2. **废弃 `maxGroupPanels`**：仍可读，不再生效；设置页移除。
3. **目录列表** `GET /sessions/:id/fs/list?path=`（新 `server/routes/workspace-fs.ts`）：`name/type/size/mtime/ignored`，单次 ≤2000 项，懒加载；cwd 取自 `sm.get`（live 或 dormant，与 `file-search` 同源）。
4. **dormant 可读** `read-file`：现在走 SDK readFile，受会话 Read 权限规则约束且只限 live。dormant 时改由主机直读，**必须套用同一套持久化 Read 规则**，否则绕过用户的拒绝规则。图片 / PDF 继续用 `encoding=base64`，不新增 raw 路由。
5. **`fs-changed` 帧**（`shared/ws-protocol.ts`、`server/session-pump.ts`、`server/git-broadcast.ts`）：触发点同 `MUTATING_TOOL_NAMES`，与 git 广播共用 repoGroup 去抖；临时流，**不进** `BROADCAST_SYSTEM_SUBTYPES`。
6. **侧栏状态**：`SessionInfo` 加 `pendingPermission`、`lastActivityAt`；未读在客户端按 `LAST_SEEN_TURN_KEY` 计算。
7. **插件位置** `'session.side'`：`shared/app-plugins/contributions.ts`、`schemas/app-plugin-v2.json`、`docs/plugin-api/`。

3、4 的路径一律 `realpath` 后 `isPathInside`（cwd / repoRoot / worktree 根），复用插件 workspace adapter 的实现。

实施中的调整（细节见实施计划的执行记录）：1 未加 `version` / `activeGroupId`（新字段可选，当前视图由 URL hash 恢复）；3 落在 `server/workspace-list.ts`，根集合只取 cwd，未返回 mtime；4 暂缓——live 读文件走 `NativeSession.readFile` 的完整 `decidePermission('Read')`（规则、hooks、模式、可能弹卡），主机侧另写一份易与之分叉，需先抽出共用判定；5 取消——`git-snapshot` 已对任何带 cwd 的 live 会话在变更后推送，Files 页订阅它刷新；6 不需要——`SessionInfo` 已有 `pendingPermissionCount`；7 未做——宿主在宽屏下直接把 git-panel 挂进 dock 的 Git 页，插件契约不变。

### 客户端改造点

- 新增 `src/app/WorkspaceLayout.tsx`、`src/app/useActiveSession.ts`、`src/side-panel/`（`SidePanel`、`ActivityRail`、`pages/*`、`TerminalDock`）、`src/components/SessionTabStrip.tsx`（与 `DesktopTitlebarTabs` 共享部件）。
- `App.tsx`：删 `openIds`、`maxOpen`、`panelRatios`、列宽拖拽、closing-ghost、多可见面板的滚动快照分支；`panel-cache.ts` 保留，cap 固定 5。
- `Chat.tsx`：移出 `SettingsPanel`、`TerminalOverlay`、`TasksPanel` 的懒挂载与插件浮层入口。
- 入口改道：`openMentionResource`、`MentionCardRow`、ToolCard 路径、`TurnChangesPanel` 文件点击 → 停靠宿主。

### 分阶段

| 阶段 | 内容 |
|---|---|
| P0 | ui-state v2 + 迁移；单会话视图；会话 Tab 条；侧栏状态点；删多列 |
| P1 | 停靠宿主 + 活动栏；概览、设置、任务、搜索页；`useAppOverlays` 退役 |
| P2 | Git 页（插件 `session.side`）+ Worktree 分段；`fs/list`、dormant 读、`fs-changed`；文件页；入口改道 |
| P3 | 终端停靠区；三档响应式；快捷键 |

### 待定

- `SettingsPanel` 的 12 个子页里哪些其实是全局项（如 appearance、diagnostics、performance），应移到 `GlobalSettingsModal` 而不是进会话面板。

## Alternatives considered

**保留多列，只加侧边面板。** 三列各带面板在 1440px 屏上每列不到 300px，面板只能做成浮层，回到现状。用户明确不保留分屏。

**保留多列作为可选"分屏"开关。** 需要同时维护多可见面板的滚动快照、列宽、closing-ghost，正是要删的复杂度。用户选择不保留；以后真要对比，可在单视图里加只读对照，不恢复列布局。

**Group 绑定项目目录。** 能让文件树 / Git 在组级共享，也能给新会话一个确定的 cwd。但用户的分组按任务而非按仓库，一个任务常跨前后端两个仓库。用户选择不绑定；面板因此按会话而非按组。

**另起一套 URI Tab 模型（`file://…`、`panel://…`）。** 本提案初稿如此。但 `crw-resource://` 语法、tab-store 和 providers 已经实现并测试，且其研究文档预留了停靠宿主；重造会出现两套身份规则。

**设置等保留为面板内弹窗，只把文件 / Git 放进侧边栏。** 两套容器并存：弹窗盖住对话，侧栏又占一列，互斥规则要横跨两者。统一进侧边面板后，`useAppOverlays` 的联合可以整个删掉。

**终端作为普通 Tab。** 终端常和文件 / diff 同时看；做成 Tab 就要二选一。opencode 用上下分割解决，这里照搬。

## Acceptance criteria

- 一个组可放任意数量 session；任何时刻中间区只渲染一个 Chat；切换会话后滚动位置、跟随状态、流式输出不丢（`streaming-render-isolation.test.tsx` 仍为 0 次重渲染）。
- 旧 `ui-state.json`（含 `panelRatios`）加载后迁移为 v2，无数据丢失。
- `useAppOverlays` 中的 `settings | tasks | worktree | search | terminal` 不再存在；对应功能都能从活动栏打开，且与对话同时可见。
- 插件 git-panel 在 `session.side` 位置渲染；`chat.overlay` 插件仍可用。
- dormant 会话能浏览文件树、预览文件；被 Read 拒绝规则覆盖的路径返回 `available:false`，有专门测试；路径穿越 / 符号链接 / Windows 盘符 / UNC 用例被拒。
- `tests/browser/preview-polish.spec.ts`、`file-reference.spec.ts`、`pdf-preview.spec.ts`、`terminal.spec.ts` 改走侧边面板后通过；三档宽度有截图。

## Risks

- **放弃同屏对比两个会话。** 这是有意的取舍。
- **组内 cwd 不同，文件树 / Git 不能跨会话共享**；切会话时面板内容整体切换。
- **`App.tsx` 改动面大**，多列相关测试会成批失效；P0 需先盘点。
- **dormant 读文件若漏套 Read 规则会泄露被拒文件**——安全回归，最高优先测试。
- **内存**：keep-alive 5 个 Chat + 每会话面板。沿用资源窗格"只有活动 Tab 订阅"的规则，后台 Tab 只存地址。
- **部分取代既有记录**：[嵌入式终端](../../implemented/feature/2026-11-21-embedded-terminal.md)的"per-panel overlay"落点、[文件引用](../../implemented/feature/2026-11-23-file-reference.md)的"点击 → ResourceModal"、[ResourceModal 高度动画](../../implemented/feature/2026-11-24-resource-modal-height-animation.md)与[上传资源预览](../../implemented/feature/2026-11-28-uploads-resource-preview.md)的宽屏宿主。落地时同步更新这些记录与 `.agents/docs/client.md`、`git.md`、`terminal.md`。
