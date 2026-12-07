# Git 能力层与 Tool Provider 插件架构

> 状态：Phase A–H 已实现（Phase H 于 2026-12-07 收口，见文末实现记录）；Phase F 默认入口已切到 `git-panel` 插件、核心 GitPanel 已删除；Phase G 的开发者 SDK / schema / 文档 / 诊断已落地（含 `@claude-react-web/plugin-client`）
> 日期：2026-12-02
> 范围：Git 服务拆分、完整 Host API、通用 Tool Provider 插件、`git-tools` 插件化、GitPanel 独立化
> 非目标：把 Git 执行本身搬进插件；给插件暴露 `runGit`；本期实现所有代码
>
> 边界：本设计覆盖现有核心 Git 能力面（`server/git.ts` + Git HTTP 路由）。核心尚未实现的 `merge` / `rebase` / branch delete 等 verb 不凭空新增；后续按同一 operation registry 扩展，不需要改插件 API 形状。

## 0. 核心结论

1. **Git 执行留在核心，插件只提供工具面。**
   `server/git.ts` 拆成 `GitService`（纯领域层）和 `GitGateway`（会话/权限/确认/广播编排层），但不把 Git 执行搬进插件。GitPanel、HTTP、Agent 工具、第三方插件全部复用同一套服务。

2. **`git-tools` 变成 bundled Tool Provider 插件，不再是静态 first-party 注册。**
   插件 id 为 `git-tools.claude-react-web`，贡献的 MCP server id 继续叫 `git-tools`，因此 `mcp__git-tools__git_status` 等 FQN 完全不变。

3. **GitPanel 是独立的 client-only UI 插件。**
   `git-panel.claude-react-web` 只消费 session-scoped HTTP API，不依赖 `git-tools`；禁用 `git-tools` 后面板照常工作，禁用 GitPanel 后 Agent 的 Git 工具照常工作。

4. **Host API 不是“补 11 个写操作”，而是完整 Git 能力面。**
   所有现有 `server/git.ts` 的用户级能力都进入 `SessionGitApi`，按 read / index / commit / stash / branch / sync / worktree 分组，方法级类型、统一错误、统一 operation 元数据。

5. **权限、确认、广播、MCP 注解、审计由同一份 operation registry 派生。**
   不再允许 HTTP 路由、`app-tools.ts`、GitAdapter 各写一套 stage/commit 规则。加一个 Git 操作只改一处元数据，所有面自动获得权限、确认和刷新行为。

6. **Tool Provider 是通用插件能力，不是 Git 特例。**
   任何 service 插件都可以通过 `ctx.tools.register()` 贡献一个或多个 MCP tool server；`git-tools` 只是第一个 bundled 使用者。

7. **Tool Provider 生命周期用 lease 管理，失败关闭。**
   插件禁用、卸载、激活竞态、HMR 重载时，旧 tool server 立即失效；即使 SDK 侧还留着旧 server 对象，handler 也会拒绝执行。

8. **开发者体验是一等目标。**
   提供 `@claude-react-web/plugin-api`、`plugin-testkit`、脚手架、manifest JSON Schema、完整示例和 Plugin Center 诊断面板。

---

## 1. 为什么这样分层

### 1.1 Git 执行不能搬进插件

`server/git.ts` 不只服务 Agent 工具，还被这些核心路径使用：

- session 生命周期：worktree 创建/清理、`tryCaptureGitHead`、`tryCaptureRepoRoot`
- HTTP：`/api/git/*` 与 `/api/sessions/:id/git/*`
- native provider：worktree port、repo root 探测
- snapshot/shadow-git：底层 `runGit`
- first-party git tools：当前 `app-tools.ts`

如果把 Git 执行搬进 `git-tools` 插件，会出现：

- GitPanel 依赖 `git-tools` 才能工作，违背独立启停；
- HTTP 路由和 session 生命周期要跨插件调用，核心启动顺序变复杂；
- 两套 Git 实现或一个“插件必须存在”的隐性核心依赖；
- 插件的 `process.execute` 权限与 Git 安全边界混在一起。

因此拆分的是**服务层与传输层**，不是把服务所有权交给插件：

```text
GitPanel (client) ──HTTP──┐
Agent ──MCP── git-tools ──┼── GitGateway ── GitService ── git executable
第三方插件 ──ctx.git──────┘
```

### 1.2 Tool Provider 是“能力面插件”，不是“服务插件”

`git-tools` 插件不实现 Git，它只做三件事：

1. 声明一个 MCP tool server（`git-tools`）；
2. 定义工具名、schema、注解和 handler；
3. handler 调用 `ctx.git`（已绑定 session 的 Host API）。

这样 `git-tools` 可以独立启停、独立安装、独立做权限同意，而 Git 服务仍然是核心不变量。

---

## 2. 目标分层

### 2.1 服务端分层

```text
server/git/
  exec.ts          # isGitAvailable / runGit / trimGitErrorOutput，核心私有
  errors.ts        # GitError + 错误码
  service.ts       # 纯领域操作，不依赖 Hono / HttpError / SessionManager
  operations.ts    # operation id → service method / 权限 / 确认 / 刷新范围
  locks.ts         # 按 repo 串行化写操作
  gateway.ts       # session 绑定、权限、确认、审计、写锁、广播
  index.ts
server/git.ts      # 兼容 facade，逐步 re-export server/git/index.ts
```

`GitService` 的约束：

- 入参只接受 repo cwd + 已校验的领域参数；不接收 session、plugin、HTTP 对象；
- 抛 `GitError`，不抛 `HttpError`；
- 不调用 `broadcastGitStatusChanged`，不做权限判断，不做 `confirm` 判断；
- 不导出 `runGit` 给插件；`runGit` 只允许核心内部模块使用；
- 保留现有 `validateRepoRelativePath`、`validateBranchName`、commit message 上限、路径数量上限等安全行为。

`GitGateway` 的职责：

- 从 `sessionId` 解析 `cwd`，插件不能自己传 cwd；
- 按 principal 做权限断言；
- 按 operation 元数据做 confirm 断言；
- 写操作进入 `GitWriteQueue`；
- 写成功后按 `refresh` 范围抓 snapshot；
- 调 `GitChangeSink` 广播；
- 写审计事件；
- 把 `GitError` 返回给 surface adapter，由 HTTP/MCP 各自映射。

### 2.2 传输面

| Surface | 入口 | 权限来源 | 确认来源 |
|---|---|---|---|
| GitPanel / HTTP | `/api/sessions/:id/git/*` | 应用登录态 | 请求体 `confirm: true` |
| Agent MCP | `mcp__git-tools__*` | 插件 `git.*` 权限 + MCP `canUseTool` | MCP 工具审批；handler 内显式 `confirm` |
| 第三方插件 | `ctx.git.forSession(id)` | manifest `git.*` operations allowlist | 方法参数 `confirm` |
| 旧 HTTP read | `/api/git/*?cwd=` | 应用登录态 | 无（只读） |

GitPanel 不走 `ctx.git`：client 插件没有 server `PluginCtx`。它走 session-scoped HTTP，并由 `@claude-react-web/plugin-client` 提供 typed client。

---

## 3. 完整 Git Host API

### 3.1 开发者看到的形态

```ts
const git = ctx.git.forSession(sessionId)

const status = await git.status()
await git.stage({ paths: ['src/App.tsx'] })
await git.commit({ message: 'fix: composer slot' })
await git.branchCreate({ name: 'feat/git-panel', checkout: true })
```

Tool provider 的 handler 不需要自己 `forSession`，调用上下文已经绑定：

```ts
async handler(args, ctx) {
  const r = await ctx.git.stage({ paths: args.paths })
  return ok(`staged ${args.paths.length} file(s)`, r.snapshot)
}
```

设计要点：

- **session-bound façade**：`forSession(sessionId)` 之后每个方法不再重复传 session；
- **方法级类型**：不再用 `read(sessionId, op: 'status'|'diff'|'log')` 这种字符串 union；
- **统一对象参数**：所有方法用 object 参数，便于扩展可选字段；
- **统一返回**：读返回 DTO，写返回 `{ data, snapshot }`；
- **统一取消**：每个方法接受 `{ signal?: AbortSignal }`；
- **不暴露 cwd**：插件不能指定 repo 路径，只能指定 repo-relative path；唯一例外是 `worktreeCreate` / `worktreeRemove` 的 worktree 路径，它由 `WorktreePathPolicy` 限制在允许根目录内，不能指向任意磁盘位置。

### 3.2 API 清单

#### Read

