# Team 会话生命周期收尾（Phase B-4）Implementation Plan

**Goal:** 补齐 P1 生命周期收尾：优雅收尾协议（`shutdown_request` / `team_shutdown_response`，先汇报收尾再自动休眠）、lead 工具 `rename`、显式解散 `team_disband`（保留 lead 会话）、lead 团队会话 `/clear`（团队迁到新 id，任务板/成员/消息不丢）；明确「归档」边界（关闭 Team mode = 暂停/归档，不新增全局 archive）。

**Architecture:** 契约在 `shared/team.ts`（新 action、`TeamShutdownRequest`/`TeamShutdownResponseInput`/`TeamDisbandInput|Result`、错误码、文本 helper）与 `server/providers/team-port.ts`（`respondShutdown`、`disbandTeam`）。`TeamStore` 保持 schema 1 追加可选 `shutdownRequests`（≤16）+ `transferRoot(old,new)`；`TeamService` 拥有请求状态机/自动休眠/解散/迁移内存态；`SessionManager` 实现 host（`rehomeTeamMembers`、`clearTeamBinding`、lead `/clear` 迁移、`*AsUser`）；native 工具共 15 个 / 7 个 lead-only；Team 页加 shutdown 请求与 disband；不新增 WS 帧。

## 状态与规则

- **shutdown 请求**：`{ id:'shutdown-<8hex>', memberId, memberName, state:'pending'|'approved'|'rejected', reason?, responseReason?, requestedAt, respondedAt? }`。每成员最多一个活跃请求；新请求替换旧 pending/approved；数组上限 `TEAM_SHUTDOWN_REQUESTS_MAX=16`（优先淘汰最旧 rejected）。`reason`/`responseReason` ≤ `TEAM_SHUTDOWN_REASON_MAX=500`。
- **发起**（`team_member_update` action `shutdown_request`，`reason?`）：仅 lead、team enabled、成员非 terminated；`hostedElsewhere` → `TEAM_TARGET_UNAVAILABLE`；写 record + `broadcastSnapshot`；`deliverAndRecord` 向成员发 `formatTeamShutdownRequestText` notice（busy 走 inbox，dormant 非 slept 自动 resume）；投递失败回滚请求并抛 `TEAM_TARGET_UNAVAILABLE`。
- **响应**（`team_shutdown_response`）：`{ requestId, decision:'approve'|'reject', reason? }`；reject 必填 reason；仅目标成员本人可响应（否则 `TEAM_SHUTDOWN_UNAUTHORIZED` 403）；不存在/已处理 → `TEAM_SHUTDOWN_NOT_FOUND` 409；畸形 → `TEAM_SHUTDOWN_INVALID` 400。写 `state`/`responseReason`/`respondedAt` + snapshot；向 lead 发 `formatTeamShutdownResponseText` notice。
- **自动休眠**：`onTurnSettled` / `onSessionIdle` 对该 member 检查 `approved` 请求：抑制通用完成 notice 与 inbox flush，调用 `host.sleepMember`；成功 → 移除该请求、broadcastSnapshot、向 lead 发 `formatTeamShutdownCompletedText` notice；失败（`TEAM_MEMBER_NOT_IDLE` 等）→ 保持 approved，后续 settle/idle 或 lead 手动 `sleep` 重试。
- **rename**：`team_member_update` action `rename` + `name`；复用现有 slug/唯一性/任务 owner 改写/title 跟随逻辑（抽内部 `renameMemberLocked`；同步 `shutdownRequests[].memberName`）。REST `PATCH /members/:memberId` 复用。
- **disband**：`team_disband({ confirm:boolean })` lead-only、team enabled、不入 `SAFE_AUTO_TOOLS`；`confirm !== true` → `TEAM_DISBAND_CONFIRM_REQUIRED`。`runExclusive` 内：逐成员 `host.deleteMember`（现有 member delete：卸载、worktree 目录删除、保留分支、释放任务）；`host.clearTeamBinding(rootId)` 清 root 的 `teamRootId/teamName/teamParentId/teamMode` 并广播；`removeTeam(rootId)` 删 TeamStore、结束订阅、清 pending；lead 会话与 transcript 保留。工作成员会被删除路径中断；部分失败 fail-visible。
- **lead `/clear` 迁移**：member `/clear` 继续拒绝（400，`code:'team_session_not_clearable'`，message 改为 clear lead/移除成员）。lead root（含 compact/handoff/permanent clear 共用的 `doClear`）：
  1. 预检 `TeamStore.read`（损坏 `TEAM_STORE_CORRUPT` 409 / 锁超时 `TEAM_STORE_BUSY` 409，零副作用）。
  2. spawn Y（不带 team 绑定）。
  3. `teamService.runExclusive(oldRoot)`：`TeamStore.transferRoot(old,new)`（锁内写新文件 rootId=new、删旧、迁移缓存，失败回滚不留双文件）；`host.rehomeTeamMembers(old,new)`（所有成员 meta `teamRootId`/`teamParentId` → new，live+dormant，persist+broadcast）；给 Y 写 `teamRootId:new, teamName:'lead', teamParentId:undefined, teamMode: X 原值`，persist+broadcast；`teamService.transferTeamRoot(old,new)`（结束旧 subs/poller、`writeScopesModes` 迁移、成员目标 pending inbox rootId 改新、发给旧 lead 的 pending 丢弃、`memberReportedToLead` 更新、旧 root epoch 递增）。
  4. 失败逆序回滚（成员 rehome 回 old、transferRoot 回 old、Y 不绑定）并清理 Y；X 保持原团队 live。成功后走现有 detach X（`unload(removeFromStore)` 或 `deleteSourceForPermanentClear`）。
