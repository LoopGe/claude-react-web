# Agent Note: Native Agent Team with independent teammate sessions

Status: implemented

## Problem

native 的 `Agent`/`Task` 是同一份 session log 里的侧链嵌套运行：一次性、深度 1、运行结束只有 final report，不能作为可继续的队友会话，也没有共享任务板。现有 `Task*` 是 CLI parity 的个人 checklist，`TasksPanel` 是后台任务清单，都不是团队协作面。

需要一套 Agent Team：Lead 可以派生具名队友，每个队友有独立 session、独立 transcript 和上下文，可以并行工作、继续对话、被用户打开；成员共享一份带 owner/依赖/写入范围的任务板，并能互相发消息。

## Decision

Team 由一个 Lead session 和若干独立 teammate session 组成。Lead 是开启 Team mode 的普通 session（`teamRootId === 自己`、`teamName === 'lead'`）；teammate 是新建的独立 session（自己的 id、v3 log、provider handle、transcript、权限与 WS 订阅）。Team 的任务板和消息索引放在 host 级 per-team `TeamStore`，成员身份由 session meta 的 Team 绑定派生。

### 领域模型与会话绑定

- **Session 绑定**：`SessionMeta` / `Session` 增加 `teamRootId`、`teamName`、`teamParentId`、`teamMode`。`coerceMeta` 规范化绑定：root 强制名为 `lead` 且保留 `teamMode`；member 必须有合法成员名，缺失/非法则整条绑定丢弃；member 不带 `teamMode`。`SessionInfo.team` 投影 `{ rootId, name, parentId?, role, enabled }`，member 的 `enabled` 实时读取 root 的 Team mode，root/member 切换模式时向相关成员广播 `session-update`。
- **Team mode**：`POST /sessions/:id/team-mode`（`{ enabled: boolean }`）。仅 root/普通非 Side Chat session 可开启或切换；member 调用返回 `TEAM_ROOT_REQUIRED`；对未绑定 team 的普通 session 关闭是幂等 no-op。开启时先 `TeamStore.ensure(rootId)` 再写入绑定与 `teamMode: true`；真实的状态切换会通过 `TeamService.touchTeam(rootId)` 递增 TeamStore `rev`（快照 `rev` 跨模式切换保持单调；不可读/损坏的 store 不阻止关闭模式，快照继续携带 `failure`）。关闭只把 `teamMode` 置 false，保留绑定、成员、任务和消息，下一轮 native `rebuildTools` / `teamPolicySection` 不再挂载 Team 工具与 policy，自动 notice 也暂停。
- **Fork / clear**：`fork` 不复制 Team 字段，产物是普通 session；`/clear` 对任何带 `teamRootId` 的 session 返回 400 `team_session_not_clearable`（保留旧 id 的成员绑定无法原地迁移）。
- **删除**：删除 root 在 per-root 独占操作内执行（`TeamService.runExclusive`，与 teammate spawn/初始任务投递串行，避免删除完成后落下孤儿成员或重建 TeamStore 文件）：先逐个删除全部 member（各自走正常 delete 路径），再删除 root 本身并移除 TeamStore 文件、结束快照订阅；删除单个 member 时把它 owned 的 `pending`/`in_progress` 任务清 owner 回 `pending`，`completed`/`cancelled` 保留 owner 历史，消息记录保留。
- **重启 / resume**：绑定随 `SessionMeta` 持久化；resume 保持同一 session id，spawn 的 Session 字面量从 `existingMeta` 继承 Team 字段；`respawnInPlace` 复用同一 Session 对象；重启后成员由 `SessionStore` 重新派生，TeamStore 文件按 rootId 恢复。

- **TeamStore（host 级）**：位于 `<stateDir>/teams/<rootId>.json`，`schema: 1`，保存 `rootId`、`createdAt`、`updatedAt`、`rev`、`nextTaskNumber`、`nextMessageSeq`、`tasks`、`messages`，以及可选的 `writeScopesMode?: 'advisory' | 'enforced'`（缺失视为 `advisory`，旧 schema-1 文件无需迁移；混跑忽略该字段的旧 host 与强制该字段的新 host 不受支持）。
  - **跨进程锁与写入新鲜度（5A）**：通用 `server/json-file-lock.ts` 提供 `withJsonFileLock`（进程内按 lock path 排队 + 跨进程 `<file>.lock` 租约）与 `jsonFileRevision`。`ensure`/`mutate` **始终**先拿锁再从磁盘重读后再改（同一 mtime tick 的同大小写入不会因 mtime+size 看似未变而覆盖）；`delete` 也在锁内执行且删除成功后才清缓存（失败保留原缓存与文件）；`read` 才使用 mtime+size revision 快路径，miss 时拿锁重读；`refreshIfStale` 供跨 host 轮询探测并在变化/缺失时先清缓存再交由调用方重读。锁超时抛 `TeamStoreLockedError`，`TeamService.mapStoreError` 映射为新的 `TEAM_STORE_BUSY`（409）；锁内只调用内部 `*Locked` helper，不嵌套调用另一 TeamStore 公共方法（本地锁队列不可重入）。App Plugin 的 JSON lock wrapper 保持在 `server/app-plugins/json-file-lock.ts`，沿用原有 HttpError 409 文案。
  - 写失败或 mutator 抛错不改变缓存与磁盘；文件损坏（非 JSON、schema 不符、rootId 不匹配、字段非法，包括非法 `writeScopesMode`）抛 `TeamStoreCorruptError`：`TeamSnapshot` 携带 `failure` 保持只读可见，所有任务/消息 mutation 返回 `TEAM_STORE_CORRUPT` 且不会覆盖损坏文件。
  - 快照 `tasks` 排除 `deletedAt` tombstone；`messages` 上限 500（写入时裁掉最旧）；`rev` 单调；`writeScopesMode` 默认 `advisory` 投影进 `TeamSnapshot`。快照不包含成员，客户端从全局 sessions 列表按 `SessionInfo.team` join。
  - **跨 host 快照轮询（5B）**：`TeamService` 只在存在活跃 `team-subscribe` 的 root 上定时（默认 2s，unref）调用 `store.refreshIfStale`；另一 host 写入/删除后先让缓存失效再 `buildSnapshot` 推完整快照（本地 mutation 已更新缓存 revision，因此不会重复广播）。另一 host 删除 root 使文件消失时广播空/disabled 快照（`rev: 0`；客户端 `preferSnapshot` 把空 rev-0 快照视为新基线，以便后续重建的 TeamStore 从低 rev 重新开始）；后续 tick 不再重复上报。最后一个订阅释放时停表，`TeamService.dispose()`（由 `SessionManager.shutdown()` 调用）清定时器并结束所有订阅迭代器。

