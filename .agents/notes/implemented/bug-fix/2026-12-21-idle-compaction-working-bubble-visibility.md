# Agent Note: Idle compaction keeps the WorkingBubble visible

Status: implemented

## Problem

Manual `/compact` flashed a WorkingBubble that vanished almost immediately, and
idle auto-compact ran with no visible indicator at all.

The native provider's `/compact` is a control turn: it records
`manualCompactRequest` through `requestCompact`, emits an empty
`localCommand: 'compact'` result, and settles
(`server/providers/native/native-session.ts`). The client's optimistic
`pendingTurnSince` bridge mounts the bubble at send time, but the result clears
`session.working` and `activePhase`, `turnActive` goes false, and
`shouldMountWorkingBubble` has no reason left to keep the bubble mounted. The
actual summary runs after the turn settles, in `runManualCompact`'s
`setImmediate` trigger (`SessionManager`), when the session is idle.

Only the mid-turn path (`compactDuringTurn`) set and broadcast
`runtime.compaction.compacting`. The idle paths — manual `/compact`, post-settle
auto-compact, and pre-send auto-compact — never set it, and the native provider
emits no `system/status` `status: 'compacting'` frame. Even if the flag were
set, the client still dropped the bubble: `shouldMountWorkingBubble` ignored
`compacting`, and `WorkingBubble`'s `idle = !active && !waiting` returned null
with no subagents.

## Decision

**Server — one owner for the flag.** `SessionManager.runInPlaceCompact`, the
shared tail for idle auto, idle manual, and mid-turn compaction, sets
`runtime.compaction.compacting` on entry and clears it in `finally`, through a
`setCompacting` helper that broadcasts a `session-update` on every real change.
`compactDuringTurn` still sets the flag before its join wait and clears it after
its own `finally`; when it later enters `runInPlaceCompact`, the tail sees the
flag is already true and does not own it, so there is no false→true flicker
between joining an in-flight idle compaction and starting its own. Early
returns (PreCompact block, empty summary, failed idle recheck, errors) all pass
through `finally`. Background precompute (`maybePrecomputeCompact`) never sets
the flag: it holds a summary without applying it, so nothing visible is
happening. `session-types.ts` documents the broader meaning; `SessionInfo`
already projects `compacting` as a live field.

**Client — mount and stay non-idle while recapping.** `shouldMountWorkingBubble`
takes `compacting` and mounts on it outside a turn, still gated on
`!terminated`; both `Chat` and `SideChatDrawer` pass
`session.compacting === true`. `WorkingBubble`'s `idle` becomes
`!active && !waiting && !recapping`, so the recap label and timer render instead
of collapsing to null, and the aria label gains a `working.aria.recapping`
branch (en/zh). The existing label priority (`waiting > recapping > phase`)
already gives "Recap..." / "摘要中..." precedence.

## Alternatives considered

**Transcript compaction progress row (DSH / OpenCode style).** Both reference
implementations render compaction as a first-class transcript item: DSH folds
`compaction/start` / `summary` / `end` events into a `compaction` node with a
running `CommandStatusRow` ("Compacting context…"), and OpenCode writes a
`compaction` message with `status: running | completed | failed` plus
`session.compaction.started/delta/ended/failed` events. That gives a durable
record and streaming progress, but it is a new transcript surface and a new
frame lifecycle for a state the existing WorkingBubble already names. Rejected
for now: keep the existing bubble and `SessionInfo.compacting` channel. Both
references also keep background precompute silent, which matches this decision.

**Show the bubble for the `/compact` control turn instead.** Keeping the
control turn's result pending until compaction finishes would hold the bubble
mounted without a new flag, but it changes the control turn's lifecycle (its
result is a real turn boundary for queued-input materialization and re-anchors
`workingSince`) and leaves idle auto-compact invisible. Rejected.

**A separate `autoCompacting` projection.** The manager already tracks
`autoCompacting` for serialization, but it also covers background precompute
adjacent operations and is not a UI state. Reusing the single `compacting` field
that the CLI path and mid-turn path already feed keeps one wire field and one
client branch.

## Consequences

- `/compact` keeps the WorkingBubble mounted after the control turn settles,
  through PreCompact, summarization, `compactInPlace`, frame append, and the
  reconcile probe, then clears it in `finally`. Auto-compact (post-settle and
  pre-send) shows the same "Recap…" state; pre-send compaction happens while
  the send request waits, so the optimistic bubble switches label in place.
- Background precompute stays silent, matching OpenCode.
- Idle compaction now broadcasts two extra `session-update` frames per compact
  (start and end). The sidebar's equality guard absorbs them.
- No change to `phaseOf` or send gating: sends during idle compaction still
  join through `autoCompactBeforeSend`.
- The `/compact` control-turn result to the `setImmediate` start of
  `runManualCompact` is one frame; the AnimatePresence exit animation covers
  it.

## Testing

`src/utils/task-actions.test.ts` pins the `compacting` mount branch and the
terminated gate. `src/components/message-list/WorkingBubble.test.tsx` pins the
non-idle `recapping` render and aria label. `src/components/SideChatDrawer.test.tsx`
pins the drawer mount during an idle compaction.
`server/providers/native/hooks/compact-hooks.test.ts` pins the flag and
broadcast during manual and auto summaries and its clearing afterwards;
`server/session-manager.test.ts` keeps the mid-turn coverage.

## Related

- [Native in-turn pressure compaction](../feature/2026-12-16-native-mid-turn-compaction.md)
  — introduced the mid-turn `compacting` flag this generalizes.
- [Native `/compact` ends with an empty local-command result](2026-11-30-native-compact-local-command-result.md)
  — the control-turn result shape that lets the turn settle before compaction
  starts.
- [Compact alignment](../feature/2026-12-21-compact-alignment-tail-template-precompute.md)
  — the background precompute path that deliberately stays silent.
