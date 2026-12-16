# Agent Note: Native in-turn pressure compaction and context-overflow recovery

Status: proposed

## Problem

Native auto-compact runs only at two idle points: the manager's post-settle
`setImmediate` trigger and `autoCompactBeforeSend` before an idle dispatch.
`maybeAutoCompact` additionally requires `phaseOf(s) === 'idle'`, so a session
that never goes idle — a long single turn with many tool rounds, or queued
input flowing continuously from turn to turn — skips the pressure check
entirely. A single turn can also grow past the real model window between
rounds, where the API answers 400 and `ApiRequestError` is terminal
(non-retryable): the turn ends with an error and nothing compacted or retried.

DSH closes both gaps (`compaction-basic`): pressure is checked before every
model request (`agent/pre-step`), a provider-confirmed
`CONTEXT_WINDOW_EXCEEDED` triggers a forced compaction and a retry
(`agent/request-error`, `maxOverflowRetries` default 1), and the default
threshold keeps extra headroom: `floor(min(W × 0.8, W − O − 65536))`.

## Proposal

**Per-request pressure check at the turn-loop round boundary.** `runTurn`
(`server/providers/native/loop.ts`) gains two optional neutral `LoopDeps`
callbacks: `beforeRound` (after context drains, before the request) and
`recoverRound(error, info)` (called when a round's stream throws; `true` makes
the loop retry the same round without counting the failed attempt). Only the
main-thread turn wires them; subagent and structured-run turns stay unchanged.
The core still does not summarize: the host (`SessionManager`) owns the
PreCompact hook, summarizer, `compactInPlace`, and client-facing frames.

**Mid-turn estimate without re-pricing fixed sections.** The core keeps
`lastPromptSample = { tokens, historyLength }` from each main-thread assistant
frame's API usage, captured before the assistant message joins `history`.
Before a round, `totalTokens = sample.tokens + Σ estimateMessage(history.slice(sample.historyLength))`
(CJK-aware estimator shared with DSH). Without a sample it falls back to the
priced fixed+history total only when `fixedTokens < threshold`. The sample is
cleared on compact/clear/resume.

**Threshold and config.** One helper in `NativeSession`
(`autoCompactThresholdFor`) backs `getContextUsage` and the in-turn check:
`threshold = effectiveWindow − outputReserve − headroom > 0 ? min(floor(effectiveWindow × nativeAutoCompactRatio), effectiveWindow − outputReserve − headroom) : 0`,
with `effectiveWindow = min(model window, autoCompactWindow pin)` and
`outputReserve = min(output cap, 20000)`. `nativeAutoCompactRatio` default
moves `0.9 → 0.8`; new `nativeAutoCompactHeadroomTokens` defaults to `65536`
(Step 1 already ships these two). A later step adds
`nativeAutoCompactOverflowRetries` (default 1, 0 disables recovery) and exposes
`nativeAutoCompact` plus the retry cap on `NativeConfigPort`. All are live
getters. A non-positive reserved window disables proactive compaction
(threshold `0`); small windows/pins need a smaller headroom or `0`.

**Overflow classification and recovery.** `shared/context-overflow.ts` owns
`CONTEXT_WINDOW_EXCEEDED_CODE`, a conservative body classifier
(`isContextWindowExceededResponse`: non-retryable 400/413 + known Anthropic /
OpenAI-compatible overflow signatures), and an error-code guard. `ApiRequestError`
gains an optional structured `code`; `apiHttpError` and stream-error
classifiers set it while keeping `retryable = false`. The loop calls
`recoverRound` only when the abort signal is clear and the failed attempt
yielded no events; the session calls the host compactor with
`trigger: 'context-overflow'`, bypassing the pressure threshold. The loop
retries at most the configured consecutive count; a successful round resets it;
failure preserves the original error.

