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

### TeamStore（host 级）

- 位于 `<stateDir>/teams/<rootId>.json`，`schema: 1`，保存 `rootId`、`createdAt`、`updatedAt`、`rev`、`nextTaskNumber`、`nextMessageSeq`、`tasks`、`messages`。
- 每 root 一条串行操作队列（`read`/`ensure`/`mutate`/`delete` 都入队），`mutate` 接收同步 mutator，成功后在写前 clone，自动递增 `rev`/`updatedAt`，用 `writeAtomicDurable`（fsync tmp + rename）落盘成功后才更新内存缓存；写失败或 mutator 抛错不改变缓存与磁盘。
- 文件损坏（非 JSON、schema 不符、rootId 不匹配、字段非法）抛 `TeamStoreCorruptError`：`TeamSnapshot` 携带 `failure` 字段保持只读可见，所有任务/消息 mutation 返回 `TEAM_STORE_CORRUPT` 且不会覆盖损坏文件。
- 快照 `tasks` 排除 `deletedAt` tombstone；`messages` 上限 500（写入时裁掉最旧）；`rev` 单调。快照不包含成员，客户端从全局 sessions 列表按 `SessionInfo.team` join。

### TeamService 与任务板

- **Actor 解析**：调用者身份只来自服务端 session id（`TeamHost.sessionState`），模型不能伪造；名字只在本 Team 内解析。Lead 要求 `teamMode === true`；member 的启用状态取 root 的 Team mode；非 Team / 已关闭一律 `TEAM_DISABLED`。
- **派生队友**：`TeamService.spawnMember` 仅 lead 可调用；成员名匹配 `^[a-z][a-z0-9-]{0,31}$` 且不能为 `lead`，Team 内唯一，上限 8（`TEAM_MAX_MEMBERS`）。`host.createMember` 在 SessionManager 中创建独立 session：继承 lead 的 provider/cwd/model/permissionMode/agent/preset/profileId/effort/thinking/taskBudget/autoCompactWindow/betas/hooks/additionalDirectories/enabledPlugins/cliDebug/memory/fastMode/MCP 组成/UI prefs（live root 还带 `skillOverride`/`toolProfile`），标题为成员名，不继承 worktree 元数据。初始 task 作为 `Team message from lead:\n...` 用户消息投递；投递或记录失败会删除新 session（并尽量记录失败消息/错误）再抛错。创建 session 前先读一次 TeamStore，损坏时不产生任何 session 副作用。成员名检查 + 创建在同一 per-root 独占操作队列（`TeamService.runExclusive`）内串行，防并发重名。
- **任务板**：`team-N` 单调递增不复用；上限 256 个未删除任务；字段 `subject`（≤200）、`description`（≤16384）、`status`（`pending`/`in_progress`/`completed`/`cancelled`）、`owner?`、`createdBy`、`blockedBy`、`writeScopes`（advisory，≤32 项，每项 ≤500）、`createdAt`/`updatedAt`、`revision`、`deletedAt?`。
- **动作与授权**：`claim`（无人或本人或 lead；置 `in_progress`，被未完成依赖阻塞时 `TEAM_TASK_BLOCKED`）、`release`（owner/lead → `pending` 清 owner；completed/cancelled 拒绝）、`edit`（owner/lead；无人任务仅 lead 可编辑）、`set_dependencies`（owner/lead；依赖必须存在、不能自依赖、DFS 检测环 → `TEAM_TASK_DEPENDENCY_CYCLE`）、`complete`（owner/lead；每次 complete 都检查依赖，依赖已取消或被重新打开时拒绝 `TEAM_TASK_BLOCKED`）、`cancel`（owner/lead；completed 需先 reopen）、`reopen`（owner/lead；仅 completed/cancelled）、`reassign`（仅 lead，owner 字符串或 `null` 清空）、`delete`（owner/lead；有未删除任务依赖它时 `TEAM_TASK_HAS_DEPENDENTS`；置 `deletedAt` tombstone）。`createTask` 指定 `owner` 时，只有 lead 可以指派给其他成员；普通队员只能指定自己或不指定（避免绕过 lead-only reassign）。所有更新可在输入带 `expectedRevision`，不匹配返回 `TEAM_TASK_STALE_REVISION`；每次成功 mutation 递增 task.revision 并推完整快照。任务变更不投递消息、不自动唤醒任何成员。
- **消息与通知**：`sendMessage` 将 `to` 解析为 `lead` 或同 Team 成员，投递 `Team message from <from>:\n<text>`；目标忙默认排队，`steer: true` 在忙时经现有 `steerQueuedMessage` 尝试注入（失败保留队列位置）；非 slept 的 dormant 目标先 `resume`；slept / terminated / 投递失败记录 `delivered: false` + `error` 并抛 `TEAM_TARGET_UNAVAILABLE`。消息记录 `seq` 单调、种类 `message | notice`、`from`/`to`、`delivered`、`error`，上限 500。
- **完成通知**：SessionManager 的 `PumpDeps.onTurnSettling` 在真实 turn 结算（`settlesTurn`）后 `setImmediate` 调 `TeamService.onTurnSettled(sessionId)`。仅当调用者是 member、处于 idle（仍有排队 turn 时跳过并在下一次结算再报）、Team mode 开启、root 未 terminated 时，向 lead 投递 `Team notice: teammate "<name>" finished a turn.\n<lastTurnSummary 截断>`；root 忙则排队，空闲则开启下一 turn。
- **审批汇总**：member 的 pending 请求（permission / question / plan-review / plugin approval）仍走各自 session 的 permission broker；`SessionManager.notifyGlobalPermissionRequest` 在 member 属于 Team、Team mode 开启、root 未 terminated 且 `s.pending.size === 1`（一轮等待的首个请求）时调用 `TeamService.onMemberWaitingApproval(memberId, label)`，向 lead 记录并投递 `Team notice: teammate "<name>" is waiting for the user to approve: <label>...`（`team-notice` 来源）；同一轮等待的并发请求不重复通知，失败只记日志、不阻塞成员。Team 页的 `TeamApprovalsCard` 汇总成员请求：对 `pendingPermissionCount > 0` 的成员拉取现有 `GET /sessions/:memberId/permissions`，并监听 `global-permission-request`、`session-update`、`session-removed` 实时对账；`permission` 类型内联 Allow / Deny（复用现有 `POST /sessions/:memberId/permissions/:pid/decide`），`question` / `plan-review`（含 plugin approval）显示摘要与 Open member 到成员会话作答。lead 模型只收到 notice，不能审批；policy 明确说明审批由用户在 Team 页处理。
- **订阅**：`TeamService.subscribe(rootId)` 用 `createAsyncSubscription` 维护 per-root 订阅集合与初始快照；每次任务/消息 mutation、模式切换和成员删除释放任务后 `broadcastSnapshot(rootId)` 推完整快照；`removeTeam` 结束订阅并删除文件。