```ts
interface SessionGitReadApi {
  probe(opts?): Promise<GitRepoProbe | null>
  status(opts?): Promise<GitStatusResponse>
  snapshot(opts?): Promise<GitSnapshotPayload>

  diff(params: { path: string; staged?: boolean; full?: boolean }, opts?)
  stagedDiff(opts?)
  diffRange(params: { from: string; to: string; mergeBase?: boolean }, opts?)
  diffRangeFile(params: { from: string; to: string; path: string; mergeBase?: boolean; full?: boolean }, opts?)

  log(params?: { limit?: number }, opts?)
  commitFiles(params: { hash: string }, opts?)
  commitDiffFile(params: { hash: string; path: string; full?: boolean }, opts?)

  branches(opts?)
  branchExists(params: { name: string }, opts?)
  stashes(opts?)
  worktrees(opts?)
}
```

#### Write

```ts
interface SessionGitWriteApi {
  stage(params: { paths: string[] }, opts?)
  unstage(params: { paths: string[] }, opts?)

  discard(params: {
    paths: string[]
    untracked?: boolean
    confirm: true
  }, opts?)

  commit(params: {
    message: string
    amend?: boolean
    confirm?: true          // amend === true 时必填
  }, opts?)

  abortMerge(params: { confirm: true }, opts?)
  abortRebase(params: { confirm: true }, opts?)

  stashCreate(params: { message?: string; includeUntracked?: boolean }, opts?)
  stashPop(params: { index?: number }, opts?)
  stashDrop(params: { index: number; confirm: true }, opts?)

  branchCreate(params: {
    name: string
    checkout?: boolean
    autoStash?: boolean
  }, opts?)

  checkoutBranch(params: {
    name: string
    autoStash?: boolean
  }, opts?)

  pull(opts?)
  push(params: { force?: boolean; confirm?: true }, opts?)

  worktreeCreate(params: {
    path: string
    branch: string
    baseRef: string
    newBranch: boolean
  }, opts?)

  worktreeRemove(params: { path: string; confirm: true }, opts?)
  worktreePrune(params: { confirm: true }, opts?)
}
```

`commit-message` 不在 `SessionGitApi` 里。它是 AI 生成能力（`server/commit-message.ts`），不是 Git 领域操作，继续作为 HTTP route 的独立端点。

### 3.3 操作元数据

`shared/git-api.ts` 维护唯一 operation registry：

```ts
type GitOperationId =
  | 'probe' | 'status' | 'snapshot'
  | 'diff' | 'staged-diff' | 'diff-range' | 'diff-range-file'
  | 'log' | 'commit-files' | 'commit-diff-file'
  | 'branches' | 'branch-exists' | 'stashes' | 'worktrees'
  | 'stage' | 'unstage' | 'discard'
  | 'commit' | 'amend'
  | 'abort-merge' | 'abort-rebase'
  | 'stash-create' | 'stash-pop' | 'stash-drop'
  | 'branch-create' | 'checkout'
  | 'pull' | 'push' | 'force-push'
  | 'worktree-create' | 'worktree-remove' | 'worktree-prune'

interface GitOperationSpec {
  id: GitOperationId
  permission: 'git.read' | 'git.write' | 'git.sync'
  risk: 'read' | 'mutate' | 'destructive' | 'network'
  confirm: boolean | ((input: unknown) => boolean)
  refresh: Array<'status' | 'branches' | 'stashes' | 'worktrees'>
  lock: 'none' | 'repo'
  timeoutMs: number
}
```

同一份 registry 派生：

- HTTP route 的 `confirm` 校验与 400 错误；
- `ctx.git` 的权限 op 断言；
- MCP tool 的 `readOnlyHint` / `destructiveHint` 建议；
- 写后刷新范围与广播快照；
- 审计事件字段；
- 测试中的“每个 operation 都被覆盖”清单。

### 3.4 操作矩阵（review 结论）

| Operation | Permission | Confirm | Refresh | 关键行为 |
|---|---|---|---|---|
| `probe` | `git.read` | 否 | 无 | 非 repo 返回 null，不抛错 |
| `status` | `git.read` | 否 | 无 | 非 repo 返回 `{ isRepo: false }` |
| `snapshot` | `git.read` | 否 | 无 | status + branches + stashes |
| `diff` / `staged-diff` | `git.read` | 否 | 无 | path 必须 repo-relative；`full` 跳过截断 |
| `diff-range` / `diff-range-file` | `git.read` | 否 | 无 | ref 校验；mergeBase 对应 `...` |
| `log` | `git.read` | 否 | 无 | limit clamp 到 `[1,100]` |
| `commit-files` / `commit-diff-file` | `git.read` | 否 | 无 | hash 7–40 hex |
| `branches` / `branch-exists` | `git.read` | 否 | 无 | 当前分支标记 / upstream |
| `stashes` / `worktrees` | `git.read` | 否 | 无 | 只读列表 |
| `stage` / `unstage` | `git.write` | 否 | status | 路径 1–1000；不允许绝对路径/`..` |
| `discard` | `git.write` | 是 | status | tracked 用 `checkout HEAD --`；untracked 用 `clean -f --`，不带 `-d/-x` |
| `commit` | `git.write` | 否 | status | message 非空；max 8192 bytes；不加 `--no-verify`，hooks 会执行 |
| `amend` | `git.write` | 是 | status | 改写上一 commit；必须 confirm |
| `abort-merge` / `abort-rebase` | `git.write` | 是 | status | 冲突中止；必须 confirm |
| `stash-create` | `git.write` | 否 | status/stashes | 无改动返回 `nothing-to-stash`；可选 `-u` |
| `stash-pop` | `git.write` | 否 | status/stashes | index 非负整数；冲突时保留 stash 并返回 conflict |
| `stash-drop` | `git.write` | 是 | stashes | index 非负整数；不可恢复 |
| `branch-create` | `git.write` | 否 | status/branches | `git check-ref-format --branch`；可选 checkout/autoStash |
| `checkout` | `git.write` | 否 | status/branches | 冲突返回 409；autoStash 失败保留 stash |
| `pull` | `git.sync` | 否 | status/branches | 只 `--ff-only` |
| `push` | `git.sync` | 否 | status/branches | 普通 push |
| `force-push` | `git.sync` | 是 | status/branches | 只用 `--force-with-lease`；必须 confirm |
| `worktree-create` | `git.write` | 否 | worktrees/status | 路径受 workspace root 策略约束 |
| `worktree-remove` | `git.write` | 是 | worktrees | 只允许 `git worktree list` 已知路径；`--force` 必须 confirm |
| `worktree-prune` | `git.write` | 是 | worktrees | 清理失效 worktree 记录 |

说明：

- `stashPop` 保持现有“不要求 confirm”的语义：它可能冲突，但不会像 drop 一样不可恢复地删除 stash。
- `checkout` 保持现有“不要求 confirm”的语义：有本地改动时 git 会拒绝；`autoStash` 是显式 opt-in。
- `worktree-create` 本身不删数据，但会写文件系统；路径策略比 confirm 更重要。
- 确认不是安全沙箱。插件是 in-process trusted program，`confirm` 只防误触，不防恶意代码。

### 3.5 错误模型

```ts
class GitError extends Error {
  code:
    | 'invalid-input'
    | 'confirm-required'
    | 'permission-denied'
    | 'not-a-repo'
    | 'not-found'
    | 'invalid-path'
    | 'invalid-ref'
    | 'nothing-to-stash'
    | 'conflict'
    | 'busy'
    | 'timeout'
    | 'git-unavailable'
    | 'internal'
  details?: Record<string, unknown>
}
```

映射：

| GitError | HTTP |
|---|---|
| `invalid-input` / `confirm-required` / `invalid-path` / `invalid-ref` | 400 |
| `permission-denied` | 403 |
| `not-a-repo` / `not-found` | 404 |
| `conflict` / `busy` | 409 |
| `git-unavailable` | 503 |
| `timeout` | 504 |
| `internal` | 500 |

MCP 侧由 `guard()` 转成 `isError: true` 的 tool result，文本包含 code，不返回堆栈。

### 3.6 写串行化

并发 `stage` + `commit` + `checkout` 会让 index/ref 状态互相踩。`GitGateway` 增加 `GitWriteQueue`：

- key 为 `gitCommonDir`（同一 repo 的所有 worktree 共享 refs，统一串行更安全）；
- 只有 `lock: 'repo'` 的写操作进入队列；
- 读操作不排队；
- 队列有超时和最大等待长度，超时返回 `busy`；
- 队列在 `GitGateway` 内，HTTP / MCP / 插件调用都经过它，不存在“某个面绕过去”的情况。

