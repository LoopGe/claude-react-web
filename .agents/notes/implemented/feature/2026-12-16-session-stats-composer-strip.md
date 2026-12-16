# Agent Note: Session statistics strip in the composer (DSH-style)

Status: implemented

## Problem

The working bubble carried a live sliding-window token rate (`liveTurn.tokenRate`), while users wanted that readout removed and replaced with the DSH-style whole-session statistics below the input box: an activity pill (turns/steps + decode TPS, click opens model time / tool time / average TTFT / TPS) and a usage pill (billed tokens + cache hit, click opens cache-hit and the four token buckets).

Two gaps blocked a direct port. The client transcript is paged (200-message tail, older pages loaded on demand), so folding the loaded window cannot produce whole-session numbers. And the durable native v3 log recorded no request-start time, no first-content-token time, and no tool dispatch/completion split — only settlement times and packed stream records whose `time0` is the first raw stream event, not the first content token.

## Decision

### Durable timing fields (optional, backward compatible)

- `assistant/message.data.timing?: { requestStartedAt, firstTokenAt }` (`AssistantTiming`). `runTurn` stamps `requestStartedAt` right before the round's request; `firstTokenAt` on the first non-empty `block_delta` (text / thinking / tool_input); a `restart` replay resets both with the other round accumulators. Absent `firstTokenAt` (null) means the round settled without a content token.
- `tool/result.data.timing?: { startedAt, completedAt }` (`ToolResultTiming`). Stamped around the tool execution block, after hook and permission resolution — approval wait and post-tool hooks are not tool time. Results that never executed (denials, aborts, capped calls) carry no timing.
- `session-log/format.ts` validates the optional blocks in `parseV3AssistantMessage` / `parseV3ToolResult`; `session-event.ts` owns the types; `NativeSession.persistFrame` / `persistToolResult` write them. Older logs carry none and fold timing at 0 (timing rows hidden, never guessed).

### Whole-log fold

`server/providers/native/session-stats.ts` (`foldSessionStats`) folds `neutralEventsOf(log)` into the `SessionStats` contract in `shared/session-stats.ts`:

- Tokens: four disjoint buckets summed over every settled `assistant/message` (sidechain included — the same billing lens as `usageByModel` / UsagePanel). Auxiliary callers stay in their own tracker; no pricing.
- Counts and wall times are MAIN-thread only: `steps` = settled `assistant/message`; `turns` = turns carrying at least one step (a live in-flight turn with a settled step counts, so the pill reads "1 轮 1 步" before `turn/end` lands); `llmMs = Σ(event.time − requestStartedAt)`; `ttftMs/ttftSteps` over steps with `firstTokenAt`; `decodeMs/decodeTokens` over steps with a first token and valid output tokens; `toolMs = Σ(completedAt − startedAt)`. All spans clamp at 0.

### Exposure

- `NativeSession.getSessionStats()` returns the fold; `NativeSessionCore` / `ProviderSessionHandle` declare the optional method and `ProviderCapabilities.supportsSessionStats` gates it (the host adapter binds it like `getUsage`).
- `SessionManager.sessionStats(id)` reads the live provider when the session is live and folds the on-disk native log (`loadNativeSessionLog`) for dormant/terminated sessions; `GET /sessions/:id/stats` returns `{ stats: SessionStats | null }`.
- Live push mirrors context-usage: `Session.sessionStatsSubscribers` + `lastSessionStats`; `SessionEventBroadcaster.subscribeSessionStats` seeds the cached snapshot; the pump calls `SessionManager.refreshSessionStats` after assistant frames, tool-result user frames and result frames (durable events land before their live frames, so the fold sees them; equality-guarded, sequence-guarded). Frame-bridge forwards live values as `session-stats` WS frames.
- Client: `ServerMirror.sessionStats` + `SESSION_STATS` reducer action + `session-stats` frame handling; `SessionStatsPills` subscribes via `useSessionField` and hydrates once from REST when the field is null (no push yet, terminated sessions).

