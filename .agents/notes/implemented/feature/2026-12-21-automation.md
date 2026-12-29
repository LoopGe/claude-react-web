# Agent Note: 自动任务（Automations）与持久化调度

Status: implemented

## Problem

用户需要在应用里创建会自己执行的 AI 任务（「每天早上 9 点检查失败测试」「20 分钟后提醒我」「每小时巡检构建」）。实施前的现状：

- 只有一次性的 scheduled send（`POST /sessions/:id/schedules`）：进程内内存态、重启即丢、单次 `fireAt`、只投给已存在且已加载的 session、休眠即失败，没有重复/cron、结果历史或 WS 推送。
- 模型没有创建/管理自动任务的工具，用户说「每天帮我做 X」只能由模型在回复里建议手动重复。
- 现有后台计时（update 检查、dream、stuck GC）都是硬编码功能，缺少通用持久化触发器、生命周期状态机、失败重试与跨 host（web/desktop 共享 state dir）防重入。

参考 `D:\codes\opencode` 的 automation（持久化、`at/every/cron`、生命周期、`claim/settle` CAS、调度循环、工具面），按本项目的会话所有权、权限模式、沙箱与共享存储架构落地。

## Decision

M1/M2 已在服务端实现持久化自动任务：一条记录 = 名称 + 定时触发器（`at` / `every` / `cron` + 固化 IANA 时区）+ prompt 动作（目标为**已有会话**，或每次运行按保存的 spawn 组合快照新建一个普通会话），存储于 `<stateDir>/automations.json`。每个 host 进程运行同一个 1s 调度循环，通过现有跨进程文件锁做逐 run 原子认领（无全局 leader）。到期时以带 `automation` 来源标记的普通用户 turn 把提示词 `send` 进目标会话（休眠则先 `resume`；`new-session` 则先创建/接管会话并落盘 checkpoint），交互式权限/问题/计划评审/MCP 授权/对话框在自动化 turn 中自动拒绝或取消，绝不挂起等人。

### 数据模型与纯逻辑

- `shared/automation.ts`：`AutomationTrigger`（`at` 含相对时间创建时固化为 ISO 时刻、`every` 最小 1 分钟、`cron` 5 段）、`AutomationPromptAction`（`prompt` ≤ 32 KiB，`target` 为 `{kind:'session', sessionId}` 或 `{kind:'new-session', title?, composition: SessionSpawnSnapshot}`；快照显式保存 cwd/model/agent/preset/presetRevision/profileId/permissionMode/effortLevel/thinking/betas/fastMode/taskBudget/additionalDirectories/memory/mcpServerNames/enabledPlugins/firstPartyTools，供之后每次运行重建普通会话；`sessionSpawnSnapshotFromSession` 复用 "New like this" 的字段复制语义）、`AutomationRecord`（`status active|paused|done`、`nextDueAt`、`retryAt`、`runCount`、`lastRunAt`、`lastOutcome fired|late|skipped|disabled|failed|expired`、`lastOutput`、`lastMessageUuid`、`lastSessionId`/`lastSessionRun`（`new-session` 本次 run 创建/接管会话的落盘 checkpoint）、`claim {owner, run, startedAt, expiresAt}`、`expiresAt`、`maxRuns`）、`automationPromptTargetEqual`/`automationActionEqual`（忽略对象键序，编辑时判断目标是否变化）、`AutomationView`（wire 视图去掉 claim，附线上 `running` 投影）、`AutomationTurnOrigin`。
- `shared/automation-schedule.ts`：无依赖的 5 段 cron 解析（列表/范围/步长/月与周名称、周日 0/7、DOM/DOW 同时受限时 OR 语义）、基于 `Intl` 的 IANA 墙钟→UTC 换算（春跳不存在时间跳过、秋回拨重复时间只映射到首次出现）、`planTrigger` / `nextSlotAfter` / `previewTriggerRuns`，客户端预览与服务端调度同源。
- `server/automation-lifecycle.ts`：纯状态机。`claimScheduled` / `claimManual`（claim 租约 2 分钟，过期可被任意 host 以同一 run 编号重新认领）；`settleRun` 以 `claim.run` 做 CAS：暂停/进行中编辑时仍记录历史但不推进新调度、触发器被替换时保留新计划，传入 `sessionId` 时同时记录 `lastSessionId`/`lastSessionRun`；错过槽位跳过不补发（`every` 保相位、cron 取 `ended` 之后严格下一槽）；`at` 跑完即 done；`expiresAt` 仅在槽位迟到超过 `LATE_AFTER_MS`(60s) 后或下一槽晚于过期时间时结束；`maxRuns` 达到即 done；合并 `skipped` 推进槽位但不计 `runCount`；失败调用 `deferUntil` 保留 due 槽位并复用 run 编号（幂等键不变）；`pauseRecord` / `resumeRecord`（错过的 `at` 跑一次 late、重复触发跳到 now 之后、过期直接 done/expired）；`editRecord`（替换触发器重启计划、暂停保持暂停、done 因新触发器或过期时间变化重新激活、`maxRuns` 达上限则 done）。
- `server/automation-store.ts`：版本化 envelope `<stateDir>/automations.json`；`mutate` 在 `withJsonFileLock` 内重读文件、应用回调、`writeAtomic` 立即落盘（claim 必须先持久化才可执行），并返回 changed/removed 供 hub 广播；`syncFromDisk` 只读采纳对端写入；坏记录逐条跳过、坏文件按空处理并告警。

