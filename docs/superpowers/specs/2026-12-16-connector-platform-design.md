# Connector platform design — route C (host services + thin connector plugins)

> 2026-12-16, proposed. 目标是把 CRW 的连接器能力做成宿主平台：连接器仍然是 App Plugin（manifest v2，预构建 ESM，无安装脚本），但 MCP 托管服务器 + OAuth、账号状态与账号 UI、受控厂商 CLI、上游技能下载都由宿主提供，插件只做声明、组合和厂商特有的命令解释。
>
> 依据：对 `D:\codes\deepseek-harness` 连接器插件的调研（`packages/connector/`；两条路线 + `cli-account` / `upstream-skills` / `ui-connector-account` / `mcp-account` 四个共用服务），以及 CRW 现有 App Plugin v2、MCP 栈、Plugin Center（trust model B）与权限模型。

## Context

CRW 已经具备连接器需要的底层材料：

- **MCP**：全局配置（`stdio` / `sse` / `http`）与 OAuth（`server/mcp-config.ts`、`server/mcp-routes.ts`）、每会话连接与共享 stdio（`server/providers/native/mcp/`）、`mcp__<server>__*` 工具命名、elicitation、prompts/resources。
- **App Plugin v2**：in-process service half（`ctx.tools`、`ctx.secrets`、`ctx.config`、`ctx.network.fetch`、`ctx.contributions` 等）与 client half（panels、settingsPages）；EffectScope 生命周期；`desired.json` 共享 + 每 host 物化；git marketplace + 内置 `plugins/`；权限同意（`shared/app-plugins/permissions.ts`）。
- **会话贡献**：`ContributionRegistry` 可向每个 native 会话提供 `skills / commands / agents / hooks / mcpServers`；native 会话按 `pluginMcpServers ∪ userMcpServers`（用户优先）热组合连接。技能渲染带 `Base directory for this skill: <dir>`（`server/providers/native/skill-render.ts`）。
- **指令/上下文**：工作区指令走 durable sourced user message 而不是系统提示词（`.agents/notes/implemented/architecture/2026-12-15-workspace-instructions-as-messages.md`），保持 KV cache 前缀稳定。
- **子进程/权限**：Bash 工具用 Git Bash（Windows 上也是）与 `process-output` / `win32-job` 的截断和杀树；权限 broker；`process.execute` 权限名已经存在但尚无 host API。

缺失的正是 DSH 连接器平台对应的一层：插件注册带 OAuth 的**全局** MCP 服务器、宿主统一的账号注册表与账号 UI、受控的厂商 CLI 执行、固定提交校验的上游技能、以及连接器目录。

## Decision

采用路线 C，新增一层**连接器平台宿主服务**，自底向上四块：

1. **Managed MCP** — 插件注册宿主托管的全局 MCP 服务器；宿主负责 OAuth、token 刷新、状态、会话注入、模型指引。对应 DSH 的 `mcpManager` + `mcp-account`。
2. **Connector accounts** — 一份宿主账号注册表 + 一套宿主渲染的账号 UI（卡片标签、详情页账号区块、开启引导、提示 toast、授权页）。对应 DSH 的 `connectorAccounts` + `ui-connector-account`。
3. **CLI accounts** — 插件注册厂商 CLI（绝对路径、账号操作、准备步骤）；宿主负责串行执行、超时/输出上限、授权链接 host 过滤、运行时上下文注入。对应 DSH 的 `cli-account`。
4. **Upstream skills** — 插件固定上游技能仓库提交；宿主下载、校验、缓存并暴露技能目录。对应 DSH 的 `upstream-skills`。

连接器包本身不写浏览器代码（账号 UI 由宿主渲染），也不直接操作用户的 MCP 配置；MCP 连接器的客户端部分通常为空，CLI 连接器至多带一个可选的设置页。

## Goals

- 官方与第三方连接器插件能通过两条路线接入第三方服务：
  - **MCP 连接器**：厂商托管的 Streamable HTTP / SSE MCP 服务器 + 宿主 OAuth（Linear、Notion、腾讯文档…）。
  - **CLI 连接器**：厂商 CLI 保管登录，CRW 提供受控执行环境、模型指引与技能入口（飞书、钉钉、企业微信、腾讯会议…）。
- 账号状态与操作由宿主统一驱动和呈现；插件只提供厂商文案、账号操作与状态映射。
- 模型可见内容（工具、技能、运行时上下文）在连接器启用/停用、CLI 路径、上游技能就绪时正确变化，且不破坏 KV cache 前缀（不写系统提示词）。
- 复用现有 MCP OAuth 实现、JsonFileStore 共享锁、EffectScope、权限同意、LocalizedText、i18n copy gate；不引入第二套运行时或分发通道。

## Non-goals

- 不改变模型 B（完整信任、非沙箱）与预构建分发；宿主不跑安装/构建脚本。
- 不做 on-demand MCP 工具加载（DSH 的 `load_tools` 目录）；CRW 仍按现有方式把已连接服务器的工具全部暴露。大型工具集（如 225 个工具）的按需加载留给单独设计。
- 不做会话内连接器推荐卡片（DSH 的 `enable_official_plugin`）。
- 不做单服务多账号/多工作区选择器；一个连接器注册在宿主上只有一个账号。
- 不在本次统一用户自建的 MCP 服务器配置；`mcp-config.json` 与管理 UI 保持不变。
- 不内置厂商特定逻辑；厂商细节全部留在连接器包里。

## Architecture overview

