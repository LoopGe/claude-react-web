# Team 标题面包屑（`主标题 / 成员 ▾`）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Team 会话的 ChatPanel header 标题变成面包屑 `lead 标题 / 成员 ▾`：后缀打开成员切换菜单（状态点、分支、待审批、打开团队页）；成员视图下点主标题回到 lead；行内重命名与标题重新生成只作用于 lead 视图。

**Architecture:** 复用 App 根部 `TeamAttentionProvider` 已经接收的全部 `sessions`，在同一个 store 里按 root 缓存 roster（lead 优先 + 成员按名排序、保持稳定引用），新增 `useTeamRoster(rootId)`。新建 `TeamTitleBreadcrumb` 订阅 roster，在现有居中的 `.chat-panel-title-group` 内渲染 root / `/` / 后缀按钮；后缀打开已有 portalled `ContextMenu`（成员菜单）。切换复用 App `handleSelectFromSidebar`；「打开团队页」复用 `useOptionalOpenResource` + `pageResource('team')`（仅 docked 时提供）。ChatPanel 保持 `memo`：只有 `session.team` 存在时才渲染 breadcrumb 组件，roster 订阅发生在组件内部。

**Tech Stack:** React + TypeScript（happy-dom + Vitest）、现有 CSS token（`src/styles/layout.css`）、`shared/i18n/dictionaries/{en,zh}/chat.ts`、`ContextMenu` / `HoverHint` / `TeamAttentionProvider`。

**Spec:** `.tmp/team-switcher-mockup/d.html`（交互原型 + 标注）。已定稿规则：后缀 = 成员菜单；成员视图主标题 = 回 lead 链接；改名只在 lead 视图生效；lead-only（无成员）与非团队会话保持普通标题、不出现孤立 `/`。

## Global Constraints

- 本地提交到 `main`，不 push。
- 共享 live tree：另一条线有并行 WIP（**`shared/i18n/dictionaries/{en,zh}/chat.ts` 当前是 WIP 脏文件**，`server/*` 也有 WIP）。实现优先在独立 worktree 里做；合并用临时 index（`GIT_INDEX_FILE` + `git apply --cached --3way` + `commit-tree`），不暂存任何 WIP。若直接在 live tree 提交字典文件，必须用 `git show HEAD:<path>` + 仅本次新增行 + `git hash-object -w --no-filters` + `git update-index --cacheinfo`。
- 所有新用户可见文案必须是 en/zh 字典 key（`verify:i18n-copy` + `dictionaries.test.ts` parity；key 只允许 `^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)+$`，不能有下划线）。
- 设计语言：只用现有 token；菜单复用 `ContextMenu`（既有 `kind: 'menu'` 浮层），不新增注册表面；圆角/字号/间距走 token。
- 提交前跑双轴评审（Standards / Spec）、定向测试、`npm run typecheck`、`verify:i18n-copy`、`verify:agent-notes`。

## Review Focus

1. 成员视图双击主标题不能进入重命名（否则会改到 lead 标题）——必须测。
2. lead-only 团队（无成员）或 roster 暂不可用时回退普通标题，不出现孤立 `/` 或空后缀；非团队会话完全不变——必须测。
3. 超长 lead 标题 + 窄面板：root 缩略（ellipsis、`min-width: 0`），后缀保持可点（`flex: none` + `max-width`）——样式测试。
4. 切换 session / 成员被移除 / roster 更新：菜单随 `session.id` 变化关闭；点击当前项不重复切换；roster 反映最新 `SessionInfo`——必须测。
5. 既有行内重命名 / 重新生成 / 非团队标题行为不回归——现有 `ChatPanel.title-*.test.tsx` 保持绿色。

---

## File Structure

