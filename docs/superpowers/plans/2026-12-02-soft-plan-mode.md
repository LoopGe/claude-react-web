# Soft Plan Mode Implementation Plan（三态评审 + 反馈循环）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 plan 从「权限模式」改成与权限完全解耦的软状态：进入 planning 不改变 `permissionMode`，planning 期间**不硬拦任何工具**；`ExitPlanMode` 的计划评审改为三态（Approve / Request changes / Dismiss）并支持多轮反馈循环；删除 broker 的只读硬闸、`planTargetMode` 与 `plan` 枚举值，同时保留计划卡、引导文本与 `/plan` 入口。

**Architecture:** 每个 session 一个持久布尔 `planMode`，与效果轴/审批轴正交。planning 期间 native 每轮请求追加一段软引导（append-only，不写系统提示词前缀）。`ExitPlanMode` 仍走 canUseTool，但创建的是独立的 `plan-review` pending（不是 permission），由专用接口结算三种结局；Approve 只把 `planMode` 置 false，绝不调用 `setPermissionMode`。计划状态进 `SessionMeta` 与 native `session/agent` base 事件，resume/fork 折叠恢复。

**Tech Stack:** TypeScript、Node、Hono、native neutral tool surface、React、vitest（server 测试跑 Node）、Playwright（浏览器测试按需）。

**Supersedes:** `docs/research/2026-12-02-permission-model-refactor-dsh.md` §4.8 中「plan 相位 = 只读 + never」的强制语义。本计划明确选择 **软模式**：plan 只负责「先规划、再评审」的行为，不承担任何安全边界；需要只读时由沙箱/审批轴独立提供。

## Global Constraints

- **plan 与权限零耦合**：进入/离开 planning、批准计划，都不得调用 `setPermissionMode`，不得读写 `permissionMode` 作为副作用。
- **plan 不拦工具**：`planMode === true` 时 `Edit/Write/Bash/...` 的 permission 判定与 `planMode === false` 完全一致（有测试钉死，防止回归时又加回硬闸）。
- **三态评审是唯一出口**：`approve` / `revise` / `dismiss`。`revise` 必须返回 `isError` 的工具结果并携带反馈，plan 保持激活；`dismiss` 结束本轮，plan 保持激活。
- **评审不是 permission**：新增 `kind: 'plan-review'` pending；`ExitPlanMode` 不得再复用 `decide` 的 allow/deny 语义，也不得出现「always allow / persistForSession」。
- **工具名不变**：仍是 `EnterPlanMode` / `ExitPlanMode`（`src/constants/toolNames.ts` 的 `PLAN_TOOL_NAMES` 保持）。
- **`ExitPlanMode` 仍绕过 bypass**：`shared/interactive-tools.ts` 的 `BYPASS_IMMUNE_INTERACTIVE_TOOLS` 不改；评审必须到达用户。
- **neutral core 约束**：`server/providers/native/vocabulary/neutrality.test.ts` 与 `host-free.test.ts` 必须保持绿；core 不引入 host frame / SDK 类型。
- **兼容存量会话**：`permissionMode: 'plan'` 的旧 meta 与旧 native base 事件在加载时迁移为 `planMode: true, permissionMode: 'default'`；迁移只做一次并回写。
- 验证命令：`npm run typecheck`（两个 tsconfig）、`npx vitest run <path>`、`npm run lint`。

## Review Focus

- **软模式的可观察证据**：planning 中直接调用 `Edit` 必须被正常 permission 流程处理（该问就问、该放就放），不得出现 plan 专属 deny。
- **批准不改权限**：在 `default` 下批准计划，`permissionMode` 仍是 `default`；在 `bypassPermissions` 下批准，仍是 `bypassPermissions`。
- **反馈循环不中断回合**：`revise` 后模型在同一轮拿到反馈并再次 `ExitPlanMode`；第二次评审应重新弹卡，而不是沿用旧 pending。
- **Dismiss 的语义**：结束当前轮，用户下一条消息是自由输入；plan 仍激活，直到 `/plan off` 或下一次批准。
- **坏计划不弹卡**：不以 `#` 标题开头的计划、subagent 调用、非 planning 状态调用，都在 broker 里直接拒绝，不创建 pending。
- **恢复保真**：resume/fork 后 `planMode` 与引导一致；旧 `plan` 模式会话不丢「当时在规划」的意图。

