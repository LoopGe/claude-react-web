# Agent Note: A configurable per-request output cap for the native provider

Status: implemented

## Problem

The native provider used to send one hardcoded output cap on every main-turn request: `DEFAULT_MAX_TOKENS = 16384`. The user's `config.json` carried `maxOutputTokens: 128000`, but nothing in the native provider read it — the field was a leftover from the CLI era (`CLAUDE_CODE_MAX_OUTPUT_TOKENS`). The 2026-12-08 truncation incident (session `3192a9d1`, `tongyi/deepseek-v4.1-flash`) was the direct consequence: the model spent the whole 16,384-token budget on one thinking block, the round settled `stop_reason: max_tokens` with no text, and only the [max-tokens turn outcome](../bug-fix/2026-12-08-native-max-tokens-turn-outcome.md) change made that visible instead of a silent empty success.

The output maximum is a property of the **model route**, not of the gateway vendor. A complete design uses every available fact source without being shaped by any single deployment:

- **The app's shipped model catalog.** The models the app ships have known limits. DSH's reference data (`pi-ai@1.3.0`, `dist/providers/data/anthropic.json`) carries them per exact id: Opus 4.5 / Sonnet 4.5 / Haiku 4.5 are 64k output; Opus 4.6/4.7/4.8, Opus 5/5.5, Sonnet 4.6/5/5.5 are 128k; context windows are 200k for the 4.5 family and 1M for the newer ids.
- **The endpoint's model facts.** The Anthropic-compatible `/v1/models` surface (`max_input_tokens`, `max_tokens`) exists so a client does not have to hardcode limits. It is queried for every endpoint that offers it. A gateway that does not implement it is a configuration where this source is absent — not a reason to omit the source.
- **User declaration.** A profile knows what its endpoint serves. The active Mify gateway is one such deployment: it answers 400 for `GET /v1/models` and `/v1/models/{id}` (verified for every configured id), while accepting `max_tokens: 128000` (verified: `xiaomi/mimo-v2.6-pro`, `zhipuai/glm-5.3`, `moonshot/kimi-k3.1-pro`, `tongyi/deepseek-v4.1-flash` all `end_turn`). Its profile declares the cap; no special code path.

The cap is also coupled to the thinking-budget clamp (`budget_tokens < max_tokens`), the native auto-compact reserve, the model-switch lifecycle, the spawn-profile snapshot rule, and the settings card's "saved vs in effect" machinery. The shipped change covers those couplings.

## Decision

### 0. Resolution at a glance

| Topic | Decision |
| --- | --- |
| Request cap source | explicit call → profile per-model override → model fact (listing, else shipped catalog) → profile/global ceiling → 16,384 fallback |
| Model facts | shipped catalog + authenticated `/v1/models` (detail, list fallback), cached last-known-good |
| Discovery absent | the declared tiers answer; no heuristics, no error-driven learning |
| Global default | `config.maxOutputTokens` (128,000), live for running sessions |
| Profile surface | `maxOutputTokens` (ceiling/default) + `modelMaxOutputTokens` (exact-id map) |
| Auto-compact reserve | `min(cap, 20,000)` tokens — NOT a percentage, NOT the full cap |
| Percentage headroom | stays `nativeAutoCompactRatio` (default `0.8` after the [in-turn compaction change](../feature/2026-12-16-native-mid-turn-compaction.md); `nativeAutoCompactHeadroomTokens` default `65536` joins the output reserve); a percentage reserve would algebraically collapse into the ratio |
| Thinking budget | unchanged; `budget_tokens` clamps to `max_tokens − 1` automatically |
| Aux calls | unchanged explicit caps (title/memory/suggestion 1024, progress 64, forks 1024, structured output 16k) |

### 1. Fact sources

**Shipped catalog** (`shared/model-output.ts`): `SHIPPED_MODEL_OUTPUT_TOKENS`, an exact-id table plus the shared hard fallback `DEFAULT_OUTPUT_CAP = 16_384`.

