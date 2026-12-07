# Agent Note: i18n runtime batch — toasts, notifications and status labels

Status: implemented

## Problem

After the shell/settings/transcript phases, the remaining English was
concentrated in surfaces that do not belong to a single React screen:

1. **Toast templates.** `App`, `Chat`, `ChatPanel`, `SettingsPanel`,
   `Composer`, `ProfileSwitcher`, `UploadsManagerDialog`,
   `ResetConfigDialog` and `GitPanel` passed English templates to the toast
   hub. Some files read 0 in the static copy gate because the toast text lived
   in call arguments the gate used to skip. The P3 addendum had already
   recorded that `useApiErrorDetail()` could not be wired into toasts while
   those templates stayed English.
2. **Browser/desktop notifications.** `useNotifications`,
   `useSessionNotifications`, `utils/notifications`, `useReconnectToasts`,
   `connection.streamReconnecting` and the update nag all built titles,
   bodies, action labels and tooltips inline.
3. **Status vocabulary.** `session-status`, `app-plugin-status`,
   `git-status`, `git-chip`, `provider-display`, `plugin-labels`, the tool
   badge, todo detail, working bubble, git/worktree chips and tool-server
   badges carried hardcoded status words.
4. **Pure helpers.** The status helpers are `.ts` modules used by several
   components and tests. They had no React context, so their copy could not
   be switched with the UI locale even after the components were translated.

## Decision

Two new namespaces, and one binding rule:

- **`runtime`** owns toast templates, notification copy, update-nag copy,
  connection/setup singletons, clipboard failure and the reset-item labels
  that appear inside the reset toast detail. Keys are grouped by surface
  (`app.*`, `settings.*`, `chat.*`, `chatPanel.*`, `chatEnv.*`, `profile.*`,
  `uploads.*`, `reset.*`, `git.action*`, `update.*`, `notify.*`,
  `connection.*`, `copy.*`, `openPath.*`).
- **`status`** owns liveness, plugin runtime, git state, provider labels,
  tool/todo badges, working-bubble phases, tool-server and worktree chips.
  `plugin.source.*` also moved here because the source chip is a status label.
- **Components and hooks bind with `useT('runtime')` / `useT('status')`.**
  Pure helpers take a `TFunction` parameter:
  `statusLabel(s, t)`, `sessionHoverModel(s, t, …)`, `sessionAtRow(s, id, t)`,
  `getAppPluginRowStatus(plugin, t)`, `gitStatusTitle(letter, t)`,
  `gitChipText(s, t)`, `providerLabel/Description(provider, t)`,
  `sourceLabel(mode, t)`, `notificationTooltip(permission, enabled, t)` and
  `reportUpdateResult(toast, res, t)`. This keeps a hook consumer subscribed
  to the locale instead of reading the ambient translator from a `.ts` file.
- **English values reproduce the previous literals exactly**, including
  straight quotes, so existing English tests and screenshots do not change.
  The one deliberate fix is `App`'s hardcoded Chinese sleep-busy toast,
  replaced by a proper `app.sleepBusy` key.
- Tests for the pure helpers pass an English-bound translator from
  `src/test-utils/i18n.ts`; the production default remains the app's active
  locale.

## Alternatives considered

- **Put runtime copy in `common`/`errors`.** Rejected: `errors` is the
  structured control-error channel, and `common` is for words shared by
  multiple feature namespaces. Toast templates are cross-feature runtime
  surfaces, so they get their own table and translator context.
- **Use `tt()` inside the pure helpers.** Rejected: it reads the ambient
  locale, but a helper invoked from a memoized component that does not
  subscribe to `LocaleContext` would not re-render on a language switch. A
  `t` parameter makes the subscription explicit.
- **Keep the English action verbs in Git toasts.** The main GitPanel operations
  pass localized `git.action.*` labels; the child sections still pass English
  `Discard`/`Delete`/`Checkout …` labels, which remain for the Git-panel copy
  batch. The toast template itself is localized.
- **Translate upload/snippet/permission inline errors in the same pass.**
  Deferred: those render in composer/dialog error slots rather than toasts,
  notifications or status badges. They stay in the copy baseline for the next
  runtime-error batch.