- Modify `src/team/team-attention.tsx` — `TeamAttentionStore` 增加 roster 缓存与 `useTeamRoster(rootId): SessionInfo[]`。
- Modify `src/utils/session-status.ts` — 从 TeamPage 提升 `teamMemberDotModifier(s: SessionInfo): string` 并导出。
- Modify `src/side-panel/TeamPage.tsx` — 改用提升后的 helper（删除本地副本）。
- Create `src/components/TeamTitleBreadcrumb.tsx` — 面包屑 root + `/` + 后缀触发按钮 + `ContextMenu` 菜单。
- Modify `src/components/ChatPanel.tsx` — 新增 `onSelectSession?` prop；team 会话渲染 `TeamTitleBreadcrumb`；重命名只允许 lead 视图；regen 按钮抽成 `titleActions` 传入；计算 `onOpenTeamPage`。
- Modify `src/App.tsx` — 给 `<ChatPanel>` 传 `onSelectSession={handleSelectFromSidebar}`。
- Modify `src/styles/layout.css` — `.team-breadcrumb-*` 规则，放在 `.chat-panel-title` 附近。
- Modify `shared/i18n/dictionaries/en/chat.ts`、`zh/chat.ts` — `team.switchMember`、`team.openTeamPage`。
- Tests：`src/team/team-attention.test.tsx`、新建 `src/components/TeamTitleBreadcrumb.test.tsx`、扩展 `src/components/ChatPanel.title-rename.test.tsx`、新建 `src/components/ChatPanel.team-breadcrumb.test.tsx`、新建 `src/styles/team-header-breadcrumb.test.ts`。
- Docs：`.agents/docs/client.md`、`.agents/notes/implemented/feature/2026-12-17-native-agent-team.md`。

---

### Task 1: `useTeamRoster(rootId)`（team attention store 扩展）

**Files:**
- Modify: `src/team/team-attention.tsx`（`TeamAttentionStore` 及导出，约 line 140–320）
- Test: `src/team/team-attention.test.tsx`

**Interfaces:**
- Produces: `export function useTeamRoster(rootId: string | null | undefined): SessionInfo[]`
  - 顺序：lead（`session.team?.role === 'lead'` 且属于该 root）排第一，其后是成员（`team.role === 'member' && team.rootId === rootId`），按 `teamMemberDisplayName(a).localeCompare(teamMemberDisplayName(b))` 排序。
  - 快照引用稳定：`sameRoster(a, b) = a.length === b.length && a.every((s, i) => s === b[i])`；未变化时返回旧数组。provider 外返回冻结的 `EMPTY_ROSTER`。
  - 在既有 `recompute()`（由 `setSessions` / `applySnapshot` / `markRead` 调用）里重建 `rosters`；`getRoster(rootId)` 缓存 miss 时按需计算并缓存（`useSyncExternalStore` 要求稳定快照）。

- [ ] **Step 1: 写失败测试**（`team-attention.test.tsx`）

新增 `RosterProbe({ rootId, onRoster })`：渲染 `useTeamRoster(rootId).map(s => s.id).join(',')` 并把数组引用交给 `onRoster`。新增用例：
  1. sessions = `[leadSession(), plain, workerB, workerA]`（成员名 `worker-b` / `worker-a` 故意乱序）→ 文本 `lead-1,worker-a,worker-b`。
  2. rerender 时只替换 `plain` 对象（成员对象引用不变）→ 第二次拿到的 roster 数组 `===` 第一次。
  3. rerender 替换 `workerA` 对象 → 新数组含新对象。
  4. 无 `TeamAttentionProvider` 渲染 → 空数组（不抛错）。

- [ ] **Step 2: 跑测试确认失败**：`npx vitest run src/team/team-attention.test.tsx` → FAIL（`useTeamRoster` 未导出）。

- [ ] **Step 3: 实现**：`EMPTY_ROSTER`、`sameRoster`、`TeamAttentionStore.rosters: Map<string, SessionInfo[]>`、`computeRoster(rootId)`、`getRoster`、在 `recompute()` 重建；导出 `useTeamRoster`（结构照抄 `useTeamAttention` 的 `useSyncExternalStore`）。

- [ ] **Step 4: 跑测试确认通过**：同命令 → PASS。

- [ ] **Step 5: Commit**：`feat(team): expose a stable per-root team roster hook`

---

### Task 2: `TeamTitleBreadcrumb` 组件 + i18n + CSS + 样式测试

