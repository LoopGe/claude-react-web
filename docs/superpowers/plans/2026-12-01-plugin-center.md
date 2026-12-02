# Plugin Center — 实施计划（Phase 0–5）

## Status

- Date: 2026-12-01
- Status: **proposed** — 只有设计稿，未开工
- Design: `docs/superpowers/specs/2026-12-01-plugin-center-design.md`（信任模型 B：第三方插件全信任 + 入口把关）
- Depends on: Phase 4/5/6 已落地（native 唯一 provider、`shared/sdk-shapes` 自有词汇、模型能力声明编辑器）
- 决策记录：每期开工时落 `.agents/notes/implemented/**`，本期第一篇为 `2026-12-01-plugin-center-trust-model.md`
- 形态：**先立结构与信任语义，再谈 UI**。Phase 0–1 不产生任何用户可见的新页面；Phase 2 起页面才出现。

## 现状核实（设计稿的前提在这 7 条上与代码不一致或不足）

设计稿是决策文档，不是实现盘点。开工前逐条核对过代码，以下事实会改变任务排序：

| # | 事实 | 证据 | 对计划的影响 |
|---|---|---|---|
| 1 | v1 贡献点**只装数据**，「Never functions, HTML, or React nodes」 | `shared/app-plugins/contributions.ts:5-8` | 渲染插件自带的 React 组件不是「加个字段」，是新增客户端运行时 |
| 2 | `PluginViewLocation` 已预留 `global.sidebar / global.page / chat.tab / chat.overlay / settings.plugin`，且注释写明「v1 has no iframe Views (deferred)」 | `contributions.ts:23-25` | v2 不是新造概念，是把已声明的位置**实现出来**；panel/headerChip 应复用这套位置词汇 |
| 3 | 客户端 bundle **没有取件通道**：asset 路由只放行 4 种图片 MIME（1 MiB、`nosniff`、`default-src 'none'`） | `server/app-plugins/routes.ts:18-23`、`107-147` | `text/javascript` 会被 400。v2 必须新增专用入口路由，不能借道 assets |
| 4 | `install` **不拷贝产物**，只把源路径写进记录：marketplace 插件指向 clone 子目录，local 指向用户目录 | `server/app-plugins/app-plugin-manager.ts:282-358`、`363-388`（`:386` 落 `source.path`） | 「插件中心管理已安装插件」的前提是自有 store。删市场 / 挪本地目录 = 插件失联，这一条 Phase 1 必须先修 |
| 5 | fresh install **等于全量同意**：`grantedPermissions = validation.permissions`，没有逐项授权；REST 还显式只收 local | `app-plugin-manager.ts:340-352`；`routes.ts:40` | 信任告知与「检查后安装」都没有落点，Phase 1 要补 consent 体 |
| 6 | 插件入口**分散在两个 settings 宿主**里（同一个 `MarketplaceTab` 挂了两处），面板与快捷键是闭合联合 / 手写数组 | `src/components/GlobalSettingsModal.tsx:486-491`；`src/components/SettingsPanel.tsx:1905`；`src/app/useAppOverlays.ts:8`；`src/hooks/useKeyboardShortcuts.ts:51` | 没有「一个入口」可言；插件面板与插件快捷键在结构上不可表达 |
| 7 | Agent 侧只有 marketplace 工具，且 read-only 集合靠名字白名单豁免 broker | `server/sdk-tools/marketplace-tools.ts:24-29` | 插件安装/启停目前只能由人点 UI；模型「可提议不可执行」缺工具面 |

另外两条已确认、无需再查：`build.mjs:57-73` 把 `plugins/` 整目录拷进 `dist/plugins`（丢弃 `src/`、`node_modules`、插件级 `package.json`），所以**插件客户端产物必须是构建期产物**；`server/app-plugins/plugin-process-manager.ts` + `plugin-process.ts` + `rpc-peer.ts` 是 v1 的子进程 JSON-RPC 运行时，`disable` 时 `deactivate` 5 秒后 kill（`app-plugin-manager.ts:449-467`）。

今天新建的 `src/app-plugins/PluginContributionSlot.tsx` 把 action 渲染成 `<button>`，但**全仓没有任何 import**——`global.bottomLeft` 的 `PluginWidgetSlot`（`src/App.tsx:63`、`:5294`）与 `PluginStatusIndicator`（`ChatPanel`）已经接了，`chat.header` / `chat.composer` / `sidebar.footer` 三个 action 槽一个都没挂。Phase 2 顺带把它接上，否则「插件能往侧栏塞东西」这件事只有单元测试知道。

## 目标

一句话：**一个入口、一个 store、一套信任语义**，让插件能表达 GitPanel 级 UI 与 transcript-importer 级服务能力，并让第三方照着同一套 API 写。

非目标沿用设计稿（不沙箱、不做 npm 分发、不统一三个 runtime、不删 `shared/sdk-shapes`、不做 Agent 动态生成插件），本计划不再重复论证。