### 3.7 广播与审计

`GitGateway` 不再让每个 route 自己拼 snapshot：

```ts
interface GitChangeSink {
  publish(event: {
    sessionId: string
    snapshot: Partial<GitSnapshotPayload>
    operation: GitOperationId
  }): void
}

interface GitAuditSink {
  record(event: {
    operation: GitOperationId
    principal: 'http' | 'mcp' | 'plugin'
    pluginId?: string
    sessionId: string
    pathsCount?: number
    confirmed: boolean
    ok: boolean
    durationMs: number
  }): void
}
```

写成功后：

1. 按 `refresh` 抓需要更新的列表（status / branches / stashes / worktrees）；
2. 调 `GitChangeSink.publish`，由 SessionManager 做 repo group fan-out；
3. 返回 `{ data, snapshot }`；
4. 无论成功失败都写审计（失败记录 code，不记录 commit message 内容）。

这样 `server/routes/git-write.ts` 不再逐个 route 调 `sm.broadcastGitStatusChanged`，也不会漏广播。

---

## 4. 权限与确认

### 4.1 权限目录调整

新增：

- `git.read`：所有只读操作；
- `git.write`：index / commit / stash / branch / worktree 写操作；
- `git.sync`：`pull` / `push` / `force-push`。

为什么不把 sync 并进 write：

- push/pull 会访问远端、使用 ambient credentials、受网络策略影响；
- 用户对“本地改文件”和“推远端”的同意粒度通常不同；
- 独立权限让 consent UI 文案更准确，也让第三方插件更难无意获得远端写能力。

### 4.2 operations allowlist

```ts
interface PermissionParams {
  hosts?: string[]
  operations?: GitOperationId[]
  purpose?: string
}
```

manifest 示例：

```json
{
  "permission": "git.write",
  "params": {
    "operations": ["stage", "unstage", "commit", "branch-create", "checkout"],
    "purpose": "Stage and commit changes from the Git panel"
  }
}
```

语义：

- `operations` 省略 = 该权限下的全部操作（broad grant，consent UI 显示“全部 Git 写操作，包括 discard/amend/force push”）；
- 列出 operations = 只允许这些；
- 新增 operation 视为权限扩大，走 `diffPermissions.isEscalation`，需要重新同意；
- `hasPermission(granted, 'git.write', { operation })` 必须检查 operation；
- `normalisePermissions` / `permissionKey` / `diffPermissions` 都要扩展 `git.write` 与 `git.sync` 的 operations 比较。

### 4.3 三种 surface 的确认语义

- **HTTP**：`confirm: true` 是防误触。路由从共享 contract 解析 body，缺 confirm 返回 `confirm-required` 400。
- **MCP**：MCP `canUseTool` 的审批是用户同意；`git_discard` / `git_amend` / `git_force_push` 等工具仍然在 handler 里传 `confirm: true`，因为调用意图已经由工具名表达。审计同时记录 MCP 审批与 confirm。
- **第三方插件**：`ctx.git` 的 destructive 方法要求 `confirm: true`；这是 API 层的误触保护。插件本身仍受 manifest operations allowlist 约束。

不要把 `confirm` 描述成“防止恶意插件”的安全边界。真正的边界只有 iframe/CSP、网络 allowlist、auth token 不下发等；Git 写权限是 consent UX + audit。

---

## 5. Tool Provider 架构

### 5.1 Manifest 贡献点

新增 `contributes.toolServers`：

```ts
interface PluginToolServerContribution {
  /** MCP server name，全局唯一；git-tools 保持短名以兼容既有 FQN。 */
  id: string
  title: string
  description?: string
  /** 全局默认；session override 仍可覆盖。 */
  defaultEnabled: boolean
  /** 无 cwd 的 session 不注入。 */
  requiresCwd: boolean
}
```

规则：

- `id` 必须匹配 `^[a-z][a-z0-9._-]{1,63}$`；
- bundled 插件可以申请短名（`git-tools`）；第三方插件必须使用 publisher/plugin 作用域前缀，避免抢注；
- `id` 必须与 `ctx.tools.register()` 的 serverId 完全一致；
- 同一 server id 不允许被两个 active provider 注册；
- 与用户配置的 MCP server 同名时，**不静默覆盖**：该 tool server 报错、不注入，UI 显示冲突。

manifest 不重复声明每个 tool 的 schema；tool 列表在运行时代码中定义，Plugin Center 在激活后展示。安装 inspect 阶段展示 tool server 数量、描述和权限。

### 5.2 Runtime API

```ts
interface PluginCtx {
  // ...现有字段
  git: GitCapability            // 新：完整 Host API
  tools: {
    register(serverId: string, provider: PluginToolServerProvider): PluginToolServerLease
  }
}

interface GitCapability {
  forSession(sessionId: string, opts?: { signal?: AbortSignal }): SessionGitApi
  /** @deprecated 旧的 read(op) 入口，迁移完成后删除 */
  read(sessionId: string, op: 'status' | 'diff' | 'log', opts?: unknown): Promise<unknown>
}

interface PluginToolServerProvider {
  tools: PluginToolDefinition[]
}

interface PluginToolServerLease {
  readonly serverId: string
  readonly active: boolean
  dispose(): void
}
```

`ctx.tools.register` 只能在 `activate` 期间调用，且只能注册 manifest 已声明的 `toolServers[].id`。未声明 id 直接抛错，避免插件偷偷增加工具面。

注册时 runtime 会把当前 plugin 的 context factory 一并交给 registry：`createToolContext(sessionId, toolCallId, signal) -> PluginToolContext`。因此 registry 只保存 server 元数据和工具定义，不需要知道某个插件内部怎么构造 `ctx`；每次 tool 调用由该 factory 注入当前 session 的 `git`、`workspace`、`storage` 等能力。

### 5.3 Tool 定义

```ts
const gitStage = defineTool({
  name: 'git_stage',
  description: 'Stage files into the index.',
  input: {
    paths: z.array(z.string()).min(1).max(1000)
      .describe('repo-relative paths (no "..", no absolute paths)'),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
  async handler(args, ctx) {
    const result = await ctx.git.stage({ paths: args.paths })
    return ok(`staged ${args.paths.length} file(s)`, result.snapshot)
  },
})
```

`PluginToolContext`：

```ts
interface PluginToolContext {
  pluginId: string
  sessionId: string
  cwd: string | null
  toolCallId: string
  signal: AbortSignal
  log: PluginLogger
  git: SessionGitApi
  // 其他 capability 与 PluginCtx 同源，但按需暴露
}
```

关键点：

- `git` 已绑定当前 session，handler 不需要拼 sessionId；
- `signal` 来自 MCP 请求，取消会传到 Git 服务；
- `cwd` 只读，不能改；
- 不暴露 `runGit`、不暴露 `child_process`；
- `defineTool` 从 zod raw shape 推导 args 类型；
- `ok` / `err` / `json` / `guard` 由 SDK 提供，避免每个插件自己拼 `CallToolResult`；
- `annotations.readOnlyHint` 是 read-only 权限豁免和 mutating 检测的唯一来源；缺省按 mutating 处理，安全优先。

### 5.4 静态工具定义，而不是 per-session build

现有 `FirstPartyToolServer.buildTools(cwd)` 把 cwd 闭包进工具定义，导致：

- 元数据列举必须 `buildTools(null)`；
- 每个 session 重建一套 tool 定义；
- tool registry 和 session 注入耦合。

新设计改为：

- 一个 tool server 的 `tools[]` 是静态定义；
- 每次调用由 host 注入 `PluginToolContext`，在 handler 里拿到绑定 session 的 `git`；
- `listToolDefs()` 直接读静态 `tools`，不需要 session；
- Session 注入时只包装 handler，不重建 schema。

这让 Plugin Center 的工具列表、权限 broker、session 注入三处看到同一份定义。

### 5.5 ToolServerRegistry

`server/sdk-tools/registry.ts` 的 `FirstPartyToolRegistry` 升级为通用注册表：

```ts
interface RegisteredToolServer {
  id: string
  pluginId: string
  source: 'bundled' | 'installed'
  title: string
  description?: string
  defaultEnabled: boolean
  requiresCwd: boolean
  tools: PluginToolDefinition[]
  lease: ToolServerLease
}

class ToolServerRegistry {
  register(server: RegisteredToolServer): void
  unregister(serverId: string, leaseId: string): void
  list(): RegisteredToolServer[]
  injectAll(...): Record<string, unknown> | undefined
  readOnlyToolFqns(): ReadonlySet<string>
  mutatingToolFqns(): ReadonlySet<string>
  listToolDefs(): ToolServerInfo[]
}
```