---

### Task 1: 持久状态与迁移

**Files:**
- Modify: `shared/session-info.ts`（`SessionInfoBase` 增加 `planMode: boolean`）
- Modify: `server/persistence.ts`（`SessionMeta.planMode?: boolean` + `normalizePlanModeMeta`）
- Modify: `server/session-types.ts`（`Session.planMode: boolean`）
- Modify: `server/session-manager.ts`（加载 / resume / fork 应用迁移）
- Test: `server/persistence.test.ts`、`server/session-manager.test.ts`

**Interfaces:**
- `SessionMeta.planMode?: boolean`：持久意图；缺省 false。
- `SessionInfoBase.planMode: boolean`：wire 形状，客户端据此渲染 Planning 徽章。
- `Session.planMode: boolean`：管理器侧实时值。
- `export function normalizePlanModeMeta(meta: SessionMeta): { meta: SessionMeta; migrated: boolean }`：`permissionMode === 'plan'` → `{ planMode: true, permissionMode: 'default' }`；否则 `planMode: meta.planMode === true`。

- [ ] **Step 1: 写失败测试**

```ts
it('migrates a legacy plan-mode meta to soft plan state', () => {
  const { meta, migrated } = normalizePlanModeMeta({ permissionMode: 'plan' })
  expect(meta.permissionMode).toBe('default')
  expect(meta.planMode).toBe(true)
  expect(migrated).toBe(true)
})
it('leaves non-plan meta untouched', () => {
  const { meta, migrated } = normalizePlanModeMeta({ permissionMode: 'acceptEdits', planMode: false })
  expect(meta.permissionMode).toBe('acceptEdits')
  expect(meta.planMode).toBe(false)
  expect(migrated).toBe(false)
})
it('round-trips planMode through persist/load', () => { /* write then read */ })
it('fork copies planMode', () => { /* create fork from a planning session */ })
```

- [ ] **Step 2: 跑测试确认失败**

`npx vitest run server/persistence.test.ts -t "plan-mode meta"`

- [ ] **Step 3: 实现**

在 `persistence.ts` 的 `readSessionsFile` / `toMeta` 路径统一过 `normalizePlanModeMeta`；`created` 与 `fork` 都走同一 helper。`SessionManager.require` 之外的所有入口（load、resume、fork、clear）都从 helper 取值。`SessionInfo` 投影加 `planMode: s.planMode`。

- [ ] **Step 4: 跑测试确认通过**

`npx vitest run server/persistence.test.ts server/session-manager.test.ts`

- [ ] **Step 5: Commit**

```bash
git add shared/session-info.ts server/persistence.ts server/session-types.ts server/session-manager.ts server/persistence.test.ts server/session-manager.test.ts
git commit -m "feat(session): persist soft plan state and migrate legacy plan mode"
```

---

### Task 2: native 软状态、引导与工具语义

**Files:**
- Modify: `server/providers/native/tools/plan-mode.ts`
- Modify: `server/providers/native/native-session.ts`（字段、`setPlanMode`、per-round guidance、工具 deps）
- Modify: `server/providers/types.ts`（`CreateSessionOptions.requestPlanModeChange?: (active: boolean) => Promise<void>`；`ProviderSessionHandle.setPlanMode?(active: boolean): Promise<void>`）
- Modify: `server/providers/native/native-provider.ts` / `native-host-frame-adapter.ts`（透传）
- Test: `server/providers/native/tools/plan-mode.test.ts`、`server/providers/native/e2e-plan-mode.test.ts`、`server/providers/native/native-session.test.ts`