### 调度与执行

- `server/automation-service.ts`：CRUD + 校验（名称、cwd 绝对且存在、目标会话存在且与 cwd 同一工作区（`sameCwd`）；`new-session` 快照严格校验已知字段、cwd 绝对存在且与工作区一致、标题 ≤200、permissionMode/effort/thinking/taskBudget/memory/betas/firstPartyTools 类型；含 `preset` 时用 `PresetResolver` 在创建/更新时解析并固化 `enabledMcpServers`/`firstPartyTools`/`thinking`/agent 与当前 `presetRevision`，含 `agent` 时用 `AgentDefinitionLookup` 校验；仅改标题/提示词等重发同一快照时直接复用原快照不重新解析 preset；触发器 plan、过期时间不得早于首槽/下次运行、每 cwd 上限 100、disabled → 403、runNow 冲突 409）。`tick` 扫描到期/到期过期记录，按 `maxConcurrentRuns` 并发执行；锁内先 `expireRecord`，未启用时 `deferDue`（保留槽位、`retryAt=now+1h`、outcome `disabled`）；已有目标会话缺失/永久终止或 `new-session` 捕获的 persona 不再可用时 `pauseWithReason`（`lastOutcome='failed'` + 原因）；目标会话由其他 host 持有（`SessionManager.isSessionHeldElsewhere`）时跳过不烧槽位。`runNow` 不消耗 scheduled 槽位。`executeClaim` 通过 `checkpointClaimedSession` 在派发前把 `new-session` 新会话 id 以 claim 校验写回 `lastSessionId`/`lastSessionRun`。
- `server/automation-runner.ts`：已有会话目标——校验会话存在/非终止，合并检查（`run.scheduled && lastMessageUuid` 且 `SessionManager.isPromptPending` → `skipped`），休眠则 `resume`，再 `send(sessionId, prompt, "automation:<id>:<run>", undefined, origin)`；`clientOperationId` 复用 per-session 幂等账本，崩溃重试不重复投递；404/410 等不可恢复错误抛 `AutomationPreconditionError` 暂停任务，其余错误 5 分钟后同 run 重试。`new-session` 目标——先确认工作区目录存在；同一 run 若已有 `lastSessionId` checkpoint 且会话仍可用（可被任意 host `resume`）则直接接管，否则经 `AutomationRunnerHost.createSession` 创建新普通会话（默认标题 `target.title ?? record.name`），**先 checkpoint 再派发**并复用同一 `automation:<id>:<run>` 幂等键；创建返回 400/404/410 或 agent 不可用消息归为 precondition 暂停，其余错误 5 分钟同 run 重试。`server/automation-host.ts` 的 `createAutomationRunnerHost` 把快照映射成 `SessionManager.create` 选项（`effortLevel`→`effort`、`firstPartyTools` 过滤布尔、`mcpServerNames` 经 `mergeMcpServersAsync` 解析为 `mcpServers`、`fastMode` 后置 best-effort `setFastMode`），并把既有查询/发送委托给 SessionManager。
- `server/automation-scheduler.ts`：每 host 1s unref tick（本地变更通过 service wake listener 立即唤醒）、每 2s `refreshFromDisk` 采纳对端写入并发布快照；启动于 `bootstrap.ts`，`shutdown()` 停止。
- `server/automation-hub.ts`：全局频道 JSON hub，seed 最新快照、每次变更广播 `automation-changed`；`frame-bridge.ts` 转发为 `automations-snapshot` / `automation-changed` 帧（`shared/ws-protocol.ts` 定义）。