生命周期：

1. 插件 enable / onStartup activate；
2. `ctx.tools.register('git-tools', { tools })` 创建 lease；
3. registry 校验 manifest id、server id 唯一、tool name 唯一；
4. registry 发 `register` 事件，SessionMcpManager 刷新 live sessions；
5. 插件 disable / uninstall / activation race / HMR：
   - lease 先标记 inactive（fail closed）；
   - 调插件 `deactivate`；
   - registry 移除 server；
   - SessionMcpManager 刷新 live sessions。
6. handler 每次执行前检查 lease.active；不 active 返回 `tool server disabled` 错误。

这样即使 `setMcpServers` 失败、旧 server 对象还挂在 live session 上，模型也无法继续调用已禁用插件的工具。

### 5.6 Session 注入与刷新

`SessionMcpManager` 的 first-party 注入改为 tool server 注入：

- `injectAll` 来源是 `ToolServerRegistry`；
- 生效条件 = `plugin enabled && server registered && server effective enabled && cwd 满足`；
- `server effective enabled` 沿用 `session override ?? global config ?? server.defaultEnabled`；
- `requiresCwd` 无 cwd 时跳过；
- build 失败只影响该 server，其他 server 继续注入；
- live session 刷新走现有 `setMcpServers` staging，失败不发布半成品状态；
- registry 变更按 microtask 批量刷新，避免一个插件注册 3 个 server 触发 3 次全量注入；
- 每个 session 串行刷新，spawn 中的 session 跳过，下次 spawn 自然拿到最新 registry；
- 声明了 `toolServers` 的插件，`enable` 必须 await activation（不能沿用普通 onStartup 插件的 fire-and-forget），boot 的 onStartup 激活也必须在接受 session 前完成，否则刚启用的 tool provider 可能赶不上 session spawn。

`toolServerStatus` 扩展字段：

```ts
{
  id, pluginId, source, title, description,
  enabled, injected, requiresCwd, hasCwd,
  active, tools, error
}
```

Plugin Center 的插件详情页展示这些信息；不再在 MCP tab 里混放 first-party tools 开关。

### 5.7 与 MCP 的关系

- Tool Provider 是 **app plugin 的 in-process MCP server**；
- MCP Servers 面板仍是 **独立进程 / 远程服务**；
- 二者在 UI 上分开、信任文案分开；
- 两者都最终出现在 session 的 `mcpServers` map，但来源和生命周期不同；
- Tool Provider 的 server id 与用户 MCP server id 冲突时，拒绝注入，不覆盖。

这也回答了 2d 的一个结构问题：first-party tools 的 UI 应该跟着插件走，而不是跟 MCP 走。`git-tools` 成为插件后，它的开关、权限、工具列表自然落在插件详情，MCP tab 只保留外部 MCP。

---

## 6. `git-tools` 插件化

### 6.1 插件身份

```text
plugin id:        git-tools.claude-react-web
tool server id:   git-tools
MCP FQN:          mcp__git-tools__<tool>
```

server id 保持 `git-tools`，因此：

- `GIT_TOOLS_SERVER_NAME` 不变；
- 现有 session 的 `firstPartyTools['git-tools']`、`appToolsGit` 配置继续可读；
- 现有工具名 `git_status` / `git_stage` 等不变；
- 只新增工具，不重命名旧工具。

### 6.2 manifest 草案

```json
{
  "manifestVersion": 2,
  "id": "git-tools.claude-react-web",
  "name": "Git Tools",
  "version": "1.0.0",
  "engines": {
    "claudeReactWeb": "^0.0.0",
    "pluginApi": "^2.1.0",
    "node": ">=20"
  },
  "runtime": { "service": "dist/service.mjs" },
  "activationEvents": ["onStartup"],
  "permissions": [
    "git.read",
    {
      "permission": "git.write",
      "params": {
        "operations": [
          "stage", "unstage", "discard", "commit", "amend",
          "abort-merge", "abort-rebase",
          "stash-create", "stash-pop", "stash-drop",
          "branch-create", "checkout",
          "worktree-create", "worktree-remove", "worktree-prune"
        ],
        "purpose": "Expose git operations to the agent"
      }
    },
    {
      "permission": "git.sync",
      "params": {
        "operations": ["pull", "push", "force-push"],
        "purpose": "Pull and push the current branch"
      }
    }
  ],
  "contributes": {
    "toolServers": [
      {
        "id": "git-tools",
        "title": "Git tools",
        "description": "Git operations bound to the session working directory",
        "defaultEnabled": true,
        "requiresCwd": true
      }
    ]
  }
}
```

### 6.3 工具清单

读：

- `git_status`
- `git_diff`
- `git_diff_range`
- `git_log`
- `git_show_commit`
- `git_branches`
- `git_stashes`
- `git_worktrees`

写：

- `git_stage`
- `git_unstage`
- `git_discard`
- `git_commit`
- `git_amend`
- `git_abort_merge`
- `git_abort_rebase`
- `git_stash_create`
- `git_stash_pop`
- `git_stash_drop`
- `git_branch_create`
- `git_checkout`
- `git_pull`
- `git_push`
- `git_force_push`
- `git_worktree_create`
- `git_worktree_remove`
- `git_worktree_prune`

工具名按“用户意图”拆分，而不是把 `amend` / `force` 藏在布尔参数：

- `git_commit` 与 `git_amend` 分开；
- `git_push` 与 `git_force_push` 分开；
- 这样 MCP 审批文案、`destructiveHint`、权限 allowlist 都更清楚。

`git_status` 等读工具 `readOnlyHint: true`；`git_discard` / `git_amend` / `git_abort_*` / `git_stash_drop` / `git_force_push` / `git_worktree_remove` / `git_worktree_prune` `destructiveHint: true`。

### 6.4 工具实现注意事项

- 工具 handler 不 import `server/git.ts`，只 import SDK 类型和 `ctx.git`；
- schema 与 HTTP 共用 `shared/git-api.ts` 的 zod contract，避免“HTTP 允许 1000 条、工具允许无限条”这类漂移；
- `git_discard` 需要先读 status 区分 tracked/untracked，因此插件同时需要 `git.read`；
- `git_stage` 等写工具返回 `snapshot`，让模型/客户端立刻看到最新状态；
- `guard()` 捕获 `GitError`，转成结构化 tool error，不把 stderr 全文无脑塞给模型；
- 路径数量、message 长度、ref 校验全部由 `GitService` 再校验一次，工具 schema 只是第一道。

### 6.5 删除旧静态注册

迁移完成后删除：

- `server/sdk-tools/registry.ts` 末尾 `firstPartyRegistry.register(gitAppTools)`；
- `server/sdk-tools/app-tools.ts` 的 `gitAppTools` 和 `buildAppToolsTools`（或降级为测试 fixture）；
- `APP_TOOLS_READ_ONLY_TOOLS` / `APP_TOOLS_MUTATING_TOOLS` 手写集合；
- `session-manager-mcp.ts` 对 `firstPartyRegistry` 的直接 import。

保留：

- `shared/first-party.ts` 的 `GIT_TOOLS_SERVER_NAME` 常量；
- `appToolsGit` / `firstPartyTools['git-tools']` 的兼容读取；
- 旧 FQN 与工具名。

---

## 7. GitPanel 插件

### 7.1 身份与运行方式

```text
plugin id:     git-panel.claude-react-web
runtime:       client only（runtime.client）
server service: 无
permissions:   []（client 插件不走 server Host API）
```

它通过 session-scoped HTTP API 工作：

```text
GET/POST /api/sessions/:id/git/*
```

由 `@claude-react-web/plugin-client` 提供 typed client：

```ts
const git = createGitClient({ sessionId })
await git.status()
await git.stage({ paths })
await git.commit({ message })
```

### 7.2 独立性证明

- `git-tools` disabled → tool registry 没有 `git-tools` server → Agent 没有 `mcp__git-tools__*`；GitPanel 的 HTTP 路由仍然调用核心 `GitGateway`，正常工作。
- `git-panel` disabled → 没有 panel / header chip / git context menu；`git-tools` 插件仍然注册 MCP server，Agent 工具正常。
- 两者共享 `GitService`，所以行为、校验、错误一致；但没有代码依赖。

验收测试必须显式覆盖这两个组合。

### 7.3 GitPanel 功能面

至少包括：

- status / staged / unstaged / untracked
- per-file diff、staged diff、full diff
- stage / unstage / discard（带确认）
- commit / amend（amend 带确认）
- stash create / pop / drop
- branch list / create / checkout / autoStash
- pull / push / force push（force 带确认）
- abort merge / rebase
- worktree list / create / remove / prune（remove/prune 带确认）
- 订阅 git-snapshot 推送，写后无需手动 refetch

