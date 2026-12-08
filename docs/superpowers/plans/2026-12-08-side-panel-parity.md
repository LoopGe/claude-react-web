# 侧边栏补齐计划（对照 DSH / KiroCrew / opencode）

**目标：** 补齐右侧栏与三个参考项目的六处差距：切走后的页面状态、重开关掉的 Tab、`+` 菜单、按页面记宽度、终端改为单独的页、插件可加侧栏页。

**前置：** [单会话 + 侧边栏决策记录](../../../.agents/notes/implemented/architecture/2026-12-07-single-session-group-with-side-panel.md)、[上一份计划](2026-12-07-single-session-side-panel.md)。

## 差距与来源

| # | 差距 | 参考做法 |
|---|---|---|
| G1 | 设置 / 任务 / 搜索 / Git / 侧聊页切走即卸载 | DSH `keepMounted`；KiroCrew 保持挂载 |
| G2 | 关掉的 Tab 不能重开 | opencode `closed-tabs` |
| G3 | 新 Tab 只能靠竖排活动栏，占一列宽度 | KiroCrew `+` 菜单与固定视图；opencode `+` 与 New tab 页；DSH 引导页 |
| G4 | 宽度只有一个全局值 | opencode 按面板记宽度（`Panel.width`、`Layout.side.resize`） |
| G5 | 终端挤在下格，和其他页抢高度 | DSH、opencode 终端都是一个 Tab |
| G6 | 插件不能加侧栏页 | DSH Tab 类型注册；opencode `region: "side"`；KiroCrew 应用 Tab |

保留我们独有的：概览卡片页。竖排活动栏去掉（Q2）。

## 全局约束

- 直接在 `main` 上提交，每个任务一个提交；只 `git add` 本任务的文件。
- 每个任务跑相关测试（`npx vitest run <files> --maxWorkers=1 --minWorkers=1`）；阶段末跑 `npm run typecheck`、`npm run lint`、`npm run verify:agent-notes`，内存够时再跑全量。
- 不新增运行时依赖。
- 窄屏（< 768 px）行为不变，除非任务明说。
- 决策记录：同一提交里更新 `2026-12-07-single-session-group-with-side-panel.md`（或新增记录并交叉链接）。

## 阶段总览

| 阶段 | 主题 | 依赖 |
|---|---|---|
| Q1 | 页面保活（G1） | — |
| Q2 | 去掉活动栏，`+` 建页，固定 Tab，重开关掉的 Tab（G2、G3） | — |
| Q3 | 按页面记宽度（G4） | — |
| Q4 | 终端改为单独的页，删掉下格（G5） | Q1 |
| Q5 | 插件侧栏页 `session.side`（G6） | Q1、Q2 |

Q1、Q2、Q3 互不依赖。

---

## Q1 页面保活

> **执行记录（已做）：**
> - T1.1：`SidePanel` 为每个已打开的 Chat 页 Tab 渲染 `PageSlot`，非活动的 `hidden`；`.side-main` 不再随侧栏收起卸载，概览 / 文件 / 资源主体仍只在显示时挂载。关 Tab 才注销槽。
> - T1.2：`page-slots.ts` 新增 `setShownDockPage` / `useDockPageShown`。任务页隐藏时 `panelVisible=false`（停掉输出订阅与 transcript 弹层）；搜索页加 `shown`，重新显示时再聚焦输入框。带种子词的 `openSearch(query)` 递增 nonce 重挂搜索面板，否则保活的面板收不到新词。
> - 与计划的偏差：设置页不需要改（高度补间在 dock 下本来就跳过，深链靠 `tabRequest` nonce，保活下照样生效）；侧聊编辑器重新显示时不自动聚焦（只在首次挂载聚焦），先不改。没有"重新显示立即刷新"：任务列表走 WS 推送，不靠轮询。

**问题：** `SidePanel` 只为当前活动页渲染 `PageSlot`，`usePageSlot` 读到 null 后 Chat 的 portal 卸载，设置子页、任务筛选、搜索词、git-panel 内部状态都丢。

### T1.1 已打开的 Chat 页都留槽