### 运行历史与 turn 报告（Phase 1）

- `shared/automation.ts`：新增 `AutomationRunRecord`（`run`/`trigger`/`startedAt`/`finishedAt`/`attemptCount`/`outcome`/`execution`/`reasonCode`/`reason`/`output`/`sessionId`/`messageUuid`/`messagePreview`/`errorCode`/`errorMessage`/`turnSummary`/`denials`/`denialCount`）、`AutomationExecutionStatus`（`not-started|dispatched|running|completed|failed|interrupted|unknown`）、`AutomationReasonCode`、`AutomationDenialRecord`/`Kind`、`AutomationTurnReport`；`AutomationRecord.history` 保留最近 20 条（单条 output/reason/error 以 4 KiB UTF-8 截断，denial 明细最多 20 条但 `denialCount` 保留准确计数），coerce 时逐条容错；`AutomationView` 不含 `history`，避免 WS snapshot 携带完整历史。
- `server/automation-lifecycle.ts`：claim 时创建/复用一个 run 历史条目（失败/退避重试改同一条目并递增 `attemptCount`，跳过槽位保留自己的条目以免覆盖下一 run）；settle 写入投递 outcome、session/message、消息预览与 dispatched/终态（若 turn 报告早于 dispatch settle 到达则保留终态）；`recordClaimedFailure`/`recordUnclaimedOutcome`/`recordRunSession` 记录前置条件失败（结构化 `reasonCode`）、expired/disabled（连续 disabled 合并为一条）与新会话 checkpoint 的 `sessionId`；runner 的前置条件原因码由 `AutomationPreconditionError.code` 携带。
- `server/automation-service.ts`：tick/execute 各失败路径写入 reason code；`recordTurnReport` 在 store 锁内按 `run + sessionId` 精确匹配并对已终态条目幂等忽略（重复/过期报告不会降级完成状态或抹掉 denials），合并执行状态/错误/摘要/denials 后发布 hub 更新；tick 开始前把超过 30 秒宽限期（覆盖跨 host session-index 2 秒同步滞后）且 session 既不 live 也不 held-elsewhere 的 dispatched/running 执行、以及 claim 已过期的 open `not-started` 条目标为 `unknown`。
- `server/automation-turn-events.ts` + `SessionManager`/`session-pump`/brokers：`automationOrigin` 在 prompt echo/consumption 时通过 `beginAutomationTurn` 设置并清空 denial 收集（同一 origin 重复触发不丢已收集明细）；`PermissionBroker`（permission/sandbox-escalation/question/plan-review/plugin-approval）、`ElicitationBroker`、`DialogBroker` 在自动拒绝时调用 `recordAutomationDenial`（明细字段与条数均 capped）；`session-pump` 收到非空 `result` 时按 `terminal_reason`/`is_error`/`subtype` 发布 `completed|failed|interrupted` 报告（含 `lastTurnSummary`；空结果 bookend 不完成 turn、保留 origin/denials），`SessionManager` 的 interrupt/dead-state/termination 路径发布 `interrupted` 报告；`completeAutomationTurn` 一次发送后清空 origin/denials。`bootstrap.ts` 订阅报告并转发给 `AutomationService`，shutdown 时退订。
- 测试：`shared/automation.test.ts`（历史 coerce/裁剪/截断）、`server/automation-lifecycle.test.ts`（claim/settle/重试/跳过/早到终态/上限/原因码）、`server/automation-service.test.ts`（投递元数据、手动 trigger、重试 attemptCount、crash 回收 attemptCount、pre-claim 原因、新会话 sessionId、turn report 合并与重复忽略、unknown 宽限期对账）、`server/automation-permission.test.ts`（各 broker denial 收集）、`server/automation-turn-events.test.ts`、`server/session-automation-origin.test.ts`（真实 pump result 的 completed/failed/interrupted、空结果 bookend 不误报）。

