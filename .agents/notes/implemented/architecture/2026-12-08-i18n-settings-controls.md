# Agent Note: i18n — default field picker, model picker and reset dialog

Status: implemented

## Problem

Three form controls were next: `ResetConfigDialog` 15, `FieldPicker` 7 and
`ModelPicker` 7 — 29 strings.

1. **FieldPicker carries copy in default parameter values** (`Select…`,
   `Search…`, `Search`, `Choose an option`, `No matches`, `Forget`,
   `Forget {label}`). A default parameter cannot call `useT`, and the
   component is generic — used by settings forms and the turn-changes file
   picker alike.
2. **ModelPicker duplicates vocabulary the New-session dialog already has.**
   `nav.newSession.*` already owns `Search models`, its placeholder,
   `Use “{model}”`, `custom`, and the `Models` heading; only `Recent` and
   `Select model` were missing.
3. **ResetConfigDialog already uses `runtime` for item labels and toasts** but
   its chrome was still literal.

## Decision

1. **FieldPicker defaults move to `common.picker.*` and resolve inside the
   component.** Props stay optional; `placeholder ?? t('picker.placeholder')`
   (same for the search placeholder/label, menu label, empty text and forget
   labels). `common` is the right home because the component is generic; using
   `nav` would make a shared control depend on the New-session vocabulary.
2. **ModelPicker reuses `nav.newSession.*` and adds only two keys**
   (`newSession.recentHeading`, `newSession.selectModel`). `Models`,
   `Search models`, the search placeholder, `Use “{model}”`, `custom` and
   `palette.noMatches` already exist.
3. **ResetConfigDialog chrome joins `settings.reset.*`.** Title/aria, group
   labels, browser-all hint, item-count line, select hint, confirm input and
   the three footer buttons. Item labels and result toasts stay in `runtime`.
4. **The item-count line becomes plural-aware** (`reset.willClear.one/other`)
   instead of the old `N item(s)`; no test pinned the old text.

## Alternatives considered

- **A new `pickers` namespace.** Rejected: FieldPicker is a generic control
  and ModelPicker is navigational chrome; neither owns a feature surface.
- **Default parameters resolved with a module-level `tt()`.** Rejected: the
  component already sits under the React tree; `useT('common')` gives it the
  active locale reactively, and the ambient translator is reserved for
  surfaces above `LocaleProvider`.
- **Folding ResetConfigDialog into `runtime`.** Rejected: runtime holds reset
  result copy and item labels; the dialog chrome is settings UI.

## Consequences

- Baseline tightens **248 → 219 strings / 67 → 64 files**; all three files are
  at 0.
- ResetConfigDialog tests pin the dialog name (`Clear configuration & data`),
  `/clear selected/i`, the reset placeholder and `/browser data/i`; English
  values are unchanged.
- FieldPicker callers that pass custom labels keep them; only the defaults
  become translated. The `forgetLabel` override still replaces both title and
  aria label.
- Concurrent WIP in `settings.ts` (profile output-cap keys) was excluded from
  this commit by rebuilding the file from HEAD + only the `reset.*` block.