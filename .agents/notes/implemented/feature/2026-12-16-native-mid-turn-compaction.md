# Agent Note: Native in-turn pressure compaction and context-overflow recovery

Status: implemented

## Problem

Native auto-compact ran only at two idle points: the manager's post-settle
`setImmediate` trigger and `autoCompactBeforeSend` before an idle dispatch.
`maybeAutoCompact` additionally requires `phaseOf(s) === 'idle'`, so a session
that never goes idle — a long single turn with many tool rounds, or queued
input flowing continuously from turn to turn — skipped the pressure check
entirely. A single turn could also grow past the real model window between
rounds, where the API answers 400 and `ApiRequestError` is terminal
(non-retryable): the turn ended with an error and nothing compacted or retried.

DSH closes both gaps (`compaction-basic`): pressure is checked before every
model request (`agent/pre-step`), a provider-confirmed
`CONTEXT_WINDOW_EXCEEDED` triggers a forced compaction and a retry
(`agent/request-error`, `maxOverflowRetries` default 1), and the default
threshold keeps extra headroom: `floor(min(W × 0.8, W − O − 65536))`.

## Decision

**Per-request pressure check at the turn-loop round boundary.** `runTurn`
(`server/providers/native/loop.ts`) has two optional neutral `LoopDeps`
callbacks: `beforeRound` (after context drains, before the request) and
`recoverRound(error, info)` (called when a round's stream throws before
yielding any event; `true` makes the loop retry the same round without
counting the failed attempt). Only the main-thread turn wires them; subagent
and structured-run turns are unchanged. A successful overflow recovery skips
`beforeRound` on the immediate retry so recovery cannot double-compact before
retrying. When `beforeRound` returns true (a pressure compaction landed), the
loop re-enters the round top once — re-running all drains so the compact-reload
workspace-instruction and skill-catalog baselines the splice removed are
re-emitted — and skips `beforeRound` on that re-entry. The core still does not summarize: the host (`SessionManager`) owns
the PreCompact hook, summarizer, `compactInPlace`, and client-facing frames.

**Mid-turn estimate without re-pricing fixed sections.** The core keeps
`lastPromptSample = { tokens, historyLength }` from each main-thread assistant
frame's API usage (`input + cacheRead + cacheWrite`, captured in `persistFrame`
before the assistant message joins `history`). Before a round,
`totalTokens = sample.tokens + Σ estimateMessage(history.slice(sample.historyLength))`
(CJK-aware estimator shared with DSH). Without a sample it falls back to the
priced fixed+history total only when `fixedTokens < threshold`. The sample is
cleared on in-place compact; resumed/forked sessions start without one.

**Threshold and config.** One helper in `NativeSession`
(`autoCompactThresholdFor`) backs `getContextUsage` and the in-turn check:
`threshold = effectiveWindow − outputReserve − headroom > 0 ? min(floor(effectiveWindow × nativeAutoCompactRatio), effectiveWindow − outputReserve − headroom) : 0`,
with `effectiveWindow = min(model window, autoCompactWindow pin)` (shared
`effectiveAutoCompactWindow` helper) and `outputReserve = min(output cap, 20000)`.
`nativeAutoCompactRatio` default is `0.8`; `nativeAutoCompactHeadroomTokens`
defaults to `65536`; `nativeAutoCompactOverflowRetries` defaults to `1`
(0 disables recovery only). `nativeAutoCompact` remains the master switch for
idle pressure, in-turn pressure, and overflow recovery. All are live getters on
`NativeConfigPort`; the overflow retry cap is snapshotted per turn into
`LoopDeps.maxOverflowRetries`. A non-positive reserved window disables
proactive compaction; small windows or pins need a smaller headroom or `0`.

**Overflow classification and recovery.** `shared/context-overflow.ts` owns
`CONTEXT_WINDOW_EXCEEDED_CODE`, a conservative body classifier
(`isContextWindowExceededResponse`: non-retryable 400/413 + known Anthropic /
OpenAI-compatible overflow signatures), and `isContextWindowExceededError`.
`ApiRequestError` carries an optional structured `code`; `apiHttpError` and the
Anthropic/OpenAI stream-error classifiers set it while keeping
`retryable = false`. The loop calls `recoverRound` only when the abort signal
is clear and the failed attempt yielded no events; the session calls the host
compactor with `trigger: 'context-overflow'`, which bypasses the pressure
threshold and summarizes the live model history. Retries are capped by
`nativeAutoCompactOverflowRetries` and reset after any completed round; failed
or declined recovery preserves the original request error.

**Armed mid-turn guard and stability.** `NativeSession.compactInPlace` keeps
refusing a turn in flight or queued input for external callers. The host
`compactDuringTurn` callback runs inside a module-level
`AsyncLocalStorage<true>` (`midTurnCompactionContext`); only a `compactInPlace`
call made inside that async context bypasses the guards, so the session can
splice the shared `history` array while the loop is paused while concurrent
external callers stay refused. The core exposes `getLiveCompactionHistory()`
(live in-memory history, including live-only context the log replay omits) and
`getHistoryRevision()` (bumped on every history mutation via the loop's
`onHistoryMutation` callback plus session pushes/splices), projected by the
host adapter to `getLiveCompactionInput()` / `getCompactionInputRevision()`.
The manager's mid-turn path reads the live input and requires both it and the
revision getter (providers without them fail closed), checks the revision before and after
summarization, passes the turn AbortSignal to the summarizer, and clears the
prompt sample while bumping the revision on splice.