**Interfaces:**
- `PLAN_MODE_GUIDANCE`（新文案，软约束）：
  `You are in plan mode. Explore and design before implementing. Plan mode does not restrict tools, but do not modify files or run mutating commands until the user approves the plan. Present the complete plan with ExitPlanMode; the user may approve, request changes, or dismiss the review.`
- `NativeSession.planMode: boolean`；`setPlanMode(active: boolean): Promise<void>`；`getPlanMode(): boolean`（测试可见）。
- `EnterPlanModeDeps.enterPlanMode(): Promise<void>` 改为 `deps.requestPlanModeChange(true)`，不再碰 `setPermissionMode`。
- `createExitPlanModeTool(deps: { isPlanActive(): boolean })`；run 只在批准后执行，返回 `{ text: '{"approved":true}' }`；未激活返回 isError。
- `updateAgentBase({ planMode })`：base 事件携带 plan 状态，resume 折叠恢复。

- [ ] **Step 1: 写失败测试**

```ts
it('appends soft plan guidance only while planMode is on', async () => {
  await session.setPlanMode(true)
  await sendTurn('hi')
  expect(requests.at(-1).system).toContain(PLAN_MODE_GUIDANCE)
  await session.setPlanMode(false)
  await sendTurn('again')
  expect(requests.at(-1).system).not.toContain(PLAN_MODE_GUIDANCE)
})
it('EnterPlanMode flips planMode without touching permissionMode', async () => {
  await driveTool('EnterPlanMode', {})
  expect(await session.getPlanMode()).toBe(true)
  expect(session.permissionModeForTest).toBe('default')
})
it('ExitPlanMode returns the approved marker only in plan mode', async () => {
  await session.setPlanMode(false)
  const out = await runTool('ExitPlanMode', { plan: '# P' })
  expect(out.isError).toBe(true)
})
```

- [ ] **Step 2: 跑测试确认失败**

`npx vitest run server/providers/native/e2e-plan-mode.test.ts`

- [ ] **Step 3: 实现**

`NativeSession` 加 `private planMode = false`；`setPlanMode` 只在值变化时 `updateAgentBase({ planMode })`，并刷新 guidance 计算（guidance 在 `stream` 包装里按本轮读取，不缓存）。`EnterPlanMode` deps 绑 `() => this.opts.requestPlanModeChange?.(true) ?? Promise.resolve()`。`ExitPlanMode` 去掉 heading 校验（校验移到 broker，见 Task 3），run 返回 `{"approved":true}`。

- [ ] **Step 4: 跑测试确认通过**

`npx vitest run server/providers/native/e2e-plan-mode.test.ts server/providers/native/tools/plan-mode.test.ts`

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/tools/plan-mode.ts server/providers/native/native-session.ts server/providers/types.ts server/providers/native/native-provider.ts server/providers/native-host-frame-adapter.ts server/providers/native/e2e-plan-mode.test.ts server/providers/native/tools/plan-mode.test.ts
git commit -m "feat(native): soft plan state, guidance, and exit-tool semantics"
```

---

### Task 3: broker 的 `plan-review` pending 与三态结算

**Files:**
- Modify: `shared/permission-request.ts`（新增 `kind: 'plan-review'` 变体）
- Modify: `server/permission-helpers.ts`（`toSnapshot` 增加 plan-review 分支）
- Modify: `server/permission-broker.ts`（`ExitPlanMode` 分支重写；新增 `resolvePlanReview`；删除 plan 硬闸）
- Modify: `shared/ws-protocol.ts`（`PermissionDecision.planReview?: 'approve' | 'revise' | 'dismiss'`）
- Test: `server/permission-broker.test.ts`

**Interfaces:**
- Pending：
  ```ts
  {
    kind: 'plan-review'
    id: string
    toolName: 'ExitPlanMode'
    plan: string
    toolUseID: string
    createdAt: number
    resolve: (r: PermissionResult) => void
    signal: AbortSignal
    abortHandler: () => void
  }
  ```
- Snapshot：同上字段（不含 resolve/signal/abortHandler）。
- `resolvePlanReview(session, pid, decision: { action: 'approve' | 'revise' | 'dismiss'; feedback?: string }): void`
- `ExitPlanMode` 分支顺序：
  1. `ctx.agentID !== undefined` → deny `subagents cannot present a plan; include the plan in your final result`（不建 pending）。
  2. `plan` 不是以 `#` 标题开头的字符串 → deny `ExitPlanMode requires a markdown plan starting with a "#" heading`。
  3. `session.planMode !== true` → deny `ExitPlanMode is only available in plan mode`。
  4. 否则创建 `plan-review` pending。