```
connector App Plugin (manifest v2, contributes.connector)
├─ service half (in-process)
│   ├─ ctx.mcpServers.register({ server, transport, oauth?, headers? }) ──┐
│   ├─ ctx.cliAccounts.register({ name, cli, prepare?, perform, copy, present, … }) ─┤
│   └─ ctx.upstreamSkills.register({ name, entry, set, skillsDir? }) ─────┤
│                                                                         ▼
│   Host Connector platform
│   ├─ ManagedMcpRegistry ──► session-contribution core source ──► native MCP connections
│   │     └─ ManagedMcpStore (shared OAuth grant store) + OAuth coordinator
│   ├─ ConnectorAccountRegistry ──► WS frames + REST ──► Plugin Center
│   ├─ CliAccountService ──► ManagedProcessRunner + runtime-context source
│   └─ UpstreamSkillsService ──► pinned download/verify/cache ──► SkillRecord.baseDir
└─ client half (optional): settingsPages only
```

所有注册都是插件激活作用域的 effect（`ctx.effect` / activation scope）：插件停用或卸载时注册被撤回，对应 MCP 服务器、账号区块、CLI 上下文和上游技能一并撤下；持久数据（OAuth grant、vendor CLI 登录、已缓存文件）按下面各节规则保留或清理。

## 1. Manifest 与插件 API（`pluginApi ^2.5.0`）

插件 API 版本升到 **2.5.0**（纯增量；旧插件继续工作）。改动文件：`packages/plugin-api/src/types.ts`、`shared/app-plugins/contributions.ts`、`shared/app-plugins/manifest-validator.ts`、`schemas/app-plugin-v2.json`、`docs/plugin-api/*`。

### 1.1 `contributes.connector`

声明这是一个连接器（静态信息，安装前就可在目录中展示；不激活插件也可判为连接器）：

```json
"contributes": {
  "connector": {
    "kind": "mcp",
    "title": { "en": "Linear", "zh": "Linear" },
    "description": { "en": "Connect Linear issues and projects.", "zh": "连接 Linear 的 issue 与项目。" },
    "icon": "assets/icon.svg"
  }
}
```

- `kind`: `'mcp' | 'cli'`，用于目录分组与默认文案。
- `title` / `description`: 可选 `LocalizedText`，缺省回落到插件 manifest 的 `name` / `description`。
- `icon`: 可选，相对插件目录的资源路径，复用现有 `/api/app-plugins/:id/assets/<asset>` 的路径校验与 MIME 白名单。
- 一个插件**最多一个连接器账号**；宿主以 `pluginId` 把账号区块绑定到该插件页。

### 1.2 `PluginCtx` 新增服务

```ts
interface PluginCtx {
  // …现有服务…
  mcpServers: {
    /** 注册一个宿主托管的全局 MCP 服务器；返回句柄并自动创建 mcp:<server> 账号。
     *  需要 mcp.register 权限。 */
    register(entry: ManagedMcpServerEntry): ManagedMcpServerHandle
  }
  cliAccounts: {
    /** 注册一个厂商 CLI 及其账号；返回句柄并自动创建 cli:<name> 账号。
     *  需要 process.execute 权限。 */
    register<Account, OpKind>(entry: CliAccountRegistration<Account, OpKind>): CliAccountHandle<Account>
  }
  upstreamSkills: {
    /** 注册入口技能 + 固定的上游文件集合；需要 skills.upstream 权限。 */
    register(entry: UpstreamSkillRegistration): UpstreamSkillHandle
  }
}
```

账号展示所需的 `copy`（点名服务的文案）是 `LocalizedText`；按钮标签、区块标题等通用词由客户端 i18n 字典按动作类型提供，插件只覆盖服务相关文案（见 §3）。

### 1.3 权限

| 权限 | 含义 | 参数（同意界面展示） |
| --- | --- | --- |
| `mcp.register`（新） | 注册宿主托管的 MCP 服务器并发起其 OAuth 授权 | `{ servers?: string[]; purpose?: string }` |
| `process.execute`（已有权限名，接到新服务） | 通过宿主托管执行器运行厂商 CLI | `{ programs?: string[]; purpose?: string }` |
| `skills.upstream`（新） | 由宿主从固定 commit 下载并安装上游技能文件到技能目录 | `{ repositories?: string[]; purpose?: string }` |

- 沿用 `network.fetch` 的参数归一化/升级比较：参数从宽到窄的更新不需要重新同意，放宽（新增 server/program/repo、去掉列表）触发 `permission-required` 重新同意。
- 未给列表 = 宽授权（同意界面明示）；给了列表则注册内容必须落在列表内，越界在注册时拒绝。
- 权限仍是同意 UX + Host API 门禁，不是安全边界；文档如实说明（与 `shared/app-plugins/permissions.ts` 现有注释一致）。

## 2. Managed MCP：插件托管的全局 MCP 服务器

### 2.1 注册契约

```ts
interface ManagedMcpServerEntry {
  /** 全局服务器名，稳定（工具前缀 mcp__<server>__* 与凭据键都由它派生）。 */
  server: string
  transport:
    | { type: 'http'; url: string }
    | { type: 'sse'; url: string }
  /** OAuth 配置；缺省 = 无认证（只允许静态 headers）。 */
  oauth?: {
    /** 固定凭据键，默认 `mcp-client/<server>`，重装插件后复用授权。 */
    credentialKey?: string
    scopes?: string[]
    clientId?: string
  }
  /** 静态请求头（如厂商要求的租户头）。不得放长期 token；token 走 OAuth。 */
  headers?: Record<string, string>
  /** 展示名，缺省用插件 manifest name。 */
  title?: LocalizedText
}

interface ManagedMcpServerHandle {
  readonly serverName: string
  snapshot(): ManagedMcpServerStatus
  observe(listener: () => void): () => void
  /** 宿主账号 UI 会调用同名操作；句柄主要供插件自身使用（如 check/retry）。 */
  check(): Promise<void>
  retry(): Promise<void>
  dispose(): void
}
```