### 运行历史查询、WS 通知与工具（Phase 2）

- `server/automation-service.ts`：`AutomationView` 增加最近一条历史的 `lastExecutionStatus`/`lastDenialCount` 摘要但继续剥离完整 `history`；新增 `listRuns(id, {limit, before})`（按 newest-first 分页，`before` 为不透明游标 `startedAt:run`——跳过槽位与实际运行可能共享 run 号，游标定位到具体历史条目避免漏页）与 `getRun(id, run, startedAt?)`（默认取最新匹配；给 `startedAt` 可消歧重复 run 号），返回 detach 的副本；`AutomationStore.mutate` 比较前后历史并仅在有历史条目新增/更新时按真正变更的 run 发布 `run-updated`（普通编辑/暂停/恢复不发），peer-store `refreshFromDisk` 也对跨 host 历史变化发布 `run-updated`。
- `server/automation-store.ts`：`mutate` 返回 `historyChanged`（经 `changedAutomationHistoryRuns` 按 `run+startedAt+attemptCount` 对比条目内容，避免非历史字段变更触发通知）。
- `server/routes/automations.ts`：`GET /automations/:id/runs?limit=20&before=<startedAt:run>`（`limit` 1..20，非法 `before` 400）与 `GET /automations/:id/runs/:run?startedAt=<ts>`（不存在 404）。
- `server/automation-hub.ts` + `server/frame-bridge.ts` + `shared/ws-protocol.ts`：新增 `WsAutomationRunUpdated`（`automation-run-updated {automationId, run, now}`），经全局 WS 频道转发，客户端打开的抽屉可按需重取历史而不是让每次变更都携带完整历史。
- `server/sdk-tools/automation-tools.ts`：新增只读工具 `runs`（`id` + 可选 `limit` 1..`AUTOMATION_HISTORY_MAX`，按 newest-first 输出交付 outcome/执行 execution/reason/errorCode/error/summary/output/session/denial 明细摘要），`list` 输出补充 `execution` 与 `denials` 摘要。
- 测试：`server/automation-service.test.ts`（view 摘要、listRuns 倒序/limit/cursor、重复 run 号分页与 startedAt 消歧、防御性拷贝、getRun、run-updated 只在历史变化时按正确 run 发布、peer sync 发布）、`server/routes/automations.test.ts`（runs/参数校验/404/startedAt）、`server/sdk-tools/automation-tools.test.ts`（runs 输出与只读标注、list 摘要）、`server/frame-bridge.test.ts`（`automation-run-updated` 帧）。

### 客户端运行历史视图（Phase 3）

- `src/hooks/useAutomations.ts`：新增 `listRuns(id, {limit, before})`（调用 `/automations/:id/runs`，`before` 为 `startedAt:run` 游标）、`getRun(id, run)`，并监听全局 `automation-run-updated` 帧写入 `runUpdate {automationId, run, now}` 信号（不把完整历史塞进每次更新）。
- `src/components/AutomationsPage.tsx` + `src/styles/automations.css`：每行新增「历史」开关，展开内联历史抽屉（打开时拉取最近 20 条；匹配的 `run-updated` 或手动刷新会重取）；每条显示 run/attempt/触发方式、执行状态徽标（not-started/dispatched/running/completed/failed/interrupted/unknown）、交付 outcome 徽标与拒绝数徽标；结构化展示 `messagePreview`/`reasonCode`/`reason`/`errorCode`/`errorMessage`/`turnSummary`/`output` 与自动拒绝明细（kind/tool/detail/time，超上限显示 shown/total）；提供全部/异常/有拒绝筛选与失败/中断/未知条目的重试按钮；有 `sessionId`/`messageUuid` 时提供「打开会话」「打开消息」链接。i18n `automations` 命名空间补齐执行状态、历史字段、筛选与拒绝类型文案（en/zh）。
- `src/App.tsx`：向 `AutomationsPage` 传入 `onOpenSession(sessionId, messageUuid?)`——离开页面后选择会话，带 `messageUuid` 时打开搜索预览定位到该消息（复用 `handleSelect`/`handleSelectMessage` 的会话打开与 `messageJumpTarget` 机制）。
- 测试：`src/hooks/useAutomations.test.tsx`（历史查询 URL/参数、`run-updated` 信号）、`src/components/AutomationsPage.test.tsx`（抽屉加载、徽标/结构化错误/拒绝明细、筛选、重试、打开会话/消息链接、匹配 `runUpdate` 重取）。