## 决策（设计稿在此细化 / 加约束）

### D1 三个 runtime 不合并，只统一入口与信任语义

App plugin / Claude plugin marketplace（`server/mp-ops.ts`、`server/routes/mp-marketplace.ts`）/ MCP 三套模型保留。Plugin Center 是**唯一入口 + 唯一的信任与版本语义来源**：consent 文案、版本门、回滚、provenance 四条规则由它定义，三条运行时各自实现。理由：合并意味着把 MCP 的进程模型塞进插件模型，或反之，收益只是少一个侧栏区块。

### D2 安装即落 store（**本期新增的硬前提**）

新增 `plugin store`：`<stateDir>/plugin-store/<publisher>.<name>/<version>/`，安装时把源目录的**预构建产物**（`crw-plugin.json` + `dist/` + `assets/`，其它一律不拷）复制进来，记录里的 `source.path` 降级为 provenance（`sourceDir` 只用于「从本地开发目录更新」与「卸载后提示来源」）。

- 本地目录安装分两种，必须显式区分：`installMode: 'copy'`（默认，进 store）与 `'link'`（开发用，HMR 依赖它，直接指原目录并标注 `dev-linked`）。UI 上 `link` 归「开发者模式」，默认不可见。
- marketplace 安装一律 `copy`；marketplace 被移除/重克隆不影响已装插件。
- store 里同一 id 多版本共存，`installedVersion` 指向当前；回滚 = 把记录指回上一版本目录（不重装）。

被否掉的方案：继续指源路径 + 启动时校验存在性。它把「市场删了插件就坏」写成常态，且与「卸载=禁用」的 bundled 语义冲突（bundled 的产物本来就在 app 里）。

### D3 客户端 bundle 的取件走专用路由

`GET /api/app-plugins/:id/client.js`：

- 只服务 manifest `runtime.client` 指定的**那一个**文件，路径在安装期已 realpath 校验并落进记录（不给任意路径参数）；
- `Content-Type: text/javascript; charset=utf-8`、`Cache-Control: no-cache`、`X-Content-Type-Options: nosniff`；
- 单文件 ESM bundle 是硬约束（插件自己 bundle 依赖，与 prebuilt-only 一致）；动态 `import()` 出来的相对依赖请求同样命中该路由时按 404 处理，让「忘了 bundle」在开发期立刻暴露，而不是线上 404 半截。

被否掉的方案：扩 asset 路由的 MIME 白名单。那会把「1 MiB 图片沙箱」变成「同源执行任意 JS 的通道」，且 CSP 语义（`default-src 'none'`）与脚本取件直接矛盾。

### D4 共享 scope 用 import map，React 不打包

页面侧用 `<script type="importmap">`（或等价的 host 注册表，Phase 1 对比后定稿，见「未决 U1」）把 `react`、`react-dom`、`@claude-react-web/plugin-api` 三个裸标识符指向 host 的已加载模块；插件 bundle 这三个包必须 external。`engines.pluginApi` 在此前是可选字段（`shared/app-plugins/manifest.ts:19-22` 的注释说得很清楚：包还不存在），一旦 typed package 发布即**必填**，版本对不上直接拒绝启用。

判据（Phase 1 结束前必须能回答）：同一份插件 bundle 在 dev（Vite）与 dist（单文件 server + 静态客户端）两种构建下，`import('react')` 都解析到**同一个** React 实例；否则 hooks 会静默失效。

### D5 面板 / overlay / 快捷键注册化，union 仍是唯一真源

- `PanelOverlayKind`（`useAppOverlays.ts:8`）从闭合联合改为 `CoreOverlayKind | PluginOverlayKind`：core 六个仍是字面量（互斥组的语义不变），插件注册追加 `plugin:<pluginId>:<panelId>`。`openPanelOverlay/closePanelOverlay` 语义不动，只放宽 kind 域。
- 快捷键从「App 里手写数组传给 `useKeyboardShortcuts`」改为 registry：core 先注册（保持现有 combo 不变），插件在激活时注册、禁用时注销；combo 冲突策略——core 优先，插件之间按插件 id 稳定序，冲突的后来者拿不到并回报错误（不静默覆盖）。
- `panels` 贡献点复用语汇 `chat.overlay`（`contributions.ts:25` 已预留），`headerChips` 复用 `chat.header`。

### D6 bundled 名单在 launcher 代码里，卸载=禁用

bundled 插件由 `server/app-plugins/builtin-marketplace.ts` 旁的常量列出（不读任何 manifest 自称「我是内置」）。`uninstall` 对 bundled 只翻 `enabled=false` 并保留文件；真删除发生在 app 升级（`dist/plugins` 重写）。逐个写清降级范围，见 Phase 3/4 的「禁用后还剩什么」。

### D7 inspect 是独立只读端点，与 install 分两次请求