**Files:**
- Create: `src/components/TeamTitleBreadcrumb.tsx`
- Create: `src/components/TeamTitleBreadcrumb.test.tsx`
- Create: `src/styles/team-header-breadcrumb.test.ts`
- Modify: `src/styles/layout.css`（`.chat-panel-title` 规则附近）
- Modify: `src/utils/session-status.ts`（导出 `teamMemberDotModifier`）
- Modify: `src/side-panel/TeamPage.tsx`（改用导出的 `teamMemberDotModifier`，删除本地函数）
- Modify: `shared/i18n/dictionaries/en/chat.ts`、`shared/i18n/dictionaries/zh/chat.ts`

**Interfaces:**
- Consumes: `useTeamRoster`（Task 1）、`teamMemberDisplayName`、`sessionTitleOrFallback`、`teamMemberDotModifier`、`statusLabel`/`statusClass`、`HoverHint`、`ContextMenu` + `ContextMenuItem`、`IconUsers` / `IconChevronDown` / `IconChevronUp` / `IconSidebar`。
- Produces:
```ts
export interface TeamTitleBreadcrumbProps {
  session: SessionInfo
  /** Switch the visible panel to another team session (App.handleSelectFromSidebar). */
  onSelectSession?: (sessionId: string) => void
  /** Open the Team page in the docked side panel (undefined = hide the footer item). */
  onOpenTeamPage?: () => void
  /** Start inline rename of the lead title (lead view / fallback only). */
  onRenameLead?: () => void
  /** Trailing action(s) rendered after the root title (existing regen button). */
  titleActions?: ReactNode
}
export function TeamTitleBreadcrumb(props: TeamTitleBreadcrumbProps): ReactElement
```
- i18n keys（en / zh）：
  - `'team.switchMember'`: `'Switch team member: {name}'` / `'切换团队成员：{name}'`
  - `'team.openTeamPage'`: `'Open team page'` / `'打开团队页'`
  - 复用既有：`team.backToLead`、`team.roleLead`、`team.pendingPermissions`（plural）、`status` 字典。

- DOM contract（CSS 与测试依赖）：
  - 包裹：`<span className="chat-panel-title-group team-breadcrumb-group">`
  - root（lead 视图）：`HoverHint label={`${rootTitle}${lead.cwd ? ` · ${lead.cwd}` : ''}`}` 内的 `<span className="team-breadcrumb-root" onDoubleClick={() => onRenameLead?.()}>`
  - root（成员视图）：`HoverHint label={`${t('team.backToLead')} · ${rootTitle}`}` 内的 `<button type="button" className="team-breadcrumb-root is-link" disabled={!onSelectSession} onClick={() => onSelectSession?.(lead.id)} onPointerDown={stopPropagation} onMouseDown={stopPropagation} onDoubleClick={stopPropagation}>`
  - 分隔：`<span className="team-breadcrumb-sep" aria-hidden="true">/</span>`
  - 后缀：`<button ref={triggerRef} type="button" className="team-breadcrumb-member" aria-haspopup="menu" aria-expanded={menuOpen} aria-label={t('team.switchMember', { name })} onPointerDown={stopPropagation} onMouseDown={stopPropagation} onClick={toggleMenu}>`，内容：lead → `<IconUsers size={14} className="team-breadcrumb-icon" aria-hidden />`；成员 → `<span className={\`session-status-dot status-${teamMemberDotModifier(session)}\`} aria-hidden />`；`<span className="team-breadcrumb-name">{name}</span>`；`pending > 0` → `<span className="session-item-perm-badge" aria-label={…}>{pending > 9 ? '9+' : pending}</span>`；`<IconChevronDown|Up size={12} className="team-breadcrumb-chevron" aria-hidden />`。
  - 回退（`!session.team`、roster 无 lead、或 `roster.length < 2`）：返回 `<span className="chat-panel-title-group">`，内含 `HoverHint`（`title + cwd`）+ `<span className="chat-panel-title" onDoubleClick={lead 视图才绑 onRenameLead}>` + `titleActions`（普通标题样式，无 `/`、无后缀）。