- 结算映射：
  - approve → resolve allow（`updatedInput` 回显原 input），broadcast `{ behavior:'allow', planReview:'approve' }`。
  - revise → resolve deny，`message` = `Plan revision requested: ${feedback?.trim() || 'revise the plan and present it again.'}`，`interrupt: false`。
  - dismiss → resolve deny，`message` = `Plan review dismissed by user — they will reply directly. Plan mode remains active.`，`interrupt: true`。

- [ ] **Step 1: 写失败测试**

```ts
it('opens a plan-review pending for a valid plan', async () => { /* toolName ExitPlanMode, kind plan-review */ })
it('never opens a card for a malformed plan', async () => {
  const d = await callBroker({ toolName: 'ExitPlanMode', input: { plan: 'no heading' }, planMode: true })
  expect(d.behavior).toBe('deny'); expect(pendingCount()).toBe(0)
})
it('never opens a card outside plan mode', async () => { /* planMode false */ })
it('never opens a card for a subagent', async () => { /* ctx.agentID = 'sub' */ })
it('revise returns feedback and keeps plan active', async () => {
  resolvePlanReview('revise', 'add rollback steps')
  expect(toolResult).toContain('add rollback steps'); expect(planMode).toBe(true)
})
it('approve resolves allow without changing permissionMode', async () => {
  resolvePlanReview('approve'); expect(planMode).toBe(false); expect(session.permissionMode).toBe('default')
})
it('dismiss aborts the turn and keeps plan active', async () => {
  resolvePlanReview('dismiss'); expect(decision.interrupt).toBe(true); expect(planMode).toBe(true)
})
```

- [ ] **Step 2: 跑测试确认失败**

`npx vitest run server/permission-broker.test.ts -t "plan-review"`

- [ ] **Step 3: 实现**

删除 `if (session.permissionMode === 'plan' && !this.cliSidePlanSteeringOf(...))` 整段（以及三处相关注释里的 plan 语义）。`ExitPlanMode` 分支改为上述顺序；`decide()` 增加守卫：`p.kind === 'plan-review'` 时抛 400，提示走 `/plan-reviews`。`denyAll` 对 plan-review 结算为 dismiss（unavailable 时 fail closed：结束轮次）。

- [ ] **Step 4: 跑测试确认通过**

`npx vitest run server/permission-broker.test.ts`

- [ ] **Step 5: Commit**

```bash
git add shared/permission-request.ts server/permission-helpers.ts server/permission-broker.ts shared/permission-decision.ts server/permission-broker.test.ts
git commit -m "feat(broker): dedicated plan-review pending with three outcomes"
```

---

### Task 4: manager 接线、删除 `planTargetMode`

**Files:**
- Modify: `server/session-manager.ts`（`setPlanMode`、`resolvePlanReview`、`decide` 去掉 plan 分支、spawn 时绑定 `requestPlanModeChange`）
- Create: `server/routes/plan-reviews.ts`（`POST /sessions/:id/plan-reviews/:pid`）
- Modify: `server/routes/index.ts`（注册路由）
- Modify: `src/hooks/usePermissionChannel.ts`（删除 `PlanTargetMode`，新增 `reviewPlan`）
- Test: `server/session-manager.test.ts`、`server/routes/plan-reviews.test.ts`