- **归档边界**：不新增全局 session archive；关闭 Team mode 即暂停/归档（保留成员/任务/消息可重开，UI 文案澄清）；disband 保留 lead 会话、清空团队数据。
- **工具**：`team_member_update` schema 增 `name?`/`reason?`；新增 `team_shutdown_response`（所有成员、入 `SAFE_AUTO_TOOLS`）与 `team_disband`（lead-only、不入 SAFE_AUTO_TOOLS）；15 工具 / 7 lead-only；lead/member policy 同步。
- **REST**：`POST /sessions/:id/team/members/:memberId/shutdown-request { reason? }` → `{ request, team }`；`POST /sessions/:id/team/disband { confirm:true }` → `{ session, team }`；`:id`→root、`:memberId` 必须当前成员；无新 WS 帧。
- **Team 页**：成员行徽标（pending=`shutdown requested`、approved=`shutdown approved`，来自 `snapshot.shutdownRequests`）；成员菜单「Request shutdown」行内可选原因 + 确认/取消；Team mode 卡片（lead、enabled）「Disband team」两步内联确认（说明删除成员会话/worktree 目录保分支、清空任务板/消息、保留 lead 会话）；关闭 Team mode 文案澄清为暂停/归档；全部新文案 en/zh `chat.ts`。

## 协调拆分（Agent Team）

lead 先落：本文件 + `shared/team.ts` + `server/providers/team-port.ts`。
- **backend**：`server/team-store.ts`、`server/team-service.ts`、`server/session-manager.ts`、`server/routes/sessions.ts` + 对应测试。
- **native-tools**：`server/providers/native/tools/team.ts`、`team.test.ts`、`e2e-team.test.ts`、`server/permission-broker.ts`（SAFE_AUTO_TOOLS 仅加 `team_shutdown_response`）+ 测试。
- **frontend**：`src/side-panel/TeamPage.tsx`、`TeamPage.test.tsx`、`src/styles/side-panel.css`、en/zh `chat.ts`。

完成后 security-trust 复核；lead 集成、文档（server.md / ws-rest-protocol.md / Agent Team note Phase B-4）、双轴评审、门禁与提交。

## 验收场景

1. shutdown_request → 成员收到 notice（含 requestId）→ reject（需 reason）通知 lead 继续工作；approve → 回合结束后自动 sleep（保留 transcript，可 wake）、lead 收完成 notice、不重复通用完成通知、不 flush 队列。
2. approve 后后台仍忙（subagent/终端）→ sleep 失败保持 approved；lead 可 stop/remove/disband。
3. rename 通过 `team_member_update` 生效：会话名/任务 owner/pending shutdown memberName 同步。
4. disband：成员会话删除、worktree 目录移除分支保留、TeamStore 文件删除、root 绑定清空且 transcript 保留、广播正确、不可用于非 lead/未 confirm。
5. lead `/clear`：新 id、成员 rehome、任务/消息/rev 保留、旧 X 消失、成员恢复后写新 root、Team 页新 root 正常；corrupt/busy 时零副作用；member `/clear` 仍拒绝；disabled 团队清空后保持 disabled。
6. 工具/UI/i18n/权限门禁全绿。