### UI

`src/components/SessionStatsPills.tsx`, rendered by `ChatPanel` inline inside `.composer-shelf` immediately left of the model chip (the same single row as persona / project / branch), not as a separate strip under the card. On the shelf it shares the chips' 28px height, `--fs-xs` metadata voice, hover plate and, in the V2 skin, glass pill surface:

- ActivityPill: gauge icon + `{turns} 轮 {steps} 步 · {tps} tok/s`; always a button that opens a `Session statistics` dialog through the existing `AnchoredPopover` (`.stats-pop`, registered in the design-language glass roster) with rows LLM time, tool time, avg TTFT, TPS — zero rows omitted. A legacy log without timing fields still opens the dialog and shows the `stats.dialog.noTiming` note instead of an empty table.
- UsagePill: database icon + `{total} tok · Cache hit {pct}%`; dialog shows the exact total, cache hit, uncached input, cached input, cache write (when non-zero), output. Hidden when no token activity.
- Formatting lives in `src/utils/session-stats-format.ts`: compact K/M tokens, comma-exact counts, decode TPS (whole from 10 up, one decimal below), duration (tenths under a minute, `m s` after), and a cache-hit percentage that never rounds a partial hit up to 100%.
- No compact/detailed preference, no cost, no auxiliary-call rows. Copy lives in the `stats.*` chat dictionary keys (en/zh).

### WorkingBubble cleanup

The token-rate pill, `tokenRate` prop / `useSessionField` subscription / frozen-exit value, the live-turn sampling pipeline (`tokenRate`, `samples`, `hasRealTokens`, `totalChars`, `lastRateUpdate`, `writingStartedAt`), the snapshot `tokenRate` field and the `msg.tokenRate` key are removed. The remaining thinking estimate keeps its pill and is renamed `.working-rate` → `.working-thinking` (CSS, brutalist skin rules, pill-anatomy pin). The `thinkingTokens` plumbing is retained; native does not emit `system/thinking_tokens` today.

## Alternatives considered

**Client-side window fold over the loaded transcript.** Rejected: the transcript is paged, so older turns arriving via `loadOlder` would change the figures, and the WS frames carry no first-token or tool-dispatch timing anyway.

**Approximate timing from existing log fields** (treat the packed stream `time0` as the decode boundary). Rejected: `time0` is the first raw SSE event (`message_start`), not the first content token, and neither request start nor tool dispatch is recorded — the resulting LLM time, TTFT and TPS would be systematically wrong.

**Adding DSH's `step/start` and `tool/call` event types.** Rejected: optional timing blocks on the existing `assistant/message` and `tool/result` events give the same fold without widening the replay / migration / format event axes.

**Keep a live sliding-window tok/s in the footer while streaming.** Rejected: DSH's pill is a settled-step session average; showing an instantaneous window under the same label would mix two different measures. Stats update as steps, tool results and turns settle.

**Port DSH's compact/detailed (`performanceUsage`) setting.** Rejected: an opt-out-to-less-detail toggle is configuration debt for the settled default; detailed is the only mode shipped.

**Build a generic projection registry.** Rejected: one fold consumed by one feature; no second projection exists to justify the machinery.

## Consequences

- The working bar shows only phase label, timer, retry pill, subagent swarm and the thinking estimate; no live token rate exists anywhere. Throughput appears as the session-average decode TPS in the composer strip.
- Old logs fold counts and token usage only; timing rows stay hidden until timed steps accrue.
- A cancelled or failed round that never settled an `assistant/message` does not count as a step (DSH counts explicit `step/end` events) — an honest difference; unresolved tool calls drop out of `toolMs`; concurrent tool calls sum their wall times (same as DSH).
- Token totals include sidechain usage (matching UsagePanel billing totals); counts and wall times are main-thread only.
- The OpenAI Chat Completions adapter still synthesizes Anthropic-shaped `raw` stream events so draft text and phase parsing work unchanged; its note no longer mentions token rate because that consumer is gone.