**Interfaces:**
- `SessionManager.setPlanMode(sid: string, active: boolean): Promise<void>`：更新 `s.planMode`、转发 `s.handle.setPlanMode?.(active)`、`persist`、广播 `session-update`。
- `SessionManager.resolvePlanReview(sid, pid, decision): void`：调 broker 结算；`approve` 时再 `setPlanMode(sid, false)`；`persist`。
- `CreateSessionOptions.requestPlanModeChange` 由 manager 绑为 `(active) => this.setPlanMode(id, active)`。
- 路由 body：`{ action: 'approve' | 'revise' | 'dismiss'; feedback?: string }`；返回 `{ ok: true }` 或 404。

- [ ] **Step 1: 写失败测试**

```ts
it('approving a plan clears planMode but never changes permissionMode', async () => {
  const s = await sm.create({ permissionMode: 'acceptEdits' })
  sm.setPlanMode(s.id, true)
  const pid = await openPlanReview(s.id)
  sm.resolvePlanReview(s.id, pid, { action: 'approve' })
  expect(sm.require(s.id).planMode).toBe(false)
  expect(sm.require(s.id).permissionMode).toBe('acceptEdits')
})
it('revise keeps planMode and returns feedback', async () => { /* ... */ })
it('setPlanMode persists and broadcasts', async () => { /* ... */ })
it('POST /plan-reviews/:pid routes all three actions', async () => { /* ... */ })
```

- [ ] **Step 2: 跑测试确认失败**

`npx vitest run server/session-manager.test.ts -t "plan review"`

- [ ] **Step 3: 实现**

`decide()` 删除 `isPlanApproval` 与 `planTargetMode` 分支。`resolvePlanReview` 里先结算、后清 flag（顺序反过来会让下一次广播仍带 planning）。`setPlanMode` 对 dormant 会话也写 meta（handle 缺席时跳过转发）。

- [ ] **Step 4: 跑测试确认通过**

`npx vitest run server/session-manager.test.ts server/routes/plan-reviews.test.ts`

- [ ] **Step 5: Commit**

```bash
git add server/session-manager.ts server/routes/plan-reviews.ts server/routes/index.ts src/hooks/usePermissionChannel.ts server/session-manager.test.ts server/routes/plan-reviews.test.ts
git commit -m "feat(manager): plan review routing and plan-mode state without permission coupling"
```

---

### Task 5: 删除 `plan` 模式与所有权限面

**Files:**
- Modify: `shared/permission-modes.ts`（从 `USER_SELECTABLE_PERMISSION_MODES` 去掉 `'plan'`）
- Modify: `src/types.ts`（`PERMISSION_MODE_CYCLE` 去掉 `'plan'`）
- Modify: `src/components/permission-mode-display.tsx`（删 plan 标签/描述）
- Modify: `src/components/ChatPanel.tsx`（模式菜单不再出现 plan）
- Modify: `src/components/SettingsPanel.tsx`、`src/components/session-list/NewSessionDialog.tsx`、`src/components/agent-definitions/AgentDefinitionForm.tsx`（列表来自共享常量，确认无硬编码 plan）
- Modify: `server/permission-broker.ts`（删 `PLAN_READONLY_TOOL_NAMES`、`cliSidePlanSteeringOf`；如无引用）
- Modify: `server/providers/types.ts` / `native-host-frame-adapter.ts` / `session-manager.ts`（删除仅供 plan 进入使用的 `requestPermissionModeChange`；先 `grep` 确认无其他消费方）
- Modify: `docs/manual.zh-CN.md`（第 5 章 plan 语义改写）
- Test: `shared/permission-modes.test.ts`、`src/components/permission-mode-display.test.tsx`

- [ ] **Step 1: 写失败测试**

```ts
it('does not offer plan as a selectable permission mode', () => {
  expect(USER_SELECTABLE_PERMISSION_MODES).not.toContain('plan')
})
it('keeps the keyboard cycle free of plan', () => {
  expect(PERMISSION_MODE_CYCLE).not.toContain('plan')
})
```

- [ ] **Step 2: 跑测试确认失败**

`npx vitest run shared/permission-modes.test.ts src/components/permission-mode-display.test.tsx`

- [ ] **Step 3: 实现**

