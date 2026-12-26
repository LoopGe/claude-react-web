# Team 组成闭环（Phase C-4）：成员面板归一 + 成员配置编辑 + fork 上下文派生 Implementation Plan

**Goal:** 连续交付三项：
1. **成员编辑面板状态归一**（Team 页）：4 套互斥 state + 各自 close 收敛为一个 `memberPanel` 判别联合 + 共享行内面板壳，rename 不再整行替换 JSX；
2. **成员配置编辑（spawn 后）**：用户可在 Team 页修改成员的 `model` / `effort` / `agent`（部分补丁；校验复用 spawn 规则；live 走现有 setter、dormant 改 meta）；
3. **fork 上下文派生**：`team_spawn` 新增 `context: 'fresh' | 'fork'`，`fork` 让新成员继承 lead 已完成回合的上下文（复用 native fork 日志 + transcript 预种）。

**Architecture:** 契约在 `shared/team.ts`（`TeamMemberConfigPatch`/`TeamMemberConfigChange`/`formatTeamMemberConfigChangeText`、`TeamSpawnContext`/`TEAM_SPAWN_CONTEXTS`/`isTeamSpawnContext`、`TeamMemberSpawnInput.context?`、错误码 `TEAM_MEMBER_CONFIG_APPLY_FAILED` / `TEAM_FORK_UNAVAILABLE`）。配置编辑：`server/team-member-config.ts` 新增纯函数 patch 解析器（与 spawn 解析器共享校验 helper）→ `TeamHost.updateMemberConfig`（SessionManager：live 用 `setAgent`/`setModel`/`setEffortLevel`，dormant `store.patch`+广播）→ `TeamService.setMemberConfig`（`requireEnabledActor`+`requireLead`、`runExclusive(root)`、锁外 lead notice）→ `PATCH /sessions/:id/team/members/:memberId/config` → Team 页配置面板。fork：`TeamService.spawnMember` 校验并转发 `context` → `SessionManager.spawnTeamMemberSession` 在 fork 模式做前置检查 + `preseedForkTranscript`/`markSpawnStarted` + `opts.resume/forkSession` + `historySeed`/`promptUuids`。无新 WS 帧、无新工具。

## 状态与规则

- **配置编辑 v1 仅用户 Team 页**：lead 模型仍只在 `team_spawn` 设组合；`team_member_update` 不加配置 action（以后有需要再扩，校验同一 resolver）。
- **端点保持语义分离**：rename 仍走 `PATCH /members/:memberId { name }`；权限模式仍走 `POST .../permission-mode`（C-2 红线/上限/pin）；shutdown 仍走 `POST .../shutdown-request`；**新增** `PATCH /sessions/:id/team/members/:memberId/config { model?, effort?, agent? }`（不把 rename/权限合并进来，避免跨语义部分失败）。返回 `{ session, team }`。
- **配置补丁语义**：至少一个字段，否则 400 `TEAM_MEMBER_CONFIG_INVALID`；`model: string | null`（`null` = 回退继承 lead 当前有效模型；string 必须在 lead profile `modelList`）；`effort: ReasoningEffortId | null`（`null` = 清显式、用模型默认；必须为目标有效模型提供的 level）；`agent: string | null`（`null` = 清除 persona；必须 enabled/usable）。与 spawn 同规则：agent pin 了 model/effort 时显式改同字段 → `TEAM_MEMBER_CONFIG_INVALID`；仅换模型且未给 effort → 清显式 effort（同 setModel 换模型规则）；不提供 `permissionMode`（仍由 C-2 入口）。
- **生效语义**：live（存在且未 terminated）→ `setAgent`（如改）→ `setModel(memberId, model, effortOrNull)`（如改 model）或 `setEffortLevel(memberId, effortOrNull)`（仅 effort 改）；下一轮生效；任一 host 步骤失败 → 逆序 best-effort 回滚已应用字段并抛 `TEAM_MEMBER_CONFIG_APPLY_FAILED` 409 整次拒绝；dormant → `store.patch(memberId, { model, effortLevel, agent })`（`undefined` 清字段）+ `broadcastGlobal(update)`。terminated / `hostedElsewhere` → `TEAM_TARGET_UNAVAILABLE` 409。不改 lead、不改权限模式、不改任务。
- **配置变更通知**：成功后（离开 `runExclusive(root)` 之后）向 lead 发 `formatTeamMemberConfigChangeText` notice（`Team notice: teammate "<name>"` 前缀，批解析兼容；失败只记日志）；无变化（空 changed）不通知、不调用 host。
- **fork 语义**：`context` 默认 `'fresh'`；`'fork'` 复制 lead 当前**已完成**对话历史（整段，不做 `resumeSessionAt` 分支）；要求 lead 至少有一个已完成回合（`lastTurnAt`）且 transcript 可 fork（非 degraded / 无 pending rebuild），否则 `TEAM_FORK_UNAVAILABLE` 409；非法 `context` → `TEAM_MEMBER_CONFIG_INVALID` 400。可与 `isolation: 'worktree'` 同用（opts.cwd 为 worktree 路径）。不复制 lead 的 team 绑定、后台任务 sidecar、未提交 turn；初始 `prompt` 仍作为首条 team message 投递（成员开局 = lead 历史 + 任务）。