**文件：** `src/side-panel/SidePanel.tsx`、`src/side-panel/page-slots.ts`（+ 测试）、`src/styles/side-panel.css`

- [ ] dock 为 Tab 条里每个已打开的 Chat 页渲染槽；非活动的加 `hidden`（`display:none`），活动的正常显示。
- [ ] 关掉 Tab 才注销槽，Chat 的 portal 随之卸载。
- [ ] 切换显示的会话：槽按会话的 Tab 集重建（旧会话的状态不保留，与现在一致）。
- [ ] 测试：切到概览再切回设置，子页与滚动位置不变；关掉设置 Tab 后面板卸载。

### T1.2 隐藏时不干活

**文件：** `src/components/{SettingsPanel,TasksPanel,SessionSearchPanel}.tsx`、`src/components/SideChatDrawer.tsx`

- [ ] 给 portal 进来的面板传 `active`；隐藏时停掉轮询、高度补间、自动聚焦。
- [ ] 测试：隐藏的任务页不发轮询请求；重新显示后立即刷新一次。

**验收：** 宽屏下来回切页，页面状态不丢；常驻内存只多已打开的页。

---

## Q2 去掉活动栏，改用 `+` 建页；重开关掉的 Tab

**决定：** 删掉竖排活动栏（`.side-rail`）。侧栏顶部只有一行 Tab 条：左边是固定 Tab（只显示图标），中间是普通 Tab，末尾是 `+`。所有页都从 `+` 菜单打开（参照 KiroCrew 的 `+` 菜单与固定视图）。

> **执行记录（已做）：**
> - T2.0：活动栏删除；开合按钮 `SidePanelToggle` 按用户要求放在**会话头部**（`chat-panel-header-row1`）最右端，不在顶栏——经 `SidePanelToggleContext`（App 提供，窄屏为 null 不渲染）。在飞计数在开合按钮角上和任务 Tab 上。768–1280 px 抽屉改为贴右边（原先让出活动栏的 44 px）。
> - T2.1：`ResourceTab.pinned`（持久化，读入时固定的排最前）；`setPinned`；`ensureLeading` 改为插入固定 Tab，已有未固定的就地固定（旧数据迁移）。与计划的偏差：概览**始终固定、不能取消**（右键不给"取消固定"），因为侧栏总要保留它；其他页和资源 Tab 都能固定。
> - T2.2：`closed`（最多 10 条，**只存地址**——params 本来就不持久化）；`reopenClosed(sessionId, index)`；`close(…, { remember: false })` 供 Q5 插件卸载用；再次 `open()` 同地址会移出记录。没有批量关闭 API，所以没有"批量入栈"。
> - T2.3：`+` 菜单用现有 `ContextMenu`（键盘、Esc、视口避让都已有），没有新建 `AddTabMenu.tsx`；分组表在 `src/side-panel/pages.tsx`。终端暂时是"开关下格"这一项，Q4 后改为终端页。`Mod+Alt+T` 重开（App 快捷键表，命令面板可见）。没做"空侧栏页"：概览始终存在，侧栏不会没有 Tab。E2E 只用到 `Hide side panel` 按钮（名字不变），不需要改。

### T2.0 删掉活动栏，开合按钮搬家

**文件：** `src/side-panel/SidePanel.tsx`（+ 测试）、`src/styles/side-panel.css`、会话 Tab 条组件（顶栏）、i18n

- [ ] 删 `RAIL`、`onRail`、`.side-rail` 及其样式与动效；`.main-workspace` 变为 对话 │ 侧栏 两列。
- [ ] 开合按钮移到会话 Tab 条最右端（顶栏横跨工作区，按钮位置不随侧栏开合移动）；`Mod+Alt+B` 不变。
- [ ] 任务在飞计数：从活动栏图标移到开合按钮（侧栏收起时也看得到）和任务 Tab 上。
- [ ] 侧栏收起时，任何打开请求（文件引用、子代理卡片、`openSettingsTab` 等）照旧自动展开侧栏。
- [ ] 测试：没有 `.side-rail`；开合按钮开 / 关；收起时计数仍显示。

### T2.1 固定 Tab

