# Plugin Center UI 重构计划

> **状态：已实现（2026-12-07）。** 全页 `PluginCenterPage`（Installed / Discover /
> Tool servers 三 pane、插件详情页、分区保存）已落地；本文的“结论与现状”
> 记录的是动工前的旧弹窗形态，保留作背景。Phase H 收口时又在 Tool servers
> 面板/详情里加了工具服务器的全局默认开关。
>
> 2026-12-03。目标：把插件入口从 Settings 中彻底移出，把现有“弹窗 + 内嵌
> Settings 列表”改成 **DSH 语义的全页插件管理界面**；视觉与交互参考 DSH，
> 但开关、标签、分组、按钮全部复用 CRW 现有组件，不自创控件。
>
> 配套调研：`docs/research/2026-12-03-dsh-plugin-manager-grouping.md`。
> 架构基础：`docs/superpowers/specs/2026-12-01-plugin-center-design.md`。

## 1. 结论与现状

当前已经有两套入口：

- 标题栏右侧的 `Plugin Center` 图标按钮（`src/App.tsx`）；
- Settings 中的 `App Plugins` tab（`GlobalSettingsModal.tsx`），实际只是一个
  “Open Plugin Center”按钮。

当前 `PluginCenterModal` 是一个 `Overlay variant="globalSettings"` 的窄弹窗：
Installed / Discover / Tool servers 三个 tab，Installed 内复用
`AppPluginsTab` 的 settings-group 列表，插件配置在行内展开，底部还有一个
全局 “Save changes”。

问题：

1. 入口重复，且 Settings 中仍保留一个没有实质内容的 tab；
2. 弹窗形态与 DSH 的“页面 + 卡片 + 详情页”层级不一致；
3. `AppPluginsTab` 自绘了 `app-plugins-switch` 和 `app-plugins-badge`，
   与现有 `Switch` / `StatusBadge` 组件库重复；
4. 列表行内展开权限、配置、贡献，信息密度过高，也没有详情页的“返回”层级；
5. 全局 Save 与各分区的 Save settings / Save permissions 叠在一起，语义混乱；
6. Tool servers 目前是独立 tab，但插件详情里没有把它作为“组件”呈现。

## 2. 目标与非目标

**目标**

- Settings 中不再出现任何插件入口；标题栏只保留一个 `Plugins` 入口。
- 插件中心变成全页表面（不是窄弹窗），有 DSH 式的页头、tab、分组卡片、
  详情页与返回路径。
- 分组只按 ownership：`Bundled` / `Installed`；不新增业务域分组。
- 所有开关用 `Switch`，所有状态标签用 `StatusBadge`；分组、按钮、tab 复用
  现有 `settings-*` / `btn` / `global-settings-tab` 样式。
- 配置、权限、贡献、tool servers 收进插件详情页，分区保存，不再有全局
  Save changes。
- 保留 Discover 与 Add plugin 的现有能力；Tool servers 既可在详情页查看，
  也可保留一个全局诊断视图。

**非目标**

- 不引入 manifest `category` / 业务域字段。
- 不实现 DSH 的 pnpm 安装、构建脚本审批、bundle 多层组合。
- 不重做插件运行时、REST API 或 registry 数据模型（除必要的展示字段）。
- 不复制 DSH 的 CSS/token；只复制信息架构与交互语义。
- 不在本轮实现插件更新/回滚的完整版本 UI（已有能力保持现状）。

## 3. 入口决策

**保留标题栏入口，删除 Settings 入口。**

理由：

- CRW 的左侧栏是 session 列表，不是 DSH 的全局导航 sidebar；为了模仿 DSH
  硬加一个“Plugins”sidebar 项会和 session 列表、分组、拖拽排序冲突。
- 标题栏入口已经是应用级入口，符合“从 Settings 中拿走”的要求，改动最小。
- 以后若引入真正的全局导航栏，再把该入口迁移过去即可；本轮不预造导航壳。

具体改动：

- `src/App.tsx`：保留 `setPluginCenterOpen(true)` 的图标按钮，文案从
  `Plugin Center` 改为 `Plugins`；仍用 `IconLayers`。
