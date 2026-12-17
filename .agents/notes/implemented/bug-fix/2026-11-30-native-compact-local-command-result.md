# Agent Note: Native /compact ends with an empty local-command result

Status: implemented

## Problem

The native `/compact` control turn ended with a zero-turn result carrying the
text `'Compaction requested.'`. The non-empty text was a workaround to make the
pump classify a real turn settlement (an empty bookend skips queued-input
materialization), but it rendered client-side as an `ok · 0 turns` footer and
could re-show the previous turn's `TurnChangesCard` (empty patch). The
slash-surface note deferred this as needing a neutral `local_command`
equivalent. Investigation
(`docs/research/2026-11-30-native-compact-lifecycle-gaps.md`, item 3) found the
pump/client mechanism already exists for the claude provider: an empty result
WITH a `local_command` marker settles the turn
(`session-pump.ts` `settlesTurn = !(emptyResult && localCommandOf(msg) === null)`)
while `isEmptyResultFrame` suppresses its footer (`normalize.ts`). The CLI's
own compact result is exactly this shape (CLI 2.1.278: `num_turns: 0`, empty
text, all-zero usage, `local_command: 'compact'`).

## Decision

A neutral `localCommand?: string` field on the result frame
(`vocabulary/live-frame.ts`), projected to the SDK `local_command` by the host
adapter (`native-host-frame-adapter.ts`). The control branch emits `result: ''`
+ `localCommand: 'compact'` instead of the prose text. Two independent roles,
deliberately separated: the empty SHAPE (zero turns, empty text, `completed`)
is what `isEmptyResultFrame` reads to suppress the footer; `localCommandOf`
reading the marker is what keeps the pump settling the frame as a real turn end
(queued-input materialization runs) and firing the post-result reconcile. The
compact boundary + summary card remain the visible outcome. The interrupted
control path is unchanged — it throws before the result push and settles as a
real error outcome (footer kept).

### Pump re-anchor guard (required consequence)

Making the result empty exposed a guard that keyed re-anchoring on
`!emptyResult` alone: with input queued behind `/compact`, the next turn's
`workingSince` would inherit the stale control-send anchor (the multi-hour
stale-timer defect the re-anchor comment warns about). An empty local-command
result IS a real turn boundary, so the guard is now
`!emptyResult || localCommandOf(msg) !== null` (`session-pump.ts`). Background
bookends (empty, no marker) still do not re-anchor. This is the one pump
change — the settlement and footer machinery needed none.

## Alternatives considered

- **Keep the prose text and suppress the footer by a new client rule.**
  Rejected: it duplicates classification the shared `isEmptyResultFrame` /
  `localCommandOf` predicates already own, and diverges from the CLI shape.
- **A dedicated neutral "control result" frame type.** Rejected: the existing
  result frame + optional marker is the CLI-parity shape and reuses the whole
  empty-result pipeline (settlement, footer suppression, reconcile, sidecar
  skip) with no new frame kind.

## Consequences

- The control result is no longer recorded as a result-frame sidecar entry or
  a turn snapshot (empty results skip both) — correct: a zero-usage control
  turn has no per-turn summary or file mutations to record.
- **Pre-existing, not addressed here (item 1 territory):** interrupting the
  control turn does not clear the recorded `manualCompactRequest`, so a Stop
  landing after `requestCompact` still compacts at settle; and the one-shot
  request is consumed before the idle guard, so a skip silently drops it.
- **Context-usage nuance:** native compaction is deferred to the
  post-settle `setImmediate`, so the empty-result reconcile probe reads
  PRE-compact usage (the CLI compacts before emitting its result). The
  post-compact refresh is handled separately: `runInPlaceCompact` fires a
  reconcile probe right after the compact lands
  ([post-compact context usage refresh](2026-12-17-post-compact-context-usage-refresh.md)).
  The research note's "post-compact reconcile bonus" holds for the CLI
  ordering, not native's.

## Testing

`native-host-frame-adapter.test.ts` pins the projection (`localCommand` →
`local_command`; omitted when absent). `e2e-slash.test.ts` pins the control
result frame: `local_command: 'compact'`, empty text, `isEmptyResultFrame`
true, still settling. `session-pump.test.ts` pins the re-anchor: an empty
local-command result re-anchors `workingSince` when input is queued behind; an
empty background bookend does not. The settlement-dependent e2e (input queued
behind `/compact` compacts at idle) stays green.

## Related

- [Native slash surface](../feature/2026-11-26-native-slash-surface.md) — its
  Deferred footer item is resolved here.
- [Native compact focus instructions](../feature/2026-11-30-native-compact-focus-instructions.md)
  — the control action whose result this reshapes.
- `docs/research/2026-11-30-native-compact-lifecycle-gaps.md` — item 3
  investigation; items 1 and 2 remain open.