# Agent Note: built-in Git page replaces the git-panel plugin

Status: implemented

## Problem

After Phase F the Git workbench was the bundled `git-panel` app plugin: a
runtime-v2 client bundle with its own DOM, its own HTTP types, and its own
English-fallback i18n table. The split had real costs:

- The panel fetched with raw `fetch`, bypassing the app's transport (the
  desktop shell's IPC path included).
- Git had a second lifecycle (install / enable / activate / effect teardown)
  even though the server side — routes, `git-snapshot` fan-out, `git-tools`
  — had always stayed core.
- The panel could not use the app's React tree, `useT`, `ConfirmDialog`,
  `useToast`, or the native query hooks without recreating them.
- The earlier core React `GitPanel` had been deleted when the plugin became
  the only surface, but its component code, query/write hooks, tests, and
  stylesheet survived in git history.

The user asked for Git to be built in again, opened in the right side panel,
using the project's native Git integration.

## Decision

**Restore the React workbench as host code.** `src/components/GitPanel.tsx`,
`GitFileRow.tsx`, `GitCommitRows.tsx`, `git-keyboard.ts`, `git-status.ts`,
`useGitWrite.ts`, and the log / commit-detail / branches / stashes hooks in
`useGitStatus.ts` are restored from the pre-deletion commits and adapted:

- The side panel's Git page renders the built-in `GitPanel`; the `Repository |
  Worktree` segment and the docked `WorktreeChanges` view are unchanged.
- `ChatPanel` owns the shared `useGitStatus` probe (repo-ness + worktree
  reconciliation) and passes it through `Chat` to the panel; the panel reads
  branches / stashes / log / diffs through the native hooks, writes through
  `useGitWrite`, confirms destructively through `ConfirmDialog`, and toasts
  through the app surface.
- All copy goes through `useT('git')`; the dictionary is the single source
  (the plugin's fallback table was key-for-key identical).
- New interactions from the plugin are merged in: the Remote section
  (pull / push / force-push), the Worktrees section (list / create / prune /
  remove), inline diff expansion and filtering (the restored rows already had
  these), change totals, and the plural commit button.
- The plugin and its registrations are gone: `plugins/git-panel`, the
  marketplace entry, the default-install list, and the bundled-id set. An
  installed `git-panel.claude-react-web` record is retired on boot.
- `PluginPanelHost`, `session.side` pages, and
  `@claude-react-web/plugin-client` stay for third-party plugins.

## Alternatives considered

- **Keep the plugin and embed it in the side panel.** Rejected: it preserves
  the raw-fetch transport bypass, the plugin lifecycle for a core surface, and
  a second i18n fallback table; the user explicitly asked for a built-in page.
- **Write a new React workbench from scratch.** Rejected: the old React panel,
  its hooks, its tests, and its CSS were recoverable intact; restoring and
  merging the newer interactions was smaller and preserved tested behaviour.
- **Move the plugin's imperative DOM controller into `src/`.** Rejected: it
  would still be a plugin-shaped surface mounted by a thin shell, instead of
  first-class host React that uses the transport, hooks, and i18n directly.

## Consequences

- Git is always available (no install/enable step), works through the app
  transport including the desktop IPC path, and its copy is covered by
  `verify:i18n-copy` (the restored files are at zero hard-coded strings).
- The Git panel is no longer a reference implementation for client plugins;
  the docs point at the generic authoring guide and the published
  `plugin-client` package instead.
- The restored `GitPanel` is a large component (~1700 lines) and shares
  `src/styles/git-panel.css` with the docked `WorktreeChanges` view; the
  stylesheet name is now historical.
- Retiring the installed plugin record removes the registry entry only; the
  plugin's data directory is left on disk.
- Narrow viewports still have no Git UI, as before the plugin was removed.
- Verified by browser + node typecheck, the restored Git panel / row /
  commit / hook tests, and a manual side-panel check.