这些操作全部走 HTTP，不要求安装 `git-tools`。

### 7.4 与核心 GitPanel 的关系

迁移步骤（已完成，见 Phase F.3 实现记录）：

1. 新增 `plugins/git-panel` 客户端插件，复用现有组件；
2. 通过 feature flag 双跑，比较行为；
3. 切换默认入口到插件；
4. 删除核心内嵌面板；
5. 保留 `git.fileContextMenu` 等贡献点，由插件声明。

核心 `GitPanel` 组件已删除，Git 界面只剩插件一个 surface。

---

## 8. HTTP API 收敛

### 8.1 新的 canonical session API

所有读写统一到 `/api/sessions/:id/git/*`：

```text
GET  /status
GET  /snapshot
GET  /diff?path=&staged=&full=
GET  /staged-diff
GET  /diff-range?from=&to=&mode=
GET  /diff-range-file?from=&to=&path=&mode=&full=
GET  /log?limit=
GET  /commit?hash=
GET  /commit-file?hash=&path=&full=
GET  /branches
GET  /branch-exists?name=
GET  /stashes
GET  /worktrees

POST /stage
POST /unstage
POST /discard
POST /commit
POST /amend
POST /abort-merge
POST /abort-rebase
POST /stash
POST /stash-pop
POST /stash-drop
POST /branch
POST /checkout
POST /pull
POST /push
POST /worktree
POST /worktree-remove
POST /worktree-prune
```

写响应统一：

```ts
{
  data: unknown,
  snapshot: {
    status?: GitStatus,
    branches?: GitBranch[],
    stashes?: GitStashEntry[],
    worktrees?: GitLinkedWorktree[]
  }
}
```

旧 `/api/sessions/:id/git/*` 写路由在过渡期由 adapter 映射成旧响应形状，GitPanel 插件直接用新形状。

### 8.2 旧 `/api/git/*` 的处理

`/api/git/status?cwd=`、`/api/git/diff?cwd=` 等读路由继续保留一段时间，内部改为调用 `GitService`，标记 deprecated。

原因：

- FileViewer 等核心组件可能还在用 cwd-scoped read；
- 一次性改完风险大；
- GitPanel 插件只使用新的 session-scoped API。

最终目标：应用内不再有任意 `cwd` 的 Git 读接口；所有 Git 操作都从 session 解析 cwd。

### 8.3 确认与错误

- 路由不再各自写 `requireConfirm`，统一读 operation metadata；
- `confirm` 缺失时返回 `{ error: { code: 'confirm-required', message, operation } }`；
- `GitError` 由 `createGitErrorHandler` 映射；
- 旧路由把新错误体降级为旧 `{ error: string }`，保持兼容。

### 8.4 事件

- 写成功由 `GitGateway` 发 `GitChangeSink`；
- 路由不再显式 `sm.broadcastGitStatusChanged`；
- 推送帧仍为 `git-snapshot`，客户端协议不变；
- GitPanel 与现有 Git UI 共用同一个推送通道。

---

## 9. 开发者体验

### 9.1 包与 API

- `@claude-react-web/plugin-api`
  - manifest 类型 + JSON Schema
  - `defineManifest` / `definePlugin` / `defineTool` / `defineToolServer`
  - `PluginCtx` / `PluginClientHostApi` / `PluginToolContext`
  - `z` re-export、`ok` / `fail` / `json`
- `@claude-react-web/plugin-client`
  - `createGitClient({ sessionId })`：全部 session-scoped Git HTTP 读写
  - `GitSnapshotFrame` + `watchGitSnapshots(hostServices, listener)`：绑定宿主
    WebSocket 推送（不是 SSE），无通道时返回 no-op
- `@claude-react-web/plugin-testkit`
  - `createTestToolContext()` / `invokeTool(tool, args, ctx)`
  - `createTestPluginContext()`：记录 `activate` 注册的 tool server
- `@claude-react-web/create-plugin`
  - 当前提供 tool-provider 模板（manifest + service + build + package.json +
    tsconfig + README）；panel/command 模板留待后续

### 9.2 开发循环

- `npm run dev` 使用 dev-linked 插件，热重载；
- 重载时旧 lease 自动 dispose，新 activate 重新注册；
- Plugin Center 显示 activation 状态、tool server 状态、工具列表、权限、最近错误；
- 工具调用审计可在诊断页查看 operation / duration / confirm / error code；
- `npm test` 不需要启动完整 app，用 testkit 直接调 tool handler。

### 9.3 文档

- `docs/plugin-api/tool-provider.md`：从零写一个 tool provider；
- `docs/plugin-api/git-client.md`：`@claude-react-web/plugin-client` 的完整
  方法表、错误体、快照推送与类型；
- `docs/plugin-api/client-ui.md`：`runtime.client`、panel/header chip、
  host services 与 React 共享作用域；
- `docs/plugin-api/manifest.md` / `testing.md`：manifest v2 与 testkit；
- bundled `git-tools` / `git-panel` 本身就是参考实现；
- manifest JSON Schema 发布，编辑器自动补全。

### 9.4 版本与兼容

- `engines.pluginApi` 从可选逐步变必填；
- `toolServers` 作为 v2.1 新增贡献点，旧 host 不识别时 manifest 校验失败并明确报错；
- `ctx.git.read` 保留一个 deprecation 周期；
- `SessionGitApi` 新增方法是 additive，不需要插件重新同意权限，除非新增 operation 不在原 allowlist。

---

## 10. 实施阶段

> 这些阶段是实施顺序，不是范围裁剪。目标是第 0 节列出的完整架构。

### Phase A：领域层与元数据

- 新建 `shared/git-api.ts`：operation id、request/response 类型、zod contract、operation specs；
- 拆 `server/git/exec.ts`、`service.ts`、`errors.ts`；
- `server/git.ts` 改为兼容 re-export；
- 把 `HttpError` 从 service 中移除，路由统一映射 `GitError`；
- 为每个 operation 写契约测试。

验收：现有 Git 测试全绿；HTTP 行为不变；每个 operation 都有元数据。

### Phase B：GitGateway 与写串行化

- `GitGateway` 绑定 session、权限、confirm、write queue、refresh、change sink、audit sink；
- `routes/git-write.ts` 改为薄 adapter；
- 删除逐 route 的 `requireConfirm` 与 `broadcastGitStatusChanged`；
- 新增并发写测试、广播次数测试。

验收：HTTP 写路由行为不变；并发 stage/commit 不互相踩；每次写只广播一次。

### Phase C：完整 Host API 与权限

- `ctx.git.forSession()` 与 `SessionGitApi` 全量方法；
- `git.sync` 权限、`git.write` / `git.sync` operations allowlist；
- `normalisePermissions` / `hasPermission` / `diffPermissions` 扩展与测试；
- `GitAdapter` 升级为完整 adapter，`ctx.git.read` 标记 deprecated。

验收：权限矩阵测试覆盖每个 operation；allowlist 扩大触发 escalation；第三方插件不能越权。

### Phase D：通用 ToolServerRegistry

- 新 `server/tool-servers/registry.ts` + types；
- `PluginCtx.tools.register`、lease、manifest `toolServers`；
- `SessionMcpManager` 改为从 registry 注入；
- activation race / disable / HMR / collision / live refresh 测试；
- 旧 `gitAppTools` 暂时通过一个内置 adapter 注册，验证新 registry 行为。

验收：现有 git-tools 工具全部可用；禁用时 session 内工具立即失效；重启后恢复。

### Phase E：`git-tools` 插件化

- 新建 `plugins/git-tools`（manifest + service + tools）；
- 用 `ctx.git` 实现全量工具；
- 删除静态 `firstPartyRegistry.register(gitAppTools)`；
- `firstPartyTools['git-tools']` / `appToolsGit` 兼容；
- `BUNDLED_PLUGIN_IDS` 增加 `git-tools.claude-react-web`；
- 更新内置 marketplace 与构建脚本。

验收：FQN 不变；工具行为与旧实现逐项 parity；旧配置迁移正确；CI 全绿。

### Phase F：GitPanel 插件化

- 新建 `plugins/git-panel`（client-only）；
- 抽出组件，接 `@claude-react-web/plugin-client` 的 Git client；
- 声明 panel/headerChip/contextMenu 贡献；
- feature flag 双跑；
- 删除核心内嵌 GitPanel；
- 加“禁用 git-tools 仍可用”“禁用 GitPanel 工具仍可用”测试。