- `POST /api/app-plugins/inspect`：给 `{source}`，返回 `{manifest, validation, permissions, sourceResolved, alreadyInstalled?, conflict?}`，**不落盘、不注册贡献**。
- `POST /api/app-plugins/install`：body 增 `{consent: {acceptTrust: true, granted?: PermissionSpec[]}}`；`acceptTrust !== true` → 400。`granted` 缺省 = 全量声明（保持现有语义），显式传入时按子集落库，未授予的权限在运行时由 `PermissionChecker` 拒绝（`server/app-plugins/permission-manager.ts` 已在每个 host 方法上把关）。
- 检查与安装之间 manifest 变了的处理：`inspect` 返回 `manifestHash`，`install` 带上它；不匹配则 409「源已变化，请重新检查」——这是唯一可靠的 TOCTOU 收口点。

### D8 版本门先做硬拒绝

`engines.claudeReactWeb` / `engines.pluginApi` / `engines.node` 不满足 → `runtimeState: 'incompatible'`（状态机已有该档，`shared/app-plugins/runtime-state.ts:23`），列表显示原因，不可启用。DSH 的「exact pair + accept-risk 授权」推迟到有人真被卡住（未决 U2）。

### D9 Agent 操作一个工具 server，read-only 只留体检类

新增 `server/sdk-tools/plugin-manager-tools.ts`（`mcp__plugin-manager-tools__*`）：

- read-only（豁免 broker，进 `READ_ONLY_TOOLS` 白名单，与 `marketplace-tools.ts:27-29` 同构）：`list`、`inspect`、`logs`；
- 需确认（走 `server/permission-broker.ts`）：`install`、`enable`、`disable`、`uninstall`、`update`、`grant_permissions`；
- 「模型可提议、只有用户能同意」靠在 broker 侧把这六个工具标成不可自动批准（沿用 `plugin_manager` 在 DSH 里要求 danger-full-access 的先例）。

### D10 Claude 采纳的拔取范围以契约为界

核心保留：v3 事件的校验与写入（含 tombstone 过滤、watermark 单调）、`ResumableSession` 的 wire 形状。插件接管：CLI JSONL 读取（`server/history-reader.ts` 的 CLI 分支）、`native-adopt` 转换（`server/providers/native-adopt.ts:127`、`357`、`461`）、可恢复列表（`server/providers/native-resumable-listing.ts`、`SessionManager.listResumable`：`server/session-manager.ts:11341`）。删除/重命名的恢复链必须整体搬走，**不能只搬转换器**——只搬一半会让 picker 列出会话、点了却 404。

## 阶段

### Phase 0 — 兼容边界（小型、独立、可单独上线）

目标：把「Claude 兼容」从散落引用收成一个模块边界，为 Phase 4 的拔取准备好干净的切口。**不改变任何行为**。

- 0a **清点与建模块**：新增 `server/compat/claude-compat.ts`（边界门面），把四簇引用收进来：
  1. 配置目录：`server/claude-config-dir.ts`（`claudeConfigDir()` + `claudeUserConfigPath()` / `resolveClaudeUserConfigPath()` 的 `.config.json`→`.claude.json` 双序解析）；调用点 `providers/native/native-provider.ts:467`（命令用户根）、`mcp-routes.ts:61`（导入 CLI 的 `mcpServers`）
  2. 命令发现：`server/providers/native/commands.ts` 的 `discoverCommands()`（`<cwd>/.claude/commands` + `<userRoot>/commands`，项目覆盖用户）；调用点 `native/native-session.ts:2552`。同文件的 `BUILTIN_COMMANDS` / `expandCommandBody` / `pluginCommandRows` 是中性目录，**不是**兼容面，留原地
  3. 记忆兼容读：`server/providers/native-host-memory.ts` 的 `createMemoryReader()`（CLAUDE.md / `.claude/CLAUDE.md` / `CLAUDE.local.md` 链）；调用点 `native-host-adapters.ts:179`
  4. 会话格式：`server/providers/native-adopt.ts`（`convertCliTranscript` / `adoptClaudeSessionToNative` / `adoptClaudeMetaToNativeIfPossible`；调用点 `session-manager.ts:2365`）+ `history-reader.ts` 的 **CLI 文件分支**（`findTranscriptFile` / `readLastUserPrompt` / `deleteTranscriptFile(s)` / `readTurnAnchorsFromDisk`）