- `src/components/GlobalSettingsModal.tsx`：
  - 从 `Tab` 联合类型中删除 `'app-plugins'`；
  - 从 tab 列表删除 `{ key: 'app-plugins', label: 'App Plugins' }`；
  - 删除 `tab === 'app-plugins'` 的整段内容；
  - 删除 `onOpenPluginCenter` prop 及 `App.tsx` 的传参；
  - 清理相关测试断言。
- `PluginCenterModal` 不再从 Settings 打开；Settings 只保留自己的设置项。

验收：Settings 的 tab 列表和 DOM 中都不存在 App Plugins / Plugin Center；
全应用只有标题栏一个插件入口。

## 4. 信息架构

### 4.1 页面骨架

用现有 `Overlay variant="settings" renderCard={false}`，子元素为
`<section className="settings-panel plugin-center-page">`。这样复用现有
overlay 的 Escape、焦点陷阱、进出场动画和 `settings-panel` 外框，不新增
overlay variant。

```text
Plugins                                      [Refresh] [Add plugin] [×]
Install, enable and configure plugins

[ Installed ] [ Discover ] [ Tool servers ]

Installed
  Bundled
    [card] [card]
  Installed
    [card] [card]
```

- 页头：标题 `Plugins`，一句 intro，右侧 Refresh、Add plugin、关闭。
- tab 用现有 `global-settings-tabs` / `global-settings-tab`；不再新造
  segmented control。
- 页面主体是单一滚动容器；页头不随卡片滚走（sticky 或固定页头均可，
  首版用固定页头，避免 DSH 的滚动收缩复杂度）。
- 最大内容宽度 960px；两侧留白用现有 `--space-*` token。

### 4.2 Installed 分组

只保留两组，顺序固定：

| 分组 | 条件 | 卡片动作 |
| --- | --- | --- |
| `Bundled` | `plugin.bundled === true` | 开关；不可移除；说明“随应用提供，升级时替换” |
| `Installed` | `plugin.bundled !== true` | 开关；Configure；Remove |

不增加 `Experimental`、`More`、`Business domain` 分组。某个插件异常时仍留在
原分组，用 `StatusBadge` 标 `Problem` / `Not running`，不单独搬到“异常”组。

空态：
- Bundled 为空：不渲染该分组；
- Installed 为空：显示一行 `No third-party plugins installed.`，并保留
  Add plugin 入口。

### 4.3 插件卡片

卡片是列表的唯一视觉单元：

```text
[icon]  Plugin name   [Bundled] [Problem] [Update]        [Switch]
        One-line description
        id · v1.2.3 · Store copy
```

- 图标：`IconLayers` 占位；有 manifest 图标时再用图片。
- 标题是按钮，点击进入详情页；整卡也可点击，但开关和 Remove 必须
  `stopPropagation`。
- 标签顺序：`Bundled`（muted）→ `Experimental` 如有（warn）→
  `Problem` / `Not running`（danger/warn）→ `Update`（accent）。
- 开关：`<Switch checked={p.enabled} label={...} onChange={...} />`。
  忙碌时 `disabled`，旁边用 `StatusBadge` 或 `role="status"` 显示
  “Applying…”。
- 卡片底部 meta：`id`、`v{version}`、`sourceLabel(sourceMode)`、
  `publisher`、文件状态。文件状态不再用自绘 `app-plugins-err`，统一用
  `StatusBadge` 或 `HoverHint` 包裹的文本。

### 4.4 插件详情页

点击卡片进入详情页，保留返回路径：

```text
‹ Plugins / plugin-name
[icon] Plugin name  [tags]                     [Switch] [Remove]

Description

Components
  command: ...
  panel: ...
  tool server: ... (requires cwd)
Permissions
  [x] sessions.read ...
Settings
  form fields...
Source
  id / version / source mode / publisher / license
```

- 顶部返回按钮使用现有 `btn btn-icon` + `IconChevronLeft`（若没有该图标，
  用现有 `IconX` 之外的已有箭头图标；不新增 icon）。