只删「用户可选」与 UI/菜单/agent 定义入口；`PermissionMode` 类型本身仍接受 SDK 的 `'plan'` 用于读取旧数据（迁移会把它改写掉）。`grep -rn "planTargetMode\|PLAN_READONLY_TOOL_NAMES\|cliSidePlanSteering" server src shared` 必须为空。

- [ ] **Step 4: 跑测试 + 全量 typecheck**

`npx vitest run shared/permission-modes.test.ts src/components/permission-mode-display.test.tsx && npm run typecheck`

- [ ] **Step 5: Commit**

```bash
git add shared/permission-modes.ts src/types.ts src/components/permission-mode-display.tsx src/components/ChatPanel.tsx src/components/SettingsPanel.tsx src/components/session-list/NewSessionDialog.tsx src/components/agent-definitions/AgentDefinitionForm.tsx server/permission-broker.ts docs/manual.zh-CN.md
git commit -m "refactor(permissions): remove plan from the permission-mode surface"
```

---

### Task 6: 三态评审 UI 与计划卡状态

**Files:**
- Create: `src/components/PlanReviewDialog.tsx`
- Modify: `src/components/Chat.tsx`（pending kind 分派：plan-review → `PlanReviewDialog`）
- Modify: `src/components/PermissionDialog.tsx`（删除 plan 分支、`PLAN_MORE_APPROVALS`、`planTargetModeFor`、`PlanTargetMode` import）
- Modify: `src/hooks/usePermissionChannel.ts`（`reviewPlan(pid, decision)`）
- Modify: `src/utils/plan-status.ts`（三态/四态推导）
- Modify: `src/components/tool-views/PlanCard.tsx`（状态标签与文案）
- Test: `src/components/PlanReviewDialog.test.tsx`、`src/components/PermissionDialog.test.tsx`、`src/utils/plan-status.test.ts`

**Interfaces:**
- `type PlanReviewAction = 'approve' | 'revise' | 'dismiss'`
- `reviewPlan(pid, { action, feedback? })` → `POST /sessions/:id/plan-reviews/:pid`
- `computePlanStatus` 返回 `pending | approved | revising | dismissed`（旧 transcript 的 `rejected` 归入 `dismissed`）。
- 状态推导标记（tool_result 文本前缀）：
  - `{"approved":true}` 或 `Plan approved` → approved
  - `Plan revision requested` → revising
  - `Plan review dismissed` 或历史 `denied by user` → dismissed

UI 规格：
- 标题 `Plan review`；正文 markdown 滚动区；可最小化（沿用现有 `minimizedPlanToolUseIds`）。
- 主按钮 `Approve plan`；次按钮 `Request changes` → 反馈输入（可空）→ `Send feedback`（revise）/ `Back`；第三出口 `Dismiss`（菜单或次按钮，文案 `Dismiss & reply myself`）。
- 键盘：Enter = approve；Esc = dismiss（不是 deny 工具调用，而是结束本轮）。
- 不显示 mode 提示、不显示 raw input、不出现「Always allow」。

- [ ] **Step 1: 写失败测试**

```tsx
it('renders exactly three outcomes', () => {
  render(<PlanReviewDialog plan="# P" onDecide={fn} />)
  expect(screen.getByRole('button', { name: 'Approve plan' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Request changes' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Dismiss & reply myself' })).toBeTruthy()
})
it('submits revise with feedback', () => { /* click Request changes, type, Send feedback */ })
it('never renders plan options in the permission dialog', () => {
  expect(screen.queryByText('Approve & bypass')).toBeNull()
})
it('labels a revise result as revision requested', () => { /* computePlanStatus */ })
```

- [ ] **Step 2: 跑测试确认失败**

`npx vitest run src/components/PlanReviewDialog.test.tsx src/utils/plan-status.test.ts`

- [ ] **Step 3: 实现**

从 `PermissionDialog` 抽走 plan 分支（保留 `isPlanRequest` 之外的通用审批逻辑）。`PlanCard` 状态标题：
- approved: `You approved this plan — plan mode exited.`
- revising: `You asked for changes — the model is revising.`
- dismissed: `You dismissed the review — plan mode stays on.`
- pending: `Pending your decision.`