- **命名与冲突**：`server` 匹配 `/^[a-z][a-z0-9-]{0,31}$/`。官方内置插件可用短名（`linear`）；非内置插件必须带自己的短前缀（`acme-linear`，规则对齐 `contributes.toolServers`）。与用户 `mcp-config.json` 中的服务器、其他托管服务器或 first-party tool server 同名时注册抛错（不静默覆盖）。
- 只接受远程传输（`http` / `sse`）。需要本地进程的接入走 CLI 路线或用户自建 MCP 配置，不在托管 MCP 里再开后门。
- 注册是激活作用域的 effect：自动随插件停用/卸载撤回。

### 2.2 注册表与存储

- **`ManagedMcpRegistry`**（新，`server/mcp/managed-registry.ts`）持有当前 host 上所有插件注册的托管服务器；提供 `toSdkConfig()`、`authFor(name)`、`get(name)`、`status(name)`、`observe()`。与 `McpConfigStore` 并列，不改后者文件格式。
- **`ManagedMcpStore`**（新，`<stateDir>/mcp-connectors.json`，`JsonFileStore`，0o600，共享锁与跨 host 合并在现有 `JsonFileStore` 上复用）只存持久状态，按凭据键/服务器名索引：
  ```ts
  interface ManagedMcpRecord {
    server: string
    credentialKey: string
    oauth?: StoredMcpOAuthState   // 复用 server/mcp-config.ts 的 OAuth 状态类型
    updatedAt: number
  }
  ```
  - 停用/卸载插件保留 grant；重新安装/加载复用。
  - 退出登录删除 tokens/codeVerifier/state，保留动态客户端注册与 discovery 状态（与 DSH 一致：退出登录不撤销厂商侧 token）。
  - 跨 host：沿用 2 s 设置同步；另一个 host 的 `authFor` 读到更新后的 token 即可刷新/重连。

### 2.3 OAuth 协调器

复用 `server/mcp-config.ts` 里已经验证过的 DCR / PKCE / discovery / refresh / invalid-grant 处理，抽出一个同时服务用户配置与托管服务器的协调器：

- 授权尝试由宿主持有（`ConnectorAccountRegistry` 的 operation）：`startAuthorization(server)` 返回 `authorizationUrl`；`cancelAuthorization(operationId)` 中止；`finish(code, state)` 落库 tokens 并触发一次轻量探测。
- 回调路由：`/api/connectors/oauth/callback?server=<name>`（与现有 `/api/mcp-config/oauth/callback` 相同的 state 校验与结果页；不混入用户配置路由）。redirect 地址同现有实现绑定 Host 回环地址。
- token 刷新：`authFor(name)` 返回 `OAuthClientProvider` 并在保存时按字段 patch 共享 store（只写 `oauth`，不整条覆盖），避免与用户编辑或其他 host 的并发写冲突。
- 授权完成/退出后：更新账号状态；对已挂载该服务器的 live 会话调用 `SessionManager.reconnectMcpServer`（已有能力）让 token 立即生效，失败仅记录日志，下一次 spawn 自然使用新 token。

### 2.4 状态（账号视图与服务端连接解耦）

`ManagedMcpRegistry` 维护 host 级状态：`pending | connected | needs-auth | failed | disabled`。来源：

- 注册时及 `check()`/`retry()` 时用类似 `testMcpConnection` 的轻量 `Client` 握手探测（带 `authFor` provider；连接后立即关闭，不 listTools）；
- 无 grant 且配置了 OAuth 时直接是 `needs-auth`，不发起网络请求；
- 授权成功 / 退出登录后立即更新。

它与每个会话自己的 `NativeMcpConnections` 状态是两回事：账号 UI 看 host 状态，工具是否可用看会话连接（live 会话在注册/授权变化后按 §2.5 刷新）。

### 2.5 会话注入

托管服务器以**宿主内置会话贡献源**进入会话，而不是写用户的选择列表：

- 在 `ContributionRegistry` 注册一个 core source（`id: 'core:connectors'`，`trust: 'core'`，`kinds: ['mcpServer']`），`list()` 返回 `{ namespace: '', mcpServers: registry.toSdkConfig() }`；`ManagedMcpRegistry` 变化时触发该源的刷新通知。
- 效果：现有 native 会话组合（`pluginMcpServers ∪ userMcpServers`，用户配置同名优先）和 `applyComposedMcpServers()` 的热替换全部复用；连接器一旦启用并对所有会话可用（对齐 DSH “连上后整个 Host 的会话都能用”），不需要用户在新建会话对话框里勾选；`session.mcpServerNames` 元数据保持只含用户选择，不被污染。
- 配置由宿主生成、**不含 token**：`{ type, url, headers }`；认证一律走 `authFor(server)` 的 OAuth provider（`NativeMcpConnections.openConnection` 已优先使用 authFor），这样 token 刷新不会改变 contribution 快照、不触发整表重连。
- 停用/卸载插件 → 源返回空 → live 会话移除该服务器工具；dormant 会话下次 spawn 不含它。
- 不在用户「设置 → MCP」列表里出现，也不可编辑/删除（它的生命周期属于插件）。会话工具摘要若需要展示托管服务器，另加只读投影（实现阶段可选项）。