- **更正（对设计稿与本文初版）**：`server/providers/native-resumable-listing.ts` **不属于**兼容面——它头部注释写明枚举的是 `<stateDir>/native-sessions`（我们自己的 v3 日志），`native-provider.ts:540` 用它喂 picker 的 native 行，属核心。同理 `.claude` 是**双用途**目录（`.claude/skills` 是本应用的可写技能根、`.claude/worktrees` 是托管 worktree），所以边界只能按**能力**划，不能按目录划；门面也禁止 import `native-resumable-listing` / `session-log/*`。
- 0b **门面只出接口不搬实现**：实现仍原地，门面只转发；命名以 `claudeCompat*` 收口（`claudeCompatConfigDir` / `claudeCompatUserConfigPath` / `resolveClaudeCompatUserConfigPath` / `discoverClaudeCompatCommands` / `createClaudeCompatMemoryReader` / `convertClaudeCompatTranscript` / `adoptClaudeCompatSession` / `adoptClaudeCompatMetaIfPossible` / `findClaudeCompatTranscript` / `readClaudeCompatLastPrompt` / `deleteClaudeCompatTranscript` / `deleteClaudeCompatTranscripts`）。初版列的 `listCompatResumable` **取消**（理由见上条更正）。目的：Phase 4 拔取时改动面=门面 + 一个实现文件。
- 0c **冻结检查**：`server/compat/claude-compat.test.ts`，沿用 `server/providers/seam-neutrality.test.ts` 的源码扫描式写法（读源文本而非模块图，才抓得到 type-only import），钉四件事：① 门面的 import 集合精确等于导出的 `CLAUDE_COMPAT_MODULES`；② 全仓只有门面 import `native-adopt`；③ 读 CLI transcript 的五个符号，导入者精确等于白名单（这张表就是 Phase 4 的收窄清单，搬一个删一行）；④ 门面不 import `native-resumable-listing` / `session-log/*`。

验收：`npm run typecheck` 五套 tsc 全绿；`server/compat` 与八个受影响测试文件全绿（1266 passed / 1 skipped）；`git grep -n "from .*native-adopt" server` 只剩 `compat/` 与其自身测试；零用户可见变化。

风险：门面转发容易变成「多一层不动脑子的转调」。判定标准是 Phase 4 能用门面一句话切掉实现——过不了这条就不算做完。

### Phase 1 — manifest v2 + runtime v2 + store + consent（本期最大的一块）

目标：一条 v2 插件能从「检查」走到「进程内激活」，三个内置插件迁过来（1e/1f），再由 1g 让 v1 子进程运行时下线。

- 1a **store 与安装语义**（D2）：`server/app-plugins/plugin-store.ts`（新，路径布局、复制、版本目录、回滚指针）；`app-plugin-manager.install` 改为 copy→校验→落记录；`source.path` 语义改为 `sourceDir`；`link` 模式标注 `dev-linked` 并只在开发者模式可见。记录形状变更要写迁移：老记录（指源目录）在启动时可原地继续用，但 UI 标「未落入 store，点修复」。
- 1b **manifest v2**（`shared/app-plugins/manifest.ts`）：`manifestVersion: 2`，新增 `runtime.client`、`contributes.panels / headerChips / transcriptImporters / settingsPages`；v1 字段含义全部保留；`engines.pluginApi` 准备转必填。校验器（`shared/app-plugins/manifest-validator.ts`）与加载器（`server/app-plugins/manifest-loader.ts`）按新贡献点扩展（`when` 语法不变）。
- 1c **服务端运行时 v2**（新 `server/app-plugins/runtime-v2/`）：进程内 ESM 加载器，`ctx` 由现有适配器拼装（`host/host-api.ts` 的 ai / storage / secrets / config / session / workspace / git / network 八个服务一一映射，v1 的 JSON-RPC 编解码消失，**参数校验与权限检查留在原处**）；`activate(ctx)` / `deactivate()`；激活抛错 → 错误边界 + 自动 `disabled` 并把错误上到列表（不拿 host 陪葬）；HMR 仅对 `dev-linked` 生效（watch → deactivate → activate）。
- 1d **客户端运行时 v2**：`src/app-plugins/runtime/client-loader.ts`（新）：按 `runtime.client` 取 D3 路由的 bundle，`import()` 后调用默认导出的 `activate(hostApi)`；每个插件的界面节点包一层按 pluginId 的 error boundary（崩了只禁这一块的 surface 并提示）；host 侧提供 `plugin-api` 的 runtime 包（Phase 1 先用 `src/app-plugins/plugin-api.ts` 手写实现，Phase 5 抽成包）。
- 1e **translator 迁移**（已完成）：`plugins/translator` 改 v2（`manifestVersion: 2`，`version 2.0.0`，服务端 `dist/service.mjs` 进程内 `activate` + `commands.register('translate', …)`，`ctx.storage` / `ctx.ai` 经 `hostCaller` 适配回 `translate.mjs` 的 `callHost` 形状）。
  - 偏差（有意，不是遗漏）：`translate` 弹层**仍由 host 的 `PluginCommandResultHost` 渲染**，没有搬进 `runtime.client`。原因：v2 客户端 bundle 是独立 ESM、由宿主 `fetch` 后 `import()`，拿不到 React，也拿不到 `invocationAnchors` / `useFloatingSurface` / `useOutsideMouseDown` 这套定位与焦点策略；1d 的 `PluginClientHostApi` 只有 `executeCommand` / `log`，没有 surface 挂载或结果渲染器注册。强行搬迁等于让插件自绘浮层，锚点跟随、降级居中、Esc/外部点击关闭全部要重做一遍。结论：把「客户端结果渲染器」留到 Phase 2 的 client surface（Panel/Chip 接线时一并设计），迁移阶段保持 host 渲染。
  - 顺带修的真问题：Retry（`_skipCache`）在 v1 里把「跳过读缓存」和「不写缓存」绑成同一开关，导致重试拿到的新译文永远不落缓存。现拆成 `useCache`（写）与 `skipCacheRead`（跳过读），重试重新问模型并刷新缓存。
