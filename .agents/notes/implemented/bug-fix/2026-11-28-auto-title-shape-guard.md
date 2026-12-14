# Agent Note: Auto-title shape guard and prompt data-framing

Status: implemented

## Problem

A native session's sidebar title became a 330-character AskUserQuestion tool-call JSON payload. The chain: the session's first user message read 「Native Provider用Ask User Question 似乎不弹窗，你调用我试下」; the client's normal first-turn auto-title call passed that text as the title request's description; the profile set no `recapModel`, so the native `generateTitle` ran on the **session's own agentic model**; and that model answered the instruction inside the description instead of naming it — it emitted a freshly-authored AskUserQuestion JSON as its first text block. `callAnthropicMessages` returned the text block, and both persistence points accepted any non-empty string: the native `session/title` log append and the manager's `SessionMeta` write. The corrupt title was durable — resume/fork and the resumable picker read the log event back.

Two facts ruled out transcript leakage during diagnosis (worth keeping, because "the tool JSON came from the conversation" is the wrong theory): the title event predates the transcript's own AskUserQuestion call by seconds, and the two JSONs differ in wording — the model independently authored the payload. The title call declares no tools; the model wrote JSON as prose. The root cause is instruction-following on the title request, not contamination.

## Decision

Two layers, sharing one predicate in `shared/auto-title.ts`:

- **Prompt data-framing (prevention).** The native `TITLE_PROMPT` now frames the request as data to NAME and explicitly forbids answering/emitting tool calls, and the description travels wrapped in `<request>…</request>` tags so the prompt has a hard boundary to point at. This makes the misfire rare; it cannot make it impossible.
- **Shape contract (containment).** `sanitizeGeneratedTitle(raw)` trims and returns `''` for anything not title-shaped: empty, multi-line, longer than `AUTO_TITLE_MAX_CHARS` (120), or a bracket-delimited response that PARSES as JSON. A `''` result is handled exactly like the pre-existing empty-response path: the session stays untitled (UI falls back to the id prefix), a warn is logged, and the one-shot title slot stays open for a later valid call. Both enforcement points run it — the manager (`autoGenerateTitle`, the single choke for every provider) and the native provider BEFORE its durable `session/title` append — so metadata and log can never disagree about what counts as a title.

### Why 120, not tighter

Ordinary generated titles run ~10–60 characters even in CJK, where each char carries a word. The bound only needs to be far outside "a concise title" to be safe; a tighter cap would start rejecting legitimate long titles while saving nothing.

### Why the bracket rule is JSON-ness, not the first character

A legitimate title may open with a bracket (「[WIP] checkout flow」). `[{"questions": …}]` and friends are caught because they PARSE; prose that merely starts with `{` or `[` stays. The length/multi-line rules backstop unparseable bracket prose and fenced-code replies.

### Why the native side gates the log append, not just the manager

The manager gate alone would leave the bad title in the session log, which is the recovery source for resume/fork and the /resume picker ([native resumable discovery](../../implemented/feature/2026-11-25-native-resumable-discovery.md) reads the latest `session/title` event) — the metadata would look clean while every restart re-adopted the garbage. One predicate at both points keeps them consistent by construction; the native return contract is whatever the predicate accepts — a validated title, or `''` when it rejects — so the manager gets the same decision.

## Alternatives considered