- 菜单（复用 `ContextMenu`）：
  - `menuOpen` + `menuPos` 状态；打开时用 `triggerRef.current.getBoundingClientRect()` 设 `{ x: rect.left, y: rect.bottom + 4 }`；`<ContextMenu x y placement="below" align="start" items onClose={() => setMenuOpen(false)} triggerRef autoFocus nonPrimary="close" />`（viewport clamp 交给 ContextMenu）。
  - 每个 roster 成员一条：`icon` = lead `<IconUsers size={13}/>` / 成员 `<span className={\`session-status-dot status-${teamMemberDotModifier(m)}\`}/>`；`label = teamMemberDisplayName(m)`；`description` = 用 `' · '` 连接的片段：`pending > 0` 时 `t.plural('team.pendingPermissions', pending, { count: pending })`、lead 时 `t('team.roleLead')`、`statusLabel(m, tStatus)`、有 `m.worktree?.branch ?? m.activeWorktree?.branch` 时附上；`checked = m.id === session.id`；`onClick`：关闭菜单，仅当 `m.id !== session.id` 时 `onSelectSession?.(m.id)`。
  - `onOpenTeamPage` 存在时追加 `{}`（分隔符）+ `{ label: t('team.openTeamPage'), icon: <IconSidebar size={13}/>, onClick: () => { setMenuOpen(false); onOpenTeamPage() } }`。
  - `useEffect(() => setMenuOpen(false), [session.id])`：换 session 关闭菜单。
- CSS（`layout.css`）：
  - `.team-breadcrumb-root`：button reset（`border: 0; background: transparent; padding: 2px 4px; margin: 0 -4px; border-radius: var(--radius-xs);`）+ `font-size: var(--fs-md); font-weight: var(--fw-semibold); color: var(--fg); line-height: 1.4; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`；`.is-link` 加 `cursor: pointer` 与 `:hover { background: var(--bg-elev); }`、`:focus-visible` 用 `--accent`。
  - `.team-breadcrumb-sep`：`flex: none; color: var(--fg-muted); font-size: var(--fs-md); font-weight: 400; user-select: none;`
  - `.team-breadcrumb-member`：`display: inline-flex; align-items: center; gap: 5px; flex: none; max-width: 156px; height: 26px; padding: 0 6px 0 7px; border: 1px solid transparent; border-radius: var(--radius-sm); background: transparent; color: var(--fg); font-size: var(--fs-md); font-weight: var(--fw-semibold); line-height: 1; cursor: pointer;` + `:hover, [aria-expanded="true"] { background: var(--bg-elev); border-color: var(--border); }` + `:focus-visible` `--accent`。
  - `.team-breadcrumb-name`：`overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;`
  - `.team-breadcrumb-icon`、`.team-breadcrumb-chevron`：`display: inline-flex; color: var(--fg-muted); flex: none;`
  - 窄宽度（`@media (max-width: 768px)` 或复用现有断点）：`.team-breadcrumb-root { max-width: 130px; } .team-breadcrumb-member { max-width: 112px; }`——具体断点按 `layout.css` 现有移动端写法对齐。

- [ ] **Step 1: 写失败测试**（`TeamTitleBreadcrumb.test.tsx`，happy-dom）
  - mock `useWsHub`（照抄 `team-attention.test.tsx` 的 hoisted hub）；`TeamAttentionProvider` 包裹。
  - 夹具：`lead-1`（`title: 'Lead plan'`，team lead）、`m-1`（member `worker`，`working: true`，`pendingPermissionCount: 2`，`worktree: { branch: 'crw/a' }`）、`m-2`（member `reviewer`，`running: false`）。
  - 用例：
    1. lead 视图：root 文本 `Lead plan`；`/` 存在；后缀按钮 `aria-label` = `Switch team member: lead`；双击 root 触发 `onRenameLead` 1 次。
    2. 成员视图（session=`m-1`）：root 是按钮（name `Lead plan`），点击调 `onSelectSession('lead-1')`；双击 root 不调 `onRenameLead`；后缀含 `worker`、状态点 class `status-working`、徽标 `2`。
    3. 菜单：点后缀 → `role="menu"` 出现；`menuitemradio` 行数 = roster 长度；当前行 `aria-checked="true"`；另一行描述含状态词与 `crw/a`；点另一成员行 → `onSelectSession('m-1')`（以 lead 视图打开时）；点当前行不调用 `onSelectSession`；`onOpenTeamPage` 给出时出现 `Open team page` 行并回调，否则不出现。
    4. 回退：roster 只有 lead（无成员）→ 渲染 `.chat-panel-title` 普通标题，无 `/`、无后缀按钮；非 team session 同样回退。