### 2.6 模型指引

对每个已激活的连接器，宿主生成一段稳定指引（不随账号连接状态变化），通过 §5.3 的运行时上下文通道进入模型历史，而不是改系统提示词：

```markdown
Tools named `mcp__linear__*` come from the Linear plugin. In user-facing replies, call it the Linear plugin, not MCP.
If no `mcp__linear__*` tool appears in your tool list, Linear is not connected yet; ask the user to connect it on the Linear plugin page in Plugins.
```

- 文本由宿主从 `contributes.connector.title`（无则 manifest name）与注册的 server 名生成；插件不需要、也不能注入任意系统提示词。
- 服务器握手自带的 `instructions` 仍由现有 `# MCP Server Instructions` 机制呈现。

## 3. Connector accounts：账号注册表与宿主 UI

### 3.1 账号模型

`ConnectorAccountRegistry`（新，`server/connector-accounts/registry.ts`）是 host 上唯一的账号状态与操作入口。每个账号：

```ts
interface ConnectorAccountEntry {
  key: string                 // 'mcp:<server>' | 'cli:<name>'
  pluginId: string            // 绑定到 Plugin Center 的插件页与卡片
  view: ConnectorAccountView  // 由来源维护
  operation?: ConnectorOperation
}

interface ConnectorAccountView {
  phase: 'checking' | 'connecting' | 'connected' | 'disconnected' | 'unavailable'
  /** 插件提供的点名/原因文案（LocalizedText）；通用状态词由客户端字典提供。 */
  detail?: LocalizedText
  /** 阶段细分，用于客户端选通用文案（如 'expired' | 'failed' | 'waiting-browser'）。 */
  reason?: string
  buttons: ConnectorAccountButton[]
  /** 开启引导中的“连接”启动哪个操作；缺省无引导。 */
  activation?: { operation: string }
}

interface ConnectorAccountButton {
  id: string
  action: { kind: 'start'; operation: string } | { kind: 'cancel' } | { kind: 'open-auth' }
  /** 覆盖默认动作文案（LocalizedText）；缺省由客户端按动作/阶段取字典。 */
  label?: LocalizedText
  confirm?: LocalizedText
  disabled?: boolean
}

interface ConnectorOperation {
  id: string
  operation: string           // 如 'connect' | 'sign-in' | 'sign-out' | 'check' | 'retry'
  phase: string               // 插件阶段名（用于可取消判断与展示）
  authorizationUrl?: string   // 已由宿主校验的 HTTPS 授权页
  startedAt: number
  status: 'running' | 'done' | 'cancelled' | 'failed'
  /** 失败：插件文案 + 不翻译诊断（CLI 的 command / exit code）。 */
  failure?: { message?: LocalizedText; diagnostics?: string[] }
  /** 成功提示（LocalizedText）。 */
  notice?: LocalizedText
}
```

规则：

- 每个账号同一时间最多一个进行中的 operation（Host 持有，离开页面不取消）。
- 新浏览器连接不逐浏览器触发检查；检查由插件激活（一次）、显式 `check`/`retry` 操作、授权完成后或状态失效时触发（比 DSH 的每浏览器检查更克制）。
- 操作启动后异步运行；失败的异常信息和 CLI 原始输出**不进日志、不进 UI**（可能含凭据），UI 只显示插件文案与 `diagnostics`（如 `lark-cli auth login`, `exit 3`）。
- 账号注册通过两个内置适配器完成：
  - **MCP 适配器**（`ManagedMcpRegistry` 自动注册）：`needs-auth`（无过期理由）→ `disconnected` + `start:connect`；过期/不匹配/被拒 → `disconnected` + `start:connect`（文案“重新连接”）；授权尝试进行中 → `connecting` + `cancel`/`open-auth`；`connected` → `connected` + `start:sign-out`（带确认）与 `start:connect`（重新授权）；服务器失败 → `unavailable` + `start:retry`（仅在重启可恢复时）。共享文案由客户端字典提供，插件 `copy` 只提供点名文本（如连接按钮、退出确认）。
  - **CLI 适配器**（`ctx.cliAccounts` 自动注册）：由插件的 `present(view, text)` 把自身账号状态映射为上面的 `ConnectorAccountView`（DSH 的 `present` 模式）；`operations()` 列出可用操作。

### 3.2 插件侧 CLI 账号注册

```ts
interface CliAccountRegistration<Account, OpKind extends string> {
  name: string                          // 前缀：日志、上下文条目 id
  cli: {
    product: string
    program: string                     // 模型按名运行时的名字
    executable: string | (() => string) // 绝对路径（可随 prepare 就绪后解析）
    scripts?: boolean                   // 技能脚本会按名调用 program
  }
  prepare?: {                           // 检查账号之前先准备（如下载 CLI/技能）
    phase: string
    unprepared: Account
    ready(): boolean | Promise<boolean>
    run(signal: AbortSignal): Promise<void>
  }
  account: Account                      // 初始账号状态
  check: OpKind                         // 检查账号的操作 kind
  cancellable: OpKind[]                 // 可取消的操作/阶段
  authorizationHosts: string[]          // 授权链接允许的 host（小写 ASCII / punycode）
  perform(kind: OpKind, control: CliAccountControl<Account>, signal: AbortSignal): Promise<void>
  operations(text: LocalizedText): Array<{ kind: OpKind }>
  copy: ConnectorAccountCopy            // 区块标题、引导、各状态/操作文案（LocalizedText）
  present(view: { account: Account }, text: LocalizedText): ConnectorAccountView
}
```