- 1f **其余内置插件迁 v2**（已完成）：`system-stats` 与 `quota-monitor` 都改成 v2 服务模块。
  - 新增 host 能力 `ctx.widgets.update(widgetId, payload)`（`runtime-v2/pool.ts` 的 `createWidgetSink`）：这是 v1 `app.event` 的 typed 替代，校验 widgetId 必须是本 manifest `contributes.widgets` 声明过的、payload 过 `parseStatGridPayload`、每插件 300 次/分钟；manager 把事件转发到同一条 `bus.emitPluginEvent`，所以 WS 帧、快照回放、客户端渲染全部不需要改。
  - `quota-monitor`：`activate(ctx)` 从 `ctx.config.get()` 读配置，`brokerHttp` 改为走 `ctx.network.fetch`（manifest 的 hosts allowlist 仍由 `NetworkBroker` 执行）；`check` 命令注册在本地 slug；顺带修了并发竞态——手动 Check 撞上正在进行的首轮 poll 时会返回「No quota data yet」，现在 `pollOnce` 用 in-flight promise 合并，等待该轮结束。
  - `system-stats`：同样接 `ctx.widgets.update`；抽出 `createSystemStatsService(collectOverride?)` 测试缝，硬件探针（`collect`/`pdh`/`sensor-cache`）仍由各自的注入式测试覆盖，service 测试只验「config 合并 → sampler → widgets」。
  - 证据：`plugins/app-plugins-marketplace.json` 的三个内置插件现在全部 `manifestVersion: 2` 且 `pluginApi ^2.0.0`。

- 1g **子进程运行时退役**（已完成）：`plugin-process-manager` / `plugin-process` / `rpc-peer` / `host/host-api.ts` / `host/session-adapter.ts` / `session-plugin-subscription` 及其测试已删除；`shared/app-plugins/rpc-protocol.ts` 保留一版并标 `DEPRECATED`，只用于识别第三方 v1 插件。manifest 校验器默认只接受 major 2，v1 直接产出 `incompatible` 并指向 `docs/app-plugins/migration-v2.md`；manager 只剩进程内池一条路径（`isRuntimeV2` 只看 `runtime.service`），`prepareForShutdown` 退化为 no-op。测试 fixture 的 `manifestVersion` 全部升到 2；v1 端到端用例随运行时一起删除。

验收（逐条可测）：
- 本地目录 `copy` 安装后删掉源目录，插件仍能启用并跑通一条命令；
- marketplace 安装后删掉 marketplace（`DELETE /marketplaces/:id`），插件仍在、仍可启用；
- 同 id 装 v1.0 → v1.1 → 回滚到 v1.0，目录不重建、`installedVersion` 正确；
- 无 `acceptTrust` 的 install 返回 400，且磁盘零变化；
- inspect 与 install 之间改一个字节 → 409；
- translator 以 v2 进程内激活跑通 `translate`（弹层仍由 host 渲染，见 1e 偏差），enable/disable 不进 v1 子进程池；
- 三个内置插件（translator / system-stats / quota-monitor）都在 v2 池里激活过：有命令的跑通一条命令，有 widget 的推送过一次 payload，才允许删 v1 运行时；
- v1 manifest 加载 → `incompatible`，错误文案指向迁移文档；
- 旧记录（指源目录）能启动、能修复、不丢权限授予。

风险：`host-api.ts` 的八个适配器是「过程序边界」设计的（例如 `network-broker` 的域名白名单），进程内化之后它们变成**建议性约定**。必须逐个写注记，并禁止任何文档把它们写成安全边界——这正是信任模型 B 的代价，写不清就会有人当它是沙箱。

### Phase 2 — Plugin Center 页面