## Consequences

- The copy gate dropped from **2402 strings / 198 files** to
  **2142 / 177**: 68 runtime-heavy files no longer need a per-file allowance
  for the strings migrated here, and the baseline was regenerated to lock the
  reduction in.
- Language switches now update toasts, OS notification bodies/tooltips,
  session/plugin/git status labels, tool badges, the working bubble and the
  update nag. Existing sticky toasts are not retroactively rewritten when the
  locale changes mid-toast; the next toast is in the new language.
- `notificationTooltip` and `reportUpdateResult` gained a translator argument;
  all callers were updated (`App`, `SetupPage`, `GlobalSettingsModal`,
  `UpdateDialog`).
- Still open for later batches: `SubagentCard` status descriptions and the
  desktop updater's native dialogs. GitPanel's child-section labels moved with
  the plugin (see the git-panel note); permission presets and the crash screens
  are done in the addendum below.
- Verification: 599 targeted component/hook/util tests, dictionary parity
  (15 cases), `npm run typecheck` (5 configs), `eslint` on all changed files
  (only the two pre-existing warning families remain), and
  `verify:i18n-copy` at the new baseline.

## Addendum: inline runtime errors

The inline-error list deferred above is implemented. `runtime` now also
carries `snippets.*`, `image.*`, `upload.*`, `permission.*`, `task.*`,
`skill.*`, `group.*`, `connection.*` (transcript paging/recovery), and
`resource.*` keys.

- React hooks bind `useT('runtime')` (`useComposerSnippets`,
  `usePastedImages`, `usePermissionChannel`, `useElicitationChannel`,
  `useSkillList`, `useTaskResult`, `useTaskOutputStore`, `useFileDrafts`).
- Pure transfer helpers take a required translator: `uploadFile`,
  `uploadImage`, `preparePastedImage`, `startUploads`, and
  `groupNameIssue`. `image-normalize` threads it through its decode/encode
  seams, so every `ImageNormalizeError` is already localized at throw time.
- `SessionSynchronizer` takes `t` from `useSessionSynchronizer`; its paging
  and recovery messages are localized at dispatch. The synchronizer tests
  construct it through a small `newSync` helper bound to the English
  translator.
- `ResourceUploadBody` localizes its invalid-address/loading/failure/preview
  copy.

Baseline moves **2142 / 177 → 2114 / 169**. The gate sees fewer literals
than the batch touched because several of these strings lived in `throw`/setter
positions the gate intentionally leaves out; the user-visible result is still
fully dictionary-backed.

Verification: 319 targeted tests across the affected hooks/utils/components,
dictionary parity, `npm run typecheck`, `eslint`, and `verify:i18n-copy` at the
new baseline. Still open at the time: crash-screen copy, GitPanel child-section
action labels, permission-mode preset labels, `SubagentCard` descriptions and
the desktop updater dialogs.

## Addendum: permission presets and crash screens

The two gate blind spots from that list are closed.

- **Permission presets.** `shared/permission-modes.ts` carries a `labelKey` /
  `descriptionKey` per preset (`permissionMode.*` in `common`) instead of
  English fallback fields, so the dictionary is the only copy source. The
  render sites — ChatPanel's chip/menu, NewSessionDialog, SettingsPanel,
  AgentDefinitionForm, SessionCard, SessionHoverContent — resolve the keys
  through their bound `t`. `permissionModeLabel` / `permissionPresetDescription`
  now take a translator, matching the pure-helper convention; a zh-bound test
  pins the resolution.
- **Crash screens.** The in-app `ErrorBoundary` fallback became a functional
  child so it can use `useT('common')`. The root boundary sits ABOVE
  LocaleProvider and cannot read the context, so it uses the ambient `tt()`
  through `src/i18n/ambient.ts` — the one sanctioned seam, allowlisted by
  `verify-i18n-copy`; every other component still has to use `useT`. The
  crash card's diagnostics (`componentStack:` / `stack:` and the
  `window.__crwLastError` identifier) stay untranslated on purpose.
- Baseline: 1951 / 165 → 1935 / 164. The diff also absorbed two unrelated
  two-string reductions already present in the tree.
