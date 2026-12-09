# Agent Note: i18n — embedded terminal chrome and the dev trace button

Status: implemented

## Problem

Two remaining chrome surfaces: `DevTraceButton` 17 and `TerminalOverlay` 14 —
31 strings.

1. **DevTraceButton's option table is module-level** (`Performance`,
   `React & input`, `Fold & scroll geometry`, `Visual movement`) and its hints
   interpolate the capture window/tail and record cap. It is dev-only (the
   production bundle never imports it), but the copy gate still counts it.
2. **TerminalOverlay mixes a data status with chrome.** The raw shell/status
   words are data, while the restored-history badge, kill/close labels,
   unavailable notice and three banner states are copy. The exited banner
   previously concatenated `(code N)` conditionally.

## Decision

1. **Both surfaces live in `chat`.** `terminal.*` and `devTrace.*` join the
   existing chat chrome (`sidePanel.*`, `composer.*`, `contextBar.*`, …); a
   new namespace would split one column's chrome across tables.
2. **`OPTION_LABELS` stores `ChatKey`s.** `{ key: keyof TraceRecordOptions;
   label: ChatKey }`; the menu renders `t(label)` and the validation predicate
   still reads the record-option keys.
3. **Terminal status stays data; only the banner labels are keys.** The
   `state.shell` / `status` words remain server values. The exited banner
   splits into `terminal.exited` and `terminal.exitedCode` so the parenthetical
   code stays in the translator's control.
4. **Shared verbs stay in `common`.** The overlay title is `terminal.aria`;
   the panel close and FullDiff-style actions reuse `action.close` where the
   same key already exists.

## Alternatives considered

- **A `diagnostics` namespace for the dev button.** Rejected: the button sits
  in the chat header next to the other chat chrome; its copy is header chrome,
  not a diagnostics domain.
- **A `terminal` namespace.** Rejected: only one component and its side-panel
  pane consume it, and `chat` already owns the dock/session chrome vocabulary.
- **One exited-banner key with a placeholder that can be empty.** Rejected:
  a placeholder that disappears mid-sentence is harder to translate than two
  explicit states.

## Consequences

- Baseline tightens **168 → 137 strings / 55 → 53 files**; both files are at 0.
- Tests pin `Kill terminal`, `Close terminal`, `New terminal`, `Restart`,
  `/unavailable/i`, `Trace recording options` and the four option labels;
  English values are unchanged.
- The terminal's restored-history tooltip and the dev trace menu note are
  now keyed; the trace option table no longer carries English literals.
- The dev-only nature of DevTraceButton is unchanged: production still never
  imports the module.