- “Components”复用 `ContributionsSection` 的数据，但改成
  `settings-group` + `settings-group-body` + `<ul>`。
- “Tool servers”：在该插件的详情页列出 `pluginId` 对应的 server；
  每行显示 title、active/inactive、source、`requiresCwd`、
  `mcp__{server}__{tool}` FQN、read-only/destructive 标签。数据来自
  `/tool-servers`，按 `pluginId` 过滤。
- “Permissions”：保留现有权限勾选与保存逻辑，但保存按钮改为分区按钮；
  不再由父级统一保存。
- “Settings”：保留 `ConfigurationEditor` 的字段类型，但去掉全局 Save；
  每个分区自己的 Save 按钮就是唯一写入口。
- “Source”：显示 id、version、sourceMode、publisher、license；文件不可用
  时显示 `StatusBadge`。

### 4.5 Tool servers 全局 tab

保留第三个 tab，作为跨插件诊断视图：

- 按 `pluginId` 分组，每组一个 `settings-group`；
- 组头显示 `pluginId` + “N servers · M active”；
- server 行显示 title、Bundled/Installed、Active/Inactive、requiresCwd、
  工具 FQN 列表；
- 空态与错误态沿用现有 `app-plugins-empty` / `modal-error`。

它与详情页共用 `ToolServerDiagnostic` 类型和同一套 `StatusBadge` 语义；
不要为两处各写一套 badge。

## 5. 组件复用矩阵

| 需求 | 复用 | 禁止 |
| --- | --- | --- |
| 开关 | `src/components/Switch.tsx`（`settings-switch`） | `app-plugins-switch` 新开关 |
| 状态/标签 | `src/components/StatusBadge.tsx`（`muted/warn/danger/accent`） | 新 badge / 彩色 pill |
| 分组 | `settings-group` / `settings-group-head` / `settings-group-desc` / `settings-group-body` | 新 card group |
| 列表堆叠 | `settings-stack` | 新 flex 容器语义 |
| tab | `global-settings-tabs` / `global-settings-tab` | 新 segmented tabs |
| 按钮 | `btn` / `btn-primary` / `btn-icon` | 自绘按钮 |
| 浮层 | `Overlay variant="settings"` + `settings-panel` | 新 overlay variant |
| 提示 | `HoverHint` | 新 tooltip |
| 确认 | `ConfirmDialog` | 新确认弹窗 |

需要删除/退役的自绘样式：

- `app-plugins-switch`、`app-plugins-switch-knob`、`app-plugins-switch-on`；
- `app-plugins-badge`（全部替换为 `StatusBadge`）；
- `app-plugins-err` 作为独立错误色（保留为文本修饰可以，但状态必须由
  `StatusBadge` 表达）。

`app-plugins-row` / `app-plugins-card` / `app-plugins-name` /
`app-plugins-meta` / `app-plugins-desc` 可以保留为布局类，但内部控件必须换成
共享组件。

## 6. 视觉与交互规格

参考 DSH 的语义，不照抄数值：

- 页头标题 20px / 500；intro 13px / secondary。
- 分组之间 24–32px；组头与卡片 8–12px。
- 卡片内边距 12–16px；图标 40–48px 框架；标题与标签同一行，标签可换行。
- 卡片 hover 只改变背景/边框，不位移；触摸设备不保留 hover。
- 开关放在卡片右侧，垂直居中；忙碌时保留占位，避免布局跳动。
- 详情页顶部有返回；返回后保留列表滚动位置（用 ref 记录 scrollTop）。
- tab 支持键盘左右切换；`role="tablist"` / `role="tab"` /
  `aria-selected` 保持现有 Settings 的实现方式。
- 所有图标按钮有 `aria-label`；开关 label 是 “Enable/Disable {name}”。
- 错误文本用 `role="status"` 或 `role="alert"`，不要只靠颜色。
- 空态、加载态、失败态都要有；加载态可用 3–4 个 skeleton 卡片，但首版
  允许先用一行文本，避免新增动画依赖。

## 7. 数据与状态

- 列表数据继续来自 `usePluginRegistry()` 的 WS snapshot；不新增轮询。
- `enabled` / `busy` / `error` 继续走现有 enable/disable REST，成功后
  `refresh()`。