验收：GitPanel 功能 parity；两个插件独立启停；无交叉 import。

### Phase G：开发者 SDK 与文档

- `plugin-api` / `plugin-client` / `plugin-testkit` / `create-plugin`；
- manifest JSON Schema；
- 文档与示例；
- Plugin Center 工具服务器诊断页。

验收：外部开发者按文档能在 30 分钟内跑起一个 tool provider；测试不需要完整 app。

### Phase H：清理

- 删除旧 `/api/git/*` 任意 cwd 读接口（在核心组件迁移后）；
- 删除 `ctx.git.read`；
- 删除 `FirstPartyToolRegistry` 旧类与手写 tool 集合；
- 删除 `McpTab` 里的 first-party tools 开关，迁移到插件详情；
- 更新计划文档与架构文档。

---

### Phase F 实现记录（F.1，2026-12-03）

本阶段把“插件面板”做成通用 runtime 能力，而不是 Git 特例：

- `src/app-plugins/panel-registry.ts`：按 `(pluginId, localPanelId)` 注册 DOM mount；注册返回幂等 disposer；同插件替换不会误删新注册；`unregisterPlugin()` 在禁用、卸载、激活失败时清空 surface。
- `PluginClientHostApi.registerPanel()`：client bundle 的唯一面板入口；host 负责 overlay chrome、生命周期与错误边界，插件只拿 container + session context。
- `PluginPanelHost`：effect 内 mount，支持同步/异步 cleanup；session/cwd/panel 变化会重挂；未注册时显示诊断而非空白。
- `PluginHeaderChipSlot`：按 manifest 的 `headerChips[].panelId` 过滤并打开对应 panel；chip 的 local id 与 resolver 生成的 qualified panel id 不混用。
- `PluginRegistryProvider`：仅在 `enabled && compatible && hasClientRuntime` 时激活 client bundle；禁用、卸载、不兼容时 deactivate 并注销 panel。
- `ChatPanel` / `Chat`：新增插件面板 overlay；打开插件面板会关闭核心 overlays，任一核心 overlay 打开也会清空插件面板。

`plugins/git-panel`：

- `manifestVersion: 2`，`runtime.client: dist/client.mjs`，`permissions: []`；
- 贡献 `panels: [{ id: "git", location: "chat.overlay" }]` 与 `headerChips: [{ id: "git", panelId: "git" }]`；
- bundle 自包含原生 DOM，不 import React、不 import `server/git`、不 import `git-tools`；
- 所有读写走 `/api/sessions/:id/git/*`，与核心面板、Agent 工具共用同一 `GitGateway` 的校验、权限、confirm、写队列与广播；
- 已覆盖 status、文件分组、逐文件 stage/unstage/discard/删除 untracked、逐文件 full diff、commit/amend、AI commit message、recent commits（文件列表 + 逐文件 commit diff）、branch/checkout/create、stash、pull/push/force push、merge/rebase abort、worktree list/remove/prune。

默认入口仍是核心 `GitPanel`；`localStorage['crw.gitPanelSurface'] === 'plugin'` 时隐藏核心 Git chip、显示插件 header chip。保留双跑是为了先验证插件 surface 的真实浏览器行为，再删除核心内嵌面板。

尚未达到 F.2 parity：键盘行选择/快捷键、commit 展开缓存、session-anchored “This session” diff、宿主 toast 集成、`git-snapshot` 推送刷新、worktree create。Phase H 的旧任意 cwd `/api/git/*` 删除也必须等这些项完成并切换默认入口后再做。（以上为 F.1 时的缺口，F.2 已收口，见下。）

验证：

- `panel-registry`、`plugin-api`、`client-loader`、`PluginHeaderChipSlot`、`PluginPanelHost`、`git-panel` manifest/bundle、端到端挂载共 21 tests；
- `tsc -p tsconfig.json --noEmit`、`tsc -p tsconfig.node.json --noEmit` 通过；
- 定向 eslint 无 error。

### Phase F.2 实现记录（2026-12-05）

F.1 列出的 parity 缺口已收口；默认入口仍保留核心面板（待真实浏览器 burn-in 后再切换）：

- 宿主服务桥：`PluginPanelContext.services`（`PluginPanelServices`：`notify(level, message)`、`watchGitSnapshot(listener)`）；`usePluginPanelServices(sessionId)` 组合 `useToast` 与 `useOptionalWsHub`；`PluginPanelHost` 透传 `services`，`Chat` 注入。宿主没有服务时插件仍可用（本地 toast + 5s 轮询兜底），因此宿主/插件可独立升级。
- `plugins/git-panel`：键盘行选择（↑↓）与 `s`/`u`/`x`/`Enter` 快捷键，commit-file 行对写键 inert；commit 详情与逐文件 diff 按不可变 git 对象缓存，折叠/推送刷新不重取；worktree create（sibling 路径 + `worktree-<name>` 新分支）；写操作反馈走宿主 toast；`git-snapshot` 推送直接刷新（无推送时保留 5s 轮询兜底）。
- “This session” diff：当前核心 `GitPanel` 并不渲染该 section（其文件头注释为历史遗留），故不作为 parity 目标；F.1 缺口列表中的该项作废。
- 独立启停测试：`server/app-plugins/git-plugins-independence.test.ts`（两个插件无交叉 import，面板只走 canonical session HTTP）、`server/routes/git-write.test.ts`（git-tools 禁用时 GitPanel 数据路径仍可读可写）、`server/tool-servers/git-tools-plugin.test.ts`（GitPanel 插件禁用时 tool provider 仍注册并可运行）。
- `src/app-plugins/git-panel-plugin-client.test.tsx` 覆盖键盘选择与快捷键、commit 展开缓存、`git-snapshot` 推送刷新、worktree create、宿主 toast 路由。

验证：定向 vitest 全绿；`tsc -p tsconfig.json --noEmit` / `tsc -p tsconfig.node.json --noEmit` 通过；`node plugins/git-panel/build.mjs` 重建 `dist/client.mjs`。

### Phase F.3 实现记录（2026-12-06）

默认入口切换与核心面板删除已完成；Git 界面现在只有插件一个 surface：

- `ChatPanel` 不再读 `crw.gitPanelSurface`，也不再在插件/核心之间二选一；Git header chip 直接来自 `PluginHeaderChipSlot`（`panelId="git"`），因此“插件禁用/未安装 = 没有 Git 界面”是明确契约，而不是静默回退到核心面板。
- 删除核心面板及其支撑文件：`src/components/GitPanel.tsx`、`GitCommitRows.tsx`、`GitFileRow.tsx`、`git-keyboard.ts`、`ChatPanelGitChip.tsx`、`src/utils/git-status.ts`，以及各自的测试。
- 删除 `crw.gitPanelSurface` 双跑开关：`gitPanelPluginFlag.ts` / `gitPanelPluginFlag.test.ts` 移除；插件身份常量收进 `src/app-plugins/gitPanelPlugin.ts`。
- `PanelOverlayKind` 去掉 `'git'`（插件面板一直是 ChatPanel 的本地 overlay，不参与 App 的 union）；`Chat` 不再接收 `gitPanelOpen` / `gitStatus` / `onGitRefresh`，核心 `<GitPanel>` overlay 分支删除。
- `useGitStatus` 仍是 header chip + worktree view 的共享读取；`useGitWrite` / `useGitLog` / `useGitBranches` / `useGitStashes` 目前无 UI 消费者，留待 Phase H 清理。
- 默认安装：`git-panel` 在 `DEFAULT_INSTALLED_BUNDLED` 中，插件子系统首次启动即安装并启用；`default-installed.json` 标记仍保持“用户卸载即不再重装”的语义。v0.8.0 及更早版本没有该标记机制，升级用户会走首次默认安装；只有 F.1 之前写过标记的开发 state dir 可能缺 `git-panel`（重新安装即可）。
- 未提交的 `shared/i18n/dictionaries/{en,zh}/git.ts` 是为旧核心面板准备的 WIP；核心面板删除后大部分 key 不再被引用，是否保留由后续 i18n 工作决定。

验证：`npm run typecheck`（五套配置）、`npm run lint`（0 error）、`npm run build:client` 通过；定向 vitest 全绿。全量 vitest 的 11 个失败文件均为既有 Windows 环境限制（symlink EPERM、CRLF、`open` 命令、git PATH、终端超时），与本次改动无关。`plugins/git-panel` bundle 未改动。

## 11. 验收清单

### 11.1 能力完整性