- **Route the title call to a small non-agentic model instead of the session model** (recapModel/smallFastModel-first selection). Rejected as the primary fix: it reduces likelihood but never bounds the failure (any model can answer the request), and model selection for auto-title is a product/tenant decision (the gateway may not route small models). The shape guard is model-agnostic and makes the model question moot for correctness.
- **Sanitize toward acceptance — take the first line, truncate to the cap, strip code fences.** Rejected: each heuristic fabricates a title out of a non-title response, and the user-visible failure mode (a mangled name) is as bad as untitled while being harder to reason about. Rejecting to the existing untitled fallback reuses one already-proven state (same path as empty responses, and `rename('')`'s clear semantics).
- **Client-side rejection (only validate what the LLM returns in the browser).** Rejected: both server persistence points are reachable from other callers (a second tab, a direct API call), and the durable log append happens server-side anyway.

## Consequences

- Costs: a rare misfire now leaves the session untitled instead of mis-titled — visible, recoverable (manual rename), and warn-logged; the bracket rule adds a JSON.parse per auto-title call (once per session, negligible).
- Buys: the sidebar/picker/restart path can no longer display a structured payload as a name, for any provider or any future model, and the native log keeps claude `persist:true` parity without inheriting its failure mode.
- Known gaps (deliberate): `sanitizeGeneratedTitle` itself still accepts a single-line, non-JSON, ≤120-char prose reply — that is prose, and no shape rule can call it wrong. The native title call closes this with the `<title>` envelope (2026-12-14 update below); the predicate remains the manager-level gate for any other provider (and the claude-SDK path, whose own titling model was never the failing component here).

## Update 2026-12-09 — the title call now sees the first message's images

The shape guard catches malformed titles, not semantically blind ones. A session whose first message was 「这个图是什么意思」 with an attached screenshot was named 「询问图片含义但未提供图片」. The title request only carried the typed text (the client's `autoTitleDescription(text, full)` path), so the naming model never saw the image; an image-only first turn sent an empty description. The model then did exactly what it was asked — described the request — and the result passed every shape check.

Decision: the client forwards the first message's durable image refs in `POST /sessions/:id/title`; the route validates each with `isImageRefBlock` and caps at `AUTO_TITLE_MAX_IMAGES = 1`; `SessionManager.autoGenerateTitle` forwards them to the provider; native `generateTitle` resolves the ref through the image port and sends the `<request>` text plus one base64 image block to the aux call. Every image-read failure is caught and degrades to the previous text-only title. The prompt now says the request may carry images, asks for the topic or task rather than the act of asking or an answer, and forbids claiming an attachment is missing.

Why refs from the client instead of a server-side scan of the session log: the title request is fired immediately after the send POST, while the pump may not have durably appended the prompt yet — a log scan would race that append. The client already holds the refs from the message it just sent.

Why one image: a message may legally carry 20. One is enough to name the topic; all 20 would bill vision tokens for no naming gain.

Why not defer the title call until the first assistant reply: that avoids the extra vision input and uses a richer text context, but the title appears much later and needs a new turn-end trigger plus an exchange-context parameter. Why not a marker like `[附带 1 张图片]`: cheap, but the model still cannot see the image's topic and can still write a meta description.

Consequences: an image-bearing first turn costs one extra image input in the title call (the main turn already sent it). Image-only first turns become nameable. A configured `recapModel` keeps the text-only path when there is text to name; an image-only turn falls back to the session model (which just accepted the image), because a text-only model has no subject. A malformed or unreadable ref degrades to a text-only title, never to a failed send.

## Update 2026-12-14 — the native title call now requires a `<title>` envelope

The known gap above materialized: a session was titled 「我无法直接访问你提供的链接（ipd.mioffice.cn 是需要登录的内网系统）。你可以把问题的标题、描述、日志或截图贴出来，我再帮你分析。」 The first message was `https://ipd.mioffice.cn/… 帮我分析下这个问题`; the title model (the session's own `tongyi/deepseek-v4.1-flash`, profile had no `recapModel`) answered it. The refusal is one line, not JSON, and under 120 characters, so `sanitizeGeneratedTitle` accepted it — exactly the prose gap recorded under Consequences. Re-running the old prompt on the same model usually titled correctly, so the misfire is stochastic; prompt tightening alone cannot bound it.

Decision: the native title call now demands one `<title>…</title>` line — the system prompt carries the protocol rules plus a link-plus-instruction example, and the user turn ends with a fixed instruction to output only the title wrapped in `<title>` tags. Every prior constraint survives (same language, no act-of-asking description, no missing-attachment claim, no prefix/quotes/trailing punctuation). `extractEnvelopedTitle` (`shared/auto-title.ts`) requires the WHOLE response to BE the envelope (surrounding whitespace aside) and runs the existing `sanitizeGeneratedTitle` on its CONTENTS; a response without an envelope — the refusal, an answer, tool-call JSON, bare prose — resolves to `''`, so the session stays untitled and the raw answer is warn-logged. The whole-response anchor matters because the prompt contains `<title>` examples: scanning for the first tag anywhere would accept a refusal that quotes one of them (or a page excerpt's `<title>…</title>`). The provider returns that validated title (not the raw aux text); the durable append and the manager's meta write both use it, so they still cannot disagree. The manager's own gate is unchanged. Verified against all ten models in the active gateway (mimo, deepseek, glm, kimi, qwen): 20/20 responses carried the envelope and none answered the request.

Why an envelope instead of an answer detector: a punctuation/heuristic rule ("reject sentences") would reject legitimate question titles and still cannot separate a prose title from a prose answer. The envelope makes "the model followed the naming protocol" machine-checkable — the same containment philosophy as the bracket/JSON rule.

Why not route titles to a non-agentic model: that remains a product/tenant decision, and the envelope is model-agnostic; the 20/20 check confirms the gateway models follow it.

Costs: a model that ignores the envelope now leaves every session untitled instead of sometimes naming it — visible and recoverable (manual rename), and the sample says the risk is low. Residual gap: a model that returns an ANSWER entirely wrapped in `<title>…</title>` still passes; the envelope proves protocol compliance, not semantics.

## Testing

`shared/auto-title.test.ts` pins the predicate (with the real regression payload verbatim), `server/session-manager.test.ts` pins manager rejection → untitled + slot-reuse, `native-session.test.ts` pins the prompt text, the `<request>` wrap, and no-append-for-not-title-shaped responses, and `e2e-tools.test.ts` pins the end-to-end aux request body. The 2026-12-09 follow-up adds `server/routes/title.test.ts` coverage for validated/capped image refs plus native tests for the one-image multimodal `userContent`, the recap-model text-only path, and the unreadable-image fallback. The 2026-12-14 follow-up adds `extractEnvelopedTitle` tests in `shared/auto-title.test.ts` (the refusal sentence verbatim, a quoted prompt example and a page `<title>` response, and any text outside the envelope all reject) and native tests that a bare refusal resolves to `''` with no log append while an enveloped title is extracted, trimmed, and persisted.

## Related

- [Native host service ports](../../implemented/architecture/2026-11-19-native-host-service-ports.md) — the `auxLlm` port this call rides.
- [Native resumable discovery](../../implemented/feature/2026-11-25-native-resumable-discovery.md) — the picker/recovery path that made the log-side gate necessary.