`control` 提供：`run(command, args, opts)`（受控执行）、`stage(phase)`（撤回旧授权链接并切换阶段）、`offer(url)`（提交授权链接，宿主校验后返回是否接受）、`publish(account)`（替换账号状态）。

### 3.3 传输：REST + WS 帧

- REST（挂 `/api/connector-accounts`，与 app-plugin 路由同样的请求守卫）：
  - `GET /` → `{ accounts: ConnectorAccountClientEntry[] }`
  - `POST /:key/operations` `{ operation }` → `{ operationId }`（立即返回；运行中/未知操作/不允许的操作返回 4xx）
  - `POST /:key/operations/:operationId/cancel` → `{ ok: true }`（仅在 `cancellable` 阶段有效，否则忽略）
  - `POST /:key/check` → 触发一次无 UI 的检查（可选）
- WS（定义在 `shared/ws-protocol.ts`，客户端绑定 `src/ws-types.ts`；像现有 app-plugin 帧一样是连接时下发的快照 + 变更帧，不进历史环）：
  - `connector-accounts-snapshot { accounts }`
  - `connector-account-changed { account }`
- `ConnectorAccountClientEntry` 就是 §3.1 的 view/operation/failure（全部文案为 `LocalizedText` 或客户端字典键），外加 `key`、`pluginId`、`updatedAt`。
- 发起浏览器跟踪：客户端本地记住自己 `POST` 返回的 `operationId`；当该账号的 WS 条目出现同一 operation 且首次带 `authorizationUrl` 时，在新标签页打开一次（也可由用户点“打开授权页面”重开）；operation 结束时仅在该浏览器显示成功提示或共用失败提示。其他浏览器只看到状态，不自动弹页。

### 3.4 客户端呈现

共用文案进客户端 i18n 字典（`src/i18n`，走 `useT`，受 `verify:i18n-copy` 门禁）；插件文案走 `LocalizedText` + `useLocalizedText`。通用字典键覆盖：检查中、连接中、已连接、未连接、需要重新连接、暂时不可用、连接、重新连接、退出登录、取消、重试、打开授权页面、授权未完成请重试、排障信息等。只有 en / zh 两套语言。

1. **Plugin Center 卡片**（Installed 与 Connectors 页签）：连接器且已启用时，在名称旁显示状态徽标（未连接 / 连接中 / 已连接 / 需要重新连接 / 不可用）；未启用不显示。
2. **插件详情页账号区块**：连接器插件详情页最上方（Components 等区块之前）插入 `ConnectorAccountSection`，显示标题、状态、说明、按钮（带确认的按钮先弹确认）、失败文案 + 诊断项、运行中禁用按钮。插件停用时区块不存在（要退出登录需先重新启用）。
3. **开启引导**：已启用且 `disconnected` 且 view 给了 `activation` 时，在详情页顶部显示引导条（如“连接 Linear”），点击启动该操作；进入连接中/已连接或不可用后自动消失。从 Connectors 页签安装/启用后直接打开详情页，引导立即可见。
4. **Connectors 页签**（Plugin Center 新增第四个 pane，顺序：已安装 | 连接器 | 发现 | 工具服务器）：
   - 列出所有连接器：已安装的连接器插件（manifest 含 `contributes.connector`）+ 来自各 marketplace 目录、声明了 connector 的未安装条目。
   - 行内容：图标、名称、简介、账号徽标、开关（已安装）或**安装**按钮（未安装，走现有 marketplace 安装流程）、点击打开详情页或未安装详情（可先展示 manifest 中的标题/描述/图标）。
   - 为支持安装前展示，扩展 `server/app-plugins/marketplace-parser.ts` 与 `AppPluginMarketplacePlugin`：目录解析时读取同目录 `crw-plugin.json`，带上可选的 `connector: { kind, title?, description?, icon? }` 元数据（本地文件读，不影响安装校验与来源钉定）。
5. **MCP 设置页不变**：用户自建 MCP 服务器仍在那里管理；托管连接器服务器不出现、不可编辑。

## 4. CLI accounts：受控厂商 CLI

### 4.1 命令执行器 `ManagedProcessRunner`

替代插件直接 `child_process` 的受控路径（插件仍是受信 in-process 代码，这层是统一限额与审计，不是沙箱）：

- `spawn` 不用 shell；`windowsHide: true`；可执行文件必须是绝对路径且通过存在性/可执行校验，不搜索 PATH；不向子进程注入 CRW 的 `authToken` / `baseUrl`（沿用 Bash 工具的环境纪律）。
- 每个注册同一时间只执行一个操作；操作由 Host 持有；`AbortSignal` 触发时杀进程树（复用 `win32-job.ts` / `killTree`），并等待退出。
- 超时：普通命令 `cliCommandTimeoutMs`（默认 30 000 ms，含查找可执行文件）；`awaitsUser` 命令最多 10 分钟（固定）。超时/信号/启动失败/输出超限均以异常结束操作，报告给 UI 的退出码为 `null`。
- 输出上限：stdout 保留最多 1 MiB，stderr 保留最后 4 KiB（按 UTF-8 字节、字符边界截断）；读到管道关闭或进程退出后最多再读 2 秒；超出 stdout 上限视为异常。
- 行回调 `onLine`：与 Node readline 一致识别 `\n`、`\r\n`、`\r`，用于从进度重绘的输出中逐行提取授权链接；未结束的尾段在退出时送达；超长行整行跳过。
- 返回值：`{ exitCode, stdout, stderr }` 只交给插件的 `perform`；插件负责解析。失败结果对外（UI/日志）只暴露 `{ command, exitCode }`，绝不记录/转发原始输出与异常信息。

