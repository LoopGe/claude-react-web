# Agent Note: A compact summary is complete only when the provider did not truncate it

Status: implemented

## Problem

Mid-turn auto-compaction on a reasoning-model gateway (`tongyi/deepseek-v4.1-flash-1214`, session `2bda7333`, 2026-12-18 02:43:26Z) persisted a summary that ended mid-sentence: "…错误码本地化、审批卡状态". The summary is spliced in as the model's entire post-compaction context, so the lost tail (the remaining stage-3 details and the immediate next step) was gone; the model then asked the user what to do next. The same session's three compacts were 2775, 2652, and 2400 characters — the longest was complete while the two shorter ones were cut mid-sentence, so the loss tracks the output budget, not the input size.

The summarizer is an auxiliary call with `max_tokens: 2048` (`server/compact-summary.ts`), resolved to the session's own model. Reasoning gateways emit a thinking block before the text and charge it against the same output budget (see the main-turn [max-tokens outcome](2026-12-08-native-max-tokens-turn-outcome.md)). `callAnthropicMessages` read only `content`/`usage` and discarded `stop_reason`, so a `max_tokens` (OpenAI `length`) stop returned the partial text as a successful summary.

## Decision

- `callAnthropicMessagesDetailed` (`server/anthropic-api.ts`) returns `{ text, stopReason }`: the Anthropic JSON `stop_reason`, the streaming `message_delta.delta.stop_reason`, and the OpenAI chat `finish_reason`. `callAnthropicMessages` stays a text-only wrapper for the other aux callers.
- `summarizeForCompact` treats `max_tokens`/`length` as a failed summary: it retries once with a doubled output budget, and if the retry is still truncated it throws. The throw happens before `compactInPlace`, so the manager's existing fail-open catches leave the original model history untouched. It never returns an empty string for a truncation — that would route `SessionManager.compact` to its plain-clear fallback. An empty answer stopped by the cap is a real outcome (thinking consumed the whole budget) and takes the same retry; only the text-only wrapper turns it into the historical empty-response error.
- The compact summary budget is 8192 tokens (retry 16384), sized for dense CJK hand-off prose plus thinking instead of the recap-sized 2048.

## Alternatives considered

- **Only raise the cap.** Fixes the incident's symptom but keeps the silent-partial semantics: a longer thinking block or a longer session summary can still truncate, and the partial summary still becomes the model's sole context.
- **Disable thinking for the summarizer.** Always-on-thinking routes 400 on `thinking: {type:'disabled'}` (see [declared model capabilities](../feature/2026-12-01-declared-model-capabilities.md)); the wire fact is not declared, so this is not a safe aux-wide change.
- **Retry without detection.** Retrying every summary would double the aux cost/latency; the retry is bounded to the truncation outcome only and rides the caller's existing deadline.
- **Return an empty summary on truncation.** The manual `/compact` path treats an empty summary as "nothing to keep" and falls back to a plain clear, which would delete the history the fix is trying to preserve.

## Consequences

- A truncated summary can no longer replace the model's context. On a second truncation the compact fails open: auto/manual callers log it and the session keeps its original history; a pressure compact may therefore run without shrinking, and an overflow recovery surfaces the original request error instead of silently continuing from a partial summary.
- The retry is one extra auxiliary round-trip only when the model actually hits the output cap; the 8192 base budget makes that rare for dense hand-off summaries.
- Other aux callers keep the text-only `callAnthropicMessages` contract; the stop reason is available to future load-bearing callers without a wire change.

## Testing

- `server/anthropic-api.test.ts` pins stop-reason extraction for the Anthropic JSON, Anthropic streaming (`message_delta`), and OpenAI chat (`finish_reason`) paths, including the empty-truncated answer reaching the detailed caller while the text wrapper keeps its empty-response failure.
- `server/compact-summary.test.ts` pins the 8192 base budget, the single doubled-budget retry on `max_tokens`/`length` (including the empty-truncated answer), and the throw on a still-truncated retry.
- `server/providers/native/e2e-context-window.test.ts` pins the fail-open: a summarizer rejection leaves the original history in the next round's request and writes no compact boundary.

## Related

- [Native mid-turn compaction](../feature/2026-12-16-native-mid-turn-compaction.md) — the round-boundary pressure compact that surfaced the truncated summary.
- [Per-caller summarize deadline](2026-11-19-handoff-summarize-deadline.md) — the compact-summarisation aux leg's deadline contract; the retry rides the same caller signal/deadline.
- [Native output cap](../architecture/2026-12-08-native-output-cap.md) — the main-turn cap decision; this note changes one auxiliary cap that note left untouched.