## 实施步骤（Agent Team 协调）

lead 先落：本文件 + `shared/team.ts`（配置补丁/变更/通知文本、`TeamSpawnContext` 守卫、`TeamMemberSpawnInput.context?`、错误码 + `TeamErrorCode`）。

- **task-A（frontend，product-ux）**：`src/side-panel/TeamPage.tsx` + `TeamPage.test.tsx` + `side-panel.css` + `shared/i18n/dictionaries/{en,zh}/chat.ts`：
  1. 成员面板归一：`memberPanel: { memberId, kind: 'rename' | 'config' | 'permission' | 'shutdown' | 'remove' } | null` + 单一 `closeMemberPanels()`（清 draft/error）；rename 改为行内面板（不再整行 early-return）；菜单「Change configuration」新项（与 rename/permission/shutdown/remove 互斥）；`disbandTeam`/成员移除/disabled/失败统一关闭；CSS 用 `.team-member-panel` 组选择器（沿用 token）。
  2. 配置面板：模型 select（`useModelOptions('', true, session.profileId)`；含「Inherit lead」→ `model: null`）、effort select（`resolveModelCapabilities` 以选定/当前有效模型解析 `reasoning.efforts`；含「Model default」→ `null`）、agent select（`useAgentDefinitions()` 过滤 `enabled === true`；含「None」→ `null`）；按成员当前 `model`/`effortLevel`/`agent` 预填；当前/所选 agent pin 了 model/effort 时禁用对应字段并给本地化提示（服务端仍权威）；只提交变化字段到 `PATCH /sessions/${rootId}/team/members/${memberId}/config`，成功 `mergeTeam` + toast + 关闭；错误内联+toast（`writeErrorMessage` 增 `TEAM_MEMBER_CONFIG_INVALID`（带 detail）、`TEAM_MEMBER_CONFIG_APPLY_FAILED`）；约 12–15 组 en/zh 键。
  3. 测试：面板互斥、rename 行内、disband/移除/disable 重置、配置面板预填/只提交变化字段/成功/错误映射/pin 禁用/无变化不 PATCH、既有成员与任务用例保持。