### 4.2 授权链接过滤

`control.offer(url)` 仅接受：HTTPS、无 userinfo、host 属于注册声明的 `authorizationHosts` 或其子域名（规范化为小写 ASCII / punycode 后比较，子域名匹配同 DSH 语义）；返回是否接受。未接受的 URL 不进 operation，UI 不会打开。客户端打开授权页前再次确认是 HTTPS 或回环 HTTP。

### 4.3 操作与准备步骤

- `check` 是打开插件页/激活后用于刷新账号的操作；没有进行中的操作时允许 `check`。
- `prepare`：`ready()` 为 false 时，每次 `check` 先进入 `phase` 并执行 `run(signal)`，成功后进入检查；`run` 失败则账号变为 `unprepared`，操作失败且不执行 `perform`；`phase` 在 `cancellable` 中时插件页可取消（signal 中止、账号回到 `unprepared`）。`ready()` 为 true 时跳过 `run`；下一次检查会再次尝试（重试即重新下载）。
- 释放（停用/卸载）时取消进行中的操作、中止运行的命令与准备步骤，等待进程退出后完成。

### 4.4 运行时上下文注入

注册的 CLI 就绪（`prepare` 未设置或 `ready()` 为 true）期间，宿主为每个注册生成一条必需的运行时上下文条目（文本由宿主模板生成，不做变量插值）：

```markdown
Feishu CLI: run `lark-cli` by its absolute path "<executable>"; the bare name may resolve to another installation or to none.
Scripts in the Feishu skill call `lark-cli` by name; prefix only the commands that run them with PATH="<executableDir>:$PATH", and never export PATH or run `lark-cli` by name yourself.
```

- 第二行只在 `cli.scripts` 为 true 时出现。
- CRW 的 Shell 工具在所有平台（含 Windows）都是 Git Bash，因此统一用 POSIX 写法；Windows 上路径用正斜杠形式写入文本，确保 Git Bash 可直接使用。
- 文本**不随账号登录状态变化**；只在 CLI 就绪/失效、插件启用/停用、路径变化时更新上下文（见 §5.3）。
- 模型仍可能不按绝对路径运行 CLI；这是指引而非强制（同 DSH 限制）。

### 4.5 账号持久化

厂商 CLI 自己保存登录（`~/.lark-cli`、`~/.dws`、系统钥匙串等），CRW 不读写、不迁移这些凭据；因此 CRW 里的登录/退出与用户自己终端共用同一登录态（在插件 README/详情中如实说明）。`DSH_HOME` 之类的状态目录迁移不影响它们。

## 5. Upstream skills 与模型上下文

### 5.1 `ctx.upstreamSkills.register`

```ts
interface UpstreamSkillSet {
  repository: string     // 'owner/repo'
  commit: string         // 完整 40/64 位提交号
  directory: string      // 仓库内目录
  exclude?: string[]     // 排除的相对路径
  license: string        // 必须保留的许可证文件（如 'LICENSE'）
  bytes: number          // 保留文件总字节上限
  sha256: string         // 保留文件内容摘要（见下）
}

interface UpstreamSkillRegistration {
  name: string                        // 提供方名、缓存目录名、日志前缀
  entry: string                       // 插件包内入口 SKILL.md 的绝对路径
  set: UpstreamSkillSet
  skillsDir?: string                  // 配置覆盖：已按仓库路径准备好的本地目录，设置后不下载
}

interface UpstreamSkillHandle {
  readonly directory: string | undefined
  installed(): boolean
  install(signal?: AbortSignal): Promise<void>
  /** 入口技能记录（未安装时返回 null）：scope 'plugin'、path=entry、baseDir=directory。 */
  entrySkill(): SkillRecord | null
  dispose(): void
}
```

- 插件声明的 `contributes.contributionSources`（`kinds` 含 `'skill'`）在 `list()` 中返回 `[handle.entrySkill()]`（就绪后）；依赖现有 `ctx.contributions` 的会话技能目录与热刷新。入口技能正文按仓库路径引用上游文件（如 `skills/<name>/SKILL.md`）；模型用文件工具按 baseDir 读取子指南。
- **`SkillRecord.baseDir?: string`**（核心小扩展，`shared/skills.ts`）：供贡献来源指定技能的基础目录；`renderNativeSkillBody` 在 `baseDir` 存在时用它替代 `dirname(path)` 输出 `Base directory for this skill: …`。这使入口文件留在插件包、子指南文件在缓存目录成为可能。

### 5.2 下载、校验与发布

