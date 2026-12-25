# Team 结构化汇报 + 验证闭环（Phase B-2）Implementation Plan

**Goal:** 成员通过 `team_report` 提交结构化结果与证据；`done` 使任务进入 `pending_review`；lead 通过 `accept` / `request_changes` 验收或带 feedback 打回；任务板新增验收条款；Team 页展示汇报/证据/验证结果并支持内联验收；任务板 `TaskCreated` / `TaskCompleted` 接 hooks，`TeammateIdle` 接 native 回合边界。

**Architecture:** 共享契约在 `shared/team.ts`（状态、report/verification 类型、actions、错误码、通知 helper）与 `server/providers/team-port.ts`（`reportTask`）。`TeamStore` 保持 schema 1 追加可选字段并兼容旧文件；`TeamService` 拥有状态机/校验/通知/闭环；native 工具层新增 `team_report`、扩展 `accept`/`request_changes` 并派发任务板 hooks；native hooks/loop 增加 `TeammateIdle`；Team 页负责验收 UI。

## 状态机与规则

- 状态：`pending → in_progress → pending_review → completed`；`pending_review → in_progress`（request_changes）。`blocked/question` 汇报保持 `in_progress`。
- `blockedBy` 只认 `completed`（`pending_review` 不算完成）；依赖未完成不能 `accept`。
- `pending_review` 不能 `claim`/`release`/`reassign`/`complete`；`cancel`/`delete` 适用；`reopen` 仅 completed/cancelled。
- `team_report`：owner 或 lead；任务必须 `in_progress`；`done` → `pending_review`（清旧 verification）；`blocked` 需 blocker、`question` 需 question；成员汇报向 lead 发 `Team notice`（taskId/outcome/summary，截断），复用 `memberReportedToLead` 去重；失败只记录不抛错。加入 `SAFE_AUTO_TOOLS`。
- `accept` / `request_changes`：仅 lead、仅 `pending_review`；`request_changes` feedback 必填并发送给 owner（失败记录不失败验收）。
- `TeamTask`: `acceptanceCriteria?: string[]`、`report?: TeamTaskReport`、`verification?: TeamTaskVerification`；CAS `expectedRevision` 不变。
- Hooks：`team_task_create` 派发 `TaskCreated`（block 时回滚删除任务）；`team_task_update` 的 `complete`/`accept` 转入 completed 前派发 `TaskCompleted`（block 不变更）；`TeammateIdle` 从 `NATIVE_NO_TRIGGER_HOOK_EVENTS` 移除、加入 `MODEL_TARGET_EVENTS`，teammate 主回合 Stop 允许结束后、settle 前派发（block/additionalContext 作为 user 反馈继续回合，沿用 Stop hook 上限）；nested/非 member/disabled 不派发。
- Team 页：`pending_review` 标签/筛选/计数；验收条款输入与展示；report/verification 卡片；lead 视图 Accept / Request changes（内联 feedback，必填）；member 视图不显示验收按钮；全部文案走 en/zh 字典。
- TeamStore schema 1 追加可选字段，旧文件加载默认缺省；新状态仅新版本写入（混合版本不支持，写入 Note）。

## 协调拆分（Agent Team）

lead 先落契约（本文件 + `shared/team.ts` + `team-port.ts`），随后用 `team_task_create` 建 4 个带 `writeScopes` 的任务并 `team_spawn` 4 名队友（共享工作区，文件互不重叠）：

- **backend**：`server/team-store.ts`、`server/team-service.ts`、`server/session-manager.ts`、`server/routes/sessions.ts`、`server/permission-broker.ts` + 对应测试；实现 store 校验、状态机、通知/去重、REST 字段、SAFE_AUTO_TOOLS。
- **native-tools**：`server/providers/native/tools/team.ts` + `team.test.ts` / `e2e-team.test.ts`；新增 `team_report`（10 工具）、`team_task_create/update` 新字段与 hooks 派发、`createTeamTools(..., hooks?)`。
- **hooks**：`shared/hooks.ts`、`server/providers/native/hooks/engine.ts`、`server/providers/native/loop.ts`、`server/providers/native/native-session.ts` + hooks/loop/native-session 测试；`TeammateIdle` 派发与继续、`toolHooks` 传入 `createTeamTools`。
- **frontend**：`src/side-panel/TeamPage.tsx`、`TeamPage.test.tsx`、`src/styles/side-panel.css`、`shared/i18n/dictionaries/{en,zh}/chat.ts`；状态、验收条款、report/verification、lead 验收流程与测试。

队友不 commit、不改他人文件；lead 负责集成、最终测试、文档/决策记录、双轴评审并提交本地 `main`（不 push）。

## Review Focus

1. 旧 TeamStore 文件加载与新字段非法即 corrupt。
2. `pending_review` 不能被 claim/release/reassign/complete；依赖未完成不能 accept。
3. report 通知与自动完成通知不重复；request_changes feedback 必填且真实送达 owner。
4. hooks block 时任务不创建/不完成；`TeammateIdle` 仅 member 主回合触发并能被 block 继续。
5. Team 页 member 视图不可验收；i18n en/zh parity；既有 team 测试保持绿色。
