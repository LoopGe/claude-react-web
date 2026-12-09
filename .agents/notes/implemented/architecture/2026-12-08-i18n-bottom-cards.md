# Agent Note: i18n — context bar and the chat bottom cards

Status: implemented

## Problem

Four chat-chrome surfaces were next: `ContextBar` 5, `MonitorBar` 8,
`RecapWindow` 8 and `TodoChecklist` 7 — 28 strings.

1. **ContextBar assembles its labels and aria text from variables.**
   `stat(name, label, value)` builds `${label} ${pct}%`, `${label} off` and
   `${label} —`, and the output/cache chips have their own title templates.
2. **MonitorBar's fallback label lives in a module-level extractor.**
   `extractRunningMonitors()` fabricates `Background monitor`; a hook cannot
   reach it.
3. **RecapWindow has three states sharing one shell** with error/loading copy
   and retry/close aria labels that tests pin (`Retry recap`, `Close recap`).
4. **TodoChecklist already shares its title vocabulary with the side panel**
   (`TodoList` / `TaskList`).

## Decision

1. **One `chat` group per card**, not a new namespace: `contextBar.*`,
   `recap.*`, `monitor.*`, `todo.*`. All four are chat-column chrome and the
   file already owns `sidePanel.*` and `composer.*`.
2. **ContextBar translates the label at the call site and the aria template in
   `stat`.** `contextBar.ariaOff` / `ariaPct` / `ariaEmpty` keep the labels in
   the caller's order; the `—` placeholder remains a glyph.
3. **`extractRunningMonitors` takes a `TFunction<'chat'>`.** The fallback
   description and the bar chrome use the same binding; the `useMemo` includes
   `t` in its deps.
4. **TodoChecklist reuses `sidePanel.todoList` / `sidePanel.taskList`.** The
   card and the side-panel overview describe the same task source; one pair of
   keys prevents drift. New keys cover only its aria/collapse labels.

## Alternatives considered

- **A `bottomCards` namespace.** Rejected: the four cards are not a feature
  family; they share the chat column, which `chat` already represents.
- **Passing translated labels into ContextBar from its host.** Rejected: the
  bar owns its three stats and their aria semantics; a host would have to
  duplicate the label/percentage/off logic.
- **Leaving MonitorBar's fallback English because it is fabricated data.**
  Rejected: it renders as a row label, so it is copy.

## Consequences

- Baseline tightens **219 → 191 strings / 64 → 60 files**; all four files are
  at 0.
- Tests pin `Retry recap` / `Close recap`; English values are unchanged.
- The context bar's `off` stat and its aria forms share one key family, so a
  locale that changes the word order can still read `{label} {pct}%`
  naturally.
- `TodoChecklist`'s title now follows the active locale while its `TodoList` vs
  `TaskList` source choice stays data-driven.