- [ ] **Step 4: 跑测试确认通过**

`npx vitest run src/components/PlanReviewDialog.test.tsx src/components/PermissionDialog.test.tsx src/utils/plan-status.test.ts src/components/tool-views/PlanCard.test.tsx`

- [ ] **Step 5: Commit**

```bash
git add src/components/PlanReviewDialog.tsx src/components/Chat.tsx src/components/PermissionDialog.tsx src/hooks/usePermissionChannel.ts src/utils/plan-status.ts src/components/tool-views/PlanCard.tsx src/components/PlanReviewDialog.test.tsx src/components/PermissionDialog.test.tsx src/utils/plan-status.test.ts
git commit -m "feat(ui): three-outcome plan review dialog and soft plan card states"
```

---

### Task 7: `/plan` 命令与 composer 徽章

**Files:**
- Modify: `server/providers/native/commands.ts`（bodyless control 行 `plan`，`hint: '[off|message]'`）
- Modify: `server/providers/native/native-session.ts`（`/plan` 拦截，紧邻 `/compact` 拦截；返回本地成功结果或把剩余文本继续作为本轮输入）
- Modify: `src/components/ChatPanel.tsx`（Planning 徽章/按钮，点击发 `/plan off`；planning 时 placeholder 提示）
- Test: `server/providers/native/commands.test.ts`、`server/providers/native/e2e-slash.test.ts`、`src/components/ChatPanel.test.tsx`

**语义：**
- `/plan` → `setPlanMode(true)`，无模型轮次，返回 `Plan mode on. Use /plan off to leave.`
- `/plan off` → `setPlanMode(false)`，无模型轮次，返回 `Plan mode off.`
- `/plan <message>` → 先 `setPlanMode(true)`，再把 `<message>` 作为本轮用户文本继续（等价于「进入规划并说明任务」）。
- 空 attachments 的 `/plan off` 正常；带附件的 `/plan off` 返回错误（同 dsh）。
- 徽章只在 `session.planMode === true` 时占据 composer 的规划座位；`custom`/其他模式无关。

- [ ] **Step 1: 写失败测试**

```ts
it('intercepts /plan without a model turn', async () => { /* expect no request, planMode true */ })
it('intercepts /plan off', async () => { /* planMode false */ })
it('forwards /plan <message> as the turn text with planMode on', async () => { /* request contains message */ })
it('renders the planning badge only while active', () => { /* ChatPanel */ })
```

- [ ] **Step 2: 跑测试确认失败**

`npx vitest run server/providers/native/e2e-slash.test.ts -t "plan"`

- [ ] **Step 3: 实现**

`planControlInvocation(content)` 与 `compactControlInvocation` 同构；turn 组装处先判 control，再走 command/skill 展开。`/plan <message>` 用剩余文本替换原 text block（保留附件块），不产生第二条 user 消息。

- [ ] **Step 4: 跑测试确认通过**

