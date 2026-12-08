# Agent Note: i18n — resource pane chrome, snapshot diff and review cards

Status: implemented

## Problem

Four surfaces were next: `ResourceModal` 10, `ResourceSnapshotDiffBody` 8,
`FindingsCard` 9 and `TurnChangesCard` 7 — 34 strings.

1. **ResourceModal is the shared frame for every resource kind.** Its tab
   strip, download/open-in-browser actions and the invalid-address fallback
   are not file-specific, so `files` was not the right home.
2. **SnapshotDiff is a resource body with its own loading/empty/truncation
   copy.**
3. **FindingsCard builds verdict/outcome chips in a module-level resolver.**
   The chip text (`confirmed`, `plausible`, `fixed`, `no change needed`,
   `skipped`) and the `x-high` level label are test-pinned.
4. **TurnChangesCard assembles counts and toggles in template strings**
   (`Edited N files`, `Show all N`, `View changes to …`), all test-pinned.

## Decision

1. **A new `resources` namespace** for the modal frame and the snapshot body:
   `modal.*` and `snapshot.*`. Resource bodies that belong to a feature
   namespace (file preview, tasks, subagents) keep their own keys; this table
   owns only the shared frame.
2. **Findings and turn changes join `transcript`.** Both are transcript cards.
   New groups `findings.*` and `turnChanges.*`; `resolveFinding` takes a
   `TFunction<'transcript'>` so the verdict/outcome chips use the same binding
   as the card chrome.
3. **Chip words are keys, not lowercased data.** `CONFIRMED` / `PLAUSIBLE` map
   to `findings.verdict.{confirmed,plausible}`; the no-verdict fallback is
   `findings.verdict.finding`. Outcomes map to `fixed` / `noChange` /
   `skipped`. English values are unchanged.
4. **`xhigh` keeps its display-only transform.** The stored level stays
   `xhigh`; only the badge text uses `findings.level.xhigh` (`x-high` in en,
   `极高` in zh), while unknown levels still render raw.
5. **Shared verbs stay in `common`.** ResourceModal's Close reuses
   `action.close`; TurnChangesCard's own labels are local because they carry
   counts/paths.

## Alternatives considered

- **Put ResourceModal copy in `files`.** Rejected: the modal hosts task,
  subagent, diff, snapshot and upload tabs; only some of them are files.
- **Translate the findings chips by lowercasing the enum at render.** That is
  what the old code did; it cannot produce a translated word. Keys with an
  explicit mapping preserve the enum semantics and the test-pinned English.
- **Use `resources` for the transcript cards too.** Rejected: the finding and
  turn-change cards are transcript rows, not resource chrome.

## Consequences

- Baseline tightens **282 → 248 strings / 71 → 67 files**; all four files are
  at 0.
- Tests pin `Edited 6 files`, `Show all 6`, `View changes to …`,
  `confirmed`, `plausible`, `fixed`, `no change needed`, `skipped`,
  `Open in system browser` and `Close …`; English values reproduce them
  exactly.
- `ResourceModal`'s invalid-address fallback was the last stray literal and now
  uses `modal.invalidAddress` (the gate caught it after the first pass).
- `shared/turn-changes.ts#countsLabel` still returns English `binary` /
  `too large` for the card's inline counts; it is a shared helper outside the
  gate, left for a later `shared/` pass.