- 详情页的配置与权限继续走 `/app-plugins/:id/configuration` 与
  `/app-plugins/:id/permissions`；保存后局部更新，不要求整页刷新。
- `/tool-servers` 数据在打开 Tool servers tab 或详情页时读取；可缓存在
  `PluginCenterPage` 层，避免每个详情页重复请求。
- 删除全局 `saveAllRef` / `Save changes`：
  - `AppPluginsTab` 的 `saveAllRef` prop 退役；
  - 各分区保存自己的 dirty 状态；
  - 关闭页面时若有 dirty 分区，弹 `ConfirmDialog` 提示“未保存的更改将丢失”
    （可选，首版可只做分区保存 + 无全局保存）。
- `expanded` 行内状态退役，改由 `selectedPluginId` + 详情页承载。

## 8. 文件改动地图

新增/重命名：

- `src/components/PluginCenter/PluginCenterPage.tsx` — 页面壳、页头、tab、
  分组、详情切换；由 `PluginCenterModal` 重命名/演进。
- `src/components/PluginCenter/PluginCard.tsx` — 卡片。
- `src/components/PluginCenter/PluginDetail.tsx` — 详情页。
- `src/components/PluginCenter/PluginComponentsSection.tsx` — 贡献列表。
- `src/components/PluginCenter/ToolServersSection.tsx` — 单插件 tool server
  区块（复用 `ToolServersPane` 的行渲染，或抽出共享 `ToolServerRow`）。
- `src/components/PluginCenter/ToolServersPane.tsx` — 保留为全局 tab。
- `src/styles/app-plugins.css` — 追加 `.plugin-center-page` 页面布局、
  `.plugin-card`、`.plugin-detail`；删除自绘开关/badge 规则。

修改：

- `src/App.tsx` — lazy import 改为 `PluginCenterPage`；入口文案 `Plugins`。
- `src/components/GlobalSettingsModal.tsx` — 删除 `app-plugins` tab 与
  `onOpenPluginCenter`。
- `src/components/AppPluginsTab.tsx` — 拆分为列表/详情子组件后退役，或只保留
  纯数据 hooks；不再作为 Settings tab 渲染。
- `src/components/AppPluginsTab.status.test.tsx` — 跟随新组件迁移。
- `src/components/PluginCenter/PluginCenterModal.test.tsx` — 改为页面测试。
- `src/components/GlobalSettingsModal.test.tsx` — 删除入口断言。
- `src/components/Switch.tsx` / `StatusBadge.tsx` — 不改；只消费。

## 9. 分阶段实施

### P0 — 入口清理（小、可独立提交）

- 删除 Settings 的 `app-plugins` tab、内容、`onOpenPluginCenter` prop 和
  `App.tsx` 传参。
- 标题栏入口文案改 `Plugins`。
- 更新 Settings 测试，确保 tab 不存在。

验收：Settings 里没有任何插件入口；标题栏入口仍可打开现有 Plugin Center。

### P1 — 页面壳与分组列表

- `PluginCenterModal` 改为 `PluginCenterPage`，使用全页 `settings-panel`。
- 页头 + Installed / Discover / Tool servers tab。
- Installed 拆成 Bundled / Installed 两组，卡片化。
- 卡片使用 `Switch` + `StatusBadge`；删除自绘开关/badge。
- 保留行内 “Configure” 到详情页的过渡：首版可先让卡片打开详情页，详情页
  暂复用现有 `PluginDetails`。

验收：列表可用、开关可用、分组正确、无自绘控件。

### P2 — 详情页

- 新增 `PluginDetail`，承载 Components / Permissions / Settings / Source。
- 删除行内展开和全局 Save changes；各分区保存。
- 返回保留滚动位置。
- 退役 `AppPluginsTab` 的行内展开逻辑。

验收：每个插件都能从卡片进入详情并完成配置/权限保存；返回路径正常。

### P3 — Tool servers 整合

- 详情页增加 Tool servers 区块，按插件过滤。
- 全局 tab 改为同一套行组件。
- 空态/错误态统一。