### 来源标记与无人值守权限

- 原生 provider 中立语义新增 `user/message` source `{kind:'automation', automationId, name, run}`（`vocabulary/source.ts`、`native-host-frame-adapter.ts`、`session-log/format.ts` 要求 v3 并投影为 legacy `origin`、`history-reader.ts` `pickTurnOrigin`、客户端 `user-frames.ts` `automationTurnOrigin`、`MessageView.tsx` 来源卡片、i18n `msg.automationRun`）。
- `SessionManager`：`send` 的 `origin` 泛化为 `UserTurnOrigin`；`dispatchUserMessage` 将 automation 来源按 uuid 记入 `runtime.dispatch.automationOrigins`；`onInputConsumed`（含重复回调保护）把它移到 `runtime.turn.automationOrigin`，普通 prompt 会清空；`result` 结算、interrupt 清理、teardown 均清空；新增公开 `isSessionLive` / `isSessionHeldElsewhere` / `isPromptPending`。
- 无人值守规则：`PermissionBroker` 在 automation-origin turn 中不创建 pending——`AskUserQuestion` 返回带 `QUESTION_RESULT` 的拒绝答复、`SubmitPlan` 直接拒绝（两者在 `bypassPermissions` 之前拦截）、所有会落入 `requestPending` 的权限/沙箱升级请求直接 deny、插件 `requestApproval` 返回 cancelled；`ElicitationBroker` 立即 `{action:'cancel'}`；`DialogBroker` 立即 `{behavior:'cancelled'}`。人工 turn 行为完全不变；`default`/`dontAsk` 只读放行、`bypassPermissions` 放行与沙箱约束不变。

### 表面