- 2a **统一入口**（已完成）：侧栏头部新增 `Plugins` 按钮（`IconLayers`），打开新的 `PluginCenterModal`（`src/components/PluginCenter/`，lazy + `useExitPresence`），两个 pane：Installed / Discover。`AppPluginsTab` 增加 `showMarketplace` 开关，Plugin Center 的 Installed 不再内嵌市场区；Discover 直接复用 `AppPluginMarketplaceSection`。Global Settings 的 `app-plugins` tab 降级为一行「Open Plugin Center」深链（点按先关 Settings 再开 Center）；`AppPluginsTab` 的 `saveAllRef` 从 GlobalSettingsModal 的合并保存里摘出，改由 Plugin Center 自己的 Save 按钮 flush。
  - 偏差（有意）：overlay union（D5）没有扩一个 `plugin-center` kind——这个入口是全局模态，不锚定某个 panel；塞进 per-panel union 反而要伪造 sessionId。等 Phase 3 做插件 panel 时再按 D5 放宽 union。
  - 偏差（有意）：Claude 插件市场 `MarketplaceTab` 仍留在 Global Settings，等 2d 与 MCP 区一起收进 Plugin Center；本期只搬 App Plugins。
- 2b **Installed / Discover 两页**（已完成）：Installed 拆 Bundled / Third-party 两组（`AppPluginClientInfo.bundled`，由 launcher 的 `BUNDLED_PLUGIN_IDS` 判定，旧记录也能正确归类）。卡片：图标、标题、描述、id/版本、来源（Store copy / Developer link / Legacy location）、publisher、运行时状态与文件状态、启用开关（role=switch，兼容性阻止启用）、Configure 展开、第三方 Remove 二次确认（可选删除插件数据）、坏插件的 danger 边框 + `role=alert` 错误卡。Bundled 不提供 Remove（语义 = 只能禁用，文件随 app 升级替换）。
  - 偏差（有意）：卡片不做 update badge —— app plugin 目前没有版本检查/更新源（marketplace 的 Update 只覆盖 Claude 插件），显示一个假徽标会误导。
  - 偏差（有意）：`settingsPages` 目前只作为声明信息列在 Contributions；v2 client 运行时还没有页面渲染器，声明式 `configuration` 仍是唯一可编辑设置。等 client contribution 渲染落地后再接真正的 per-plugin settings page。
- 2c **Add plugin**（已完成）：`PluginCenter` 头部的 Add plugin 打开 inspect-first 对话框（`src/components/PluginCenter/PluginInstallDialog.tsx`）：本地目录路径 / Browse → `POST /app-plugins/inspect` 只读预览（manifest 名称/id/版本/描述、权限清单含 scope、贡献点计数、warnings/errors、已安装同 id 提示）→ 全信任告知（「run inside the app process with full trust … without a sandbox」，不含「沙箱内运行」字样）→ `POST /app-plugins/install` 必须带 `consent:{acceptTrust:true}`（缺省 400）→ 安装日志 → 「Enable after install」立即启用 → registry refresh，不重启即出现在 Installed。
  - 安装输入框从 `AppPluginsTab` 移除（避免两条安装路径），安装入口只在 Plugin Center。
  - 偏差（有意）：本期只支持本地目录。git URL 需要 clone 流程与来源记录，服务端 `InstallSource` 目前没有 git 分支，硬加一个「git URL」输入框会假装支持；等 clone/来源能力落地再补。
  - 偏差（有意）：granted 子集能力已在 REST 落地（`consent.granted`），但对话框只走全量声明授权，不做逐项勾选；逐项授权 UI 留到权限清单交互设计确定后。
- 2d **Claude 市场与 MCP 区**：复用同一套行/卡片语言，操作仍走各自路由；`MarketplaceUpdateButton` 的「Update = sync upstream」语义保持。
- 2e **接线 `PluginContributionSlot`**（已完成）：三个 action 槽全部挂上——`chat.header` 在 `ChatPanel` 面板头（原有接线保留）、`chat.composer` 在 `Composer` 底部工具条（attach 之后、任务/终端之前，`session` 由 `Chat` 传入以支持 session `when` 与命令上下文）、`sidebar.footer` 在侧栏底部新的 `SidebarPluginFooter`。侧栏 footer 的角落规则定死：**`sidebar.footer` 动作在上，`global.bottomLeft` 系统 widget（system-stats / quota-monitor）在下**；动作行独占一条 padding + 顶部分隔线，widget 保留自身分隔线，按钮超长省略。所有贡献点统一按 `order` → `pluginId` → 贡献 id 排序（`filterContributions`），启用/禁用插件不会打乱已有行。`PluginStatusIndicator` 接到 `WorkingBubble`：插件图片替换 working-bar 最左侧的圆点 + 文案（“角落”），计时/速率/子 agent 区不动；等待与 idle 状态不接受覆盖。命令执行只保留一个槽位级 busy 态，且**只有带 anchor 的调用才弹 loading popover**——之前全局/侧栏命令会在视口左上角凭空出现“Translating…”卡片。
  - 偏差（有意）：`statusIndicators` 是替换 working indicator，不是侧栏 footer 的一行状态；footer 的“系统插件”指 `global.bottomLeft` widget。两者不在同一个 DOM 容器里，但“谁上谁下”的规则已按上述固定并写进 `SidebarPluginFooter` 注释。
  - 偏差（有意）：`chat.composer` 的 action 不拿到消息选区 anchor，因此弹窗类命令以页面为中心显示；需要锚点的 message-selection 命令继续走 `Chat` 自己的右键菜单链路。