**Manager orchestration.** `runInPlaceCompact` takes an optional
`{ mode: 'idle' | 'turn', signal }` and returns whether compaction landed; idle
callers keep the identity + idle-phase recheck and the mid-turn path rechecks
session identity, abort, and revision instead. `SessionManager.compactDuringTurn`
is bound to the native provider's `compactDuringTurn` callback on both the
spawn and in-place-respawn funnels; it serializes through
`autoCompacting`/`autoCompactOperations` (joining any in-flight tracked
operation, trusting its recorded landed outcome, otherwise starting its own
compaction), sets `s.compacting` and broadcasts an update
while host work runs so the WorkingBubble shows the existing "Recap…" state
(cleared/broadcast again in finally). Guard declines return false silently;
failures once an attempt starts are logged and return false so the loop keeps
its original flow/error. Idle post-settle and
pre-send triggers remain; manual `/compact` keeps its queued-to-idle contract.

## Alternatives considered

**Move compaction into the native core (DSH plugin style).** Rejected: the
summarizer, hook dispatch, client frames, and live usage bookkeeping are
host-owned, and the neutral core must stay free of host service imports. A
neutral round-boundary seam plus a host callback keeps the trigger timing
without breaking the neutrality pins.

**Just drop the idle gate and run compaction from outside the turn.** Rejected:
a turn in flight is streaming and mutating history; compaction from outside is
racy. The loop round boundary is the only point where history is quiescent,
and the AsyncLocalStorage armed context scopes the bypass to the host call.

**DSH-style durable tool-result pruning and retained tail.** Rejected for this
change: our compaction replaces the whole model history with one checkpoint, so
a durable pruned copy has no post-compact effect; tail retention needs a
`session/compact` schema addition and balanced selection, which is its own
project. The retained-tail part later shipped in [compact alignment](2026-12-21-compact-alignment-tail-template-precompute.md); durable tool-result pruning remains deferred.

**Keep ratio 0.9 and no headroom.** Rejected: with per-request checks a single
tool result can cross the real window between the threshold and the next
request. DSH's `0.8` + `65536` defaults leave a margin for one-round growth;
both are configurable.

**Require a busy error for manual `/compact` as DSH does.** Rejected: the
existing queue-until-idle contract is pinned by tests and predictable for this
UI; manual compaction is not part of the starvation fix.

## Consequences

- Sessions that never go idle — continuous queued turns and long single turns
  with many tool rounds — compact between rounds once pressure crosses the
  threshold; the request after compaction is built from the compacted history.
  A compaction triggered at a queued turn's first round includes the new prompt
  in the summary (the whole live model history is the checkpoint input).
- A provider-confirmed context overflow triggers one compaction-and-retry by
  default; other 400s remain terminal, and recovery failures preserve the
  original error.
- Default thresholds move earlier: 1M windows trigger at 800K; 200K windows at
  114464. Small windows or pins where `W − O − 65536 <= 0` disable proactive
  compaction (threshold 0) until `nativeAutoCompactHeadroomTokens` is lowered;
  overflow recovery still applies. ContextBar threshold markers follow the new
  formula.
- PreCompact/PostCompact/SessionStart hooks run inside mid-turn compaction and
  can pause the round up to hook timeout; the summarizer receives the turn
  AbortSignal so Stop cancels it during summarization.
- Subagent/structured-run turns are not wired and still surface overflow
  errors. Crash recovery reuses the append-only `session/compact` + flush order
  and `summaryUuid` dedupe.

## Deferred

- Durable tool-result pruning (only meaningful with a retained tail, which now
  exists — see [compact alignment](2026-12-21-compact-alignment-tail-template-precompute.md)).
  The old rationale below is historical: the summarizer transcript now keeps
  tool calls/results/errors under a 24k-token budget, so oversized tool-result
  text does reach the summary request again and pruning is a live question.
- Image offload on request errors (`IMAGE_OFFLOAD_REQUIRED`).

## Related

- [Compact alignment](2026-12-21-compact-alignment-tail-template-precompute.md)
  — structured checkpoint template, tool-aware transcript, retained recent tail
  and background precompute layered onto this path.
- [Idle compaction WorkingBubble visibility](../bug-fix/2026-12-21-idle-compaction-working-bubble-visibility.md)
  — generalizes the `compacting` flag from this note's mid-turn path to idle
  manual and auto compaction.
- [Native pin-aware auto-compact window](2026-11-25-native-pin-aware-auto-compact.md)
  — pin plumbing and single-writer contract; the threshold formula is extended
  with headroom and its ratio default moved to 0.8.
- [Native output cap](../architecture/2026-12-08-native-output-cap.md) —
  `outputReserve = min(resolvedOutputCap, 20000)`.
- [Unified API retry](../architecture/2026-12-16-unified-api-retry.md) —
  `ApiRequestError` carries the structured `code` while retry classification
  stays status-based.
