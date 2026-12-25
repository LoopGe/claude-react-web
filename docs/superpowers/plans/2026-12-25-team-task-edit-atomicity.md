# 任务编辑原子化（`edit` 收编 `blockedBy`/`owner`，移除 `set_dependencies`/`reassign`）Implementation Plan

**Goal:** 把任务编辑的三段式（`edit` → `set_dependencies` → `reassign`）合并为**一次原子 `edit`**：Team 页一次 PATCH、模型一次 `team_task_update`（action 11→9）、一次 revision/broadcast/`maybeAutoClaim`，消除半改状态与 `edit` 与依赖之间的 auto-claim 竞态；不改变任何授权/状态迁移/钩子/通知语义。

**Architecture:** 契约在 `shared/team.ts`（`TEAM_TASK_UPDATE_ACTIONS` 删除 `set_dependencies`/`reassign`，9 个 action；`TeamTaskUpdateInput` 的 `blockedBy`/`owner` 改由 `edit` 承载，类型形状不变）。`TeamService.updateTask` 的 `edit` 统一校验并做单次 mutation。native 工具 `team_task_update` 只更新 schema 描述/guidance/policy 与通知条件；REST 解析器复用 action 常量（自动缩窄）；TeamPage `saveTaskEdit` 改为一次 PATCH。**无新端点、无新 WS 帧、无新 i18n 键、无新工具。**

## 状态与规则

- **actions（9）**：`claim`、`release`、`edit`、`complete`、`accept`、`request_changes`、`cancel`、`reopen`、`delete`。删除 `set_dependencies`、`reassign`，不留兼容 alias。
- **`edit` 字段**：`subject`、`description`、`writeScopes`、`acceptanceCriteria`、`blockedBy`、`owner`（`string | null`，`null`/空串清空）。至少提供一个，否则 `TEAM_TASK_INVALID` 400（错误信息列出全部可编辑字段）。
- **授权**：不带 `owner` 时 `assertTaskEditable`（owner 或 lead）；带 `owner` 时先 `requireLead`（非 lead → `TEAM_LEAD_REQUIRED` 403，整次 edit 拒绝、不部分应用），与原 `reassign` 一致。`owner` 为 `'lead'` 仍允许（沿用 `assertKnownMember`），未知成员 → `TEAM_MEMBER_NOT_FOUND` 404。
- **`pending_review`**：`edit` 带 `owner` → `TEAM_TASK_INVALID` 409（原 reassign 规则）；不带 owner 仍可编辑（subject/desc/scopes/criteria/blockedBy，保持现状）。
- **`blockedBy`**：沿用 `normalizeDependencyIds` + `validateBlockedBy`（自依赖/环 → `TEAM_TASK_DEPENDENCY_CYCLE` 400；未知/已删 → `TEAM_TASK_NOT_FOUND` 400；`[]` 清空）。
- **原子性**：所有字段先校验/归一化再写入同一 `mutateRecord`；任何校验失败不落盘（已改字段也不落）；成功 revision 仅 +1、一次 `broadcastSnapshot`、一次 `maybeAutoClaim`；`describeTaskChange` 优先级（owner → blockedBy → status → updated）不变，一次 edit 最多产出一条 task wait 事件。
- **自动认领/通知**：`edit` 清空 owner 后仍可能被 `maybeAutoClaim` 立即认领（与原 `reassign: null` 一致）。工具层通知条件：`action === 'edit'` 且显式传 `owner`（非 null、非 lead）、`notify !== false`、返回任务 `owner === 请求 owner`；`owner: null`、未传 owner、非 edit 动作一律不通知；C-1 的「auto-claimed owner 不重复通知」保持（返回 owner ≠ 请求 owner）。
- **其它 action 不变**：`claim`/`release`/`complete`/`accept`/`request_changes`/`cancel`/`reopen`/`delete` 的授权、状态机、依赖守卫、`TaskCompleted` 钩子、`accept`/`request_changes` 的 lead-only 与 feedback 语义全部不动。

## 实施步骤（Agent Team 协调）

lead 先落：本文件 + `shared/team.ts`（action 枚举 9 项 + `TeamTaskUpdateInput` 注释）。随后并行三路：