- [ ] 每个 `GitOperationId` 都有 `GitService` 实现、`SessionGitApi` 方法、HTTP 映射、权限映射；
- [ ] 每个写 operation 都有 `refresh` 范围与广播；
- [ ] 每个 destructive operation 都有 confirm；
- [ ] `git-tools` 工具集覆盖全部用户级 Git operation，或明确记录“组合工具”的映射关系；
- [ ] `stage` / `commit` / `stash` / `branch` / `sync` / `worktree` 全部可用。

### 11.2 架构与生命周期

- [ ] HTTP / MCP / 插件三个 surface 走同一个 `GitGateway`；
- [ ] 写操作串行化，读不排队；
- [ ] 插件禁用后，live session 的旧 tool server handler 立即 fail closed；
- [ ] 插件注册/注销触发 live session 刷新；
- [ ] server id 冲突不覆盖用户 MCP server；
- [ ] 无 cwd session 不注入 `requiresCwd` server；
- [ ] HMR 重载不留下旧 lease。

### 11.3 独立性

- [x] 禁用 `git-tools`：GitPanel 全部功能可用（`server/routes/git-write.test.ts` 的独立性用例走 canonical session HTTP，manager 不含 tool-server registry）；session 无 `mcp__git-tools__*` 由禁用即注销 tool server 的既有 lease 机制保证；
- [x] 禁用 GitPanel：`git-tools` 全部工具可用（`server/tool-servers/git-tools-plugin.test.ts` 的独立性用例只注入 tool registry 即可注册并运行）；
- [ ] 卸载任一插件不破坏另一个；
- [x] GitPanel 不 import `server/git`、不 import `git-tools` 插件代码（`server/app-plugins/git-plugins-independence.test.ts`）。

### 11.4 开发者体验

- [ ] `defineTool` 类型推导可用；
- [ ] manifest 校验能指出未声明的 tool server id；
- [ ] Plugin Center 显示工具列表、激活状态、最近错误；
- [ ] testkit 能在无 app 的情况下调 tool handler；
- [ ] 文档示例可复制运行。

### 11.5 回归

- [ ] 现有 Git HTTP 测试全绿；
- [ ] 现有 first-party tool 测试全绿；
- [ ] 现有 session MCP 注入测试全绿；
- [ ] typecheck / eslint / build / CI 全绿；
- [ ] 不夹带用户工作区未提交改动。

---

## 12. 风险与取舍

| 风险 | 取舍 / 缓解 |
|---|---|
| `server/git.ts` 67KB 重构面大 | 保留 `server/git.ts` 兼容 facade；分 Phase A/B；现有测试作为护栏 |
| 写串行化降低并发 | 只锁写，不锁读；key 按 repo；后续可按 worktree 细化 |
| `git.write` allowlist 太宽 | 明确 operations；consent UI 展示 destructive 操作；扩权触发 escalation |
| 第三方 tool provider 可能注册危险工具 | manifest 权限 + operations allowlist + MCP 审批 + Plugin Center 诊断；不宣称沙箱 |
| 禁用插件后旧 MCP server 仍在 SDK 侧 | lease active 检查 fail closed；刷新失败也调不动 |
| Tool server 与用户 MCP server 同名 | 拒绝注入并报错，不静默覆盖 |
| GitPanel 抽取回归 | feature flag 双跑；行为 parity 测试；先读后写逐步切换 |
| 工具数量多，模型上下文成本 | tool server 可后续支持 session-level tool allowlist；本期先完整暴露，GitPanel 不依赖工具数量 |
| `worktreeCreate` 写任意路径 | `WorktreePathPolicy` 限制在 workspace root / 配置的 worktrees root；realpath 防 symlink escape |
| `pull/push` 使用 ambient credentials | 独立 `git.sync` 权限；不把 token 传入插件；push force 必须 confirm |

### 未决点

1. `git.sync` 是否作为独立权限加入 catalog，还是并进 `git.write`。本设计建议独立。
2. 第三方 tool server id 的前缀规则是否强制为 plugin id；建议强制，避免抢注。
3. `worktreeCreate` 的允许根目录策略：workspace 父目录 vs 独立配置项；建议先限制在 workspace 父目录。
4. 是否给 Tool Provider 增加 session-level tool allowlist；本期不做，留扩展点。
5. `ctx.git.read` 的废弃周期长度；建议至少保留一个 minor 版本。

---

## 13. 一句话总结

**Git 执行留在核心，`GitService` 负责完整领域能力，`GitGateway` 负责会话/权限/确认/广播；`git-tools` 只是 bundled Tool Provider 插件，`GitPanel` 只是独立的 HTTP 消费者；所有 surface 共用一份 operation registry 和一套 contract。**

---

## 14. 实现记录（2026-12-02）

已落地：

- `server/git/{service,locks,gateway,errors}.ts` + `shared/git-api.ts`：32 个 operation、operation 级权限、统一错误、process-wide 写队列。
- HTTP：`/api/sessions/:id/git/*` 读写全部走 `GitGateway`，新增读接口与 worktree 写接口。
- Host API：`ctx.git.forSession(sessionId)` 暴露完整 `SessionGitApi`；`GitAdapter.read` 保留兼容。
- 通用 Tool Provider：`server/tool-servers/registry.ts`、`contributes.toolServers`、`ctx.tools.{z,defineTool,register}`、lease + fail-closed + live-session refresh。
- `plugins/git-tools`：26 个工具，MCP server id / FQN 不变；源码在 `src/service.ts`，`node plugins/git-tools/build.mjs` 生成 dist。
- Plugin Center 插件详情展示 tool server 贡献。

未完成（下一阶段）：

- `@claude-react-web/plugin-client` / testkit / scaffold。
- 内部 config tools 从 legacy `FirstPartyToolRegistry` 迁入通用 registry（当前双注册表并存，已做同名冲突保护）。
- GitPanel 插件与核心面板的完整 parity 已收口（键盘导航、per-commit 缓存、session diff、`git-snapshot` 推送刷新）；默认入口已切换到插件，核心面板已删除（见 Phase F.2 / F.3 实现记录）。
- `git.fileContextMenu` 贡献点尚无宿主消费者。

## 15. 实现记录（2026-12-03，Phase F 收口）

- `plugins/git-panel`、`src/app-plugins/panel-registry.ts`、`PluginPanelHost`、`PluginHeaderChipSlot` 已落地；插件只走 session-scoped HTTP，不 import 核心 Git 实现。
- feature flag `crw.gitPanelSurface=plugin` 双跑；默认仍走核心面板。
- 修正 flag 的 fallback：只有插件实际注册了 panel 才隐藏核心 Git 入口；插件被禁用/卸载/bundle 加载失败时保留核心面板。
- 修正 `PluginPanelHost` 生命周期：父组件 `onClose` identity 变化不再拆装插件 DOM，避免丢失滚动、焦点和进行中的表单状态。
- 补测试：panel registry、host lifecycle、flag fail-safe、client bundle 对 canonical HTTP 的挂载与渲染。

## 16. 实现记录（2026-12-03，Phase G / H 收口）

**Phase G（开发者 SDK / schema / 文档 / 诊断）**

- `packages/plugin-api` 从已退役的 v1 子进程 JSON-RPC SDK 重写为 manifest v2
  公共类型与 authoring helper；删除 `runtime.ts` / `host.ts`；测试改为 v2
  形状校验（manifest 版本、runtime、activate、tool server 去重、MCP result）。
- 新增 `packages/plugin-testkit`：`createTestToolContext`、`invokeTool`、
  `createTestPluginContext`；不启动完整 app 即可测 tool handler。
- 新增 `packages/create-plugin/index.mjs`：生成 `crw-plugin.json`、
  `src/service.ts`、`build.mjs`、`README.md`；已存在文件时拒绝覆盖且不改动。
- 新增 `schemas/app-plugin-v2.json`、`docs/plugin-api/*`、
  `examples/hello-plugin/`。
- 修正 `docs/plugin-api/tool-provider.md`：`ctx.tools` 只由 host 提供
  `z` / `defineTool` / `register`；`defineToolServer` 是 SDK 导出，不由
  `ctx.tools` 提供。
- Plugin Center 新增 `GET /tool-servers` 与 `ToolServersPane`，按 `pluginId`
  展示 registry 的 live server、active 状态、`requiresCwd`、工具 FQN 与
  read-only/destructive 元数据。

**Phase G.1（2026-12-06，client SDK 收口）**

