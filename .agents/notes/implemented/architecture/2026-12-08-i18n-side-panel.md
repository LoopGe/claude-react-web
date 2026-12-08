# Agent Note: i18n — side-panel pages and the two review panels

Status: implemented

## Problem

The side panel shipped after the P2 baseline was written, so its English copy
was never ratcheted. By the time this batch started the gate was red on eight
files at baseline 0 (57 strings): the dock chrome, Overview / Files / Git pages,
the page-label table, the show/hide toggle and the running badge. Two review
panels then existed in a similar state: `WorktreeChanges` (27) had a full set of
`git.worktree.*` keys authored during the Git-plugin migration but still
rendered the literals, and `TurnChangesPanel` (15) was untouched.

The shapes were the familiar ones: a module-level label table (`PAGE_LABELS`),
copy split by plurals (`{n} running`, `{n} file(s)`), and text pinned by tests
(`vs base`, `Turn changes`, `Show side panel`, `Download file`).

## Decision

1. **Side-panel copy stays in `chat` under `sidePanel.*`.** The overview cards
   already used that prefix (`sidePanel.session`, `sidePanel.context`), so a
   new namespace would either split one screen across two tables or force a
   rename of keys that are already shipped. The dock is session chrome; `chat`
   is where session chrome lives.
2. **`PAGE_LABELS` holds keys, not text.** The table becomes
   `Record<SidePanelPage, ChatKey>` and `SidePanel` resolves it through `t` at
   render time (the strip, the `+` menu and the tab tooltips all agree). A
   literal table cannot react to a locale change; a key table can, and a typo
   is a type error.
3. **Plural keys where the old code pluralized by hand.**
   `sidePanel.runningCount.{one,other}`, `sidePanel.changedFiles.{one,other}`,
   `worktree.summary.{one,other}` and `review.summary.{one,other}` preserve the
   previous singular/plural branch without keeping a `count === 1 ? …` in JSX.
4. **Reuse the dormant `git.worktree.*` vocabulary.** `WorktreeChanges` was the
   missing consumer of keys the Git panel already shipped; only
   `worktree.openAria` was new, and `worktree.summary` was replaced by the
   plural pair. `TurnChangesPanel` adds `git.review.*` (title, empty/loading,
   file picker, diff-view switch, binary/oversized notes) because it is a diff
   review, not transcript chrome.

## Alternatives considered

- **A new `sidePanel` namespace.** Rejected: it would duplicate the existing
  `sidePanel.*` block or force an unrelated rename of shipped keys, and the
  vocabulary is only ~60 entries.
- **Keeping `PAGE_LABELS` as English and translating at the call sites.**
  Rejected: three call sites (`tabView`, the page menu, tooltips) would each
  need their own mapping, which is exactly how tab labels drift.
- **Translating `WorktreeChanges` by adding a parallel block to `chat`.**
  Rejected: the `git` keys already existed and were unused; a second copy
  would guarantee the two worktree views diverge.

## Consequences

- The gate is green for all eight side-panel files and both review panels.
  Baseline tightens **681 → 639 strings / 100 → 98 files**. The 57 side-panel
  strings were never in the baseline, so that drop is not visible in the
  ratchet; the 42-string drop is `WorktreeChanges` + `TurnChangesPanel`.
- Tests pin the pre-migration text, so dictionary values reproduce it exactly
  (`vs base`, `Turn changes`, `Recently closed`, `(binary file)`). No copy was
  "improved" during the move.
- `shared/turn-changes.ts#countsLabel` still returns English `binary` /
  `too large` for the picker sub-label; it is a shared wire-adjacent helper and
  is left for a later pass with the other `shared/` surfaces.
- Side-panel resource titles (`resourceTabLabels` / `resourceDescription`) still
  use the shared English address-derived words (`Changes …`, `task …`); also
  outside `src/` and unchanged here.