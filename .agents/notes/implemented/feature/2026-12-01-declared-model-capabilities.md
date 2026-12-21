# Agent Note: Declared model capabilities (Phase 5)

Status: implemented

## Problem

Three pure functions classified a route's thinking / effort / fast-mode support
from a **substring of the model id**. Behind gateways a configured id carries a
provider prefix (`ppio/pa/claude-opus-4-8`) and says nothing about the route, so:

- a non-Claude reasoning route was classified `thinking: false` — the client
  chip was hidden AND the request gate stripped `thinking`, so it was
  unreachable even for a user who knew the endpoint supported it;
- four decision points (spawn projection, model-switch projection, the model
  report, the wire gate) agreed only because they called the same function. Any
  future divergence would have made both the chip and the wire wrong, with no
  test pinning them together.

## Decision

Capability is **declared per exact route**, resolved in three tiers, per field:

1. `profiles[].modelCapabilities[<exact id>]` — the operator's declaration;
2. `SHIPPED_MODEL_CAPABILITIES` — a static, exact-id table of the Claude routes
   this app ships and documents (so the default `modelList` needs no config);
3. the fail-soft route default: `thinking: false`, `effort: []`, `fastMode: false`.

Resolution is synchronous (declarations are static facts — no discovery, TTL or
cache) and happens **once per request** in `native-session.streamFor`, the single
funnel every native request (main round, subagent, fork, hook) passes through.
`StreamRequest.capabilities` is required, so the compiler forces every producer
to carry the resolved set; `buildRequestBody` never reads `model` to decide.

The session projection (`SessionManager.applyCapabilityProjection`) resolves the
same fact from the session's **spawn profile OBJECT** (`Session.spawnProfile`,
the very object `NativeSession.profile` holds) + `model`. Resolving a fresh
`effectiveProfileFor(profileId)` instead would read the LIVE config, and a
config edit or a deferred profile pin replaces those objects — the chip would
then advertise capabilities the running handle's wire gate strips. The
projection is written by spawn, `applyModelDerivedState` (model switch) and
`respawnInPlace` (which re-stamps the spawn profile), so the chip and the wire
move together and never one before the other. Same rule as `auxTargetFor`:
mirror the PROCESS, not the pin.

## Alternatives considered

- **Default `thinking: true` for undeclared routes** (the original plan's
  direction). It converts a *silent* misclassification into a *mid-turn 400*:
  this app's users are almost entirely behind gateways, where an unexpected
  `thinking` field is far more likely to be rejected than ignored, and a 400
  kills the turn while a hidden chip is a one-line config fix. `apiError` also
  has no 400-classification to make the failure legible. Fail-soft won.
- **Two tiers, no catalog.** The shipped `DEFAULTS.modelList` is three Claude
  ids; without a catalog the default install regresses (Sonnet loses its 4-level
  effort, Opus its 5-level ladder, Haiku starts sending `thinking` and 400s). A
  catalog of *exact ids* is not the same thing as guessing from a substring.
- **Keyword/prefix matching as a transitional fallback.** It would keep
  gateway-prefixed Claude users working, but it is the pattern being removed and
  it cannot be deleted without the same visible change later. The change is
  documented instead: a prefixed id is a different route and must be declared.
- **Strict load-time validation.** Contradicts the established coercion
  discipline (`coerceModelContextWindows`): load never blocks. Malformed entries
  are dropped with a warning; strictness belongs at write doors.

## Consequences

- Always-on-thinking routes 400 on `thinking: {type:'disabled'}`, which the
  suggestion/progress forks now state unconditionally (the wire gate drops it
  only when the route did not declare thinking). A `forceAdaptiveThinking` /
  `acceptsThinkingDisabled` wire fact is a scheduled follow-up; today the fork's
  silent-failure contract absorbs it.
- Declarations are not transferred by web import: a declaration is a route's
  wire behavior on one endpoint, and the importing machine's gateway is a
  different route. Context windows (a model fact) still travel.
- Editing declarations was config-file only when this shipped; a Settings editor
  now exists ([Phase 6](2026-12-01-model-capability-editor.md)). `modelContextWindows`
  still has no editor.
- A declaration edit reaches a LIVE session only on its next respawn. Until then
  the chip and the wire both keep the spawn-time answer — deliberately, so they
  cannot disagree; `respawnInPlace` re-projects when it re-stamps the profile.
- **The deferred-pin window is a known hybrid on the MODEL axis.**
  `setProfile(id, B, 'deferred')` moves `s.model` to B's default immediately while
  the handle keeps running A's model, so the projection resolves
  (spawnProfile A, model B) and the wire resolves (A, the handle's live model).
  The profile axis is exact; the model axis is not, for that window only. It is
  the same spawn-boundary semantics the deferred pin already has for credentials
  (`auxTargetFor` mirrors the process), and it closes on the respawn. Making the
  chip read the handle's live model would need a new handle method — a follow-up,
  not a silent guess.
- The fail-soft default means an undeclared gateway route that DOES reason is
  still hidden until declared. That is the accepted trade (see Alternatives):
  a one-line config fix instead of a mid-turn 400.

## Related

- [Native-only provider removal](../architecture/2026-11-30-native-only-provider-removal.md)
  — the parent decision; this closes its last open work item (the keyword
  classifier). Supersedes the `opus` / `sonnet` substring table
  (`server/effort-capability.ts`, deleted).
- [Phase 5 plan](../../../../docs/superpowers/plans/2026-12-01-phase5-declared-model-capabilities.md)
  — the staged plan this record answers.
- [Per-model reasoning levels in model settings](2026-12-18-reasoning-effort-model-settings.md)
  — supersedes the fixed `effort` array with opaque `reasoningEfforts` + `defaultEffort`;
  legacy `effort` arrays still normalize on load.