- Values are verified against the reference table DSH ships (pi-ai 1.3.0): 4.5-family ids are 64k, the newer ids 128k; the two `anthropic/`-prefixed routes the app ships are their own entries. Ids the table does not carry (older Claude ids, gateway-prefixed routes) are deliberately absent until a vendor-verified value lands.
- Exact request id only. A gateway prefix (`ppio/pa/claude-opus-4-5`) is a different route; only a profile declaration or a listing fact describes it.
- The catalog is a fallback, never a ceiling: a listing fact outranks it, and a profile override outranks both.

**Endpoint discovery** (`server/providers/native/model-discovery.ts`): `AnthropicModelDiscovery` implements the `NativeModelDiscovery` contract with two operations:

- `retrieve(route)` — `GET {baseUrl}/v1/models/{encodeURIComponent(model)}`, 5 s deadline, 64 KiB body cap, credentials + `anthropic-version: 2023-06-01`, `redirect: 'error'`. A 404/405 surfaces as `DiscoveryFailure` with `status`, which tells the resolver to try the listing. Any other failure (timeout, transport, 401/403/5xx, invalid JSON) is a failed discovery.
- `listing(route)` — `GET {baseUrl}/v1/models`, 5 s deadline, 512 KiB body cap; accepts `{ data: [...] }` or a bare array and matches the exact id.

Decoding is per field and tolerant of the two listing vocabularies:

```ts
contextWindow  = positiveSafeInt(max_input_tokens) ?? positiveSafeInt(context_window)
maxOutputTokens = positiveSafeInt(max_tokens)      ?? positiveSafeInt(max_output_tokens)
```

Each field is validated independently (an invalid field is dropped, not the whole entry); the two fields are never substituted for each other; a response whose `id` names another model is rejected.

**Resolver cache** (`server/providers/native/model-context.ts`): `NativeModelContextResolver` keeps a facts cache with two levels — one `ModelEntry` per `(profile, baseUrl, model)` and one `ListingEntry` per `(profile, baseUrl)` so a listing-less detail surface does not re-fetch the whole list once per model. Both keep the existing 5-minute success TTL, 30-second failure cooldown, single-flight, and last-known-good behavior; the credential scope remains the profile object (a WeakMap key). `resolve(route)` still returns the context window; it now populates both facts. `peekFacts(route)` is the synchronous request-path read, and `prefetch(route)` warms a route without awaiting it (also used by the context-override branch, whose answer does not need the facts).

### 2. Resolution

`shared/model-output.ts` is the pure resolver (the facts shape lives in `shared/model-facts.ts`):

```ts
resolveOutputCap({
  model, profile, globalMaxOutputTokens, facts?, contextWindow?, fallback,
}): { cap, source }   // source: override | listing | catalog | profile | global | fallback
```

Algorithm, highest specificity first:

1. `profile.modelMaxOutputTokens[model]` (positive safe integer) → `override`. Explicit user intent wins over facts; the result is still clamped to the context window.
2. `ceiling = profile.maxOutputTokens ?? config.maxOutputTokens` (the first non-zero value).
3. `facts.maxOutputTokens` from discovery → `listing`; else `SHIPPED_MODEL_OUTPUT_TOKENS[model]` → `catalog`. When found: `min(fact, ceiling ?? fact)`.
4. No fact: `ceiling` → `profile` or `global`.
5. Nothing configured: the hard fallback (16,384).
6. Clamp the result to the resolved context window; the cap is always a positive integer by construction.

Facts and ceilings can only lower a value; nothing here raises a provider-declared maximum. The source is diagnostic only — no caller branches on it.

### 3. Configuration surface

**Schema** (`shared/profile.ts`): `ProviderProfile` gains

- `maxOutputTokens?: number` — the route ceiling/default; absent/0 = follow the global value.
- `modelMaxOutputTokens?: Readonly<Record<string, number>>` — the exact-id override map.