验收：Settings 里不再有插件管理入口（只有深链）；装一个第三方插件不重启 app 即出现在列表并可启用；坏插件显示错误卡且不影响其他插件；侧栏 footer 能显示第三方动作且点击执行命令；刷新页面后贡献点仍在。

### Phase 3 — 试点 Git panel（客户端风险最大的一块，先走）

边界（写进 manifest，也写进文档）：**插件只拥有 UI**——header chip + overlay 面板。服务端 git 能力（`server/git.ts`、`git-routes.ts`、`git-broadcast.ts`、git-tools MCP）留在核心里；禁用面板不改变模型能用什么。

- 3a `panels` + `headerChips` 贡献点落地（D5 的 union 放宽 + 注册表），core 的六个 overlay 迁到同一注册面但保持 combo/kind 不变；
- 3b GitPanel 抽取：`src/components/GitPanel.tsx`（60 KB）拆成「纯视图 + git 数据源接口」两层，视图搬进 `plugins/git-panel/`，数据源仍来自 host API（插件拿到的 `git` 服务按 session cwd 取数，语义与 `host/git-adapter.ts` 一致）；
- 3c 降级验证：禁用插件 → chip 与面板消失，模型侧 git 工具照旧；再启用 → 无残留 overlay、无重复快捷键。

验收：Git 面板功能逐条回归（`GitPanel.test.tsx`、`GitPanel.height.test.tsx`、`git-panel.css` 的断点）；面板与其它五个 overlay 的互斥仍然只有一处真源；快捷键冲突时插件让位且回报。

风险：`GitPanel.tsx` 60 KB 里混着视图、状态与写操作（`routes/git-write.ts` 那侧是 core）。抽取准则：**写操作留在 core 的 hook 层，插件只读 + 发命令**。抽取若被迫改 `useGitStatus`/`useGitWrite` 的语义，就停下来重新评估这一期的边界。

### Phase 4 — 试点 Claude adoption

- 4a `transcriptImporters` 贡献点：`list()`（label + 行数据）与 `convert(lines)` → v3 事件；核心校验每条事件并独占写入（插件永不直接写 session log，这条是正确性不变式，不是信任约束）；
- 4b 拔取（依赖 Phase 0 门面）：Phase 0 门面实现换成插件委托，核心只保留校验与写入；
- 4c picker 链完整性：**Claude CLI 行**（`session-manager.listResumable` 的 CLI 分支 + `readHistorySnapshot` 的 CLI 源）→ 选择 → adopt → 删除恢复整链搬走；`native-resumable-listing`（`<stateDir>/native-sessions` 的 native 行）**留在核心**——那是本应用自己的存储，不是兼容面。禁用插件后 picker 不再列 CLI 会话，**已转换的会话是标准 v3 日志，永久可用**（无孤儿）；
- 4d 回滚开关：一个 config flag `compat.inProcess`（默认插件路径），出问题能切回核心路径一版，稳定后再删。

验收：禁用插件 → CLI 会话从 picker 消失、已转换会话仍能打开与继续；启用 → 与现在的行为逐字节一致（用 `native-adopt.test.ts` 的既有断言跑插件路径）；转换失败仍是 lossless-by-refusal（不改写源文件）。

风险：这条链里有一堆「看起来是格式兼容、其实是产品决定」的东西（重名会话、deleted 行、fork 的 parent 链）。搬的时候只搬代码不搬决定，会很危险——每个决定在决策记录里必须点名。

### Phase 5 — 开发者体验

- 5a `@claude-react-web/plugin-api` 包（typed ctx、贡献类型、client 共享 scope 类型），`engines.pluginApi` 转必填；
- 5b `npm create crw-plugin` 脚手架：生成 v2 manifest + 一个命令 + 一个面板的最小样例，`link` 安装即 HMR；
- 5c 文档：`docs/plugin-api.md`（每个贡献点一个可跑示例），README 加「插件 vs MCP vs Claude 插件市场」的三者边界段；
- 5d Discover 索引格式（未决 U4 定稿后再做）。

## 契约

manifest v2（节选）：

```json
{
  "manifestVersion": 2,
  "id": "com.example.git-panel",
  "version": "0.1.0",
  "engines": { "claudeReactWeb": "^0.9.0", "pluginApi": "^2.0.0", "node": ">=20" },
  "runtime": { "service": "dist/service.mjs", "client": "dist/client.mjs" },
  "permissions": [],
  "contributes": {
    "headerChips": [{ "id": "git", "title": "Git", "icon": "git", "panelId": "git" }],
    "panels": [{ "id": "git", "title": "Git", "location": "chat.overlay" }],
    "transcriptImporters": [],
    "settingsPages": []
  }
}
```

HTTP（本期新增 / 变更）：

