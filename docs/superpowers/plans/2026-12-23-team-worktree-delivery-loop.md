# Team Worktree 交付闭环（Phase B-3）Implementation Plan

**Goal:** 让 `isolation: 'worktree'` 派生的成员形成交付闭环：lead / Team 页能看到每个隔离成员的派生交付状态（ahead/behind、dirty、改动摘要、`merged`、冲突预检）与改动文件、审阅 diff、把成员分支 `--no-ff` 合并进 lead 当前工作区，并在合并后清理或丢弃 worktree；冲突/落后/未提交在合并前可见，失败不污染 lead 工作区。

**Architecture:** 新增 `server/team-worktree.ts` 负责全部 git 读/写与锁；交付状态**按需从 git + session meta 派生、不落库**（`merged` = `ahead === 0 && headSha !== baseSha`）。`TeamService` 复用现有 `TeamHost` / `TeamToolPort` 端口做鉴权与成员解析；lead 侧新增 3 个 lead-only 工具，用户侧走 Team 页新卡片 + 3 条 REST 路由。不新增 WS 通道/帧、不改插件 Git API（`GitOperationId` 不动）、不改 TeamStore schema。

## 关键规则

- 交付类型与错误码在 `shared/team.ts`；端口方法在 `server/providers/team-port.ts`（lead 已先落）。
- 状态派生：分支级 git 命令在 `wt.mainRepoPath` 跑（worktree 目录缺失仍可算分支状态）；`status --porcelain` 仅在 worktree 目录存在时跑（`noOptionalLocks`）。`ahead`/`behind` = `git rev-list --left-right --count <branch>...<targetHead>` 左/右值；`files`/`diff` = `baseSha...branch`（cap `TEAM_WORKTREE_FILES_MAX` + `filesTruncated`）；冲突预检 = 只读 `git merge-tree --write-tree --name-only <targetHead> <branch>`（仅 `ahead > 0 && !merged`；旧 git 降级 `conflicts: null`）。`busy` = `phase === 'working' || turnInFlight`。
- 合并目标：lead 当前工作区 `activeWorktree?.path ?? cwd`，`Target.branch` 为 `git symbolic-ref --short -q HEAD`（游离 = null，拒绝合并）；与成员 `mainRepoPath` 同 common dir；目标工作区干净（`git status --porcelain` 为空）。
- 合并：仅 lead、team enabled；成员非 busy；成员 dirty 且未传 `commitUncommitted: true` → `TEAM_WORKTREE_DIRTY`（409，列文件）；`commitUncommitted` 先在成员 worktree `git add -A` + commit（message 默认 `team: <name> worktree`，<= `TEAM_WORKTREE_MESSAGE_MAX`）；`ahead === 0` 且未合并 → `TEAM_WORKTREE_EMPTY`；已合并幂等返回 `alreadyMerged: true`；`git merge --no-ff -m "Merge team branch <branch> into <target>" <branch>`；冲突 → `git merge --abort` 后 `TEAM_WORKTREE_CONFLICT`（409，message 含冲突文件），lead 工作区/HEAD 不变；成功广播 lead git 状态。
- 丢弃/清理：`confirm === true` 否则 `TEAM_WORKTREE_CONFIRM_REQUIRED`；成员非 busy；real live idle 成员先 sleep 到 dormant；`removeWorktreeDir` + `git branch -D`（分支不存在跳过）+ patch 成员 meta（`cwd = lead 目标 cwd`、`worktree: undefined`，清 `repoRoot` / `gitStartSha` 等旧 anchor，广播 session update）；返回 `merged` / `discardedCommits` / `discardedDirtyFiles` / `cwd`。已合并 = cleanup，未合并 = discard（仍删分支）。
- 锁：写操作统一进 `globalGitWriteQueue.run(commonDir, ...)`（与 GitGateway 写操作同队列）；worktree 目录增删再嵌套 `withRepoLock(commonDir)`；读用 `noOptionalLocks: true`。
- `team_report`：`evidence.branch` 缺省时补成员 `worktreeBranch`（纯 meta，不跑 git）。
- Team 页：新 `TeamWorktreesCard`（仅 team enabled 且 roster 有 `s.worktree` 成员时渲染，放成员卡片之后、任务板之前）；目标行、成员状态/badge、审阅改动（现有 `diff` resource，`sessionId` = 成员会话 id）、内联合并确认（dirty 时 opt-in 复选框默认不勾）、丢弃/清理二次确认；无轮询，挂载/成员 phase 变化/操作后/手动刷新。全部文案走 en/zh `chat.ts` 键。

## 协调拆分（Agent Team）

lead 先落：本文件 + `shared/team.ts` + `server/providers/team-port.ts`。随后 3 个并行任务（共享工作区，文件互不重叠）：

- **backend（task-13）**：`server/team-worktree.ts`（新）、`server/session-manager.ts`、`server/team-service.ts`、`server/routes/sessions.ts` + 测试（`server/team-worktree.test.ts` 新增、`team-service.test.ts`、`session-manager-team.test.ts`、routes 测试）。同时 `TeamHostSessionState.worktreeInfo`、`TeamHost` 三方法、`teamToolPort` 三方法接线、`reportTask` evidence.branch 自动填充。
- **native-tools（task-14）**：`server/providers/native/tools/team.ts`、`team.test.ts`、`e2e-team.test.ts`：新增 `team_worktree_status` / `team_worktree_merge` / `team_worktree_discard`（lead-only）、guidance / lead prompt 更新、描述同步；port 方法由 backend 接线。
- **frontend（task-15）**：`src/side-panel/TeamWorktreesCard.tsx`（新）、`TeamWorktreesCard.test.tsx`（新）、`TeamPage.tsx`、`TeamPage.test.tsx`、`src/styles/side-panel.css`、`shared/i18n/dictionaries/{en,zh}/chat.ts`。

完成后 security-trust 做安全/契约评审（confirm/路径/锁/回滚/越权/信息泄露），lead 集成、文档（`.agents/docs/server.md`、`.agents/docs/ws-rest-protocol.md`、Agent Team note 追加 Phase B-3）、双轴评审、门禁与提交（本地 main，不 push）。

## 验收场景

1. 成员提交 N 个 commit 后 status 显示 ahead/files/diff/behind/merged/conflicts；lead 改同一行时预检冲突并禁用/提示；真实 merge 冲突回传文件列表且 lead HEAD 不变。
2. 脏成员默认 409；`commitUncommitted: true` 自动提交后合并成功并返回 `committedFiles`。
3. 目标工作区脏 / 游离 HEAD / 跨仓库 / 成员 working → 对应 `TEAM_WORKTREE_*` 409，无副作用。
4. 已合并后重复 merge 幂等；discard/cleanup 删除 worktree + 分支并把成员 meta 回退共享工作区（下次 resume 不再重建 worktree）。
5. 成员（非 lead）看不到/不能调用 3 个新工具；REST `confirm`/字段类型非法 400。
6. Team 页卡片：状态、审阅 diff、合并/丢弃确认流、错误映射、busy 禁用、空态隐藏；en/zh 字典 parity；既有 team 测试保持绿色。
