# Agent Note: OpenAI Chat Completions wire protocol (P2)

Status: implemented

## Problem

P1 extracted the wire-protocol seam (`WireProtocol` + `wire/protocol.ts`) with exactly one dialect: the Anthropic Messages API. Users whose endpoint speaks OpenAI's Chat Completions protocol (OpenAI itself or a compatible gateway) could not use the app: the profile model had no protocol field, the session always posted `/v1/messages`, the suggestion fork and the headless structured runner hardcoded the Anthropic adapter, and the auxiliary LLM caller (`server/anthropic-api.ts`) and connection probe only spoke the Messages shape.

## Decision

`openai-chat` is a second `WireProtocol` implementation behind the P1 seam; the provider layer is unchanged.

### The adapter (`server/providers/native/wire/openai-chat-protocol.ts`)

- **prepare**: `system` becomes a leading `{role:'system'}` message; neutral user content projects to string text or `text`/`image_url` parts (store-backed image refs reuse the shared verified `resolveImageAttachment`; legacy base64 blocks map directly to `data:` URLs); `file` blocks (handle AND pdf-document) degrade to their handle text because Chat Completions has no document block; neutral assistant messages project text + `tool_calls` (reasoning blocks are dropped — no replay equivalent), and messages with nothing sendable are omitted; neutral `role:'tool'` messages become `{role:'tool', tool_call_id, content}`, with tool-result images lifted into one follow-up user message; `appendMessages` fold into the message list. Tools map to `{type:'function', function:{name, description, parameters}}`; `outputFormat` maps to `response_format` (`json_schema`); a DECLARED effort level maps to `reasoning_effort` (clamped to low/medium/high); `thinking` / `fastMode` are ignored.
- **stream**: `POST ${baseUrl}/chat/completions` (baseUrl with or without `/v1` — shared `openAIChatEndpoint`), Bearer auth, `stream: true`, `stream_options.include_usage`, `max_tokens`. Retry semantics come from the shared `server/retry.ts` policy extracted for both dialects (attempt cap 10, 900s budget, capped exponential backoff, `retry-after`, `onRetry` affordance, restart marker for already-yielded drop when `supportsRestart`, clean end without `finish_reason` is a failed attempt).
- **translation**: Chunk → canonical events via `createOpenAITranslator` — `delta.content` → text blocks, `delta.reasoning_content`/`reasoning` → thinking blocks, `delta.tool_calls[index]` fragments → `tool_use` blocks + `tool_input` deltas, `finish_reason` (`tool_calls`→`tool_use`, `length`→`max_tokens`, else `end_turn`), usage mapped with `prompt_tokens` — `cached_tokens` as `input_tokens` plus `cache_read_input_tokens` (Anthropic semantics exclude cached input; avoids double counting), `[DONE]` handled via `parseSseStream`'s `rawSentinels` option.
- **UI stream_event dialect**: `src/session-store/live-turn.ts` only understands Anthropic-shaped `stream_event` payloads (`message_start` / `content_block_*` / `message_delta`). Every canonical event this adapter emits carries a synthesized `raw` of that shape so live draft text, thinking, tool_use phases and token rate work unchanged; OpenAI chunks are never forwarded as `raw`.

### Protocol selection and configuration

- `shared/profile.ts` defines `ProviderProtocol` (`'anthropic' | 'openai-chat'`), `PROVIDER_PROTOCOLS`, `isProviderProtocol`, `profileProtocol` (absent → anthropic). `ProviderProfile.protocol?` is optional so pre-P2 profiles stay valid; `server/profiles.ts` coerces it on load (invalid → warn + drop), `profileFromLegacyFields` writes `'anthropic'`.
- `server/routes/profiles.ts`: `toWire` always resolves the protocol; `POST /profiles` accepts/validates/inherits it; `PUT /profiles/:id` accepts `null` (clear) or a valid value, refuses anything else, and counts a protocol change in `apply.changed` (running sessions hold the profile they spawned with and must respawn to switch dialect). `POST /profiles/:id/test` and `POST /config/test-connection` accept a protocol (dirty override on the profile card).
- Client: `src/types/config.ts` mirror + `src/components/ProfilesSettingsTab.tsx` protocol select with per-protocol Base URL placeholder/hint; i18n keys in `shared/i18n/dictionaries/{en,zh}/settings.ts`. `SessionManager.pendingSessionsOnProfile` treats a protocol mismatch between a live session's spawn profile and the saved profile as pending, so the save response names the sessions that must respawn to switch dialect.
- Setup and config write path: `shared/profile.ts` also owns the per-protocol defaults (`DEFAULT_ANTHROPIC_MODELS`, `DEFAULT_OPENAI_MODELS`, `defaultModelsForProtocol`, `DEFAULT_ANTHROPIC_BASE_URL`/`DEFAULT_OPENAI_BASE_URL`, `defaultBaseUrlForProtocol`). Profile coercion and `POST /profiles` use them so an `openai-chat` profile never inherits Anthropic endpoints or model ids. The setup wizard has a protocol select with per-protocol copy/placeholder/link constants (`src/components/setup-copy.ts` — locale-invariant labels live there, not in the dictionaries), starts on the active profile's protocol (prefilling its saved endpoint/model list while the protocols match, never overwriting user edits), and posts `protocol` to `POST /config/setup`. Switching protocol without an explicit Base URL resets it to the new protocol's default root; without an explicit model list, the previous protocol's untouched scaffold list (empty counts) is swapped for the new protocol's scaffold while an edited list stays. The desktop web-import carries the source profile's protocol in its enumeration and writes it with the credentials (with the same dialect-change reset of its default endpoint/model list when the source omitted them). The former Claude CLI setup prefill (`GET /config/claude-defaults`) and its prefilled-hint keys were removed.