- REST `/api/automations`（`server/routes/automations.ts`，`buildApiRouter` 仅在传入 `AutomationService` 时挂载；`app.ts` `AppOptions.automationService`）：`GET /`（`?sessionId=&cwd=`）、`POST /`、`GET/PATCH/DELETE /:id`、`POST /:id/pause|resume|run`；历史查询 `GET /:id/runs?limit=&before=` 与 `GET /:id/runs/:run`；写请求走 `safeJson`（JSON Content-Type 415 闸门）。
- 进程内 MCP 工具 `automation-tools`（`server/sdk-tools/automation-tools.ts`，bootstrap 通过 `registerAutomationToolServer` 注册，`defaultEnabled: false`、`requiresCwd: false`；会话发送 `/automation` 时经 `SessionTurnController` 的 `onSlashInvocation` 钩子 → `SessionManager.enableSlashCommandTools` → `SessionMcpManager.setFirstPartyTool(..., { stampNames: false })` 懒启用该会话，其他会话不注入这些工具 schema；也可在工具服务器设置或全局 `firstPartyTools` 中显式开启）：`list`/`runs`（只读）、`create`、`update`、`pause`、`resume`、`run`、`delete`；按调用会话 cwd 作用域（`sameCwd`），`create` 默认目标为调用会话并把 `cwd`/`creatorSessionId` 绑定到调用会话；`create`/`update` 支持 `newSession: { title?, composition? }`，由 `buildAutomationNewSessionTarget` 以调用会话的 `sessionSpawnSnapshotFromSession` 为底再叠加显式 composition 覆盖（`targetSessionId` 与 `newSession` 互斥，更新目标必须同时给 `prompt`）。
- 对话入口：native 内置 slash 命令 `/automation [request]`（`server/providers/native/commands.ts` 的 `BUILTIN_COMMANDS`，host-authored prompt 模板，`$ARGUMENTS` 内联替换请求）——raw `/automation …` 用户消息保留在 transcript，隐藏模板经既有 `session/skill` dual-event 注入模型请求；模板引导模型调用 `automation-tools`（触发三选一、默认当前会话、`newSession: {}` 继承当前配置、无人值守提醒），空请求列出任务，工具不可用时提示启用 `automation-tools`，并约束一行回复。始终出现在命令目录中（baseline：不按 `config.automations.enabled` 或工具开关隐藏；禁用时由工具错误文案兜底），同名用户自定义命令由 builtin 优先（与 `/init` 一致）。
- 客户端：`src/hooks/useAutomations.ts`（打开时 REST 水合 + 监听全局 `automation-changed`/`automations-snapshot`，本地 1s ticker 驱动倒计时/预览）、`src/components/AutomationsPage.tsx`（主栏页面，与 Extensions 页同构：固定页头标题/说明/刷新/新建 + 内部滚动主体；已配置任务以 `.settings-group` + `.app-plugins-list` 行式列表展示；编辑表单（创建只走对话入口）走面包屑 + 分组 settings-group：基本信息 / 目标 / 计划 / 限制——触发器类型分段、cron/时区、目标类型开关（已有会话 / 每次运行新建会话）、目标会话下拉或「沿用会话配置」来源下拉 + 工作区目录 + 会话标题 + 配置摘要、提示词、过期时间/清除、maxRuns、接下来 3 次运行预览、无人值守说明、运行中/禁用错误、行内删除确认、运行/暂停/恢复/编辑；编辑时目标未变化则省略 `action.target` 以保留服务端快照）。入口：侧栏按钮 / 命令面板「打开自动任务」打开列表；页头「新建自动任务」按钮（及空状态 CTA）按 opencode 方式打开默认项目的新会话，在 composer 预填 `/automation <示例需求>`（示例文案走 i18n `automations.compose.placeholder`：中文「每天上午 9 点总结下项目进展」/ 英文 "Summarize project progress every morning at 9 AM"）并**选中示例部分**让输入直接替换（`App.handleCreateDefaultSession({ draft: { text, selection } })` → `seedComposerDraft` 在新会话挂载前写入 `DRAFT_KEY_PREFIX + sessionId` 与一次性内存 seed；Chat 的 `readDraft` 恢复文本、`peekComposerDraftSeed` 读出选区传给 Composer，挂载聚焦后经 `selectRangeAtOffsets` 选中 `[prefix.length, text.length)`）；会话右键不提供创建入口（已移除「为此会话创建自动任务…」）。`src/App.tsx` 的 `activePage` 联合加入 `'automations'`（隐藏 `main-workspace`、选择/新建会话回到聊天、侧栏入口 `aria-current` 高亮，`key={automationsPageNonce}` 使每次进入重挂载到列表）；`src/styles/automations.css` 复用表单/按钮/徽标解剖并新增 `.automations-page*` 页面布局（未新增需登记的材质表面）；i18n 新命名空间 `automations`（en/zh）与 nav/transcript 新键。
- 配置 `config.automations.{enabled,maxConcurrentRuns}`（默认 `true` / 4，1..32 校验，`config.ts`、`CONFIG.md`、`config.example.json`、reset/cli config 键）；`server/bootstrap.ts` 加载 store、构造 service/scheduler（传入 runner host 适配器、`presetResolver`、`presetStore`/`agentStore`）、注册工具、`shutdown` 停止调度器。

## Alternatives considered

- **直接扩展 scheduled send**：内存态、单次 `fireAt`、只投 live session、无恢复与历史；把它扩成持久化重复任务等于重写，且混淆「发一条消息」与「长期任务」。保留 scheduled send 原样。
- **照搬 opencode 的 SQLite 单 leader 租约**：本项目持久层是 stateDir 下 JSON stores，且 web/desktop 双 host 各有独立 `SessionManager`，session 绑定在持有 native writer lease 的 host 上；leader 选错 host 无法投递（没有远程转发）。改为每 host 同循环 + 逐 run 文件锁认领 + hosted-elsewhere 跳过。
- **把自动任务做成 App Plugin 或客户端定时器**：页面关闭即停、多 tab 重复、无 UI 时无法运行，也不该让插件拿到调度所有权。
- **同时支持 prompt / code / shell 三动作**：`code` 依赖本项目不存在的 Code Mode 运行时；`shell` 是无人值守任意命令，需要独立的创建期授权与沙箱边界设计。当前只做 prompt（M2 补齐 `new-session` 目标），`shell` 留 M3，`code` 明确不做。
- **引入 SQLite 或 cron 第三方库**：与现有共享 JSON store 锁/同步重复；cron 需要客户端预览与服务端同源，放 `shared` 用 `Intl` 纯实现，不把 Node-only 依赖带进浏览器包。
- **单独加一个 unattended permission mode**：会污染 session 全局模式与后续人工 turn；用 turn 来源在 broker/broker 类决策点自动降级交互请求更局部、可审计。
- **新会话做成隐藏子会话（opencode 子会话模型）**：本项目无隐藏普通会话概念；M2 做保存 spawn 组合快照的普通会话，复用侧栏/搜索/fork/删除，并通过每个 run 的 `lastSessionId`/`lastSessionRun` checkpoint 避免重试重复创建（不像 opencode 用确定性子会话 id，因为 `SessionManager.create` 只分配随机 UUID 且内存态已删/临时僵尸会干扰确定性 id）。
- **事件触发器（MCP push）先做**：本项目 MCP 客户端没有 push event 契约，只能轮询。