- **task-B（backend，architect）**：`server/team-member-config.ts`（+`server/team-member-config.test.ts`：新 `resolveTeamMemberConfigPatch` 共享 helpers；校验/继承/effort 清除/pin 冲突/换模型清 effort/agent 清空/模型列表）、`server/team-service.ts`（`TeamHost.updateMemberConfig`、`TeamService.setMemberConfig`、`runExclusive(root)` 内 host 调用、锁外 notice）、`server/session-manager.ts`（`updateTeamMemberConfigHost`：opLock、live `setAgent`/`setModel`/`setEffortLevel` + 回滚 + 包装 `TEAM_MEMBER_CONFIG_APPLY_FAILED`、dormant `store.patch`+广播、`setTeamMemberConfigAsUser` helper）、`server/routes/sessions.ts`（`PATCH /sessions/:id/team/members/:memberId/config` body 校验）、测试 `team-service.test.ts`（fake host 记录 patch/错误/notice 锁序/权限与目标状态）、`session-manager-team.test.ts`（REST live 改 model/effort/agent 生效且广播、dormant patch、pin 冲突 400、无效 model/effort 400、apply 失败回滚 409、terminated/hostedElsewhere、权限模式不变、跨成员 404）、`routes/team-tasks.test.ts`（body 校验/转发）、`shared/team-board.test.ts`（`formatTeamMemberConfigChangeText` + 批解析 round-trip）。
- **task-C（fork backend，architect，B 之后）**：`server/team-service.ts`（`spawnMember` 校验 `context`（非法 `TEAM_MEMBER_CONFIG_INVALID`），`host.createMember` 传 `context`；spawn 失败/回滚路径不变）、`server/session-manager.ts`（`spawnTeamMemberSession(..., context)`：fork 前置检查 `lastTurnAt`、`assertTranscriptMutable`、`assertRebuildAdmissionDurable` → `TEAM_FORK_UNAVAILABLE` 409；`opts.resume = rootId`、`opts.forkSession = true`；spawn 前 `this.transcript.preseedForkTranscript(id, rootId)` + `this.forkSeedStore.markSpawnStarted(id)`；`spawn(...)` 传 `historySeed`、`bridged promptUuids`、lead 的 skillOverride/prefs/toolProfile（`joinGroupOf` 不传）；不复制 `taskResultStore`；spawn 抛出时清理已建 worktree 并把 fork 缺日志等映射为 `TEAM_FORK_UNAVAILABLE` 409）、测试 `team-service.test.ts`（context 转发/校验/非法 400）、`session-manager-team.test.ts`（lead 完成一回合后 fork 成员：新成员 log/transcript 含 lead 历史前缀、team 绑定/组合/初始 prompt 正确；无完成回合 → `TEAM_FORK_UNAVAILABLE`；rebuild pending/degraded → `TEAM_FORK_UNAVAILABLE`；缺源日志清理 worktree 并报错；fresh 默认路径不变；fork+worktree 可行）。
- **task-D（fork tool，evidence-checker，与 C 并行）**：`server/providers/native/tools/team.ts`（`team_spawn` schema 增 `context` enum `['fresh','fork']`、shape 校验 + `isTeamSpawnContext`、转发；`TEAM_SPAWN_GUIDANCE`/description/lead policy 增 fork 说明：继承 lead 对话历史、需至少一个已完成 lead 回合、注意 token 成本、默认 fresh）、`team.test.ts`（schema/转发/非法值 ToolInputError/TeamToolError `TEAM_FORK_UNAVAILABLE` 映射/policy 断言）、`e2e-team.test.ts` 如需。
- **lead**：文档（`.agents/docs/server.md`、`ws-rest-protocol.md`、`client.md`）、Agent Note 新节「Phase C-4」+ 测试 bullet、本 plan 文件；集成门禁；`security-trust` 复核 + Standards/Spec 双轴评审；修复；提交本地 `main`（**不 push**，除非用户要求）。

## 验收场景

1. **成员面板**：同一时刻仅一个成员面板；rename 在行内显示（保留所有现有 rename 行为与校验）；打开另一面板/dismiss/成员移除/快照 disabled/失败均正确重置；disband 后无残留面板；现有成员操作与测试不回归。
2. **配置编辑**：Team 页成员菜单 → Change configuration → 预填当前 model/effort/agent → 改 model+effort 或仅 agent → 只发变化字段 PATCH → live 成员 `setModel`/`setEffortLevel`/`setAgent` 生效（下一轮）并广播，dormant 改 meta 并广播；成功后 lead 收到一次配置变更 notice；pin 字段被禁用且服务端直接调用返回 400；未知 model / 无效 effort / 未启用 agent / conflict 400；host 失败回滚并 409；terminated/hostedElsewhere 409；权限模式、名字、任务均不变。
3. **fork spawn**：lead 有已完成回合时 `team_spawn { context:'fork', prompt }` 创建成员，成员上下文包含 lead 历史 + 初始任务，team 绑定/组合正确；lead 无完成回合 / transcript rebuild pending / 缺失源日志 → `TEAM_FORK_UNAVAILABLE` 409 且无 session/worktree 残留；`context` 非法 → 400；`fresh` 默认与现有行为完全一致；工具描述/guidance/policy 说明 fork 与其成本。
4. **门禁**：`npm run typecheck`；`server/team-member-config.test.ts`、`server/team-service.test.ts`、`server/session-manager-team.test.ts`、`server/routes/team-tasks.test.ts`、`server/providers/native/tools/team.test.ts`、`server/providers/native/e2e-team.test.ts`、`shared/team-board.test.ts`、`src/side-panel/TeamPage.test.tsx`、`TeamApprovalsCard.test.tsx`、`TeamWorktreesCard.test.tsx`；样式门禁（CSS 改动）；eslint 改动文件；`verify:i18n-copy`；`verify:agent-notes`；`npm run build` 全绿；文档与 note 同步。

## 边界与非目标

- 不做 Team 页新建成员表单；不给 lead 模型加配置编辑/`team_member_update` action；不改聚合/嵌套/跨 host 行为。
- 不做 `resumeSessionAt`/分支点 fork、不做成员→成员的 fork、不复制 lead 后台任务/团队绑定、不新增 provider fork 能力（仅 native）。
- 不改 C-2 权限模式入口与红线（配置编辑不触及 permissionMode）；不改 `writeScopes`/任务板；不新增 WS 帧。
- 配置编辑不保留历史/审计（与任务审计历史另行立项）；不改变 lead 默认/模型列表来源（仍用 lead profile 的 `modelList`/`modelCapabilities`）。
