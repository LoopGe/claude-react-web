# Agent Note: one shared retry policy for streaming and auxiliary model calls

Status: implemented

## Problem

Retry semantics existed only in the streaming wire path. `native/wire/retry.ts` owned the attempt cap, wall-clock budget, capped exponential backoff, `retry-after` handling and the mid-stream restart classifier for the two streaming protocol adapters (and prompt suggestions inherited it through `streamAnthropicMessages`). The auxiliary one-shot caller `server/anthropic-api.ts` (`callAnthropicMessages`) had none: a single fetch failure, 408/429, or 5xx left session auto-naming failed and the session untitled. Adding retry inside `generateTitle` would have duplicated the backoff/policy code and left the two model-request paths with different semantics.

## Decision

`server/retry.ts` is the single retry module for every model API request in the app. It owns:

- the policy state machine (`createRetryPolicy`: 10 attempts, 900s wall-clock budget, exponent-1s backoff capped at 60s, `retry-after` override, abortable wait, `onRetry` affordance) with the abort check inside `shouldRetry`;
- the shared error shape (`ApiRequestError` / `apiHttpError`: status-driven retryability, 408/429/5xx, optional `retryDelayMs`, optional structured `code` — e.g. `CONTEXT_WINDOW_EXCEEDED` — set by the wire boundary without changing retryability);
- the shared classifiers (`anthropicStreamError`, `isRetryableStreamDrop`, `classifyStreamAttemptFailure`).

Both streaming wire dialects consume this module as before; `native/wire/retry.ts` is deleted. The auxiliary caller opts into the same policy with `CallOptions.retry: true`:

- retry: fetch-establishment network errors, HTTP 408/429/5xx honoring `retry-after`, declared-retryable Anthropic stream `error` types (`overloaded_error` / `rate_limit_error` / `api_error`), and transient body-read/stream drops (streaming media or JSON body);
- terminal: other 4xx responses, aborts, per-attempt timeouts (30s text-only default / 60s stream idle cap), parse errors, and empty 200 responses.

Each attempt returns an outcome value (`AttemptResult`) carrying its retry directive, so the retry loop never re-parses error messages; a caller-owned `signal` bounds the whole call including backoff sleeps, and a retrying call keeps the 30s per-attempt text-only timeout alongside that signal (a cancel signal must not remove the stalled-attempt bound). Usage reporting stays per answered attempt (the existing comment already allowed extra calls on a retried streaming attempt) and `anthropic_api_ms` is observed per attempt.

Session naming enables retry at its single call site: `generateTitle` passes `retry: true` and `signal: this.sessionAbort.signal` through the neutral `NativeAuxLlmPort` to the host adapter (`callAnthropicMessages`). A session abort or destroy cancels a retry chain, and manual regeneration uses the same path. Prompt suggestions already share the policy through the wire streamer.

Retry is opt-in, not default, for the other auxiliary callers (recap, compact summaries, commit messages, auto-classifier, memory recall, web-fetch extraction, plugin AI). Their callers stay single-attempt until each has an explicit latency contract/deadline: the send-blocking auto-compact relies on the 30s default fail-open cap, and commit-message falls back to a local message immediately. This keeps the shared policy ready for them to opt in with one flag rather than changing their behavior as a side effect.

## Alternatives considered

**Turn retry on for every auxiliary caller by default.** Rejected: it silently breaks the send-blocking auto-compact fail-open contract (a 429/5xx would retry up to the shared budget instead of failing open at the 30s cap), makes commit-message wait through the backoff before its local fallback, and changes recap/plugin-AI latency without a caller-owned deadline. Opt-in lets each caller choose when it has a budget to spend.

**Add retry only in `generateTitle`.** Rejected: it duplicates the attempt/budget/backoff semantics next to the streaming policy, drifts from the prompt-suggestion retry the feature was asked to match, and leaves future aux callers to repeat the same work.

**Route auxiliary calls through the streaming streamer.** Rejected: text-only auxiliary calls deliberately use the non-streaming JSON response path; sharing the retry policy (not the transport) is what the two paths need in common.

**Treat timeouts and empty 200 responses as retryable.** Rejected: a deadline is the caller's chosen bound per attempt (retrying would ignore it), and an empty completed answer is a model outcome rather than a transient transport failure — matching the prompt-suggestion fork, which treats empty/screened output as silence rather than a retry.

**Let the suggestion fork retry already-yielded failures through the auxiliary path.** Rejected: the suggestion fork keeps its existing non-restart contract (it cannot rewind a partially yielded round); the auxiliary caller buffers its whole text and retries the attempt from scratch, which is safe for its one-shot callers.

## Consequences

- Session auto-naming and manual regeneration retry transient API failures with the same attempt cap, budget, backoff and `retry-after` behavior as prompt suggestions; the caller-owned session signal cancels the chain on abort/destroy.
- All retry rules live in one module; enabling retry for another auxiliary caller is a single `retry: true` (plus a caller signal when it has a deadline), not a second retry implementation.
- Retry classification is no longer text-based for HTTP/stream errors: `ApiRequestError` carries the declared decision so an error message containing "network" cannot defeat retryability.
- Attempts that stream partial usage before dropping report that usage per attempt; a retried call may therefore record more than one usage reading.
- `anthropic_api_ms` remains per request attempt (each retry observes its own duration), so a retried call produces one latency observation per attempt.
- The auxiliary streaming parser now reports Anthropic stream `error` events in the shared `Anthropic stream error (<type>): ...` form, matching the wire streamer even when retry is off.

## Testing

`server/retry.test.ts` pins the shared policy (backoff sequence, cap, `retry-after` override, budget, abort, status/error/stream/drop classifiers and the restart-gate classifier). `server/anthropic-api.test.ts` pins the opt-in contract (one-shot by default; with `retry: true`: 429/`retry-after`, network failure, openai-chat target, streaming drop recovery, no-retry on 400, attempt cap, abort during backoff, 30s per-attempt cap alongside a caller signal, no retry on idle timeout). `server/providers/native/native-session.test.ts` covers `generateTitle` retrying a 429 through the real aux caller, passing its retry/session-signal request fields, and cancelling the retry chain on session abort. Recap and commit-message tests stay on the default one-shot path.

## Related

- [Stream attempt completion](../bug-fix/2026-12-07-stream-attempt-completion.md) — the streaming completion/retry contract this policy serves.
- [OpenAI Chat Completions protocol](../feature/2026-12-15-openai-chat-protocol.md) — the extraction that first shared the policy across dialects; its path facts now point at `server/retry.ts`.
- [Wire-protocol seam P1](2026-12-15-wire-protocol-adapter-p1.md)
- [Native provider architecture doc](../../../docs/native-provider.md)