**文件：** `src/resources/tab-store.ts`（+ 测试）、`src/side-panel/SidePanel.tsx`

- [ ] Tab 加 `pinned` 标记：固定 Tab 排在最左，只显示图标（悬停显示名字），没有 ×。
- [ ] 默认固定：概览。右键菜单"固定 / 取消固定"，任何页都能固定；固定状态随会话的 Tab 状态存。
- [ ] 取代现有 `ensureLeading`：概览不再特判，只是默认固定的一页。
- [ ] 测试：固定后移到最左、无 ×；取消固定回到普通区；旧数据（无 `pinned`）概览自动固定。

### T2.2 关闭记录

**文件：** `src/resources/tab-store.ts`（+ 测试）

- [ ] 每会话一个 `closed` 栈（最多 10 条，存地址与 `params`），随状态写入现有 localStorage key；旧数据无此字段视为空。
- [ ] `reopenLast(sessionId)`：弹出栈顶并 `open()`；地址已打开则只聚焦。
- [ ] 固定 Tab（概览）不入栈；批量关闭按顺序入栈。
- [ ] 测试：关 3 个再重开 3 次顺序正确；超过 10 条丢最旧；坏数据被忽略。

### T2.3 `+` 菜单

**文件：** 新增 `src/side-panel/AddTabMenu.tsx`（+ 测试）；改 `src/side-panel/SidePanel.tsx`、i18n 字典

- [ ] Tab 条末尾的 `+`，菜单分组（分隔线隔开）：
  - 会话：概览、Git、文件、任务（带在飞计数）
  - 工具：搜索、侧聊、终端（Q4）
  - 设置：设置
  - 插件页（Q5 后）
  - 最近关闭（取 `closed` 栈，最多 5 条）
- [ ] 每项：图标 + 名字；点击打开该页，已打开则聚焦（菜单仍列出，同 opencode `+` 菜单）。
- [ ] 键盘：方向键移动、Enter 打开、Esc 关菜单；菜单宽度不超出侧栏。
- [ ] 侧栏里没有任何 Tab 时（只剩固定 Tab 也算有），显示和 `+` 菜单同内容的空页。
- [ ] Tab 右键菜单加"重新打开关掉的 Tab"。
- [ ] 快捷键：`Mod+Alt+T` 重开（浏览器占用 `Ctrl+Shift+T`）；写进帮助页并查冲突。
- [ ] 测试：菜单分组与顺序；已打开项点击只聚焦；点"最近关闭"恢复原 `params`；键盘操作。
- [ ] E2E：`file-reference` / `pdf-preview` / `preview-polish` 里依赖活动栏的步骤改走 `+` 菜单。

**验收：** 侧栏没有竖排图标栏；所有页都能从 `+` 打开；误关的 Tab 一步找回。

---

## Q3 按页面记宽度

> **已撤回（2026-12-08）：** 用户试用后要求所有页面共用一个宽度（切 Tab 宽度会跳）。现在只有一个 `crw.side-panel.width`；保留了"并排时给对话留 400 px"和"拖动从绘制宽度起算"。下面是撤回前的记录。
>
> **执行记录（已做，后撤回）：** 宽度组 `preview` / `git` / `files` / `settings` / `default`（`terminal` 组已预留给 Q4）。与计划的偏差：`default` 组不迁移，直接沿用旧的 `crw.side-panel.width`，其余组存 `crw.side-panel.widths`；`default` 默认仍是 400（不是 360），`files` 360、`settings` 400。对话保底 400 px 只在并排（> 1280 px）时生效，抽屉模式不缩。拖动起点用"绘制宽度"，避免被保底缩过的面板一拖就跳回存储值。

**文件：** `src/side-panel/useSidePanelLayout.ts`（+ 测试）、`src/side-panel/SidePanel.tsx`

- [ ] 宽度按"宽度组"存：`preview`（file / diff / upload / pdf）、`git`、`files`、`settings`、`terminal`（Q4）、其余用默认组。存一个 localStorage 对象，全局生效（同 opencode 按面板、全应用）。
- [ ] 拖动只改当前活动 Tab 所属组；双击复位只复位该组。
- [ ] 默认值：`preview` 560、`git` 480、其余 360；都夹在 280–720，且对话保底 400 px（同 opencode `SESSION_PANEL_WIDTH_MIN`）。
- [ ] 旧的单一宽度迁移为默认组的值。
- [ ] 测试：切 Tab 宽度跟随；旧 key 迁移；窄窗口下夹到对话保底。