### Routing

- `wire/protocols.ts` (`wireProtocolFor`) is the registry. `NativeSession` resolves the adapter from its spawn profile at `streamFor` / suggestion fork; `structured-run.ts` takes `protocol` from the provider's resolved profile.
- **Suggestion fork** is now protocol-agnostic: `SuggestionSnapshot` stores the NEUTRAL request of the last main round (`tools: ToolDef[]`, shallow-copied `messages: RequestMessage[]`); the fork re-prepares it with `appendMessages: [final assistant message, prompt]`. Deterministic projection keeps the prefix bytes identical; the trade-off is that a file/attachment change between the round and the fork would be re-projected.
- **Model discovery** is skipped for `openai-chat`: `routeForModel.api` carries the dialect and the existing `model-context` gate (`api !== 'anthropic-messages'`) falls back to declared context windows / defaults.
- **Connection test** (`server/config-test-connection.ts`) probes `/chat/completions` for openai-chat and also recognizes OpenAI's `invalid_api_key` (type or code) as an auth verdict; the body-shape classification is otherwise shared.
- **Auxiliary LLM calls** (`server/anthropic-api.ts`, `AuxLlmTarget.protocol` from `SessionManager.auxTargetFor`) take an OpenAI non-streaming branch for text and base64-image content (system message, image_url data URLs, usage → shared aux reading). Document/base64-file content throws a clear error — the aux path has no attachment-projection pipeline. This keeps recap, compact summaries, commit messages, memory selection/consolidation, the auto-classifier and plugin `ai.request` working on OpenAI profiles.

## Alternatives considered

**Forward OpenAI chunks as `raw` and teach the client the OpenAI dialect.** Rejected: the live-turn reducer is deeply Anthropic-shaped; the adapter synthesizing the same stream_event dialect keeps the client and its tests untouched.

**Translate OpenAI chunks into fake Anthropic SSE and reuse `streamAnthropicMessages`.** Rejected: the retry/error/restart state machine is protocol-specific around its wire events; sharing the policy (`server/retry.ts`) instead of the whole streamer keeps each adapter's framing honest.

**Send `max_completion_tokens` instead of `max_tokens`.** Rejected for P2: the vast majority of OpenAI-compatible gateways accept only `max_tokens`; official OpenAI reasoning models that require `max_completion_tokens` are a known limitation (a profile-declared option is a possible follow-up).

**Keep the suggestion snapshot wire-shaped and add a per-protocol `appendTail` method.** Rejected: a neutral snapshot + re-prepare is simpler, protocol-agnostic by construction, and the projection is deterministic.

**Defer the auxiliary caller to P3.** Rejected: without it, every recap/compact/commit/classifier/memory call on an OpenAI profile would keep posting to `/v1/messages` and fail; the text/image branch is small and high-value.

## Consequences

- An `openai-chat` profile gets the full agent loop (tools, images, structured output, subagents, memory, suggestions, structured runs), text/image auxiliary calls and a working connection test.
- PDF/document inputs degrade to handle text in the native loop and are rejected in the auxiliary caller; there is no OpenAI model discovery yet (context window falls back to declared overrides/defaults).
- `max_tokens` (not `max_completion_tokens`) is sent; new official OpenAI reasoning models that require the latter are unsupported until a profile-level option lands.
- `thinking` / `fastMode` are inert on this protocol; `effort` only takes effect when the route declares the level. Reasoning tokens returned via `reasoning_content`/`reasoning` display as thinking blocks and are dropped on replay.
- The shared retry policy now lives in `server/retry.ts`; Anthropic's retry/restart tests stayed green after the extraction, and both dialects ride identical attempt/budget/backoff semantics.

## Deferred

- OpenAI model discovery (`/v1/models` facts) and a profile-level `max_completion_tokens` switch.
- PDF document support for OpenAI inputs; document content in auxiliary calls.
- Reasoning-content replay and signature semantics for providers that support it.

## Testing

`server/providers/native/wire/openai-chat-protocol.test.ts` (projection, body assembly, usage/error mapping, translator golden events including raw UI events, retry/restart/incomplete-stream semantics), `wire/protocols.test.ts` (registry), `native-session.test.ts` (neutral suggestion-snapshot pins + openai-chat prepared request routing through the test seam), `server/config-test-connection.test.ts`, `server/profiles.test.ts`, `server/routes/profiles.test.ts`, `server/anthropic-api.test.ts` (OpenAI aux branch) and `src/components/ProfilesSettingsTab.test.tsx` (protocol selector round-trip).

## Related

- [Wire-protocol seam P1](../architecture/2026-12-15-wire-protocol-adapter-p1.md)
- [Unified API retry policy](../architecture/2026-12-16-unified-api-retry.md)
- [Native provider architecture doc](../../../docs/native-provider.md)