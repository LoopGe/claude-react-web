# Agent Note: An API attempt succeeds only when the message completes

Status: implemented

## Problem

On 2026-12-07 a native session (`6ba02e24`, model `tongyi/deepseek-v4.1-flash` through the Mify gateway) looked permanently stuck. The user's last two prompts each produced a ~60-second "thinking" window and then nothing at all: no reply, no error bar, no working bubble — the transcript just ended on the user message and the agent's task list stayed at 0/7.

The durable log showed exactly what happened. Two consecutive API rounds (v1 log seq 389 and 392) settled an assistant message with `content: []`, `usage 0/0`, and an empty stream-chunk list, each followed by `turn/end { reason: 'completed' }` after 62 s and 64 s. Zero canonical events had been yielded by the wire adapter: the gateway's 200 response body ended cleanly without ever producing `message_start` (the ~60 s uniformity suggests a server-side first-token timeout that closed the stream itself).

Nothing downstream treats a zero-block round as suspicious. `runTurn` assembles whatever the assembler saw and, because `toolCalls.length === 0`, treats it as the model's final answer — a completed, empty turn. The UI renders an empty assistant message as nothing, so the failure is invisible: on every "continue" the session pauses a minute and silently succeeds with no content. The two empty messages were also persisted into model history; the lenient gateway tolerated the `content: []` assistant messages on later requests, but a spec-strict endpoint would 400 every subsequent round.

Secondary defect on the same seam: a stream-level `event: error` payload (the streaming protocol's channel for `overloaded_error` / `rate_limit_error` / `api_error`) is not in `translate()`'s switch and returned `null`, i.e. silently dropped — the same silent-success path, reached deliberately by a server that told us it failed.

A post-incident replay of both failure states (rebuilt with `historyFromEvents` + `projectNativeHistoryToWire`, 190 and 193 wire messages) against the same gateway completed normally, and so did a 361k-token single-message request; the stall was transient, not a property of that conversation or its size. The defect fixed here is the amplifier: a transient upstream stall must never turn into a silent empty turn.

## Decision

One contract, enforced at the wire adapter, the only place that understands SSE and retry policy:

**An attempt is completed only when `message_delta` (canonical `message_end`) was observed. Every other ending is a failed attempt** — a dropped or truncated body, an all-pings keepalive stream, a stall the server closed, or an `event: error` payload.

`streamAnthropicMessages` now:

- tracks `completed` while it translates; after the SSE loop, an incomplete attempt goes through the same single retry policy (`createRetryPolicy` in `server/retry.ts`) as a body drop. With nothing yielded it retries transparently; with content already yielded it emits the existing `{kind:'restart'}` marker (restart-capable callers only) before retrying; when the gate closes it throws a phrased error (`Anthropic stream ended before message_end (N SSE events received)`).
- classifies mid-stream `error` events into the same `ApiRequestError` shape (`server/retry.ts`): `overloaded_error` (529), `rate_limit_error` (429) and `api_error` (500) are retryable; every other type is terminal on first occurrence. The classifier checks this declared shape BEFORE the drop string-heuristic, so a non-retryable payload whose message happens to contain "network" cannot be mistaken for a transient drop.
- logs any SSE `data.type` outside the intentionally-dropped set (`ping`, `message_stop`) instead of dropping it mutely (falling back to the SSE event name when `data.type` is absent).

`message_end` is the completion fact, so it also wins over anything that follows: a transport drop or a trailing malformed/error frame in the `message_delta → message_stop` window is ignored rather than rewinding and replaying a round that already delivered its final message. A user interrupt is the one exception — an aborted attempt unwinds as an interrupt even when `message_end` was already observed, because the stop is a user action, not a stream failure.

A failed turn therefore settles through the existing turn-error path: a `result { is_error: true }` frame the client renders as the chat error bar, plus `turn/end { reason: 'error' }` on disk. The transient case (one or two stalls) recovers invisibly: the retry attempt produces the real reply.

`LoopDeps.stream` documents the matching producer side of the contract — a clean end means the message completed; an implementation must retry internally or throw. The turn loop is deliberately NOT given a second check: an empty round reaching the loop is a producer bug that should fail loudly at its own boundary, and by then the attempt can no longer be retried.

Request validity is the wire projection's job (same ownership class as the thinking-retention filter): an assistant message whose projected content is empty — an empty settled round written by an older build, or a message whose only blocks the retention filter drops — is omitted from the request. It carries zero content, the API rejects an empty `content` array, and it does not close an open tool-result group because such an artifact never existed as a turn boundary.

## Alternatives considered

**Guard in `runTurn` (settle an empty round as a turn error).** It catches the artifact one layer too late: by the time the loop holds an empty assistant message, the attempt is over — the correct outcome for a transient stall is a retried, successful round, not a visible error. It would also introduce a second completion decision point that can drift from the wire's.

**Surface incomplete attempts immediately without retrying.** Loses transparent recovery for exactly the transient class observed here (the replayed requests completed fine). The drop path already establishes transparent retry as the product behavior for "the upstream gave us nothing mid-response"; a clean-but-incomplete end is the same failure class.

**Re-dispatch the whole turn from the session on an incomplete stream.** Would re-run already-executed tools and side effects. The wire-level attempt retry is the only layer that can safely rewind — it replays at the request boundary, before any tool of the dropped attempt ran.

**Record failed attempts in the neutral vocabulary.** The user-visible facts already have homes: `api_retry` frames carry "retrying" affordances while it happens, and the turn-error `result` / `turn/end { reason: 'error' }` record the terminal failure. A new durable attempt record would duplicate both without adding a recovery path.

**Accept `message_stop`-only streams as complete.** It would preserve tolerance for a gateway that skips `message_delta`, but `message_delta` is the protocol's completion signal and the only event carrying `stop_reason`; tolerating its absence re-opens the "truncated silently" hole for every stream that dies between the last block and the terminal event.

## Consequences

- **Bought:** a stalled/empty/truncated upstream can no longer masquerade as a completed turn. The user either gets a retried real reply (transient) or a visible error plus a persisted `reason: 'error'` (persistent). The `api_retry` pill shows the retry attempts while they run.
- **Cost:** a gateway that never sends `message_delta` now retries (up to `MAX_API_RETRIES` / the 15-minute `retryBudgetMs`) and finally errors, instead of appearing to work. A persistent stall therefore surfaces after roughly 10 attempts' wall-clock, not immediately — the retry budget, not the single attempt, is the bound.
- **Deliberately not covered:** a connection that hangs forever without closing. `retryBudgetMs` bounds the time between attempts, not one attempt's lifetime; a first-token/stall watchdog is a separate decision (long thinking rounds legitimately take minutes before their first token).
- The two empty assistant messages already persisted in session `6ba02e24` stay in its log (durable history is not rewritten); the projection omission makes them unrepresentable in future requests.
- See [2026-12-08-native-max-tokens-turn-outcome.md](2026-12-08-native-max-tokens-turn-outcome.md) for the complementary case: a message that COMPLETES with `stop_reason: max_tokens` is a truncated turn outcome, not a silent success.