`npx vitest run server/providers/native/e2e-slash.test.ts server/providers/native/commands.test.ts src/components/ChatPanel.test.tsx`

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/commands.ts server/providers/native/native-session.ts src/components/ChatPanel.tsx server/providers/native/commands.test.ts server/providers/native/e2e-slash.test.ts src/components/ChatPanel.test.tsx
git commit -m "feat(plan): /plan control command and planning badge"
```

---

### Task 8: 端到端矩阵、文档与收尾

**Files:**
- Modify: `server/providers/native/e2e-plan-mode.test.ts`（重写为软模式矩阵）
- Modify: `docs/manual.zh-CN.md`（第 5 章：plan 是软状态，不限制工具；三态评审；`/plan`）
- Modify: `CONFIG.md` / `docs/research/2026-12-02-permission-model-refactor-dsh.md`（加 superseded 注记）
- Test: full suites + 手动冒烟

**E2E 用例（每条都要有）：**
1. planning 中 `Edit` 走正常权限流程，不被 plan 拒绝。
2. `EnterPlanMode` 后 guidance 出现，`permissionMode` 不变。
3. `ExitPlanMode` 弹三态卡；Approve 后 planMode=false，下一次 `Edit` 正常执行（同一轮）。
4. `revise` 带反馈 → 模型收到 `Plan revision requested`，同轮再次 `ExitPlanMode` → 第二次卡出现。
5. `dismiss` → 本轮结束，planMode 仍 true，下一条用户消息仍带 guidance。
6. 畸形计划 / 非 planning / subagent → 不弹卡，错误可读。
7. resume：planning 中 resume 后 guidance 与徽章保持；legacy `plan` 会话迁移后 planMode=true。
8. fork：复制 planMode。
9. `/plan`、`/plan off`、`/plan 任务描述` 三条路径。
10. 回归：六种旧模式里除 `plan` 外的权限矩阵不变（用 P0 特征测试对比）。

- [ ] **Step 1: 跑全量测试**

`npm run typecheck && npm run lint && npx vitest run server src shared`

- [ ] **Step 2: 手动冒烟清单**

- 默认模式：`/plan` → 徽章亮 → 模型直接 `Edit`（应被正常询问/放行，而不是 plan 拒绝）→ `ExitPlanMode` → Request changes 两轮 → Approve → 徽章灭 → 继续执行。
- `bypassPermissions`：进入 planning 再批准，模式仍是 bypass。
- 重启应用：planning 会话恢复后徽章与 guidance 仍在。
- 旧会话（`permissionMode: 'plan'`）：打开后显示 Planning 徽章、权限模式为 Default。

- [ ] **Step 3: 文档**

`docs/manual.zh-CN.md` 第 5 章改写要点：
- plan 不改变权限、不限制工具；
- 三态评审与反馈循环；
- 需要「不能写」时请用只读沙箱/预设，而不是 plan；
- `/plan` 与徽章入口；
- 旧 `plan` 模式自动迁移说明。

- [ ] **Step 4: Commit**

```bash
git add server/providers/native/e2e-plan-mode.test.ts docs/manual.zh-CN.md CONFIG.md docs/research/2026-12-02-permission-model-refactor-dsh.md
git commit -m "test(plan): soft plan-mode matrix, docs, and legacy migration notes"
```

---

## Self-Review

**目标覆盖：**
- 软模式（不拦工具）→ Task 2 删除依赖、Task 3 删除硬闸、Task 8 用例 1 钉死。
- 三态 + 反馈循环 → Task 3 结算映射、Task 6 UI、Task 8 用例 3–5。
- 与权限解耦 → Task 1/4 的 `setPlanMode` 不触 `permissionMode`；Task 5 删除枚举；Task 4 测试显式断言批准后模式不变。
- 入口 → Task 2 模型工具、Task 7 `/plan` + 徽章。
- 持久化 → Task 1 meta、Task 2 base 事件、Task 8 resume/fork 用例。

**风险与对策：**
- 软模式意味着模型可能在批准前写文件（引导失效）→ 这是明确取舍；需要硬边界的用户使用只读沙箱/预设。文档必须写清楚，避免用户误以为 plan 是安全闸。
- `revise` 可能循环 → UI 始终提供 Dismiss；服务端不设硬上限（与 dsh 一致），但可在后续加「连续 5 次 revise 提示」而不阻断。
- `dismiss` 用 `interrupt: true` 结束本轮，与「正常结束」在 transcript 上略有差别 → 保持错误文案 `Plan review dismissed...`，PlanCard 归入 dismissed。
- 旧客户端仍可能发 `planTargetMode` → 路由层忽略未知字段；`decide` 类型删字段后由 TS 保证本仓客户端已清理。
- 旧 `permissionMode: 'plan'` 的 native base 事件 → resume 折叠时同样迁移，Task 2 需覆盖。

**Type consistency:** `planMode`（boolean）在 `SessionMeta` / `Session` / `SessionInfoBase` / native 字段同名；`PlanReviewAction` 三值在 shared、broker、manager、route、hook 一致；`planReview` broadcast 字段只用于 UI 状态，不参与模型内容。