- **backend**（architect）：`server/team-service.ts`（`edit` case 重写：hasPatch 含 blockedBy/owner；owner 出现先 `requireLead`、`pending_review` 拒绝、`normalizeOwner` + `assertKnownMember`；`assertTaskEditable`；先归一化/校验全部字段（含 `validateBlockedBy`）再赋值；`acceptanceCriteria` 空数组删除字段；删除 `set_dependencies`/`reassign` case；`updateTask` 尾部广播/`maybeAutoClaim`/`request_changes` 通知不动）、`server/team-service.test.ts`（迁移旧用例 + 新增组合编辑/原子性/失败不半改/空 edit/权限/pending_review/未知 owner/owner:null/旧 action 400）、`server/routes/team-tasks.test.ts`（PATCH `edit` 带 `blockedBy`/`owner`、旧 action 名 400；`parseTeamTaskUpdateBody` 已复用常量，一般无代码改动）、`server/team-board.test.ts`（+1 组合 edit 只产出一条 `reassigned to` 事件）。
- **native-tools**（evidence-checker）：`server/providers/native/tools/team.ts`（`team_task_update` description 重写为 9 actions、`edit` 含 blockedBy/owner、owner 仅 lead；`blockedBy`/`owner`/`notify` 字段描述改 edit 语义；`TEAM_TASK_UPDATE_GUIDANCE` 更新；`run` 通知条件改为 `action === 'edit'` + owner 规则；lead policy 改 `only the lead can change a task's owner (edit with owner)` 与 assign 通知句；member policy 不新增 lead-only 信息；注释同步）、`server/providers/native/tools/team.test.ts`（枚举/转发/notify 重写/旧 action 拒绝/policy 断言）、`server/providers/native/e2e-team.test.ts`（如有断言则同步）。
- **frontend**（product-ux）：`src/side-panel/TeamPage.tsx`（`saveTaskEdit` 改为一次 `updateTask(task, { action:'edit', ... })`：subject/description/writeScopes 仅 details 或 criteria 变化时带；acceptanceCriteria 仅 criteria 变化；blockedBy 仅 deps 变化；owner 仅 owner 变化（沿用 pending_review 锁）；成功后 `closeTaskEditor()`；若 `ownerChanged && editNotify && notifyActive(editOwner, true)` 再调 `sendAssignmentNotice(updated, editOwner)`；编辑表单 UI/owner select 禁用与 title/`editNotify` 不变）、`src/side-panel/TeamPage.test.tsx`（owner 变更一次 PATCH + 通知 POST；验收条款 + owner 合并为一次 PATCH；pending_review owner 锁保留；PATCH 失败保留编辑器且不发通知；无变更不 PATCH）。

随后 lead：文档（`.agents/docs/server.md`、`ws-rest-protocol.md`、`client.md`、Agent Team note 增「任务编辑原子化（2026-12-25）」小节并更新当前 action 列表/测试计数 + 本 plan 文件）、集成验证（`npm run typecheck`；`server/team-service.test.ts`、`server/team-board.test.ts`、`server/routes/team-tasks.test.ts`、`server/providers/native/tools/team.test.ts`、`server/providers/native/e2e-team.test.ts`、`src/side-panel/TeamPage.test.tsx`、`shared/team-board.test.ts`；eslint 改动文件；`verify:agent-notes`；`verify:i18n-copy`；`npm run build`）、`security-trust` 轻量复核 + Standards/Spec 双轴评审、修复后提交本地 `main`（**不 push**，除非用户要求）。

## 验收场景

1. 模型一次 `team_task_update { action:'edit', subject, blockedBy, owner }` 完成全部修改；返回任务字段生效、revision 仅 +1；`set_dependencies`/`reassign` 不在工具 enum，服务端返回 unknown action 400。
2. Team 页同时改 subject + 依赖 + owner 只发**一次** PATCH（`expectedRevision` 为编辑前 revision），成功后仅一次通知 POST（notify 勾选且 owner 为队友）；任一校验失败无半改、无通知。
3. 成员（任务 owner）`edit` 改 blockedBy/subject 成功；带 owner → 403 `TEAM_LEAD_REQUIRED`；`pending_review` 带 owner → 409 且其它字段不变；未知 owner 404；环/自依赖 400 且不落盘。
4. `edit` 清空 owner 时 auto-claim 行为与旧 `reassign: null` 一致；工具不误通知被 auto-claim 的 owner。
5. typecheck / 目标测试 / eslint / verify:agent-notes / verify:i18n-copy / build 全绿；文档与 note 同步。

## 边界与非目标

- 不改状态迁移与钩子（claim/release/complete/accept/request_changes/cancel/reopen/delete、`TaskCompleted`/`TaskCreated`）；不动 `team_task_create`；不新增 action 或兼容别名；不改 WS 帧/i18n/样式。
- 不触及「成员配置编辑」（model/effort/agent，另一个方向）；不改变 `updateTask` 的 CAS/auto-claim/stale 规则。