### TeamService 与任务板

- **Actor 解析**：调用者身份只来自服务端 session id（`TeamHost.sessionState`），模型不能伪造；名字只在本 Team 内解析。Lead 要求 `teamMode === true`；member 的启用状态取 root 的 Team mode；非 Team / 已关闭一律 `TEAM_DISABLED`。
- **派生队友**：`TeamService.spawnMember` 仅 lead 可调用；成员名匹配 `^[a-z][a-z0-9-]{0,31}$` 且不能为 `lead`，Team 内唯一，上限 8（`TEAM_MAX_MEMBERS`）。可选 `isolation: 'shared' | 'worktree'`（默认 `shared`；非法值 `TEAM_ISOLATION_INVALID`）。`host.createMember` 在 SessionManager 中创建独立 session：继承 lead 的 provider/cwd/model/permissionMode/agent/preset/profileId/effort/thinking/taskBudget/autoCompactWindow/betas/hooks/additionalDirectories/enabledPlugins/cliDebug/memory/fastMode/MCP 组成/UI prefs（live root 还带 `skillOverride`/`toolProfile`），标题为成员名，不继承 worktree 元数据。`isolation: 'worktree'` 时由 `resolveWorktreeBase` 从 lead **当前工作区 HEAD**（`live.activeWorktree.path ?? root.activeWorktree?.path ?? root.cwd`，包含 lead 自己已进入的 worktree/分支）取 `baseSha`，并从 `git rev-parse --git-common-dir` 的父目录解析主仓，`provisionWorktree(stateDir, id, mainRepo, { baseCwd, baseSha })` 建成员独立 worktree + 分支；lead 在主仓落后于自身 worktree 分支时成员仍从 lead 当前 HEAD 开工。worktree 在 spawn 前 provision，因此若 `spawn` 失败会显式 `removeWorktreeForSession` 清理刚建的目录/注册（按现有规则保留分支），不会留下无 meta 的孤儿目录；初始任务投递失败走 `deleteMember` 正常清理。初始 task 作为 `Team message from lead:\n...` 用户消息投递；投递或记录失败会删除新 session（并尽量记录失败消息/错误）再抛错。创建 session 前先读一次 TeamStore，损坏时不产生任何 session 副作用。成员名检查 + 创建在同一 per-root 独占操作队列（`TeamService.runExclusive`）内串行，防并发重名。
- **任务板**：`team-N` 单调递增不复用；上限 256 个未删除任务；字段 `subject`（≤200）、`description`（≤16384）、`status`（`pending`/`in_progress`/`completed`/`cancelled`）、`owner?`、`createdBy`、`blockedBy`、`writeScopes`（相对 glob，≤32 项，每项 ≤500）、`createdAt`/`updatedAt`、`revision`、`deletedAt?`。空白条目忽略；其余 `writeScopes` 在创建/编辑时即校验并规范化：`\` 统一为 `/`、去掉前导 `./`/重复斜杠/尾斜杠，规范化后为空、绝对路径、盘符与 `..` 一律拒绝；只支持 `*`（单段）、`**`（零或多段）、`?`（单个非分隔字符），非法 scope 返回 `TEAM_TASK_INVALID`。
- **writeScopes 强制执行（4B）**：Team 级开关 `writeScopesMode`，默认 `advisory`（仅 policy 提示）；`enforced` 时 `TeamService.checkWriteScope(sessionId, finalTargetPath)` 只约束 **member**（lead 不受限），且只覆盖 Write/Edit/NotebookEdit：
  - 守卫由三个工具在各自拿到**最终 canonical target** 后统一调用（Write/NotebookEdit 的 `resolveWritableTarget` 结果、Edit 的 `state.assertEditable` 返回的 `realPath`），不是在 `resolveWritableTarget` 一处加；`allowOutsideRoots`（sandboxEscalation）只管路径围栏，守卫仍会执行并因目标落在 base 目录外而拒绝。
  - 匹配基准是 member 的 base cwd（隔离成员的 worktree 根，`SessionMeta.cwd`/`live.cwd`），不随 EnterWorktree 的 `ctx.cwd` 漂移；解析时对 base 取 realpath，相对路径用 `/` 规范化，Windows 下大小写不敏感，base 之外的目标一律拒绝。
  - 仅 member 自己拥有的 `in_progress` 非删除任务中**非空** `writeScopes` 可授权写入；没有任何此类任务（含所有 in-progress 任务 `writeScopes` 为空）一律拒绝并提示先 claim 带 scope 的任务；多个任务的 scope 取并集；已完成/已取消/他人的任务不授权。
  - Bash、PowerShell、MCP 及其他工具不受约束（Windows 上 Bash 也不走沙箱），没有文件锁；policy 与 Note 均明确这一点，不对外宣称文件锁。
  - TeamStore 损坏或繁忙时守卫 fail-open（按 advisory 放行并记日志）：它是协作护栏而非安全边界。member 的内嵌 Agent/Task 嵌套运行通过同一 `assertWriteAllowed` 守卫（同一 session id）继承约束，不能借嵌套 run 绕过。
  - `TeamService.setWriteScopesMode`（仅 lead；用户 REST 以 lead 身份调用）校验 `advisory`/`enforced`，非法值 `TEAM_SETTINGS_INVALID`，写入后递增 store `rev` 并广播快照；同步 `writeScopesModeOf(rootId)` 缓存随每次 store 读写更新，`primeTeam` 在 team session resume 时预热，保证首轮 policy 准确。
- **动作与授权**：`claim`（无人或本人或 lead；置 `in_progress`，被未完成依赖阻塞时 `TEAM_TASK_BLOCKED`）、`release`（owner/lead → `pending` 清 owner；completed/cancelled 拒绝）、`edit`（owner/lead；无人任务仅 lead 可编辑）、`set_dependencies`（owner/lead；依赖必须存在、不能自依赖、DFS 检测环 → `TEAM_TASK_DEPENDENCY_CYCLE`）、`complete`（owner/lead；每次 complete 都检查依赖，依赖已取消或被重新打开时拒绝 `TEAM_TASK_BLOCKED`）、`cancel`（owner/lead；completed 需先 reopen）、`reopen`（owner/lead；仅 completed/cancelled）、`reassign`（仅 lead，owner 字符串或 `null` 清空）、`delete`（owner/lead；有未删除任务依赖它时 `TEAM_TASK_HAS_DEPENDENTS`；置 `deletedAt` tombstone）。`createTask` 指定 `owner` 时，只有 lead 可以指派给其他成员；普通队员只能指定自己或不指定（避免绕过 lead-only reassign）。所有更新可在输入带 `expectedRevision`，不匹配返回 `TEAM_TASK_STALE_REVISION`；每次成功 mutation 递增 task.revision 并推完整快照。任务变更不投递消息、不自动唤醒任何成员。
- **消息与通知**：`sendMessage` 将 `to` 解析为 `lead` 或同 Team 成员，投递 `Team message from <from>:\n<text>`；目标忙默认排队，`steer: true` 在忙时经现有 `steerQueuedMessage` 尝试注入（失败保留队列位置）；非 slept 的 dormant 目标先 `resume`；slept / terminated / 投递失败记录 `delivered: false` + `error` 并抛 `TEAM_TARGET_UNAVAILABLE`。消息记录 `seq` 单调、种类 `message | notice`、`from`/`to`、`delivered`、`error`，上限 500。
- **跨 host 归属护栏（5C）**：native writer lease 的只读探测 `isFileLeaseHeld`（不获取/不回收 gate）经 `AgentProvider.isSessionHeldElsewhere` 暴露；`SessionManager.teamSessionState` 为非本机 live 的 dormant meta 填 `hostedElsewhere`。`TeamService.deliverAndRecord` 对**两个方向**（lead→member 消息/初始任务与 member→lead 的完成通知、等待审批通知）在 `hostedElsewhere` 时都明确拒绝：不调用 `host.deliverMessage`、不尝试本地 `resume`，记录 `delivered: false` + 含 "live in another host instance (web or desktop); cross-host team delivery is not supported" 的错误；`SessionManager.deliverTeamMessage` 同样在 resume 前拦截。审批面（`listPending`/`decide`/`resolvePlanReview`/`answerQuestion`/`clarifyQuestion`）对另一 host 持有的 session 返回 409 `session/hosted-elsewhere`，而不是误导性的 404。真正的跨 host 转发留给 4C 的 RPC 通道（单独立项）。
- **完成通知**：SessionManager 的 `PumpDeps.onTurnSettling` 在真实 turn 结算（`settlesTurn`）后 `setImmediate` 调 `TeamService.onTurnSettled(sessionId)`。仅当调用者是 member、处于 idle（仍有排队 turn 时跳过并在下一次结算再报）、Team mode 开启、root 未 terminated 时，向 lead 投递 `Team notice: teammate "<name>" finished a turn.\n<lastTurnSummary 截断>`；root 忙则排队，空闲则开启下一 turn。
- **审批汇总**：member 的 pending 请求（permission / question / plan-review / plugin approval）仍走各自 session 的 permission broker；`SessionManager.notifyGlobalPermissionRequest` 在 member 属于 Team、Team mode 开启、root 未 terminated 且 `s.pending.size === 1`（一轮等待的首个请求）时调用 `TeamService.onMemberWaitingApproval(memberId, label)`，向 lead 记录并投递 `Team notice: teammate "<name>" is waiting for the user to approve: <label>...`（`team-notice` 来源）；同一轮等待的并发请求不重复通知，失败只记日志、不阻塞成员。Team 页的 `TeamApprovalsCard` 汇总成员请求：对 `pendingPermissionCount > 0` 的成员拉取现有 `GET /sessions/:memberId/permissions`，并监听 `global-permission-request`、`session-update`、`session-removed` 实时对账；`permission` 类型内联 Allow / Deny（复用现有 `POST /sessions/:memberId/permissions/:pid/decide`），`question` / `plan-review`（含 plugin approval）显示摘要与 Open member 到成员会话作答。lead 模型只收到 notice，不能审批；policy 明确说明审批由用户在 Team 页处理。
- **订阅**：`TeamService.subscribe(rootId)` 用 `createAsyncSubscription` 维护 per-root 订阅集合与初始快照；每次任务/消息 mutation、模式切换和成员删除释放任务后 `broadcastSnapshot(rootId)` 推完整快照；`removeTeam` 结束订阅并删除文件。

### Native Team 工具、policy 与嵌套剥离

- `server/providers/team-port.ts` 定义 neutral `TeamToolPort`（`context`, `spawnMember`, `listAgents`, `sendMessage`, `createTask`, `listTasks`, `getTask`, `updateTask`）与 `TeamToolError(code)`。`CreateSessionOptions.teamPort` 由 SessionManager 注入，native provider 透传到 `NativeSession`；SessionManager 把 `TeamError` 映射成 `TeamToolError`，因此 native core 不导入 host 服务。
- `server/providers/native/tools/team.ts` 提供 7 个工具：`team_spawn`（仅 lead）、`team_list_agents`、`team_send_message`、`team_task_create`、`team_task_list`、`team_task_get`、`team_task_update`（action 枚举包含 claim/release/edit/set_dependencies/complete/cancel/reopen/reassign/delete）。成功返回 compact JSON（`{ task }` / `{ tasks }` / `{ message }` 等）；`TeamToolError` 返回 `{ error: { code, message } }` + `isError: true`；畸形输入抛 `ToolInputError`。
- `teamPort.context(sessionId)` 每轮从 SessionManager 实时读取 `{ rootId, selfId, name, role, enabled, writeScopesMode, worktree? }`：`rebuildTools` 只在 `enabled` 时把 Team 工具挂到主线程工具表（在 persona/tool-profile allowlist 过滤之后追加，Team mode 是这一表面的唯一开关，policy 与工具集不漂移），member 过滤掉 `team_spawn`；`turnSystem` 在每轮动态拼入 `renderTeamPolicy(ctx)`（lead / member 两套说明：独立 session、workspace 隔离模式（shared 共享目录 vs 成员自有 worktree/branch，来自 `worktree`）、writeScopes 当前模式（advisory 提示 vs enforced 仅约束队友 Write/Edit/NotebookEdit、Bash/PowerShell/MCP 与 lead 不受限、无文件锁）、任务板流程、`expectedRevision`、消息与完成通知、不要委托给嵌套 run）。Team 工具不在 `buildFullTools` 的 `fullTools` 中，因此 `nestedTools`、Agent/Task 嵌套运行、dream run 都看不到 Team 工具，`subagentSystem` 也不含 Team policy；`team_spawn` schema/描述带可选 `isolation`，`team_list_agents` 输出每个会话的 `branch`/`worktree`（含 session 自有 worktree 或当前 EnterWorktree 的 active worktree；active branch 为 null 时 policy 标明 detached HEAD）。
- `SAFE_AUTO_TOOLS` 加入 7 个 `team_*` 名称：它们是 session-local 控制工具，不触碰文件/网络，auto 模式不调用 classifier、不弹权限框（与 `Task*` 一致）。三个文件写工具（Write/Edit/NotebookEdit）通过 `ToolContext.assertWriteAllowed`（main 与 nested run 共用）调用 `TeamToolPort.checkWriteScope`，拒绝消息抛 `ToolInputError` 给模型。

### 协议与 UI

- **WS**：新增 inbound `team-subscribe` / `team-unsubscribe`（`rootId`），outbound `team-snapshot`（`kind + TeamSnapshot`）。frame bridge 独立维护 per-connection `teamSubs`（不依赖 session message 订阅），seed 一份快照后转发后续完整快照，重复订阅去重，取消/关闭连接时释放；`team` 帧加入 `shared/ws-protocol.ts` 的通用 union 并在 server/client 绑定导出。
- **REST**：`GET /sessions/:id/team` 返回 `TeamSnapshot`（member id 解析到 lead；普通 session 返回空 disabled 快照）；`POST /sessions/:id/team-mode` 返回 `{ session, team }`。
- **REST 写入口**：`POST /sessions/:id/team/tasks`、`PATCH /sessions/:id/team/tasks/:taskId`、`POST /sessions/:id/team/messages`（`:id` 可为 lead 或 member，解析到 root 并以 lead 身份调用 TeamService；畸形 body 400；成功返回 `{ task|message, team }` 最新快照；TeamError 顶层 `code` 由客户端 `toApiError` 解析，UI 按错误码本地化提示，stale revision 触发快照刷新）。`PATCH /sessions/:id/team/settings` `{ writeScopesMode }` 切 advisory/enforced（非法值 400 `TEAM_SETTINGS_INVALID`），返回 `{ team }`。
- **跨 host 轮询与故障码**：TeamService 的订阅轮询让另一 host 的任务/消息/模式变更同步到本机客户端；`TEAM_STORE_BUSY`、`TEAM_ISOLATION_INVALID`、`TEAM_ISOLATION_FAILED`、`TEAM_SETTINGS_INVALID` 均有客户端本地化文案。
- **Client hub**：`useWsHub` 新增 ref-counted `subscribeTeam(rootId)`，重连时自动重发持有的 team 订阅，最后持有者释放时发 `team-unsubscribe`。
- **Team 页**：新增侧边面板页 `team`（`+` 菜单 `overview/git/files/tasks/team/...`），渲染 Team mode 卡片（开关 + writeScopes 强制开关及提示 + 存储错误/操作错误）、`TeamApprovalsCard`（成员审批汇总）、Members 卡片（lead + member，状态复用 `statusLabel`，pending permission 数量徽标；有 worktree 的成员行展示分支；点击成员通过 `onSelectSession` 打开其独立 session）、Tasks 卡片（subject/id/status/owner/依赖数；`enabled && !failure` 时提供新建任务表单、任务行内联编辑 subject/description/writeScopes/owner/blockedBy 及 claim/release/complete/cancel/reopen/delete（两次点击确认删除），全部带 `expectedRevision`）和 Messages 卡片（最近 50 条、kind/from→to/投递失败提示；`enabled && !failure` 时提供目标下拉 + 文本发送，不暴露 steer）。查看 member 的 Team 页时显示 `Back to lead` 入口并隐藏开关；Team 页以 `session.id` 为 key 在切换 session 时重挂载，并用 WS 快照（按 `rev` 防回退，空 rev-0 快照作为清理/重建基线）+ REST 初始快照。
- **侧栏**：`mergeSidebarOrder` 与 Side Chat 一样过滤 `team.role === 'member'`，侧栏与 header nav strip 每个 Team 只显示 lead 一行；`SessionCard` 在 lead 标题行显示 people 图标徽标（`sessionCard.teamLeadAria`）。成员仍在全局 `sessions` 中，Team 页可 join 状态并通过 `handleSelectFromSidebar` 打开。
- **文案与样式**：新增文案全部落在 `shared/i18n/dictionaries/{en,zh}/chat.ts`、`transcript.ts` 与 `nav.ts`；Team 页复用既有 `.side-page` / `.side-card` / `.side-list-row` / `.btn` 表面类，仅加布局与小徽标样式，不新增设计语言注册表面。

### 消息来源的当前边界

Team 消息与通知通过普通 `sm.send` 投递（走目标 session 的权限/压缩/排队逻辑），模型可见文本保留 `Team message from <from>:` / `Team notice: ...` 前缀；同时携带 neutral 来源元数据：`SessionManager.send` 的可选 `origin` → `AgentUserMessage.origin` → native `projectSdkInputToNative` 映射为 `MessageSourceMap` 的 `team-message` / `team-notice` source（含 `from`），以 v3-only source 持久化在 `user/message` 上（`eventRequiresV3`）。回放与磁盘历史把 source 投影/透传为用户帧 `origin`（`projectNeutralEventToLegacy`、`history-reader.normalize`；`SDKMessageOrigin` 扩展两类）。客户端把非 human `origin` 判为非人类消息：`MessageView` 渲染带发送者标签的 Team 来源卡片（展示时剥离重复前缀），`deriveDeliveryStatus`/queued 计数排除这类消息，rewind 入口也要求 human。旧日志没有 source 时仍按普通用户消息渲染。

### Team page UX follow-ups (2026-12-18)

- **Global team attention**: `src/team/team-attention.tsx` subscribes `team-subscribe` for every team root present in the session list (`TeamAttentionProvider` mounted at the App root under `WsHubProvider`), merges `team-snapshot` frames through the shared `preferTeamSnapshot` guard, and keeps a browser-local `lastReadSeq` watermark per root (`TEAM_LAST_READ_SEQ_KEY` in localStorage, same model as `LAST_SEEN_TURN_KEY`; pruned when the root disappears, reset on an empty rev-0 snapshot or a lower max seq after store recreation). Attention = unread member→lead messages (`to === 'lead'`, `seq > lastReadSeq`) + member `pendingPermissionCount`; the `team` side-tab renders `TeamAttentionBadge`, lead rows in `SessionCard` gain a second-line chip row (running members, approvals, unread) only when there is attention, and `SessionHoverContent` adds a team breakdown line. TeamPage advances the watermark while mounted and window-focused and offers `Mark all read`. No new notification pipeline: `useSessionNotifications` already covers member permission/turn-complete toasts and OS notifications.
- **Assign & notify**: creating a task for a teammate or changing its owner to one (UI checkbox, default on while the member is not asleep/terminated) posts a team message after the task write; a failed notice keeps the task and surfaces a warning plus the failed message record. Native tools `team_task_create` and `team_task_update` (reassign only) accept `notify?: boolean` (default true for a teammate assignee); success returns `{ task, message }`, delivery failure returns `{ task, notificationError }` without `isError` so the model does not retry the create. `formatTaskAssignmentText` in `shared/team.ts` is the tool-side text; the Team page uses localized `team.taskAssignMessage`. The Team page message composer targets teammates only (never `lead`).
- **Member controls**: member rows split into an open button and a `⋯` `ContextMenu`: stop current turn (`POST /sessions/:id/interrupt`, working only), sleep (`/sleep`, idle only; disabled hint while working), wake (`/resume`, dormant/slept; restores the session without starting a turn), rename (new `PATCH /sessions/:id/team/members/:memberId`), and remove (menu click shows an inline confirm, then `DELETE /sessions/:id`). `TeamService.renameMember` is lead-only and requires an enabled team, validates `isValidTeamMemberName` and uniqueness, rewrites non-deleted task owners inside `runExclusive`, invokes the new `TeamHost.renameMember` (SessionManager updates `teamName`, follows the title when empty/old name, broadcasts `session-update`), and broadcasts the snapshot if owners changed; message history keeps old names. `TEAM_NAME_INVALID` / `TEAM_NAME_TAKEN` map to localized copy.
- **Task board**: client-side status filter chips with counts over the owner filter (`all/pending/in_progress/completed`, plus `cancelled` when >0), owner select, inline quick actions (claim disabled while blocked by incomplete dependencies, complete/release, reopen, edit) and a collapsed `Completed / Cancelled` group. The edit panel saves subject/description/writeScopes/dependencies/owner in one Save via chained CAS (`edit → set_dependencies → reassign`); cancel task and two-click delete stay in the panel. The writeScopes field label switches with `writeScopesMode`.

## Alternatives considered

- **单日志内 Team（上一版提案）**：队友只是同一 log 的命名侧链 agent。改动较小，但队友不能作为独立 session 被打开/继续/恢复，消息、权限与休眠语义都受限；既然产品目标是独立 teammate session，此方案被否决。
- **把 Team 任务存进 root session 的 native log（DSH 做法）**：DSH 的 TeamService 绑定 Lead Session log，但我们的 member 可在 root 休眠时工作，跨 session 任务读写不应依赖 root provider 存活，也不该为协调状态改 native v3 事件解析。改用 host 级 TeamStore。
- **复用 `Task*` / `TasksPanel`**：`Task*` 是 CLI parity 的每 session 个人 checklist（无 CAS/owner 授权/reassign 语义），`TasksPanel` 是后台 shell/subagent/monitor 清单；直接改它们会破坏 parity 且把两件事混在一起。Team 任务板保持独立工具与 Team 页。
- **把现有 `Agent` 工具改成创建独立 session**：会改变现有嵌套 subagent/transcript/任务面板语义与大量测试，并让模型无法区分一次性子任务与持久队友。保留 `Agent`，新增 `team_spawn` 等 Team 工具。
- **复用 Side Chat 的 `parentId`/`forkBoundaryUuid` 承载 Team 成员**：Side Chat 是 fork 边界语义（继承前缀、抽屉展示），与 Team 的持久成员/任务/消息/级联不同，混用会让 fork/历史读取/UI 判断互相干扰。新增独立 Team 字段 `teamRootId`/`teamName`/`teamParentId`。
- **通过 CreateSessionOptions 之外的全局单例注入 Team 端口**：会让 provider registry 和测试装配依赖进程级可变状态；改为每次 spawn 传 `teamPort`，`respawnInPlace` 同样携带，保证同一个 session 的 core 始终回调到它的 TeamService。
- **把 Team 成员也显示在侧栏**：每新增一个队友都会污染全局会话列表，且 lead/member 关系在扁平列表中不可见；隐藏成员、通过 Team 页 roster 打开/返回 lead，保留了成员作为完整 session 的能力。
- **写入只靠 mtime+size 缓存或只靠进程内队列**：另一 host 的同大小快速写入会落在同一 mtime tick，缓存看似未变导致覆盖；改为写入路径一律锁内读盘，只在只读快路径使用 revision。锁内嵌套调用公共 TeamStore 方法会自我阻塞，所以拆出 `*Locked` 内部 helper。
- **把 writeScopes 守卫只放在 `resolveWritableTarget`**：Edit 走 `NativeReadState.assertEditable`、不走该函数；而且 sandboxEscalation 会跳过根目录校验。守卫改为三个工具在最终 canonical target 上统一调用，且不因 `allowOutsideRoots` 跳过；嵌套 Agent/Task 共用同一 guard。
- **writeScopes 相对当前 `ctx.cwd` 解析**：EnterWorktree 会改变 `ctx.cwd`，语义漂移；改为相对 member 的 base cwd / worktree 根并用规范化绝对路径匹配（Windows 大小写不敏感）。
- **worktree 固定从主仓 HEAD 分支**：lead 自己已在 worktree 分支上时成员会从错误基线开工；改为从 lead 当前工作区 HEAD 取 `baseSha`、主仓只作为 `git worktree add` 的执行仓库。spawn 失败时显式清理刚建的 worktree 目录/注册（分支按既有规则保留）。
- **为 `writeScopesMode` 做 schema 2 迁移**：字段是向后兼容的可选值，保留 schema 1 并让旧文件默认 `advisory`；混跑会忽略该字段的旧 host 不受支持，在 Note 明确。enforced 模式下“无 in-progress 任务 / writeScopes 为空”一律拒绝写入而不是放行；Bash/PowerShell/MCP 明确不约束，不对外宣称文件锁。
- **本轮实现跨 host 转发/远程队友**：属于独立子系统（主机注册/配对/版本握手、远端执行、transcript/审批代理），先做归属护栏明确拒绝，RPC 通道单独排期（4C）。

## Consequences

- **已获得**：Lead 与每个 teammate 都是完整 session，可独立打开、继续对话、休眠/恢复、删除；Task 板与消息日志在 root 休眠时仍可读写；原生工具和 policy 随 Team mode 下一轮动态挂载/移除；嵌套 Agent/Task 与非 Team 会话零影响（无 port 或 disabled 时不挂工具、不渲染 policy）；`team_spawn isolation: 'worktree'` 可给队友独立 worktree/分支（从 lead 当前 HEAD 切出），Team 页成员行显示分支；Team 级 `writeScopesMode: 'enforced'` 对队友的 Write/Edit/NotebookEdit 生效（含嵌套 Agent/Task）；双 host 共享 state root 时 Team 文件写入锁内合并、跨 host 变更经订阅轮询同步；跨 host 目标被明确拒绝并记录归属 host 错误。
- **代价与边界**：
  - 删除 root 会级联删除所有成员，且先删成员再删 root，部分失败时可能留下已删除成员与存活 root（fail-visible，不静默吞错）；
  - `/clear` 在 v1 禁止 Team 会话，因为 `/clear` 会分配新 session id，无法原地迁移成员绑定；
  - worktree 隔离是可选 `team_spawn` 参数（默认 shared 兼容现有行为），本轮不做一键 merge 分支；成员 worktree 删除时按既有规则保留分支；
  - writeScopes 强制只约束队友的 Write/Edit/NotebookEdit；Bash、PowerShell、MCP 及其他工具不受约束（Windows 上 Bash 不走沙箱），没有文件锁；lead 不受限；enforced 模式下队友必须拥有至少一个带非空 `writeScopes` 的 `in_progress` 任务才能写文件，空 scope 任务不授权任何路径；TeamStore 损坏/繁忙时守卫 fail-open 并记日志（协作护栏，不是安全边界）；
  - 成员仍用自身 permission broker；Team 页汇总成员 pending 请求，`permission` 请求可直接允许/拒绝，`question`/`plan-review` 打开成员会话作答；lead 模型只收到等待审批的 notice、不能审批；
  - 成员被侧栏隐藏后不在 nav strip 中，只能从 Team 页打开/返回；
  - 每个 teammate 是完整 provider session，最多 8 个（`TEAM_MAX_MEMBERS`）；任务 256、消息 500；
  - 完成 notice 与成员主动 `team_send_message` 可能重复通知 lead，v1 接受；
  - TeamStore 写入由跨进程 `<file>.lock` 串行（锁内读盘合并），但读写仍非事务；跨 host 变更靠订阅 root 的 2s 轮询，未被订阅的 root 不轮询；混跑忽略 `writeScopesMode` 的旧 host 与强制该字段的新 host 不受支持；损坏仍 fail-visible；
  - 跨 host 目标（另一 host 持有 native writer lease）的团队消息/通知被明确拒绝并记录失败，不做自动转发/本地抢占；RPC 转发与远程队友留给 4C；
  - Team 消息仍以带前缀的普通 user message 投递（模型文本保留前缀，来源元数据只用于 transcript 区分）；Team 页支持用户以 lead 身份创建/编辑任务（带 CAS）、发送消息与切换 writeScopes 模式，与模型工具共用同一 TeamService 规则；
  - 开启 Team mode 需要 `TeamStore.ensure` 落盘成功，磁盘失败时 API 返回错误且不改变 session 绑定。

## Testing

- `server/team-store.test.ts`（12）：ensure/read 副本隔离、12 并发 mutation 串行、mutator 抛错不落盘、损坏文件 fail-visible 且不覆盖、schema/rootId/非法 `writeScopesMode` 校验、delete、非法路径；双实例共享目录时旧缓存不会覆盖新写入、同大小改写（同 mtime+size）仍被写入路径读到、`refreshIfStale` 探测外部写入/删除并失效缓存、跨进程锁占用抛 `TeamStoreLockedError`。
- `server/team-service.test.ts`（43）：快照/订阅/退订、跨 host 轮询（远端写入失效缓存并广播、远端删除广播空快照、只轮询活跃订阅 root 且释放订阅/dispose 后停表）、损坏 store 无副作用、`TEAM_STORE_BUSY` 映射、Team mode 关闭、spawn 校验/上限/失败回滚/isolation 校验转发、listAgents 含 branch/worktree、任务板建改查/CAS/授权/依赖/上限、writeScopes 规范化与非法拒绝、writeScopesMode 切换权限、checkWriteScope 强制语义（advisory/无任务/空 scope/lead 放行/base 外拒绝/Windows 大小写/完成失效/损坏 fail-open）、消息投递与失败记录/500 上限、跨 host 归属拒绝（lead→member 与 member→lead 通知）、完成/等待审批通知、成员删除释放任务、removeTeam。
- `server/session-manager-team.test.ts`（21）：Team mode 开关与持久化重载、损坏 TeamStore 处理、普通/member/Side Chat 规则、独立队友创建与初始任务投递、worktree 隔离（从 lead 当前 HEAD、lead 自有 worktree 分支前进、spawn 失败清理目录/注册保留分支）、member enabled 投影、消息与完成通知、审批通知去重、`/clear` 拒绝、fork 清空绑定、unload/resume 保留绑定、删除成员/root 级联、Task/Message/Settings 写路由、跨 host 占用目标拒绝且不本地 resume、shutdown 停轮询并结束订阅、REST/HTTP 错误映射。
- `server/providers/native/tools/write-scope-guard.test.ts`：Write/Edit/NotebookEdit 都在最终 target 上调用 `assertWriteAllowed`，拒绝时不落盘；sandboxEscalation（allowOutsideRoots）仍执行守卫。
- `shared/team-write-scope.test.ts`：writeScopes 规范化/拒绝规则、`*`/`**`/`?` 语义、Windows 大小写选项、非法存储 scope 不抛错。
- `server/providers/native/tools/team.test.ts`：7 个工具 schema/参数转发（含 `team_spawn isolation`）/compact JSON/只读工具 `readOnlyHint`、`TeamToolError` 错误映射、输入校验、lead/member policy 文案不变量（advisory/enforced、worktree 隔离、Bash/MCP 边界、嵌套 run 不挂 Team）。
- `server/providers/native/e2e-team.test.ts`（4）：Team mode 开启/关闭工具与 policy 挂载、`team_task_create` 落库并进入下一轮模型请求、member 工具与 policy 范围、`nestedTools`/`subagentSystem` 无 Team 痕迹、工具白名单不影响 Team 工具；enforced 模式下队友 Write 被守卫拒绝/允许路径成功，嵌套 Agent 内的 Write 继承同一守卫被拒。
- `server/providers/native/session-log/lease.test.ts`：`isFileLeaseHeld` 只读探测（本进程租约、外 host gate、不创建/不回收 gate）。
- `src/side-panel/TeamPage.test.tsx`（14）：REST 初始种子与 toggle、成员 roster/状态/审批徽标/打开与 worktree 分支展示、writeScopes 强制开关 PATCH 与刷新、member 视图返回 lead + WS 快照更新/投递失败、存储损坏时禁止开启/设置，较新 WS 快照不被慢 REST 种子覆盖且 failure 快照优先、空 rev-0 快照重置基线；任务新建/编辑/complete/二次确认删除、发消息、stale 提示 + 刷新、只读条件。
- `src/transport/web.test.ts`：`toApiError` 解析 TeamError 顶层 `code`。
- `src/side-panel/TeamApprovalsCard.test.tsx`（5）：按 pending 计数拉取成员 pending、permission 内联 Allow/Deny、`global-permission-request` 实时 upsert 与 question 打开成员、pending 归零清理、失败提示与重新对账、加载失败时的错误提示。
- `server/providers/native/session-log/format.test.ts` / `native-host-frame-adapter.test.ts` / `history-reader.test.ts` / `shared/user-frames.test.ts` / `src/session-store/normalize.test.ts` / `src/components/message-list/MessageView.team.test.tsx`：Team source 的 v3 持久化/legacy origin 投影、磁盘 normalize 透传、host origin 回读为 neutral source、非 human 判定与 queued 计数排除、Team 消息/通知卡片渲染。
- `src/utils/session-sort.test.ts`：`mergeSidebarOrder` 隐藏 team member、保留 lead。
- 既有 `SidePanel.test.tsx` 更新 `+` 菜单页面顺序；i18n 字典 parity + `verify:i18n-copy` + `verify:agent-notes` 通过；设计语言/radius/size 门禁除并行 WIP 的 `inline-style-literals`（`NewSessionDialog.tsx:924`）外通过。

- `src/team/team-attention.test.tsx` (5): team-root subscription/release, unread + pending approvals + member summary, monotonic mark-read persistence and reload, empty rev-0 and sequence-reset watermark resets. `src/side-panel/TeamAttentionBadge.test.tsx` (1) + `src/components/session-list/SessionCard.team.test.tsx` (2): badge count/breakdown label and sidebar lead-row chips (ordinary rows stay single-line).
- `src/side-panel/TeamPage.test.tsx` extended to 25: status/owner filters and collapsed done group, blocked-claim disabling, enforced writeScopes label, create/edit assignment notices with failure warning, member stop/sleep/wake/rename/remove flows, mark-all-read with the attention provider.
- Team 页布局细化（2026-12-18）：修复 `.side-list-row` 后置 `align-items: center` 覆盖团队堆叠行导致的横向溢出（规则提升为 `.side-list-row.team-*`）；顶部团队模式收敛为一行状态条（writeScopes 收进 ⚙ 折叠设置，强制时显示 note）；任务行改两行结构（标题最多 2 行 + 独立 meta 行，主操作常显、其余进 `⋯` ContextMenu，菜单删除用行内确认框）；成员行用 `.session-status-dot` + 状态文字；消息卡增加 All/Messages/Notices/Unread 过滤、通知单行与普通消息 4 行 clamp（`TeamMessageBody` 按布局溢出测量 + 多行文本 hint 决定展开按钮，展开状态仅本地组件 state）、`inline code` 渲染与未读强调条（`TeamAttentionSummary.lastReadSeq` 暴露水位）；任务卡头部放 New task、消息卡头部放 Mark all read（`SideCard` 新增 `action` slot）。`src/styles/team-row-layout.test.ts` 守住堆叠行优先级与 clamp/省略规则；`TeamPage.test.tsx` 扩到 27（⋯ 菜单删除行内确认、消息过滤/折叠/行内 code/未读）。
- `server/providers/native/tools/team.test.ts` extended: `notify` default true for teammate owners, `notify:false` / lead / unowned skips, `notificationError` on delivery failure, reassign-only notify, boolean input validation, policy wording. `server/team-service.test.ts` rename tests (owner rewrite, validation, uniqueness, membership, lead-only, disabled); `server/session-manager-team.test.ts` rename route + task owner migration.

## Deferred

- 4C 远程队友与跨 host RPC 转发（主机注册/配对/版本握手、远端 provider 执行、transcript/审批流代理、无共享文件系统语义）：单独立项；本轮只做归属护栏，目标被另一 host 持有时明确拒绝并记录归属 host 错误；
- worktree 一键 merge 回主分支/lead 分支（本轮只创建独立 worktree + 保留分支，不自动合并）；
- writeScopes 对 Bash/PowerShell/MCP 等非文件写工具的约束与真正的文件锁/worktree 权限隔离（明确不在本轮承诺范围）。

## Related

- [Native subagent transcripts](../architecture/2026-11-12-native-subagent-transcripts.md)：普通 `Agent`/`Task` 仍是同一 log 的侧链嵌套会话；本决策不改变该机制。
- [Native background tasks](../architecture/2026-11-11-native-background-tasks.md) 与 [native async-orchestration parity](2026-11-27-native-async-orchestration-parity.md)：现有嵌套 subagent/Task*/TaskOutput 语义保持。
- [Single session group with side panel](../architecture/2026-12-07-single-session-group-with-side-panel.md)：Team 页与成员打开/返回复用现有侧边面板与单 Chat 模型。