# Agent Note: Session switches always start at the live bottom

Status: implemented

## Problem

Switching away and back restored the reader's previous transcript offset:
App kept a persistent, per-session scroll memory (`panelScrollMemoryRef`),
snapshotted every visible panel's `scrollTop` plus a stable row anchor in the
render phase before the commit could move the keyed `PanelSlot`s, then
re-asserted that target in a layout effect through two transcript events
(`TRANSCRIPT_RESTORE_EVENT`, `TRANSCRIPT_ANCHOR_REVEAL_EVENT`). The machinery
existed only for this restore: pixel snapshots, row-anchor resolution for
virtualized rows, a re-assert loop that held the offset against Virtuoso's
own corrections, and a 750 ms re-show suppression so the restore would not be
read as a user leave. The product decision changed: a session switch should
show the latest message, not an old reading position.

## Decision

A session entering the open view always lands at the live bottom, before the
first painted frame.

- The keep-alive cache is retained. A panel leaving the view still stays
  mounted (`display:none`), so the Virtuoso window, follow gate, side-panel
  tabs, open subagent/task views and the WS subscription survive the switch.
  Scroll position is deliberately not part of that retained state.
- App's show effect (`src/app/useAppShowToBottom.ts`) diffs `openIds` and, for
  each id entering the view, dispatches `TRANSCRIPT_SNAP_BOTTOM_EVENT` on the
  panel's live scroller (`.chat-messages-wrap:not([data-static-transcript])
  .chat-virtuoso-scroller`). It skips collapsed scrollers and an active seek,
  and never writes geometry itself — the transcript owns every scroll write.
- The transcript's `snapToBottom` (`useTranscriptScroll`) re-arms follow and
  fires the absolute-bottom work synchronously through the same reducer/writer
  gateway the append pin uses. It is a correction, not a jump: no animation.
- A session that was not in the cache mounts fresh and already starts at the
  bottom through its initial follow; it needs no event.
- The absolute-restore primitive (`restoreScroll`) and the scroll machine's
  restore owner stay: the work-run viewport anchor still uses
  `restoreScrollToIndex` when the row model changes.

## Alternatives considered

**Keep pixel/anchor scroll memory behind a preference.** Rejected: the user
asked for the behavior removed, and the snapshot/anchor/re-assert machinery
has no other consumer — keeping it as a setting preserves the complexity the
change is meant to delete.

**Unmount panels outside the view instead of keeping them alive.** Rejected:
keep-alive also preserves side-panel tabs, fold state, task views and the WS
subscription; dropping it would make every switch re-fetch and re-sync, a
cost with no connection to the scroll decision.

**Animate to the bottom on show.** Rejected: the re-show paints a transparent
hold while Virtuoso rebuilds, so a synchronous pin is invisible; an animation
would show the viewport travelling from the top and delay the first useful
frame.

**Restore only when the previous view was "away" (following panels keep the
bottom).** Rejected: that is the same memory with a narrower trigger — the
landing position would still depend on history instead of the requested rule.

## Consequences

- The switch is one-way by design: a reader who deliberately left a session
  mid-history must scroll back after returning. This is the accepted cost.
- Deleted: `PanelScrollSnapshot`, `scrollerSnapshot`, `scrollSnapshotTop`, the
  render-phase snapshot/prune block, `panelReassertEpochsRef`,
  `useAppScrollRestoration`, and the two restore/reveal events. The 750 ms
  re-show suppression stays, now guarding the deliberate bottom pin from
  transient remount clamps being read as a user leave.
- Pinned by `src/app/show-to-bottom.test.tsx` (entering-panel-only dispatch,
  collapsed/static/seek skips, no App-level writes) and
  `useTranscriptScroll.lifecycle.test.tsx` (`snapToBottom` re-arms follow and
  lands synchronously).
- Related: [single-session group with side panel](../architecture/2026-12-07-single-session-group-with-side-panel.md)
  introduced the single visible panel and the keep-alive rationale this note
  narrows.