验收：一个 tool provider 插件能在详情页看到自己的 server 和工具 FQN；
全局诊断页仍可用。

### P4 — Discover / Add / 打磨

- Discover 卡片与详情复用同一卡片语言。
- Add plugin 对话框保持 inspect-first；安装成功后回到列表并高亮新卡片。
- 键盘、焦点、窄屏、空态、加载态；必要时补 browser 测试。

## 10. 测试与验收

自动化：

- `GlobalSettingsModal.test.tsx`：不存在 `App Plugins` tab；
  `onOpenPluginCenter` 不再被调用。
- `PluginCenterPage.test.tsx`：
  - 默认 Installed；
  - 切 Discover / Tool servers；
  - Bundled 与 Installed 分组；
  - 卡片点击进入详情，返回；
  - `Switch` 调用 enable/disable，忙碌时 disabled；
  - Bundled 不显示 Remove，Installed 显示 Remove 并弹确认。
- `PluginDetail.test.tsx`：
  - 分区渲染；
  - 权限保存调用正确 endpoint；
  - 配置保存调用正确 endpoint；
  - 未保存状态不触发全局保存。
- `ToolServersPane.test.tsx`：`{ servers }` 响应、空态、错误态、按 pluginId
  分组、FQN 渲染。
- `AppPluginsTab.status.test.tsx` 迁移为卡片/详情断言，或删除旧文件并新增
  等价覆盖。

命令：

```bash
npx tsc -p tsconfig.json --noEmit
npx vitest run src/components/GlobalSettingsModal.test.tsx \
  src/components/PluginCenter \
  src/components/AppPluginsTab.status.test.tsx
```

手工验收：

1. Settings 打开后没有任何插件 tab；
2. 标题栏 Plugins 打开全页，页头/tab/列表不横向溢出；
3. 关闭再打开，列表滚动位置与选中 tab 合理恢复；
4. Bundled 只能停用，Installed 可移除；
5. 插件异常时留在原分组并有 `StatusBadge`；
6. 详情页配置/权限保存后刷新列表状态正确；
7. Tool servers 详情与全局 tab 数据一致。

## 11. 风险与待定

- **页面 vs 弹窗**：本计划选择全页 `settings-panel`。如果产品希望保留轻量
  弹窗，可把同一套卡片/详情塞回 `globalSettings` 变体，但会失去 DSH 的页面
  感；默认按全页实施。
- **标题栏入口是否足够**：如果后续增加全局导航栏，应把入口迁到导航栏；
  本轮不新增 sidebar，避免与 session 列表冲突。
- **插件详情页的“组件开关”**：当前 manifest 没有单贡献启停，详情页只展示
  组件，不提供行级开关；不要为了像 DSH 而造一个无效开关。
- **配置/权限的未保存提示**：首版可以只保留分区保存；若用户测试反馈容易
  丢改动，再加关闭确认。
- **i18n**：现有插件中心文案是硬编码英文；若并行 i18n 线落地，新增文案
  应走同一套 copy 机制，不在组件里散落字符串。

## 12. 实施记录（2026-12-03）

- P0：Settings 入口、`onOpenPluginCenter` 与标题栏文案已清理，提交 `c15e2f7e`。
- P1：`PluginCenterModal` → `PluginCenterPage`；实际采用 960px 的
  `globalSettings` 固定遮罩承载页面壳，保留 Escape、焦点与退出动画，未使用
  480px 的 `settings-panel`。已提交 `b3695c57`。
- P2：列表拆为 `PluginCenterInstalledPane` / `PluginCard` / `PluginDetail`；
  行内展开、`AppPluginsTab` 与全局保存退役；详情页分区保存权限/设置，返回
  恢复列表滚动位置。
- 2026-12-03 follow-up：按产品要求把入口从标题栏移到会话侧栏 `+ 新建`
  下方；`SessionList` 新增 `onOpenPluginCenter`，标题栏 Plugins 按钮删除。
  该决定覆盖 §11 “不新增 sidebar”的早期判断。
