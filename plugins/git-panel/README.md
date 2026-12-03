# git-panel

A **client-only** Git workbench for Claude React Web. It is a normal runtime-v2
app plugin: the host gives it a DOM container plus the active session id, and it
talks to the same session-scoped HTTP API as every other Git surface.

## What it demonstrates

- `runtime.client: dist/client.mjs` — a self-contained browser bundle, no React
  or app-module import.
- `contributes.panels` — one overlay panel (`git`).
- `contributes.headerChips` — one chat-header chip that opens the panel.
- `permissions: []` — a UI plugin needs no server capability; every Git write is
  authorized by the canonical session route.

The plugin deliberately does **not** import `server/git`, `git-tools`, or the
core `GitPanel` component. Disabling either the tool provider or the core panel
leaves this UI working, and disabling this UI leaves Git tools working.

## Build

```sh
node plugins/git-panel/build.mjs
```

`build.mjs` bundles `src/client.ts` with esbuild into `dist/client.mjs` (ESM,
browser platform, no externals). Commit the built bundle: the app serves exactly
that file from `/api/app-plugins/git-panel.claude-react-web/client.js`.

## Data and lifecycle

All calls are relative to:

```
/api/sessions/<sessionId>/git
```

The panel polls status/branches/stashes/log every 5 seconds while visible, and
pauses polling when the document is hidden or a write is in flight. Writes still
go through the host's per-session Git write queue, so two panels (or a panel and
an agent tool) cannot interleave `stage`/`commit` unsafely.

## Enabling alongside the core panel

The core React Git panel remains the default entry point. To exercise this
plugin surface, set:

```js
localStorage.setItem('crw.gitPanelSurface', 'plugin')
```

and reload. With the flag set, the core Git chip is hidden and the plugin header
chip is shown. The plugin surface is selected only after `dist/client.mjs` has
actually registered its panel; if the plugin is disabled, uninstalled or its
bundle fails to load, the host keeps the core Git chip/panel instead of removing
Git from the UI. Remove the key (or set any other value) to return to the core
panel. This flag exists only for the parity burn-in; the default can flip once
the remaining core-only affordances (keyboard navigation, per-commit caching,
full session-diff view) reach parity.

## Current coverage

- status, ahead/behind, in-progress state banner
- staged / unstaged / untracked groups, filter
- per-file stage / unstage / discard, delete untracked
- per-file full diff
- commit / amend, AI commit message generation
- recent commits with file list and per-file commit diff
- branch list / checkout / create (+ auto-stash)
- stash create / pop / drop
- pull / push / force push
- merge / rebase abort
- worktree list / remove / prune

Not yet at core parity: keyboard row selection and shortcuts, cached commit
expansion, the session-anchored “This session” diff section, toast integration
with the host toast system, and push-based refresh via `git-snapshot`.