### Native Team 工具、policy 与嵌套剥离

- `server/providers/team-port.ts` 定义 neutral `TeamToolPort`（`context`, `spawnMember`, `listAgents`, `sendMessage`, `createTask`, `listTasks`, `getTask`, `updateTask`）与 `TeamToolError(code)`。`CreateSessionOptions.teamPort` 由 SessionManager 注入，native provider 透传到 `NativeSession`；SessionManager 把 `TeamError` 映射成 `TeamToolError`，因此 native core 不导入 host 服务。
- `server/providers/native/tools/team.ts` 提供 7 个工具：`team_spawn`（仅 lead）、`team_list_agents`、`team_send_message`、`team_task_create`、`team_task_list`、`team_task_get`、`team_task_update`（action 枚举包含 claim/release/edit/set_dependencies/complete/cancel/reopen/reassign/delete）。成功返回 compact JSON（`{ task }` / `{ tasks }` / `{ message }` 等）；`TeamToolError` 返回 `{ error: { code, message } }` + `isError: true`；畸形输入抛 `ToolInputError`。
- `teamPort.context(sessionId)` 每轮从 SessionManager 实时读取 `{ rootId, selfId, name, role, enabled }`：`rebuildTools` 只在 `enabled` 时把 Team 工具挂到主线程工具表（在 persona/tool-profile allowlist 过滤之后追加，Team mode 是这一表面的唯一开关，policy 与工具集不漂移），member 过滤掉 `team_spawn`；`turnSystem` 在每轮动态拼入 `renderTeamPolicy(ctx)`（lead / member 两套说明：独立 session、共享目录、writeScopes 仅 advisory、任务板流程、`expectedRevision`、消息与完成通知、不要委托给嵌套 run）。Team 工具不在 `buildFullTools` 的 `fullTools` 中，因此 `nestedTools`、Agent/Task 嵌套运行、dream run 都看不到 Team 工具，`subagentSystem` 也不含 Team policy。
- `SAFE_AUTO_TOOLS` 加入 7 个 `team_*` 名称：它们是 session-local 控制工具，不触碰文件/网络，auto 模式不调用 classifier、不弹权限框（与 `Task*` 一致）。