- [ ] **Step 2: 跑测试确认失败**：`npx vitest run src/components/TeamTitleBreadcrumb.test.tsx` → FAIL（模块不存在）。
- [ ] **Step 3: 实现**：提升 `teamMemberDotModifier` → 改 TeamPage → 加 i18n keys → 写组件 + CSS。
- [ ] **Step 4: 写样式测试**（`src/styles/team-header-breadcrumb.test.ts`，用 `parseBlocks`/`readCss` from `./contrast-test-utils`）：断言 `.team-breadcrumb-root` 含 `min-width: 0` + `overflow: hidden` + `text-overflow: ellipsis`，`.team-breadcrumb-member` 含 `flex: none` 且 `max-width`，`.team-breadcrumb-sep` 含 `flex: none`。
- [ ] **Step 5: 跑测试**：`npx vitest run src/components/TeamTitleBreadcrumb.test.tsx src/styles/team-header-breadcrumb.test.ts shared/i18n/dictionaries.test.ts src/side-panel/TeamPage.test.tsx` → PASS；`npm run verify:i18n-copy` OK。
- [ ] **Step 6: Commit**：`feat(team): add the lead/member title breadcrumb component`

---

### Task 3: ChatPanel 集成 + App 接线

**Files:**
- Modify: `src/components/ChatPanel.tsx`（`ChatPanelProps` ~line 100；参数解构 ~line 290；`startTitleEdit` ~line 594；header 非编辑分支 ~line 1411–1449；regen 按钮）
- Modify: `src/App.tsx`（`<ChatPanel …>` 处 ~line 5635）
- Test: `src/components/ChatPanel.title-rename.test.tsx`、新建 `src/components/ChatPanel.team-breadcrumb.test.tsx`

**Interfaces:**
- Consumes: `TeamTitleBreadcrumb`（Task 2）、`pageResource`（`shared/resource-address`，已导入）、`useOptionalOpenResource`、`sidePanelDocked`（ChatPanel 内已有）。
- Produces: `ChatPanelProps.onSelectSession?: (sessionId: string) => void`。

实现要点：
- `const canRenameTitle = !session.team || session.team.role === 'lead'`；`startTitleEdit` 开头 `if (!canRenameTitle) return`。
- 把现有 regen `<HoverHint>…<button className="btn btn-icon-sm chat-panel-title-regen…" …/></HoverHint>` 抽为 `const titleRegenButton = canRegenerateTitle ? (…) : null`，普通分支与 `titleActions` 共用。
- header 非编辑标题分支：
```tsx
{session.team ? (
  <TeamTitleBreadcrumb
    session={session}
    onSelectSession={onSelectSession}
    onOpenTeamPage={
      sidePanelDocked && openResource
        ? () => openResource(session.id, pageResource('team'))
        : undefined
    }
    onRenameLead={canRenameTitle ? startTitleEdit : undefined}
    titleActions={titleRegenButton}
  />
) : (
  <span className="chat-panel-title-group"> {/* 现有普通标题 HoverHint + chat-panel-title + titleRegenButton */} </span>
)}
```
- `titleEditing` 分支保持现状（只在 lead/非团队时可达）。
- `App.tsx`：`<ChatPanel … onSelectSession={handleSelectFromSidebar} />`。

