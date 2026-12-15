# Agent Note: Wire-protocol seam (P1) — one neutral request, one adapter per dialect

Status: implemented

## Problem

The native provider spoke exactly one wire dialect — the Anthropic Messages API — but that dialect's details were spread across the turn loop and the session. `loop.ts` projected neutral history to the Anthropic request (`projectNativeHistoryToWire`) and mapped `ToolDef` → `input_schema` before calling `deps.stream`; `native-session.ts` merged credentials and session defaults inside its private `defaultStream`; forks and the one-shot structured runner each rebuilt their own Anthropic request. Adding a second dialect (OpenAI Chat Completions, P2) under that arrangement would have meant a second agent loop, or protocol branches scattered through session code.

The streaming direction already had a neutral IR (`CanonicalEvent`, whose header names "each protocol adapter (P1: anthropic-stream.ts)") and neutral model history (`RequestMessage[]` / `ContentBlock`); only the request direction lacked a seam.

## Decision

The loop now emits a NEUTRAL request (`WireStreamRequest`: model / system / `RequestMessage[]` / `ToolDef[]` / per-request `thinking` / `outputFormat` / signal) and imports no wire module. One session funnel, `streamFor`, owns the request boundary:

1. resolve the route's declared `ModelCapabilities`;
2. `WireProtocol.prepare(req, {capabilities, projection})` → `PreparedWireRequest` — the protocol's wire view;
3. hand that view to the scripted test seam (`provider._testStream` / `streamSupplier`), or execute it through `WireProtocol.stream(prepared, runtime)` with the session's `WireRuntime` (credentials, resolved output cap, live thinking/effort/fast-mode intent, retry affordance).

`wire/protocol.ts` holds the seam types and the `WireProtocol` interface; `wire/anthropic-protocol.ts` is the only registered dialect. Its `prepare` runs the neutral projection and the `input_schema` tool mapping; its `stream` assembles the full `StreamRequest` that the existing retry streamer consumes — retry/SSE/translation logic and `buildRequestBody` are unchanged. `anthropic-stream.ts` keeps `StreamRequest` (the full run request) and `streamAnthropicMessages`; `RequestOutputFormat` moved to the neutral module.

The prepared view deliberately equals the historical test-seam request field for field (conditional fields, no undefined-valued keys), so the 40 scripted e2e files pin the same wire bytes without edits. The suggestion snapshot is captured inside `streamFor` (flag `forSuggestion`) from the prepared request, preserving the by-reference pins and the replay-the-exact-cache-prefix semantics.

Fork paths: the subagent progress fork now sends neutral `appendMessages` (synthetic `ToolResultMessage`s + the summary prompt) and lets the adapter project them; the turn-end suggestion fork still operates on the prepared wire request because it must replay the exact captured prefix and append its tail in wire space.

## Alternatives considered

**A second `openai` AgentProvider duplicating the session/loop.** Rejected: the provider layer is the run-shape seam (in-process vs subprocess), not the dialect seam; duplicating the session/loop/tools for a different request JSON would fork every behavior fix.

**Keep projection in the loop and add a dialect switch inside it.** Rejected: the loop is the core's neutrality unit; a switch there couples the agent engine to every dialect's request shape and re-introduces Anthropic's `input_schema` into neutral code.

**Project once into a generic message IR shared by all dialects.** Rejected for P1: the wire views genuinely differ (block grouping, tool-result placement, cache breakpoints); a shared intermediate would recreate the leak one level deeper. The neutral `RequestMessage[]` is the shared form; dialects project from it.

## Consequences

- The loop's request contract is neutral, and the `neutrality` / `host-free` structural pins keep it that way; a new dialect is a new `wire/*` implementation plus a registry lookup, with no loop or tool changes.
- The scripted test seam keeps its wire-shaped contract, so the existing e2e suite remains a byte-level regression pin for the Anthropic dialect — but P2's OpenAI dialect will pin its own wire shapes rather than reusing these assertions.
- The subagent progress fork's tail projects to two consecutive user-role messages (tool results, then the prompt) instead of one mixed message. Semantically equivalent for the API; the fork is uncached and ephemeral.
- The turn-end suggestion fork remains wire-space (P1) — it must become protocol-aware in P2, because its tail construction and snapshot interpretation are Anthropic-shaped.
- `LoopDeps.attachmentProjection` was removed: the loop no longer projects, so the field became dead there. The higher-level deps (agent/subagent/hook contexts, DreamRunDeps) keep the projection object because their nested runs still clear prepared attachment history through it.

## Deferred

- P2: the OpenAI Chat Completions adapter, `profile.protocol`, and protocol-aware fork tails / snapshots.
- P3: the auxiliary one-shot caller (`server/anthropic-api.ts`), model discovery, and the connection test.

## Testing

`server/providers/native/wire/anthropic-protocol.test.ts` pins prepare (projection, tool mapping, conditional fields, `appendMessages`) and the runtime assembly (override precedence, opt-in fields). The scripted e2e files and `native-session.test.ts`'s snapshot / fork-seam pins ran unchanged, proving the prepared view reproduces the historical wire requests.

## Related

- [Native provider architecture doc](../../../docs/native-provider.md)