### 协议与 UI

- **WS**：新增 inbound `team-subscribe` / `team-unsubscribe`（`rootId`），outbound `team-snapshot`（`kind + TeamSnapshot`）。frame bridge 独立维护 per-connection `teamSubs`（不依赖 session message 订阅），seed 一份快照后转发后续完整快照，重复订阅去重，取消/关闭连接时释放；`team` 帧加入 `shared/ws-protocol.ts` 的通用 union 并在 server/client 绑定导出。
- **REST**：`GET /sessions/:id/team` 返回 `TeamSnapshot`（member id 解析到 lead；普通 session 返回空 disabled 快照）；`POST /sessions/:id/team-mode` 返回 `{ session, team }`。
- **REST 写入口**：`POST /sessions/:id/team/tasks`、`PATCH /sessions/:id/team/tasks/:taskId`、`POST /sessions/:id/team/messages`（`:id` 可为 lead 或 member，解析到 root 并以 lead 身份调用 TeamService；畸形 body 400；成功返回 `{ task|message, team }` 最新快照；TeamError 顶层 `code` 由客户端 `toApiError` 解析，UI 按错误码本地化提示，stale revision 触发快照刷新）。
- **Client hub**：`useWsHub` 新增 ref-counted `subscribeTeam(rootId)`，重连时自动重发持有的 team 订阅，最后持有者释放时发 `team-unsubscribe`。
- **Team 页**：新增侧边面板页 `team`（`+` 菜单 `overview/git/files/tasks/team/...`），渲染 Team mode 卡片（开关 + 存储错误/操作错误）、`TeamApprovalsCard`（成员审批汇总）、Members 卡片（lead + member，状态复用 `statusLabel`，pending permission 数量徽标；点击成员通过 `onSelectSession` 打开其独立 session）、Tasks 卡片（subject/id/status/owner/依赖数；`enabled && !failure` 时提供新建任务表单、任务行内联编辑 subject/description/writeScopes/owner/blockedBy 及 claim/release/complete/cancel/reopen/delete（两次点击确认删除），全部带 `expectedRevision`）和 Messages 卡片（最近 50 条、kind/from→to/投递失败提示；`enabled && !failure` 时提供目标下拉 + 文本发送，不暴露 steer）。查看 member 的 Team 页时显示 `Back to lead` 入口并隐藏开关；Team 页以 `session.id` 为 key 在切换 session 时重挂载，并用 WS 快照（按 `rev` 防回退）+ REST 初始快照。
- **侧栏**：`mergeSidebarOrder` 与 Side Chat 一样过滤 `team.role === 'member'`，侧栏与 header nav strip 每个 Team 只显示 lead 一行；`SessionCard` 在 lead 标题行显示 people 图标徽标（`sessionCard.teamLeadAria`）。成员仍在全局 `sessions` 中，Team 页可 join 状态并通过 `handleSelectFromSidebar` 打开。
- **文案与样式**：新增文案全部落在 `shared/i18n/dictionaries/{en,zh}/chat.ts`、`transcript.ts` 与 `nav.ts`；Team 页复用既有 `.side-page` / `.side-card` / `.side-list-row` / `.btn` 表面类，仅加布局与小徽标样式，不新增设计语言注册表面。

### 消息来源的当前边界

Team 消息与通知通过普通 `sm.send` 投递（走目标 session 的权限/压缩/排队逻辑），模型可见文本保留 `Team message from <from>:` / `Team notice: ...` 前缀；同时携带 neutral 来源元数据：`SessionManager.send` 的可选 `origin` → `AgentUserMessage.origin` → native `projectSdkInputToNative` 映射为 `MessageSourceMap` 的 `team-message` / `team-notice` source（含 `from`），以 v3-only source 持久化在 `user/message` 上（`eventRequiresV3`）。回放与磁盘历史把 source 投影/透传为用户帧 `origin`（`projectNeutralEventToLegacy`、`history-reader.normalize`；`SDKMessageOrigin` 扩展两类）。客户端把非 human `origin` 判为非人类消息：`MessageView` 渲染带发送者标签的 Team 来源卡片（展示时剥离重复前缀），`deriveDeliveryStatus`/queued 计数排除这类消息，rewind 入口也要求 human。旧日志没有 source 时仍按普通用户消息渲染。

## Alternatives considered