- 新增 `packages/plugin-client`（`@claude-react-web/plugin-client` v2.0.0）：
  `createGitClient({ sessionId, baseUrl?, fetch?, headers? })` 覆盖全部
  session-scoped Git HTTP 读写；`GitClientError` 同时识别 legacy
  `{ error: string }` 与结构化 `{ error: { code, message, operation } }`；
  `GitSnapshotFrame` / `watchGitSnapshots(hostServices, listener)` 绑定宿主
  WebSocket 推送（不是 SSE），无通道时返回 no-op；`isGitSnapshotFrame` 供
  非类型化帧使用。
- 客户端类型是 `shared/git-types.ts` 的 curated copy（发布包不 import 宿主
  内部路径），文件头注明同步约束。
- `plugin-client` 的列表读接口会把路由的信封（`{ commits }` / `{ branches }` /
  `{ stashes }` / `{ worktrees }` / `{ exists }`）解包，保持与
  `SessionGitApi` 相同的扁平返回值。
- SDK 打包缺口收口：`packages/plugin-api` 声明 `zod` 运行时依赖（源码
  `import { z } from 'zod'`）；`packages/plugin-testkit` 新增
  `tsconfig.json` 与 build/test 脚本，并修正 `createTestPluginContext` 中
  storage/secrets 假实现的返回字面量（此前从未被 typecheck 覆盖）；
  `packages/create-plugin` 新增 `package.json`。
- 修复 `packages/create-plugin/index.mjs` 的三个真实故障：`.mjs` 里的
  `as NodeJS.ErrnoException` 断言导致 SyntaxError（脚手架从未成功运行）、
  未创建 `src/` 目录导致 ENOENT、写一半才发现冲突导致半成品目录。现在先
  全量检查再写，并生成 `package.json` / `tsconfig.json`。
- 新增 `tsconfig.packages.json` 并纳入 `npm run typecheck`：`packages/`
  此前完全不在任何类型检查范围内（上面那处假实现类型错误即由此暴露）。
- 修正 `@claude-react-web/plugin-api` 包版本 `1.0.0 → 2.0.0`，与
  `PLUGIN_API_VERSION`、testkit 的 `peerDependencies` 对齐；更新过期描述。
- 文档：新增 `docs/plugin-api/git-client.md`；`client-ui.md` 增加 host
  services 与 client SDK 段，并删除“插件禁用时回退核心 GitPanel”的旧描述；
  `docs/plugin-api/README.md` 更新目录、参考实现与脚手架产物清单。
- `git-panel` 尚未迁移到该包：其 `src/client.ts` 正在做 i18n 改动，
  HTTP 封装迁移留到 Phase H。

验证：`tsc -p tsconfig.packages.json` 通过；
`npx vitest run packages`（plugin-api / plugin-client / plugin-testkit）17 tests 通过；
`node packages/create-plugin/index.mjs` 在临时目录生成 6 个文件、二次运行拒绝且不改动；
生成的 `src/service.ts` 用 esbuild 打包后可 `import()` 并导出 `activate`。

**Phase H（核心 Git 清理）**

- `src/hooks/useGitStatus.ts` 的读 hook 全部迁移到
  `/api/sessions/:id/git/*`；`sessionId` 进入 query key；`cwd` 只保留为
  workspace gate 与 snapshot repoRoot 守卫。
- `GitPanel.tsx` / `GitCommitRows.tsx` / `WorktreeChanges.tsx` /
  `src/resources/providers/diff.ts` 全链路透传 `sessionId`。
- 删除旧 `/api/git` mount 与 `server/git-routes.ts`；旧 route 测试段删除，
  `server/git.test.ts` 的 `write operations` 恢复独立 `tempDir` /
  `beforeEach` / `afterEach` 作用域，并移除不再使用的 `MAX_DIFF_*` import。
- 删除 `ctx.git.read`：runtime-v2 `types.ts` / `host-services.ts` /
  `runner.test.ts` 与 SDK / testkit 的 fake ctx 同步收窄为 `forSession`。
- `server/sdk-tools/app-tools.ts` 的 26 个旧 first-party Git 工具退役为
  `GIT_TOOLS_SERVER_NAME` / `APP_TOOLS_SERVER_NAME` 常量 alias；删除
  `app-tools.test.ts`；相关测试改用内联 `FirstPartyToolServer` fixture。
- 保留 `appToolsGit` 与会话 `firstPartyTools['git-tools']` 的 legacy 迁移/
  开关逻辑，用于兼容已存会话与旧配置；`FirstPartyToolRegistry` 仍承载
  config/mcp/history 等非 Git 工具服务器。

验证：

- `server/git.test.ts` 72 tests 通过；
- `npx vitest run` 定向回归通过（含 git-broadcast、permission-broker、
  first-party routes、runtime-v2 runner、Git hooks、GitPanel、
  WorktreeChanges、diff provider、plugin SDK、testkit）；
- `npm run typecheck` 五套 tsconfig 全部通过。

**仍未完成（2026-12-07 已全部收口，见下方 Phase H 收口记录）**

- ~~`@claude-react-web/plugin-client` 已建立…`git-panel` 仍自带 HTTP 类型与 fetch 封装~~
- ~~`FirstPartyToolRegistry` 整体未删除；`McpTab` 的 first-party tools 开关迁到插件详情尚未做~~
- ~~Plugin Center 全页 UI 重构…尚未实施~~（全页 `PluginCenterPage` 已落地）

### Phase H 收口实现记录（2026-12-07）

**git-panel 迁移到 `@claude-react-web/plugin-client`**

- `plugins/git-panel/src/client.ts` 改用 `createGitClient` / `watchGitSnapshots`
  与包内 wire 类型；手写 `request()` 与重复接口删除。解析只发生在构建期：
  插件 esbuild 脚本 alias 到 `packages/plugin-client/src/index.ts`，
  `vitest.config.ts` 镜像同一 alias，根 `tsconfig.json` `paths` 供类型检查；
  `dist/client.mjs` 仍是自包含产物。插件独立重构建需要宿主仓库。
- 唯一行为差异：非 JSON 错误体时兜底文案变为包内英文；`error.requestFailed`
  键不再使用（保留）。

**统一 ToolServerRegistry，删除 FirstPartyToolRegistry**

- 宿主内置服务器（`skills-tools` / `mcp-tools` / `marketplace-tools`，以及
  dev 的 `history-tools` / `appdebug`）经
  `server/tool-servers/builtin-servers.ts` 以合成 owner
  `HOST_TOOL_PLUGIN_ID = 'claude-react-web'`（`source: 'bundled'`）注册进同一
  registry；工具改为 `PluginToolDefinition`，会话 cwd / sessionId 从每次调用的
  `PluginToolContext` 读取。上下文由 `createHostServices` + 完整权限目录构建
  （host 为受信进程；`network.fetch` 的空 host 列表是惰性项，已在模块注释说明）。
- `FirstPartyToolRegistry` 与其单例删除；session 注入、permission-broker 只读
  豁免、git-broadcast mutating 集合全部读同一 registry。`/first-party-tools`
  别名随 Settings 卡片的移除一并删除（无消费者），`/tool-servers` 是唯一的
  列表接口。会话/全局 legacy 开关（`firstPartyTools`、`appToolsGit`）保留用于
  已存会话与配置迁移。
- 接受的差异：mutating 集合按 `readOnlyHint !== true` 推导，mcp/marketplace/
  appdebug 的写工具因此也会触发一次 debounced git-snapshot 广播；插件声明与
  内置同名的 server id 现在会让插件激活失败（单 registry 重复守卫），生产无
  冲突实例。

**first-party 开关迁到 Plugin Center**

- Settings 会话面板与全局设置里的 first-party 工具卡删除；Plugin Center 的
  Tool servers 面板与每个插件详情渲染逐 server 的全局默认开关（写
  `config.firstPartyTools`，成功后 `onConfigChanged` 让 App 的 `globalPrefs`
  重取）。内置服务器以“内置 / Built-in”分组展示。会话级 override 仍可在
  新建会话时设置，或走 `POST /sessions/:id/tools/:name/toggle`。
- 清理：无消费者的 `useGitWrite` 删除；Plugin Center 全页重构计划标记为已实现。

**验证**：`npm run typecheck`（六套 tsconfig）、`npm run lint`、
`npm run verify:agent-notes`、定向套件（Plugin Center / Settings / git-panel /
tool-servers / session-manager / permission-broker / git-broadcast / i18n copy）
全绿。全量 `npm test` 的剩余失败均为 Windows 环境类（win32 进程树终止计时、
Git Bash 路径转义、临时目录 EBUSY、worktree 工具测试的 POSIX/Windows 路径断言），
位于本次未触碰的文件。决策记录：
`.agents/notes/implemented/architecture/2026-12-07-phase-h-tool-registry-unification.md`。