**Armed mid-turn guard and stability.** `NativeSession.compactInPlace` keeps
refusing a turn in flight or queued input for external callers. The host
`compactDuringTurn` callback runs inside a module-level
`AsyncLocalStorage<true>` (`midTurnCompactionContext`); only a
`compactInPlace` call made inside that async context bypasses the guards, so
the session can splice the shared `history` array while the loop is paused
while concurrent external callers stay refused. The immediate retry of a
recovered overflow round skips `beforeRound` so recovery cannot double-compact
before retrying. The host reads live model history
(`getLiveCompactionHistory` → `getLiveCompactionInput`, including live-only
hook context), checks `getHistoryRevision` before/after summarization (exposed
through optional handle methods), sets `s.compacting` while summarizing so the
WorkingBubble shows the existing "Recap…" state, and pushes the same
append-only `compact_boundary` + summary frames as the idle path. Manual
`/compact` keeps its queued-to-idle contract; idle post-settle and pre-send
triggers remain as a second line.

**Optional summarizer-input pruning.** A pure module trims oversized text tool
results (defaults 8192 chars → 4096 head + marker + 1024 tail, Unicode code
points) in an in-memory copy of the summarizer input only; logs, UI, and model
history stay untouched. A summary call that hits context overflow retries once
with a tighter budget.

## Alternatives considered

**Move compaction into the native core (DSH plugin style).** Rejected: the
summarizer, hook dispatch, client frames, and live usage bookkeeping are
host-owned, and the neutral core must stay free of host service imports. A
neutral round-boundary seam plus a host callback keeps the trigger timing
without breaking the neutrality pins.

**Just drop the idle gate and run compaction from outside the turn.** Rejected:
a turn in flight is streaming and mutating history; compaction from outside is
racy. The loop round boundary is the only point where history is quiescent.

**DSH-style durable tool-result pruning and retained tail.** Rejected for this
change: our compaction replaces the whole model history with one checkpoint, so
a durable pruned copy has no post-compact effect; tail retention needs a
`session/compact` schema addition and balanced selection, which is its own
project. A summarizer-input pruning pass is the useful adaptation.

**Keep ratio 0.9 and no headroom.** Rejected: with per-request checks a single
tool result can cross the real window between the threshold and the next
request. DSH's `0.8` + `65536` defaults leave a margin for one-round growth;
both are configurable.

**Require a busy error for manual `/compact` as DSH does.** Rejected: the
existing queue-until-idle contract is pinned by tests and predictable for this
UI; manual compaction is not part of the starvation fix.

## Acceptance criteria

- A long single turn with multiple tool rounds compacts between rounds once
  pressure crosses the threshold; the next request uses the compacted history.
- Queued input that never lets the session go idle compacts at a round
  boundary.
- A provider-confirmed context-overflow 4xx compacts once and retries the
  failed round; retry exhaustion or failed compaction preserves the original
  error.
- `nativeAutoCompact: false` disables all automatic paths;
  `nativeAutoCompactOverflowRetries: 0` disables recovery only; manual
  `/compact` behavior is unchanged.
- Compaction remains an append-only divider + summary; pre-compact history is
  retained; restart/resume shows one summary card; interrupts do not leave a
  half-compacted state.

## Risks

- Mid-turn compression runs PreCompact/PostCompact/SessionStart hooks inside a
  round and can pause it up to hook timeout; the summarizer receives the turn
  AbortSignal so Stop cancels it.
- Lower thresholds and the new headroom change when compaction fires; small
  windows or pins where `W − O − 65536 <= 0` disable proactive compaction until
  headroom is lowered. ContextBar markers and tests follow the new formula.
- Subagent/structured-run turns are not wired and still surface overflow errors.
- Crash recovery relies on the existing append-only `session/compact` + flush
  order and `summaryUuid` dedupe.

## Related

- [Native pin-aware auto-compact window](../../implemented/feature/2026-11-25-native-pin-aware-auto-compact.md)
  — pin plumbing and single-writer contract; its threshold formula is extended
  with headroom by this proposal; the ratio default/formula update ships in the
  first implementation step.
- [Native output cap](../../implemented/architecture/2026-12-08-native-output-cap.md)
  — `outputReserve = min(resolvedOutputCap, 20000)`.
- [Unified API retry](../../implemented/architecture/2026-12-16-unified-api-retry.md)
  — `ApiRequestError` carries the structured `code` while retry classification
  stays status-based.