- [ ] **Step 1: 写失败测试**
  - `ChatPanel.title-rename.test.tsx` 增加 `TeamAttentionProvider` 包装 helper 与两个用例：(a) member session（`team: { rootId:'lead-1', name:'worker', role:'member', enabled:true }`），双击 `.team-breadcrumb-root` → 不出现 `role="textbox"`，`patchSpy` 未被调用；(b) lead session（`team.role:'lead'`，roster 含成员），双击 `.team-breadcrumb-root` → textbox 出现，输入 + Enter 调用 `patchSpy('/sessions/lead-1', { title: … })`。
  - 新建 `ChatPanel.team-breadcrumb.test.tsx`（沿用 title-rename 的 mock：`useWsHub`、`useApi`、`Chat` stub；`TeamAttentionProvider` 包裹）：member 面板 + `onSelectSession` spy → 点后缀、点 lead 行 → spy 收到 `lead-1`；非 team session → 无 `.team-breadcrumb-member` 按钮。
- [ ] **Step 2: 跑测试确认失败**：`npx vitest run src/components/ChatPanel.title-rename.test.tsx src/components/ChatPanel.team-breadcrumb.test.tsx`。
- [ ] **Step 3: 实现 ChatPanel + App 改动**。
- [ ] **Step 4: 跑测试**：上述两个文件 + `src/components/ChatPanel.title-regenerate.test.tsx` → PASS。
- [ ] **Step 5: Commit**：`feat(team): show the member breadcrumb switcher in the chat header`

---

### Task 4: 文档 / Agent Note / 全量校验

**Files:**
- Modify: `.agents/docs/client.md`（Team 页/header 那句）
- Modify: `.agents/notes/implemented/feature/2026-12-17-native-agent-team.md`（Team page follow-ups 下加「Header 标题面包屑（2026-12-21）」）

- [ ] **Step 1: 改文档**：
  - `client.md`：补充 —— Team 会话的 ChatPanel header 标题是面包屑 `lead title / member ▾`；后缀打开成员切换菜单（状态、分支、待审批、打开团队页），成员视图下点主标题回 lead；行内重命名只在 lead 视图生效。
  - Agent Note：记录 roster 缓存（`useTeamRoster`，稳定引用）、面包屑组件、`ContextMenu` 菜单行内容、重命名限制、`Open team page` 仅 docked 显示；并把「header 成员切换」从 Deferred 里移除/标注已做。
- [ ] **Step 2: 全量校验**：
  - `npm run typecheck`
  - `npx vitest run src/team/team-attention.test.tsx src/components/TeamTitleBreadcrumb.test.tsx src/components/ChatPanel.title-rename.test.tsx src/components/ChatPanel.title-regenerate.test.tsx src/components/ChatPanel.team-breadcrumb.test.tsx src/styles/team-header-breadcrumb.test.ts src/styles/chat-header-alignment.test.ts src/styles/radius-literals.test.ts src/styles/radius-roles.test.ts src/styles/size-scale.test.ts src/styles/inline-style-literals.test.ts src/styles/design-language.test.ts src/styles/focus-indicator.test.ts src/side-panel/TeamPage.test.tsx shared/i18n/dictionaries.test.ts`
  - `npx eslint <changed files>`、`npm run verify:i18n-copy`、`npm run verify:agent-notes`
- [ ] **Step 3: 提交**：`docs(team): record the header member breadcrumb`

## 共享 live tree 提交注意

- `shared/i18n/dictionaries/en/chat.ts` / `zh/chat.ts` 目前带另一条线的 WIP：提交时用 `git show HEAD:<path>` + 追加两行 key + `git hash-object -w --no-filters` + `git update-index --cacheinfo`，再把同样两行写进工作树文件；不要 `git add` 这两个文件。
- `src/App.tsx`、`src/components/ChatPanel.tsx`、`src/styles/layout.css`、`src/team/team-attention.tsx` 目前不是 WIP 脏文件（实现前先 `git status` 复核；若已变脏，按同规则处理）。
- 另一条线在并行提交（`main` 可能前进）：合入前先 rebase/对齐最新 `HEAD`，不要覆盖对方提交。