- 下载 URL：`<prefix>/<repository>/tar.gz/<commit>`；前缀由宿主配置 `connectorUpstreamSkillUrls` 顺序尝试（默认 `['https://codeload.github.com']`），每个前缀有一个总时限 `connectorUpstreamSkillTimeoutMs`（默认 120 000 ms）。
- 使用与 `server/safe-dns.ts` 同等的 HTTPS 直连 + 验证 IP 固定（防 DNS rebinding），仅 HTTPS、无 URL 凭据/查询串；失败或超时换下一个前缀，插件卸载立即停止。
- 归档校验（拒绝而非降级）：任一路径含空段、`.`、`..` 或反斜杠；条目不在唯一顶层目录下；保留路径是链接或重复；保留文件超过 `bytes`；没有许可证文件。只保留 `directory` 下除 `exclude` 外的普通文件和 `license`，保持仓库路径。
- 摘要：按保留文件路径排序，对每个文件的 `path`、字节长度、内容做哈希（与 DSH 同法，GitHub 归档压缩字节不稳定所以不哈希压缩包）。校验通过前保留文件只在内存中；写入同一父目录下的暂存目录，校验后原子 rename 发布；另一个 host 已先发布的目录保留。
- 缓存位置：`<stateDir>/app-plugins/data/<pluginId>/upstream-skills/<name>/skills-<摘要前 16 位>/`。`skillsDir` 设置时直接使用该目录（不是目录则注册抛错，之后被移除则 `install` 抛错）。
- 旧摘要清理：本次注册的摘要第一次在目录中就位时（加载时已在位或下载完成后）后台删除同级的其他 `skills-*`，失败记警告留待下次；不删除 `skillsDir` 及同级目录。
- 供应方只在目录存在时列出入口技能（来源 `plugin` / 只读）；发布后使技能目录失效（调用 `ctx.contributions.refresh()` 或等价通知）。并发 `install()` 共享一次下载；任一方 signal 中止即停止该次下载。
- 权限：`skills.upstream`；参数 `repositories` 给出时必须与 `set.repository` 匹配。

### 5.3 运行时上下文通道（模型可见，KV cache 安全）

新增一条与工作区指令同构的 durable sourced user message 通道，用于宿主生成的连接器上下文：

- 内容：活动的 MCP 连接器指引（§2.6）+ 就绪 CLI 的路径条目（§4.4），合并为一个快照。
- 载体：session log 持久化的 `user/message`，带专用来源（如 `{ kind: 'runtime-context' }`）；在 transcript 读取路径投影为 `null`（不可见、不参与前端渲染/搜索），但历史回放保留；按指令控制器的模式做基线/替换/移除对账，状态由历史本身恢复（压缩/恢复/fork 后自动重发基线）。
- 注入时机：轮次顶部 drain 时若快照与历史基线不同，追加一条消息（追加在尾部，不改系统提示词前缀）；插件激活/停用、CLI 就绪/失效、技能安装状态变化触发下次 drain 重读。
- 不包含任何会随登录/授权状态变化的文字，保证同一连接器状态下的文本稳定。

## 6. 生命周期、持久化与多 host

- **注册 = effect**：`mcpServers.register` / `cliAccounts.register` / `upstreamSkills.register` 通过插件的 EffectScope 绑定；插件停用/卸载/重载时撤回，相关 MCP 服务器与此前注入的会话贡献随之刷新，CLI 操作取消并杀进程树，上游技能供应方撤下。
- **保留的数据**：停用/卸载插件保留：托管 MCP 的 OAuth grant（`mcp-connectors.json`，按固定 credential key；重装复用，要删授权需在插件启用期间退出登录或手工删除记录）；厂商 CLI 自己的配置/登录；已下载的 CLI 与上游缓存留在插件数据目录（`deleteData` 卸载选项会清掉插件数据目录、secrets、缓存，但不清 OAuth grant）。
- **host-local vs shared**：插件 desired/启停/授权、`mcp-connectors.json`、插件 data/secrets 共享；每 host 自己的激活/注册表/操作状态/WS 帧独立；`SettingsStoreKind` 增加 `'connectors'`，2 s 设置同步推送 `mcp-connectors.json` 变更，另一端 `authFor` 与账号状态刷新。
- **两个 host 的并发操作**：各 host 的账号操作在各自进程里串行；对同一服务器同时发起授权是允许的，靠 `state` 校验与字段 patch 合并；同一时刻只建议一个浏览器操作，但不做跨进程锁。
- **关闭与崩溃**：host 关闭时释放所有注册、中止 CLI 进程与 OAuth 探测；进程退出时已登记的 OAuth 客户端注册保留（同 DSH 已知限制）。

## 7. 安全与失败语义

- 信任模型不变：插件仍是 in-process 完整信任程序；上述权限、网络 broker、执行限额、链接过滤是统一入口与同意 UX，不是沙箱。文档不得把它们描述成安全边界。
- 凭据：OAuth token 只存在 `mcp-connectors.json`（0600，共享锁），从不下发浏览器、不进日志/会话日志/导出；CLI 凭据由厂商 CLI 自己保管，CRW 只保留解析后的账号状态（用户名等显示用信息不进日志）。
- 失败输出脱敏：CLI 失败只对外给命令名与退出码；原始 stdout/stderr 与异常信息只在插件 `perform` 内部可见。
- 授权页：CLI 链接经 host 白名单过滤；OAuth 授权 URL 来自服务器元数据或管理端配置，回环回调限 Host 本机浏览器（沿用现有 MCP OAuth 的限制并在连接器限制中写明）。
- 本地命令：CLI 由 `ManagedProcessRunner` 启动，不经 shell；上游技能文件不可执行（不保留权限位），下载内容先验摘要再落盘；插件自己下载的二进制（如厂商 CLI release）由插件负责固定版本与校验和，host 不额外背书（model B 如实说明）。

## 8. 实施锚点