- 测试落点：详情进入/返回、滚动恢复、配置/权限保存、详情移除并入
  `PluginCenterPage.test.tsx`；原 `AppPluginsTab.status.test.tsx` 迁移为
  `PluginCenterPage.status.test.tsx`。未单建 `PluginDetail.test.tsx`，避免
  重复挂载整套 registry/API mock。
- P3：`/tool-servers` 改为页面级缓存（`useToolServerDiagnostics`），详情页
  新增 `ToolServersSection` 按 `pluginId` 过滤并展示 FQN，全局 Tool servers
  tab 复用 `ToolServerRow` / `ToolServerList`；loading/error/empty 文案共用。
  刷新、启停、卸载与安装成功后都会静默重载 tool servers；详情 Components
  中删除与 live registry 重复的静态声明列表。
- P3 验证：`ToolServersPane` / `ToolServersSection` / `PluginCenterPage` /
  `PluginCenterPage.status` 共 28 tests 通过；`tsc`、P3 ESLint 与
  `build:client` 通过。i18n baseline 的 P3 条目已随并行 i18n 提交进入 HEAD；
  另用独立提交吸收已提交的 `CommandPalette.tsx` 漂移（11 → 17），否则全局
  `verify:i18n-copy` 仍会红。
- P4：Discover 的 catalog 插件项改为与详情/Installed 相同的卡片语言
  （图标、名称、版本、Installed/Update available、描述、目录元信息）；插件
  列表的 loading/empty 与 install 失败都在当前展开行内反馈。
- P4：Add plugin 安装成功后直接关闭对话框、回到 Installed，按新插件 id
  高亮并在 2.8s 内把焦点落到其标题按钮；不再要求用户二次点 Done。
- P4：tabs 改为 roving tabindex，支持左右/上下方向键与 Home/End；页面内容
  统一包在 `role="tabpanel"`，Add 按钮补 `aria-haspopup/expanded`。
- P4：窄屏安装表单换行占满、页面设 `min-height: min(640px, 88vh)` 避免空
  tab 面板塌缩；高亮动画遵守 `prefers-reduced-motion`。
- P4 验证：Discover、Install dialog、PluginCenterPage 及 P3 tool-server 共
  6 个文件 56 tests 通过；`tsc`、P4 ESLint、`build:client` 与
  `verify:i18n-copy` 通过；1200px 与 600px 浏览器实测 Discover/空 tab 布局。
- 后续：P4 已收口，插件中心 UI 重构主线完成；只保留按需的浏览器回归与
  后续真实安装路径验收。
- P5：Installed 合并为单一分组，`Bundled` 不再是视觉分类；`bundled` 仅保留
  “不可移除”的功能判断，`PluginCard` / `PluginDetail` 的 ownership badge、
  说明与旧分组标题全部删除。
- P5：`PluginCard` 改为图标 / 内容 / 操作三列，开关与 Remove 收进右侧独立
  操作列并垂直居中；`.app-plugins-list` 与 marketplace catalog 改为
  `repeat(auto-fill, minmax(min(100%, 360px), 1fr))` 自适应多列。marketplace
  外层行新增 `app-plugins-mp-list` 保持全宽纵向布局，避免把行本身变成网格。
- P5：高度变化复用项目统一 `useAutoHeightTransition`（`src/hooks/useAutoHeightTransition.ts`），
  在 tab 切换、打开详情、返回列表、详情内卸载前 `captureHeight()`；key 为
  `pane|selectedPluginId|plugins.length|error`。内容容器加 `data-animate`，
  复用 `settings-tab-fade-in`；重复点当前已激活 tab 只清高亮、不 capture。
  高度测量尊重页面 `min-height: min(640px, 88vh)`、viewport cap 与 body padding。
- P5 验证：插件中心与 marketplace 6 个测试文件 57 tests、selector/pill 样式
  45 tests 通过；改动文件 ESLint、`build:client`、`verify:i18n-copy` 与
  `tsc` 均在基于 `origin/main` 的干净 worktree 通过。浏览器实测 960px 页面
  Installed 与 Discover 均两列、详情展开高度 640 → 792 有连续 tween。
