# Agent Note: Resume closes an interrupted turn as a marked turn/end

Status: implemented

## Problem

A session whose owning process exited mid-turn left no durable turn boundary
in the native log's client-visible history: the live `result` frame was never
emitted and the file-based repair only appended synthetic `tool/result`s plus
an unmarked `turn/end { interrupted }`. Work Run folding
([work-run density](../feature/2026-12-09-work-run-transcript-density.md))
splits turns on `result` frames and only folds the trailing open turn while
the session is `working`, so an idle resumed session rendered the whole
interrupted tail (hundreds of thinking/tool rows) unfolded.

## Decision

`turn/end` carries two optional neutral fields set only by resume repair:
`repaired: true` and a stable `resultUuid` (minted once when the repair is
persisted). Repair now detects an open main-thread turn — any non-compact-summary
user message, assistant message, tool result, or supplement after the last
`turn/end`, excluding sidechain events — independently of unanswered tool
calls, and always persists the marked close. The host history-read seam
(`projectNativeEventToSdkLine`) projects that marked close as a `result`
RawLine (`subtype: error_during_execution`, `is_error: true`,
`terminal_reason: 'session_ended'`); ordinary `turn/end` stays non-renderable.
`history-reader.normalize` carries the result frame's top-level outcome
fields, so the resume seed, seq reconcile, search and disk previews inherit
the boundary from one projection.

`AgentProvider.prepareResume` is called by `SessionManager.doResume` **before**
the resume history seed read and transcript reconcile; otherwise the first
resume after a crash would read the still-unrepaired log (the repair inside
`NativeSession.openResumeLog` runs at spawn, after those reads). Clients map
`session_ended` to the existing interrupted/stopped presentation.

## Alternatives considered

**Write a durable SDK `result` event into the native log.** Rejected: the
neutral live-operational vocabulary defines `result` as live-only, and a
durable result would create a third result owner beside the result-frames
sidecar and the seq store.

**Synthesize a result at read time for any open log tail.** Rejected: a live
session's log legitimately ends mid-turn (appended after every assistant/tool
result), so a reader cannot distinguish a running turn from a dead one without
a durable close marker.

**Fold idle trailing turns on the client instead.** Rejected as the primary
fix: it leaves the interrupted turn semantically unclosed in data and cannot
reliably separate partial-history pagination from a settled interrupted turn.

## Consequences

- Old logs already repaired with an unmarked `turn/end { interrupted }` are
  not retroactively projected; they fold once a later turn settles with a real
  result.
- A user-interrupted live turn keeps its real result frame (no duplicate
  synthetic result) because the projection requires the `repaired` marker.
- The synthetic result never passes through the pump, so turn anchors,
  `lastTurnAt`, result-frame sidecar entries, and snapshots are untouched;
  its non-success subtype keeps fork anchors degrading to the previous safe
  turn.
- Fork seeds cut mid-turn (`turn/end { forked }`) are out of scope; the fork
  UI only cuts at success anchors or turn-tail results.
- Result-frame normalize/read tests and native repair tests pin the marker,
  validation, projection and idempotency.