| 模块 | 新增 / 修改 |
| --- | --- |
| 契约与权限 | `packages/plugin-api/src/types.ts`、`shared/app-plugins/{contributions,permissions,manifest-validator}.ts`、`schemas/app-plugin-v2.json`、`docs/plugin-api/*` |
| 插件运行时 | `server/app-plugins/runtime-v2/{types,host-services,pool}.ts`（注入新服务与依赖，effect 绑定）、`server/app-plugins/app-plugin-manager.ts`（组装与依赖） |
| Managed MCP | 新 `server/mcp/managed-registry.ts`、`server/mcp/managed-store.ts`、`server/mcp/oauth-coordinator.ts`；改 `server/mcp-config.ts`（抽 OAuth 共用逻辑）、`server/providers/default-providers.ts` / `server/bootstrap.ts`（`authFor` 合并用户与托管存储）、`server/mcp-routes.ts` 或新 `server/connector-oauth-routes.ts`（回调）、`server/session-contributions`（core source）、`server/session-manager.ts`（授权后重连） |
| Connector accounts | 新 `server/connector-accounts/`（registry、adapters、routes）；改 `shared/ws-protocol.ts`、`shared/settings-sync.ts`（`'connectors'`）、`src/ws-types.ts`、`src/hooks/useWsHub.ts`、`server/app.ts`（挂路由）。账号快照/变更帧与现有 app-plugin 状态帧同一类：连接时快照、变更广播，不进会话历史/转写系统消息 |
| CLI accounts | 新 `server/connector-cli/`（service、process-runner、runtime-context）；改 `server/providers/native/`（runtime-context 控制器、消息来源投影、日志事件） |
| Upstream skills | 新 `server/upstream-skills/`（service、archive 校验、下载）；改 `shared/skills.ts`、`server/providers/native/{skills,skill-render}.ts`（`baseDir`） |
| 客户端 | `src/components/PluginCenter/{PluginCenterPage,PluginCard,PluginDetail}.tsx`、新 `ConnectorPane.tsx` / `ConnectorAccountSection.tsx`、账号 store hook、`src/i18n` 字典、`server/app-plugins/marketplace-parser.ts`（目录 connector 元数据）与 `shared/app-plugins/marketplace.ts` |
| 配置/文档 | `server/config.ts`、`CONFIG.md`（`connectorUpstreamSkillUrls`、`connectorUpstreamSkillTimeoutMs`、`connectorCliTimeoutMs`）、`.agents/docs/{plugins,native-provider,ws-rest-protocol}.md`；实现时落 `.agents/notes/implemented/architecture/` 决策记录 |

## 9. 分阶段实施

每阶段可独立合并、可测，前阶段不依赖后阶段：

1. **Phase 0 — 契约与门禁**：manifest `contributes.connector`、API 类型、权限及参数归一化/升级、schema 校验、`pluginApi 2.5.0`、空实现的服务占位（未授权时抛错）；文档骨架。
2. **Phase 1 — Managed MCP + OAuth**：注册表、共享 store、OAuth 协调器与回调、状态探测、会话 core 贡献源、`authFor` 接线、授权后重连、账号 MCP 适配器、`ctx.mcpServers.register`；用 fixture 连接器插件 + 回环 OAuth 测试服务器验证。
3. **Phase 2 — 账号注册表 + Plugin Center UI**：WS 帧与 REST、客户端 store、卡片徽标、详情页账号区块、开启引导、Connectors 页签（含 marketplace 目录 connector 元数据）、提示 toast；客户端组件测试。
4. **Phase 3 — CLI accounts + 运行时上下文 + Upstream skills**：受控执行器（超时/上限/行回调/杀树/授权链接过滤）、CLI 注册与 `prepare`、运行时上下文通道（含 MCP 指引上移）、上游技能校验/缓存/`SkillRecord.baseDir`；fixture CLI 连接器测试。
5. **Phase 4 — 官方连接器与文档**：选首批连接器（MCP：如 Linear / Notion；CLI：如飞书 / 钉钉）迁入 `plugins/` 并加入 `BUNDLED_PLUGIN_IDS`；补 `docs/plugin-api`、`CONFIG.md`、`.agents/docs` 与 agent note。

## 10. 测试与验证要点

- 单元：注册表冲突/命名规则、OAuth 协调器（复用现有 mcp-config 测试夹具：回环 OAuth 服务器 + PKCE/state）、共享 store 并发 patch、账号状态机与 operation 生命周期、进程执行器（超时、1 MiB 截断、`\r` 行、取消杀树、无 shell）、归档校验（拒绝路径穿越/链接/超限/缺 LICENSE、摘要计算）、`SkillRecord.baseDir` 渲染、runtime-context 控制器的基线/替换/移除与 transcript 隐藏。
- 集成：native 会话注入（live 注册/注销、授权后重连、用户同名服务器优先）、跨 host store 同步、插件停用清理。
- 客户端：带假账号 store 渲染卡片徽标、详情账号区块、确认框、失败诊断、开启引导与 toast；`verify:i18n-copy` 保持门禁。
- 浏览器/端到端：fixture 连接器完成一次 OAuth 授权与一次 CLI 登录/取消（用假 CLI 脚本），插件停用后工具与区块消失。

## 11. 已知限制与延期

- OAuth 回调在 Host 回环地址，因此远程访问 Web Host 时无法完成授权（继承现有 MCP OAuth 限制）。
- 停用插件后无法退出登录（需重新启用或手工删记录）；退出登录不撤销厂商侧 token（厂商无撤销端点时）。
- 无 on-demand MCP 工具加载；大型服务器（如 225 个工具）的提示词开销照旧。
- 无单服务多账号/工作区选择；一个连接器一个账号。
- 上游技能换固定提交后首次加载需要访问 GitHub 或配置的镜像；多 host 同时发布/清理同一插件旧摘要的竞态与 DSH 相同，记录为已知限制。
- 厂商 CLI 的平台支持由厂商决定；插件需在 README/详情中如实说明（如仅 macOS/Windows x64）。
- Linux 上没有桌面 host 时仍可由 Web host 运行 CLI 连接器，但厂商 CLI 的平台包是否可用取决于插件自身的解析逻辑。
