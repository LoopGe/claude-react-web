# Agent Note: i18n for the Git client panel plugin

Status: implemented

## Problem

Superseded 2026-12-08: the plugin was removed and the React workbench returned
as host code — see [built-in Git page](../architecture/2026-12-08-builtin-git-page.md).
The `git` dictionary it established remains the source of the panel's copy.

The Git surface is no longer a core React component: `GitPanel.tsx`,
`GitFileRow.tsx`, `GitCommitRows.tsx` and the Git chip were removed by the
plugin extraction, and the workbench now lives in
`plugins/git-panel/src/client.ts` as a self-contained runtime-v2 client bundle.
That bundle cannot import the app's React tree, `useT`, or the host dictionary
registry — its panel context exposed only `notify` and `watchGitSnapshot`.

The plugin therefore stayed entirely English while every other surface moved
to the locale dictionaries, and the remaining Git copy was outside both the
React tree and `verify-i18n-copy`'s scan root.

## Decision

1. **The host injects the lookup, not the dictionary.** Extend
   `PluginPanelServices` with optional `translate(key, params)` and
   `translatePlural(base, count, params)`. `usePluginPanelServices` binds the
   host's `useT('git')` to those two callbacks; `PluginPanelHost` already
   remounts when `services` identity changes. The optional spelling keeps
   older hosts working.
2. **The plugin keeps an English fallback table, with no `shared/` import.**
   The Git-plugin independence guard forbids importing `shared/` from
   `plugins/git-panel/src/`, so the first attempt (bundle `en/git` + `zh/git`
   and resolve a `locale` service) was rejected. `plugins/git-panel/src/i18n.ts`
   instead carries a plain English fallback table (kept key-for-key in sync
   with `shared/i18n/dictionaries/en/git.ts`) and calls the injected
   translator when present; `t.plural` falls back to English `.one`/`.other`.
3. **All plugin chrome goes through `t`.** Buttons, section titles, empty
   states, confirm dialogs, diff placeholders, success toasts, worktree
   controls and the keyboard hint use the `git` namespace. Identifiers that
   are examples rather than prose (`new-branch-name`, `worktree-name`,
   `worktree-branch`, the `Git` product title) stay literal.
4. **The `git` dictionary is the single source for both old and new shapes.**
   It now carries the old panel's chrome plus the plugin's added keys
   (`section.commit`, `section.remote`, `section.worktrees`, `diff.*`,
   `notify.*`, plugin-specific confirmations). The old keys remain until a
   later cleanup so no removed code path is silently reworded.
5. **The bundled manifest speaks both languages.** `crw-plugin.json`'s
   `name`/`description` use `LocalizedText` maps; the panel title stays the
   product noun `Git`. (The header chip was removed from the manifest; the
   panel is opened from the side panel's Git page on wide viewports.)

## Alternatives considered

- **Pass a locale and bundle `en/git` + `zh/git` from `shared/`.** Rejected by
  `server/app-plugins/git-plugins-independence.test.ts`, which forbids any
  `shared/` import from the plugin source. Independence is the stronger
  constraint: the plugin must build and run without the host tree.
- **Bundle the full host dictionary set.** Rejected: it would pull every
  namespace (settings, transcript, …) into the plugin for one surface, and it
  violates the same independence guard.
- **Pass raw `t` without plural support.** Rejected: the commit button and
  insertion/deletion summaries need `.one`/`.other`.
- **Leave the plugin English and keep only core React i18n.** Rejected: the
  plugin is the only Git surface now, so that would leave the whole Git
  workbench untranslated.
- **Make the plugin import `useT`/React.** Rejected: client panels are
  deliberately DOM-only and must not reach into app internals.

## Consequences

- The panel follows the window locale; a language switch remounts the open
  panel (services identity changes), resetting transient local state such as
  the file filter and expanded diff. That is acceptable for a rare global
  setting change, and it is the price of keeping the bundle self-contained.
- Older hosts still render the plugin in English: both injected lookups are
  optional and `createGitTranslator(undefined)` reads the inline EN table.
- `verify-i18n-copy` no longer sees GitPanel (it is deleted), so the core
  baseline dropped to 1963/166. Plugin copy is covered by the plugin's own
  fallback table and an end-to-end zh test
  (`git-panel-plugin-client.test.tsx`) that mounts the real bundle with
  injected `translate`/`translatePlural`.
- Verification: plugin build (`node plugins/git-panel/build.mjs`, 29.6 KiB),
  dictionary parity (en/zh `git` table), plugin independence guard, 16
  plugin/panel tests, host `npm run typecheck` (including
  `tsconfig.packages.json`), and eslint on the changed host/dictionary
  files.