A parallel map rather than a field on `ModelCapabilityDeclaration`: capabilities describe wire behavior with their own issue vocabulary; limits are numbers with a different validation rule, and `modelContextWindows` is the established exact-id-map precedent.

**Validation and coercion** (`server/profiles.ts`): `coerceModelMaxOutputTokens` drops invalid entries independently (positive safe integers only) with a warning; `coerceProfileMaxOutputTokens` treats `0`/absent as inherit and drops an unusable value with a warning; `coerceProfileEntries` carries both, frozen. `modelMaxOutputTokensForModelList` filters template copies to served ids, and `sameModelMaxOutputTokenMaps` is the numeric-map equality used by the save receipt. `server/config.ts` validates the global `maxOutputTokens` as a non-negative safe integer (0 = unset).

**Routes** (`server/routes/profiles.ts`, `server/routes/config-routes.ts`):

- `GET /profiles` projects `globalMaxOutputTokens` beside the listing and the two fields per profile; the config-routes profile listing carries them too.
- `PUT /profiles/:id` applies `maxOutputTokens`/`modelMaxOutputTokens` strictly (positive whole tokens; `null` clears; whole-map replace), and the `changed`/`pending` receipt includes both. An invalid value is a 400, never a silent drop.
- `POST /profiles` templates the profile ceiling and copies only the per-model entries whose ids survive into the new `modelList`.
- `GET /profiles` projects `globalMaxOutputTokens` beside the listing (the settings hint reads it there); the lightweight `GET /config` surface is unchanged.

**Client types** (`src/types/config.ts`, `src/hooks/useProfiles.ts`): the profile mirror carries both fields, and `ProfilesData.globalMaxOutputTokens` exposes the global value from `GET /profiles`.

### 4. Settings UI

`src/components/ProfilesSettingsTab.tsx` renders two controls, both backed by the generic `TokenLimitInput` (parses `64K`/`128K`/plain tokens, commits on Enter/blur, blank removes the setting):