```
POST /api/app-plugins/inspect        {source}                     → {manifest, validation, permissions, manifestHash}
POST /api/app-plugins/install        {source, consent, manifestHash} → {id, version, permissionRequired}
GET  /api/app-plugins/:id/client.js                               → text/javascript（单文件，见 D3）
GET  /api/app-plugins/:id/inspect（已装插件的事实面：路径、哈希、版本目录、授权）
POST /api/app-plugins/:id/update     {source?, manifestHash?}     → {id, version, permissionRequired}
POST /api/app-plugins/:id/rollback   {version}                    → {id, version}
```

store：

```
<stateDir>/plugin-store/<publisher>.<name>/<version>/
  crw-plugin.json
  dist/service.mjs
  dist/client.mjs
  assets/**
```

## 测试

按阶段的必测清单（服务端优先，客户端随后）：

- store（`plugin-store.test.ts` 新）：copy 只带白名单文件；同 id 多版本共存；rollback 指针；删源目录后可用；`link` 模式不复制、`dev-linked` 标注。
- install/consent（`app-plugin-manager.test.ts` 扩）：无 `acceptTrust` 400 且零写入；`granted` 子集 → 未授予权限在运行时被 `PermissionChecker` 拒绝；`manifestHash` 不匹配 409。
- runtime v2（`runtime-v2/*.test.ts` 新）：activate 抛错 → 自动 disabled + 错误上列表；deactivate 幂等；HMR 只对 `dev-linked` 生效；进程内崩溃（同步 throw / unhandled rejection）都被 error boundary 收住。
- client loader（`src/app-plugins/runtime/*.test.tsx` 新，vitest + jsdom）：加载失败 → 只有该插件 surface 显示错误；共享 scope 解析到同一 React 实例（用 module mock 断言 identity）。
- overlay 注册化（`useAppOverlays.test.tsx` 扩）：插件 kind 与 core 互斥；关闭语义不串台。
- 快捷键冲突（新）：core 优先、插件间稳定序、冲突回报。
- compat 冻结（`compat/claude-compat.test.ts` 新）：白名单外的 import 断言失败。
- Phase 3/4 复用既有回归：`GitPanel.*.test.tsx`、`native-adopt.test.ts`、`native-resumable-listing.test.ts`、`session-manager.test.ts` 的 `listResumable` 段。

## 风险

- **信任模型 B 的文案风险**：任何 UI 或文档把那八个适配器写成安全边界，都会让「全信任」在用户心里变成假的沙箱。D1/D8 的文案要统一，且 Phase 2 的同意页必须是原话。
- **store 迁移是数据迁移**：老记录指源目录，修复动作要么复制要么保持 link。不能静默改语义，否则开发者 HMR 会突然失效。
- **客户端运行时是新增的攻击面**：插件 JS 在宿主页面执行，能碰 token 与会话。这是 B 选择的后果；能做的是入口把关 + 崩溃隔离 + provenance，不要假装能隔离。
- **Phase 1 体量最大**：1a–1e 任何一条不达标，Phase 3/4 都会把它放大成返工。建议 1a/1b（结构）与 1c/1d（运行时）分两次提交，1e（translator 迁移）单独一次，便于单独回滚。
- **60 KB 的 GitPanel 抽取**是本期最容易拖长的任务，见 Phase 3 的停机准则。
- **版本门硬拒绝**在第三方早期会显得苛刻；先记 U2，等真被卡住再开豁免。

## 未决

- U1 共享 scope 的实现：import map vs host 模块注册表。判据见 D4，Phase 1 定，定完写进决策记录。
- U2 版本不兼容是否引 DSH 的 accept-risk 授权（默认不引）。
- U3 `configuration`（声明式）与 `settingsPages`（代码）合并成一点，还是保留两层。
- U4 Discover 索引格式：既有 git-clone 目录 vs DSH 的 JSON 索引 + 详情文档（Phase 5 前定）。
- U5 v1 插件兼容期长度：`rpc-protocol` 保留一版还是直接断代（Phase 1e 决定，倾向保留一版并在 UI 标 `incompatible`）。

## 提交策略

每阶段一个前缀、每步一个 commit，便于单独回滚：

- `feat(plugins): …` Phase 1 结构与运行时（1a–1d 分次）
- `refactor(plugins): …` 1e translator 迁移与 v1 运行时删除
- `feat(plugin-center): …` Phase 2 页面
- `feat(plugin-pilot): …` Phase 3/4
- `docs(plugins): …` 文档与决策记录

阶段完成即补决策记录，不要攒到最后。

## Out of scope

- 沙箱 / 网络代理作为第三方代码的安全边界（信任模型 B 已否）。
- npm registry 分发。
- Agent 生成插件（DSH 的 vm-façade 档）。
- `shared/sdk-shapes` 改名。
- MCP 与 Claude 插件市场的运行模型统一（只统一入口与信任语义）。