**验收：** 预览能宽、设置能窄，各记各的。

---

## Q4 终端改为单独的页，删掉下格

> **执行记录（已做）：** `SIDE_PANEL_PAGES` / `CHAT_OWNED_PAGES` 加 `terminal`，`+` 菜单工具组里是"终端"页；下格、拖高条、`useSidePanelLayout` 的终端开合与高度及其 CSS 全部删除。App 从显示中会话的 pane 状态推导"终端已打开"（终端页是活动 Tab 且侧栏在显示），`routeToDock` 把终端开启请求改成 `open(page/terminal)`。`` Ctrl+` `` 在终端页上时调用新加的 `ResourcePaneStore.focusPrevious` 回到上一个页（没有上一个页就收起侧栏）。Chat 给 docked 终端传 `open = useDockPageShown('terminal')`，× 关掉终端 Tab。宽度组 `terminal` 默认 520。E2E `terminal.spec.ts` 未改未跑（内存不足）。

**决定：** 终端只作为侧栏的一个页（`crw-resource://page/terminal`），不再有下格，也没有"放下格"的选项。

**文件：** `shared/resource-address.ts`（`SIDE_PANEL_PAGES` 加 `terminal`）、`src/side-panel/{SidePanel,useSidePanelLayout,page-slots}.ts(x)`（+ 测试）、`src/components/Chat.tsx`、`src/components/terminal/TerminalOverlay.tsx`、`src/styles/side-panel.css`、`src/app/terminal-shortcut.ts`、i18n

- [ ] 终端页是 Chat 拥有的页：`CHAT_OWNED_PAGES` 加 `terminal`，`DockSlotKey` 不再单列 `'terminal'`。
- [ ] 用 Q1 的保活槽：切到别的页时终端槽隐藏，xterm 和 PTY 不卸载；关掉终端 Tab 才卸载。
- [ ] 删掉下格：`TerminalSlot`、下格分隔条与拖高、`useSidePanelLayout` 里的终端开合与高度（`clampTerminalHeight` 及其 localStorage key，旧 key 只留给"重置配置"清理）、对应 CSS。
- [ ] `Ctrl+\``、`+` 菜单、命令面板、composer 按钮都改为打开 / 聚焦终端页；在终端页上再按一次 `Ctrl+\`` 回到上一个页。
- [ ] Esc 仍留给 PTY，不触发应用级中断。
- [ ] 窄屏不变：仍是浮层。
- [ ] 测试：开终端页、切走再切回输出还在；关 Tab 后 PTY 释放；快捷键在两种状态下都对。
- [ ] E2E：`tests/browser/terminal.spec.ts` 改为断言终端页（内存允许时跑）。
- [ ] 文档：`.agents/docs/terminal.md`、`.agents/docs/client.md`、决策记录里"终端是下格"的说法改掉。

**验收：** 侧栏只有一层 Tab，终端是其中一页；切页不丢终端内容。

---

## Q5 插件侧栏页 `session.side`

> **执行记录（已做）：**
> - T5.1：契约、校验（最初带 `width` 字段，随 Q3 撤回一起删掉）、`schemas/app-plugin-v2.json`、SDK 类型、`PLUGIN_API_VERSION` / `HOST_PLUGIN_API_VERSION` 与 `packages/plugin-api` 版本都到 2.2.0；文档 `docs/plugin-api/{manifest,client-ui,README}.md`。
> - T5.2：`pluginPageResource` / `parsePluginPageResource`；`ResourcePaneProvider` 接受 `plugin` 类；`ResourceModal` 不显示插件页；`page-slots` 的槽键加 `plugin:<id>/<panel>`；`src/side-panel/plugin-pages.tsx`（列出 `session.side` 面板）、`PluginSidePages.tsx`（Chat 侧 portal）；`+` 菜单插件组；插件页与其他页共用侧栏宽度；header chip 在宽屏打开插件页。
> - T5.3：git-panel 声明 `session.side`（`pluginApi: ^2.2.0`）。与计划的偏差：**仍由宿主 Git 页承载**（Worktree 分段是宿主功能），插件组跳过它；**窄屏 Git 入口没做**（git-panel 的 header chip 已被另一个改动删除，要不要加回需另定）。插件禁用后**不自动关 Tab**，页内显示"Not available"（注册表没有"已加载"信号，自动关会误伤）。插件页 `when` 未过滤。