- **Profile card**: a "Default output cap" field above the model list; blank = follow the global value, with the resolved global value in the placeholder and hint.
- **Per model**: an "Output cap" field inside the existing expandable model editor beside the context-window field; blank = follow the next tier, and the hint shows the resolved configured value + source (model default / profile default / global default / fallback) plus the "upper bound, not a reservation" note. Runtime discovery facts are never claimed by the editor, and the hint calls the SAME shared `resolveOutputCap` (with the model's own override removed) so the editor and the request path cannot drift.

A model-id rename migrates the per-model entry; removing a model deletes it; orphan ids outside `modelList` are preserved. Both fields participate in the save payload's whole-map replacement (`null` clears), the dirty state, and the existing apply card's saved-vs-pending sentence. All copy is en/zh dictionary keys.

### 5. Runtime plumbing

- `NativeConfigPort.maxOutputTokens` is a live getter (`server/providers/native-host-adapters.ts`), so a global edit lands on the next request without a respawn.
- `NativeSession.currentOutputCap(model = this.model)` builds the route and calls `resolveOutputCap` with `modelContext.peekFacts(route)`, the spawn profile, the live global, and the settled context window for that model. It logs `output cap model=… cap=… source=… window=…` at debug.
- `defaultStream` uses `req.maxTokens ?? this.currentOutputCap(req.model).cap`. Resolving per REQUEST model (not just the session's current model) keeps a nested runner pinned to another route from inheriting the wrong cap. The request path never awaits discovery: a cold route uses the catalog/declared tiers, and the existing context-usage probe (`getContextUsage`, fired by the manager after spawn and after turns) populates the facts cache for later rounds.
- A model switch re-resolves at call time (`this.model`), so no per-session cap cache can go stale.
- Inherited by every `runTurn` caller without an explicit cap: main turns, subagents, dream turns. Explicit-cap callers are unchanged: forked profiles (1024), structured output (`DEFAULT_MAX_TOKENS`), title/memory (1024), prompt suggestions (1024), subagent progress (64), web-fetch (1024), hook evaluators.
- The thinking budget needs no change: `thinkingBody` already clamps `budget_tokens` to `max_tokens − 1`.

**Deliberately no error-driven learning.** An earlier sketch parsed `max_tokens: X > Y` rejections and silently retried with the corrected cap. Rejected: hidden state, unexplainable wire caps, and a mechanism that exists only for fact-less deployments. A provider rejection already names the allowed maximum; the declared tiers are the supported fix, surfaced by the ordinary turn-error path.

### 6. Auto-compact and thinking coupling

`getContextUsage` used to subtract `DEFAULT_MAX_TOKENS` from the effective window. It now uses

```ts
const outputReserve = min(currentOutputCap().cap, AUTOCOMPACT_MAX_OUTPUT_FLOOR) // 20_000
const autoCompactThreshold = min(
  floor(effectiveWindow × nativeAutoCompactRatio), // ratio default 0.8
  effectiveWindow − outputReserve − nativeAutoCompactHeadroomTokens, // headroom default 65_536; 0 when non-positive
)
```

Why this shape:

- The reserve represents headroom for one reply, not the theoretical maximum a reply could be. `max_tokens` is an upper bound; reserving the full configured cap would make a 200k window with a 128k cap compact at 72k (36% usage).
- `AUTOCOMPACT_MAX_OUTPUT_FLOOR` (20,000) is the same discipline the CLI uses (`window − min(maxOutput, 20000) − …`). At the old 16k cap every existing threshold is byte-identical; a larger cap leaves the trigger where it was up to the 20k ceiling.
- A percentage reserve would be algebraically redundant: `min(ratio·W, W − p·W) = W · min(ratio, 1 − p)`. The percentage knob already exists as `nativeAutoCompactRatio`. The [in-turn compaction change](../feature/2026-12-16-native-mid-turn-compaction.md) adds an absolute headroom knob (`nativeAutoCompactHeadroomTokens`, default 65536) and moves the ratio default to 0.8; the output reserve itself is unchanged.

`getContextUsage` also returns `outputMaxTokens` and `outputCapSource`. Appdebug and the raw usage payload show them; the context composition surfaces (ContextOrb popover / side-panel Context page) do **not** render the cap yet (deferred — see Consequences).

### 7. Observability and live application

- Debug log per resolution: `[native] output cap model=<id> cap=<n> source=<…> window=<n|unknown>`; discovery failures log at debug with the route origin and the failure class.
- `getContextUsage` carries `outputMaxTokens` + `outputCapSource`; `mcp__appdebug__session` shows them inside `contextUsage` without a tool change.
- The global value is live; profile/per-model edits follow the spawn-snapshot rule. `pendingSessionsOnProfile` compares the profile ceiling and the running model's exact-id cap, and the settings card's restart-sessions action applies them. The max-tokens notice remains generic (it does not carry the number).

## Alternatives considered

**Wire `config.maxOutputTokens` straight into the request.** One line, but it breaks models whose maximum is below the global value, gives no per-gateway/per-model control, and leaves the auto-compact reserve, the settings surface, and the spawn-snapshot problem untouched.

**Adaptive 400 learning.** Parse `max_tokens: X > Y` from a rejection, latch Y, retry once transparently. Rejected: hidden state, unexplainable wire caps, and a mechanism that exists only for fact-less deployments. The provider error already names the allowed maximum; a declaration is the honest fix.

**Skip discovery because the active gateway lacks it.** The parochial choice this design avoids: `/v1/models` is part of the protocol the provider targets, it keeps facts current without user edits, and other deployments implement it. Mify's absence is answered by its profile, not by removing the source.

**Guess the catalog from id patterns.** Prefix/substring heuristics on gateway ids are already rejected for capabilities (`shared/model-capability.ts`); output limits have the same route-identity problem.

**Keep 16,384 and add only per-model overrides.** Leaves the incident's cause in place for every route without an override and keeps the user's config inert.

**A per-session cap in the model picker.** DSH does not have one; it multiplies the surface (session field, persistence, wire, fork inheritance, compaction bookkeeping). Global/profile/per-model covers the real need.

**Reserve the full resolved cap in auto-compact.** Guarantees room for the theoretical maximum reply, but a 200k window with a 128k cap compacts at 72k (36% usage), and a 1M window moves 28k earlier. The CLI caps its reserve at 20k for exactly this reason.

**Percentage output reserve.** `min(ratio·W, W − p·W) = W · min(ratio, 1 − p)`: the same degree of freedom as `nativeAutoCompactRatio`, so it would add a second, conflicting percentage control rather than new behavior.

## Testing

- `shared/model-output.test.ts` pins the catalog shape and the no-prefix-derivation rule; `shared/output-cap.test.ts` pins the full precedence/clamp/source matrix. The settings card's follow hint imports the same resolver.
- `server/providers/native/model-discovery.test.ts` covers both fact fields, the listing fallback (object and bare-array bodies), the DSH aliases, per-field invalid drops, the body caps, timeouts, and credential/body redaction. `model-context.test.ts` covers the facts cache, last-known-good, single-flight, `peekFacts`/`prefetch`, and the 404/405 listing fallback with one listing fetch per route.
- `server/providers/native/native-session.test.ts` captures the real `StreamRequest` for every tier (global, profile, per-model, catalog, listing, window clamp), the live-global vs spawn-profile behavior, the fallback, and the auto-compact reserve table (including 1M/200k windows at a 128k cap).
- `server/providers/native/loop.test.ts` and `native-host-frame-adapter.test.ts` pin the max-tokens turn outcome (sticky, thinking-only, error precedence) that this cap feeds.
- `server/profiles.test.ts`, `server/routes/profiles.test.ts`, and `server/session-manager.test.ts` cover coercion, PUT/POST validation and template copies, the changed/pending receipt, and pending output-cap detection.
- `src/components/ProfilesSettingsTab.test.tsx` covers both inputs, the follow hints, rename/remove migration, and the save payload; `TurnMaxTokensNotice.test.tsx` pins the truncation notice.

## Consequences

- **Bought:** the request cap is a real, explainable setting: the shipped catalog covers official routes offline, discovery refines any route that exposes facts, and a profile declaration covers the rest. The 2026-12-08 truncation class is bounded by the cap the user actually intends, while the notice still surfaces any truncation.
- **Cost:** five resolution tiers plus a two-level facts cache. The cap is clamped by the context window and can never exceed a provider-declared fact; a profile edit needs the existing respawn flow, while global edits are live.
- **Documented gap (deliberate):** a fact-less gateway's undeclared route inherits the profile/global value. If the endpoint enforces a lower maximum, the first turn fails visibly with the provider's message naming the allowed maximum; the settings card is the fix. No hidden retry exists.
- **Documented gap (deliberate):** context-window facts are not shipped in this change (user decision, 2026-12-08). A 200k route without discovery or a profile override still reports the 1M fallback; the output cap clamp cannot fix that.
- **Documented gap (deliberate):** the resolved cap/source are available on the full `getContextUsage` payload and appdebug, but the context composition surfaces do not render them yet. Adding that row is a UI change of its own.
- **Documented gap:** the lightweight `GET /config` response does not carry the global cap; the settings hint reads `globalMaxOutputTokens` from `GET /profiles`. The full config's profile listing carries the per-profile fields for completeness.
- **Forward compatibility:** the two profile fields are optional, so old configs load unchanged. The shipped catalog and `DEFAULT_OUTPUT_CAP` are client-safe (the settings hints import them directly).
- **Not changed:** `DEFAULT_MAX_TOKENS` remains the hard fallback and the structured-output explicit cap; aux call caps, the thinking-budget clamp, the context-window resolution, and the auto-compact ratio knob are untouched.