- **单日志内 Team（上一版提案）**：队友只是同一 log 的命名侧链 agent。改动较小，但队友不能作为独立 session 被打开/继续/恢复，消息、权限与休眠语义都受限；既然产品目标是独立 teammate session，此方案被否决。
- **把 Team 任务存进 root session 的 native log（DSH 做法）**：DSH 的 TeamService 绑定 Lead Session log，但我们的 member 可在 root 休眠时工作，跨 session 任务读写不应依赖 root provider 存活，也不该为协调状态改 native v3 事件解析。改用 host 级 TeamStore。
- **复用 `Task*` / `TasksPanel`**：`Task*` 是 CLI parity 的每 session 个人 checklist（无 CAS/owner 授权/reassign 语义），`TasksPanel` 是后台 shell/subagent/monitor 清单；直接改它们会破坏 parity 且把两件事混在一起。Team 任务板保持独立工具与 Team 页。
- **把现有 `Agent` 工具改成创建独立 session**：会改变现有嵌套 subagent/transcript/任务面板语义与大量测试，并让模型无法区分一次性子任务与持久队友。保留 `Agent`，新增 `team_spawn` 等 Team 工具。
- **复用 Side Chat 的 `parentId`/`forkBoundaryUuid` 承载 Team 成员**：Side Chat 是 fork 边界语义（继承前缀、抽屉展示），与 Team 的持久成员/任务/消息/级联不同，混用会让 fork/历史读取/UI 判断互相干扰。新增独立 Team 字段 `teamRootId`/`teamName`/`teamParentId`。
- **通过 CreateSessionOptions 之外的全局单例注入 Team 端口**：会让 provider registry 和测试装配依赖进程级可变状态；改为每次 spawn 传 `teamPort`，`respawnInPlace` 同样携带，保证同一个 session 的 core 始终回调到它的 TeamService。
- **把 Team 成员也显示在侧栏**：每新增一个队友都会污染全局会话列表，且 lead/member 关系在扁平列表中不可见；隐藏成员、通过 Team 页 roster 打开/返回 lead，保留了成员作为完整 session 的能力。

## Consequences

- **已获得**：Lead 与每个 teammate 都是完整 session，可独立打开、继续对话、休眠/恢复、删除；Task 板与消息日志在 root 休眠时仍可读写；原生工具和 policy 随 Team mode 下一轮动态挂载/移除；嵌套 Agent/Task 与非 Team 会话零影响（无 port 或 disabled 时不挂工具、不渲染 policy）。
- **代价与边界**：
  - 删除 root 会级联删除所有成员，且先删成员再删 root，部分失败时可能留下已删除成员与存活 root（fail-visible，不静默吞错）；
  - `/clear` 在 v1 禁止 Team 会话，因为 `/clear` 会分配新 session id，无法原地迁移成员绑定；
  - writeScopes 仅 advisory，v1 不做 worktree 隔离、文件锁、远程成员；成员共享 root cwd；
  - 成员仍用自身 permission broker；Team 页汇总成员 pending 请求，`permission` 请求可直接允许/拒绝，`question`/`plan-review` 打开成员会话作答；lead 模型只收到等待审批的 notice、不能审批；
  - 成员被侧栏隐藏后不在 nav strip 中，只能从 Team 页打开/返回；
  - 每个 teammate 是完整 provider session，最多 8 个（`TEAM_MAX_MEMBERS`）；任务 256、消息 500；
  - 完成 notice 与成员主动 `team_send_message` 可能重复通知 lead，v1 接受；
  - TeamStore 每 root 串行队列是进程内串行（未做跨进程文件锁）；共享 state root 的 web/desktop 双 host 同时编辑同一 Team 文件仍可能后写覆盖（与定期 JSON 文件风险同类），损坏会 fail-visible；
  - Team 消息仍以带前缀的普通 user message 投递（模型文本保留前缀，来源元数据只用于 transcript 区分）；Team 页支持用户以 lead 身份创建/编辑任务（带 CAS）和发送消息，与模型工具共用同一 TeamService 规则；
  - 开启 Team mode 需要 `TeamStore.ensure` 落盘成功，磁盘失败时 API 返回错误且不改变 session 绑定。

## Testing

