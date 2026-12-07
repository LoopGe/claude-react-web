# git-panel

A **client-only** Git workbench for Claude React Web. It is a normal runtime-v2
app plugin: the host gives it a DOM container plus the active session id, and it
talks to the same session-scoped HTTP API as every other Git surface.

## What it demonstrates

- `runtime.client: dist/client.mjs` — a self-contained browser bundle, no React
  or app-module import.
- `contributes.panels` — one overlay panel (`git`).
- `permissions: []` — a UI plugin needs no server capability; every Git write is
  authorized by the canonical session route.

The plugin deliberately does **not** import `server/git`, `git-tools`, or any
app/React module. Disabling the `git-tools` tool provider leaves this UI
working, and disabling this UI leaves `git-tools` working.

## Build

```sh
node plugins/git-panel/build.mjs
```

`build.mjs` bundles `src/client.ts` with esbuild into `dist/client.mjs` (ESM,
browser platform, no externals) and resolves the typed
`@claude-react-web/plugin-client` dependency from the host repo's
`packages/plugin-client/src/index.ts`. Commit the built bundle: the app serves
exactly that file from `/api/app-plugins/git-panel.claude-react-web/client.js`.

## Data and lifecycle

All calls are relative to:

```
/api/sessions/<sessionId>/git
```

The panel refreshes from pushed `git-snapshot` frames when the host provides
that service (the production app does): a `stage`/`commit`/agent tool anywhere in
the same repo group updates the panel with zero refetch. A host without the
service falls back to polling status/branches/stashes/log every 5 seconds while
visible, pausing when the document is hidden or a write is in flight. Writes
still go through the host's per-session Git write queue, so two panels (or a
panel and an agent tool) cannot interleave `stage`/`commit` unsafely.

## Availability

`git-panel.claude-react-web` is bundled and default-installed by the launcher
(`DEFAULT_INSTALLED_BUNDLED`). The Git panel comes from this plugin; the former
core Git panel and its header chip were deleted in Phase F, so there is no
second surface. On wide viewports the side panel's **Git** page (activity rail)
is the entry. The plugin's chat-header chip was removed, so narrow viewports
(< 768 px, where the side panel does not exist) have no Git UI. Disabling,
uninstalling, or failing to load this plugin simply contributes no Git surface
to the app — the rest of the app is unaffected.

## Current coverage

- status, ahead/behind, in-progress state banner
- staged / unstaged / untracked groups, filter
- keyboard row selection (↑↓) and `s` / `u` / `x` / `Enter` shortcuts
- per-file stage / unstage / discard, delete untracked
- per-file full diff
- commit / amend, AI commit message generation
- recent commits with file list and per-file commit diff (cached by git object)
- branch list / checkout / create (+ auto-stash)
- stash create / pop / drop
- pull / push / force push
- merge / rebase abort
- worktree list / create / remove / prune
- host toast feedback and `git-snapshot` push refresh (poll is the standalone fallback)

Parity was measured against the core panel's **rendered** surface before that
component was deleted in Phase F. The core panel's file-header comment
mentioned a “This session” diff section, but it never rendered one, so the
plugin doesn't either.