## Consequences

- 自动任务在目标会话里以「自动任务 · <name> · 第 N 次」来源卡显示；运行不打断/不 steer 用户正在进行的 turn，上一条自动化提示仍未消费时槽位记 `skipped` 并推进（防堆积，但会少跑一次）。
- `new-session` 每次成功 run 新建一个普通会话（默认标题为 `target.title ?? record.name`，侧栏/搜索/fork/删除照常；列表显示上次创建的 `lastSessionId`）；自动任务删除不会删除已创建会话。失败/崩溃后的重试会接管同一 run 已落盘 checkpoint 的会话而不是再建一个；会话若被用户删除则下次重试新建。快照固化后不随 preset 后续编辑变化，但 preset 需在创建/更新时存在且有效。
- 无人值守 auto-deny 意味着 `default` 模式下需要询问的写操作/命令会被拒绝，`auto` 模式下分类器回退/限流也会拒绝；用户需在 UI 提示下选择合适的目标会话权限模式或调整任务预期。
- 仅 host 进程存活时触发；完全退出期间错过的槽位下次启动最多补跑一次（`late`），不逐槽补发；长期在线依赖现有 daemon/托盘常驻。
- 双 host 共享 state dir 时，目标会话由对端持有时本端跳过不烧槽位，槽位由对端 tick 处理；对端异常退出依赖 writer lease 过期后本端接管（最多一个 lease TTL 延迟）。
- 未实现：M3 固定 `shell` 动作、M4 MCP 事件触发器；`code` 动作不做；工具列表 `list` 返回文本行而非结构化 JSON content；除 `config.json` / PUT `/config` 与 CLI 外暂无配置界面入口。
- 全量测试中与本次改动无关的既有失败（在未触碰的 `shared/i18n/dictionaries/en/chat.ts`、`side-panel.css` 等既有状态上）：`dictionaries.test.ts` 的 `contextPage.bucket.other_tools` 键名、`scrollbar-coverage.test.ts` 的三个 side-panel 滚动容器、`AgentPresetEditor.test.tsx`、`ai-broker.test.ts`、native e2e 附件/压缩与 MCP hook 超时、`neutrality.test.ts` context-usage 读取等；本次新增/触及的自动化相关测试（含 `automation-runner`/`automation-host`/`AutomationsPage` 新增用例）、`session-manager.test.ts`、`session-pump.test.ts`、`team-service.test.ts`、`permission-broker.test.ts`、`frame-bridge.test.ts`、`ws.test.ts`、`history-reader.test.ts`、native 适配器/格式/来源测试、样式设计与尺寸门禁均通过。

## Related

- [scheduled send 设计](../../../../docs/superpowers/specs/2026-09-07-scheduled-send-design.md)：原有一次性发送，明确不迁移。
- [native Agent Team](./2026-12-17-native-agent-team.md)：非人类 turn 来源持久化/来源卡与跨 host `hostedElsewhere` 探测先例。
- [declarative agent presets](../architecture/2026-12-14-declarative-agent-presets.md)：`new-session` spawn snapshot 的固化契约来源。
- [shared store 跨进程同步](../architecture/2026-12-11-shared-store-cross-process.md) 与 [native sandbox seam](../architecture/2026-12-14-native-sandbox-seam.md)：存储锁/同步与未来 shell 动作边界。