- `server/team-store.test.ts`：ensure/read 副本隔离、12 并发 mutation 串行、mutator 抛错不落盘、损坏文件 fail-visible 且不覆盖、schema/rootId 校验、delete、非法路径。
- `server/team-service.test.ts`（30）：快照/订阅/退订、损坏 store 无副作用（拒绝发送/创建且不覆盖文件）、Team mode 关闭、spawn 校验/上限/失败回滚、listAgents、任务板建改查/CAS/owner-lead 授权/创建 owner 限制/依赖阻塞与环（含已完成任务在依赖重开后被阻塞）/tombstone/依赖删除保护/256 上限/list filter、消息投递与失败记录/500 上限、完成通知与跳过条件、等待审批通知与跳过条件、成员删除释放任务、removeTeam。
- `server/session-manager-team.test.ts`（15）：Team mode 开关与持久化重载、损坏 TeamStore 时禁止开启但仍可关闭且不覆盖损坏文件、普通 session no-op 与 member/Side Chat 拒绝、独立队友创建与初始任务投递、member enabled 投影、消息与完成通知、成员等待审批通知一次/并发第二个不重复、`/clear` 拒绝、fork 清空绑定、unload/resume 保留绑定、删除 member 释放任务、删除 root 级联并清理 TeamStore、Task/Message 写路由（member id 解析到 root、CAS stale、非法 body、disabled 409）、REST/HTTP 错误映射。
- `server/frame-bridge.team.test.ts`：`team-subscribe` seed/update/去重/取消/关闭清理，缺 rootId 与 unavailable 错误。
- `server/providers/native/tools/team.test.ts`：7 个工具 schema/参数转发/compact JSON/只读工具 `readOnlyHint`、`TeamToolError` 错误映射、输入校验、lead/member policy 文案不变量。
- `server/providers/native/e2e-team.test.ts`（3）：SessionManager + NativeProvider 脚本流下 Team mode 开启后工具/policy 出现、`team_task_create` 真实落库并在下一轮模型请求可见、关闭后下一轮消失；member 只有非 spawn 工具与成员 policy；`nestedTools` 和 `subagentSystem` 无 Team 痕迹；session 工具白名单只含 Read 时 Team 工具仍挂载。
- `src/side-panel/TeamPage.test.tsx`（13）：REST 初始种子与 toggle POST、成员 roster/状态/审批徽标与点击打开、member 视图返回 lead + WS 快照更新/投递失败、存储损坏时禁止开启但允许关闭、toggle 失败提示、较新 WS 快照不被慢 REST 种子覆盖且 failure 快照优先；新建任务、编辑并 complete（带 `expectedRevision`）、二次确认删除、发送消息、stale 错误提示 + 刷新、Team mode 关闭/存储损坏时保持只读。
- `src/transport/web.test.ts`：`toApiError` 解析 TeamError 顶层 `code`。
- `src/side-panel/TeamApprovalsCard.test.tsx`（5）：按 pending 计数拉取成员 pending、permission 内联 Allow/Deny、`global-permission-request` 实时 upsert 与 question 打开成员、pending 归零清理、失败提示与重新对账、加载失败时的错误提示。
- `server/providers/native/session-log/format.test.ts` / `native-host-frame-adapter.test.ts` / `history-reader.test.ts` / `shared/user-frames.test.ts` / `src/session-store/normalize.test.ts` / `src/components/message-list/MessageView.team.test.tsx`：Team source 的 v3 持久化/legacy origin 投影、磁盘 normalize 透传、host origin 回读为 neutral source、非 human 判定与 queued 计数排除、Team 消息/通知卡片渲染。
- `src/utils/session-sort.test.ts`：`mergeSidebarOrder` 隐藏 team member、保留 lead。
- 既有 `SidePanel.test.tsx` 更新 `+` 菜单页面顺序；i18n 字典 parity + `verify:i18n-copy` + `verify:agent-notes` 通过；设计语言/radius/size 门禁除并行 WIP 的 `inline-style-literals`（`NewSessionDialog.tsx:924`）外通过。

## Deferred

- worktree 隔离、writeScopes 强制执行、远程队友；
- TeamStore 跨进程锁与双 host 同 Team 写入合并。

## Related

- [Native subagent transcripts](../architecture/2026-11-12-native-subagent-transcripts.md)：普通 `Agent`/`Task` 仍是同一 log 的侧链嵌套会话；本决策不改变该机制。
- [Native background tasks](../architecture/2026-11-11-native-background-tasks.md) 与 [native async-orchestration parity](2026-11-27-native-async-orchestration-parity.md)：现有嵌套 subagent/Task*/TaskOutput 语义保持。
- [Single session group with side panel](../architecture/2026-12-07-single-session-group-with-side-panel.md)：Team 页与成员打开/返回复用现有侧边面板与单 Chat 模型。