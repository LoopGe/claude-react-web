# Agent Note: Native /compact request lifecycle + replay exclusion

Status: implemented

## Problem

Resolves items 1 and 2 of
`docs/research/2026-11-30-native-compact-lifecycle-gaps.md` (item 3 landed
separately in [native compact local-command result](2026-11-30-native-compact-local-command-result.md)).
User rulings: item 1 = defer-consume + retry; item 2 = replay-exclusion.

- **Item 1 — one-shot request silently dropped.** The post-settle trigger
  consumed + cleared `s.manualCompactRequest` BEFORE `runManualCompact`'s idle
  guard. With input queued behind the control turn, the pump's `moreQueued`
  bridge holds `pendingTurns=1` → `phaseOf` reads `working` → the guard skips →
  the request is already gone, never retried, no user signal. Since focus
  instructions landed, the dropped payload is the user's typed text.
- **Item 2 — live≠replay model history.** The control success path never pushes
  `/compact` to live model history, but the durable `user/message` event replays
  unconditionally as a model prompt (`historyFromEvents`). After a skip/fail, a
  resume re-introduces a dangling `/compact` turn the live model never saw;
  `getCompactionHistory` (same function) also feeds it to the summarizer.

## Decision

### Item 1 — defer-consume + retry, interrupt cancels

`runManualCompact(s)` reads `s.manualCompactRequest` and clears it only when
compaction actually starts (after the guards, at `autoCompacting = true`). A
busy-guard skip leaves it pending; the next idle settle retries. The trigger no
longer pre-clears. `interrupt()` clears the request (user cancel), and the
control branch checks `turnAbort` BEFORE recording too — closing the
clear-then-record race where a Stop lands while the turn is parked at
flush/discovery and the request would otherwise be recorded after the clear.

Residuals (documented, not fixed here): a post-start abort (post-summarize phase
recheck / summarize failure / PreCompact block) consumes the request without
retry; the retry fires only at a turn settle, so a non-turn idle transition
(terminal exit, background completion without a continuation) does not retry —
the request waits for the next turn settle. A shared idle-compact gate helper
(auto + manual carry near-identical guard stacks) is a deferred cleanup.

### Item 2 — neutral replay-exclusion marker (deliberate CLI divergence)

`isLocalCommand?: true` on the `user/message` event (`vocabulary/session-event.ts`),
stamped by the writer for the compact control turn. `historyFromEvents` skips
marked events, so model history AND `getCompactionHistory` exclude the control
invocation; the render face (`projectNativeEventToSdkLine`) still shows the turn.
The live side matches: the control branch pushes the hook-supplied seed/context
to history but NOT the control prompt, and the catch restore filters out only
the control prompt (reference identity) — preserving the SessionStart seed a
first-turn `/compact` would otherwise discard.

This DIVERGES from the CLI on purpose: the CLI writes model-visible
`<command-name>/compact</command-name>` markup (marks, not excludes). A control
invocation is not a model-actionable prompt, so native excludes it from model
history rather than mirroring the markup; the compact boundary + summary already
tell the model compaction happened.

## Alternatives considered

- **Item 1: honest skip signal, no retry.** Rejected (user ruling): it loses the
  user's typed focus instructions and forces a re-send.
- **Item 2: CLI markup parity (b).** Rejected (user ruling): heavier (live push +
  markup + render/model face split) for a log entry the model cannot act on.
- **Item 2: live also pushes literal text (c).** Rejected: the model would see a
  dangling `/compact` prompt — the defect itself.

## Consequences

- The busy-skip silent drop is gone: a `/compact` with input queued behind it
  compacts at the next idle settle, focus instructions intact. interrupt is a
  reliable cancel (both record-then-interrupt and clear-then-record orderings).
- A skipped/failed `/compact` no longer replays as a dangling model prompt on
  resume, and the summarizer's compaction input no longer sees it. The transcript
  UI still shows the control turn.
- A first-turn `/compact` preserves the SessionStart seed/context in model
  history (previously discarded on the control path).
- The exclusion is a deliberate, documented CLI divergence (CLI marks
  model-visible; native excludes a non-actionable control invocation).
- Residuals stand (see Decision): post-start abort consumes without retry; retry
  is settle-triggered only; the auto/manual guard stacks are not yet shared.

## Testing

`session-manager-steering`/`compact-hooks`: interrupt clears a pending request;
a busy skip preserves it and the next idle settle consumes it (focus instructions
reach the summarizer). `e2e-slash`: input queued behind `/compact` defers
compaction to the next idle settle (request survives); the durable control event
carries `isLocalCommand`; an interrupted control turn's replay excludes
`/compact`. `replay.test`: `historyFromEvents` excludes a marked user event.
`native-host-frame-adapter.test`: a marked event still renders for the UI.
`native-session.test`: a first-turn `/compact` keeps the SessionStart seed in
model history but excludes the control prompt.

## Related

- [Native slash surface](../feature/2026-11-26-native-slash-surface.md) — its
  Deferred one-shot-drop and live≠replay items are resolved here.
- [Native compact focus instructions](../feature/2026-11-30-native-compact-focus-instructions.md)
  — its Deferred one-shot-drop item is resolved here.
- [Native compact local-command result](2026-11-30-native-compact-local-command-result.md)
  — item 3, the result-frame infrastructure.
- `docs/research/2026-11-30-native-compact-lifecycle-gaps.md` — the investigation.