### T5.1 契约

**文件：** `shared/app-plugins/contributions.ts`、`shared/app-plugins/manifest-validator.ts`（+ 测试）、`schemas/app-plugin-v2.json`、`packages/plugin-api/src/types.ts`、`docs/plugin-api/`

- [ ] `PluginPanelLocation = 'chat.overlay' | 'session.side'`；`session.side` 可选 `width`（数字或 `narrow`，同 opencode `Panel.width`）。
- [ ] `PLUGIN_API_VERSION` 升到 `2.2.0`；宿主与 SDK 版本一致的测试跟着改。
- [ ] 旧插件不写 `location` 仍是 `chat.overlay`。

### T5.2 宿主

**文件：** `shared/resource-address.ts`（`pluginPageResource` / `parsePluginPageResource`）、`src/side-panel/SidePanel.tsx`、`src/side-panel/AddTabMenu.tsx`、`src/app-plugins/` 面板宿主

- [ ] 地址 `crw-resource://plugin/<qualifiedId>`；按地址去重、可关、进 `closed` 栈。
- [ ] 插件页出现在 `+` 菜单的插件组（用 manifest 的 `icon`，没有就用默认图标）；可被固定。
- [ ] 渲染走现有 `PluginPanelHost` + host services，用 Q1 保活槽；`width` 接入 Q3 的宽度组。
- [ ] 插件禁用 / 卸载：关掉对应 Tab，不入 `closed` 栈。
- [ ] 窄屏：`session.side` 面板退回 `chat.overlay` 浮层。

### T5.3 git-panel 改用新位置

**文件：** `plugins/git-panel/crw-plugin.json`、`plugins/git-panel/src/client.ts`、`src/side-panel/GitPage.tsx`、`src/components/Chat.tsx`

- [ ] git-panel 声明 `session.side`；删掉 Chat 里写死的 Git 页 portal，Worktree 分段改为 GitPage 外壳 + 插件页。
- [ ] 窄屏恢复 Git 入口（浮层），补上 `ceb65617` 之后窄屏没有 Git UI 的缺口。
- [ ] 测试：manifest 校验、地址往返、插件页打开 / 去重 / 禁用后关闭、git-panel 两种宽度都可用。

**验收：** 第三方插件能往侧栏加页；git-panel 不再靠宿主特判。

---

## 风险与对策

| 风险 | 对策 |
|---|---|
| Q1 保活让内存涨 | 只保已打开的页；隐藏页停轮询；Q1 末测一次常驻内存 |
| Q4 切页时 xterm 被卸载 | 终端页用 Q1 保活槽，隐藏不卸载；测试钉住切走再切回输出还在 |
| Q4 删下格后旧 localStorage 残留 | 旧 key 只交给"重置配置"清理，读取时忽略 |
| Q5 改插件契约影响第三方 | 只加不改：`chat.overlay` 默认不变；SDK minor 升级 |
| Q2 去掉活动栏后找不到入口 | 开合按钮固定在顶栏右端；空侧栏显示 `+` 菜单同内容的页；命令面板与快捷键照旧 |
| 快捷键冲突 | Q2 定 `Mod+Alt+T` 前先查 `useKeyboardShortcuts` 与浏览器占用 |

## 不做

- DSH 的分格 / 浮动面板（dockkit）：单会话视图下收益小，代价是整套布局引擎。
- KiroCrew 的"整个侧栏移到底部"、opencode 的"Tab 移到底部"：终端改为普通页后，侧栏只留一层 Tab，不再有上下分格。
- 跨设备同步布局：三家都没做。
