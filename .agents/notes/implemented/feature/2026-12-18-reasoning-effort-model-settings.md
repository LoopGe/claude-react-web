# Agent Note: Per-model reasoning levels in model settings (DSH-style)

Status: implemented

## Problem

The app's reasoning-effort setting was a fixed global ladder, not a property of
the model route:

- `shared/model-capability.ts` kept `effort: readonly EffortLevel[]` inside
  `modelCapabilities[<exact id>]`. A model could only pick a subset of the five
  canonical ids (`low | medium | high | xhigh | max`); it could not declare the
  **API parameter value** each level sends, a display name, or a default level.
  A gateway whose vocabulary differs from the Anthropic ladder (`max: ultra`,
  `off`, `minimal`, custom ids) could not be described without code changes.
- The UI synthesized `DEFAULT_EFFORT_LEVEL = 'high'` on the client, fell back
  to all five levels when a session had no capability report, and showed raw
  lowercase ids. A level the model did not offer was silently omitted at
  request-build time — a silent clamp — and switching models kept a stale
  stored level while the chip still claimed it.
- The model picker and the effort chip were separate entry points with no shared
  model metadata; model settings only offered five toggle chips.

DSH solves this by making reasoning effort **model-owned metadata**: each model
route declares ordered opaque effort levels with wire values and a default,
validation is strict, defaults are materialized before dispatch, and the model
seat carries an Effort sub-pane next to model selection.

## Decision

Adopt the DSH contract inside the existing per-profile model capability model.
Reasoning level ids are opaque strings; the per-profile declaration owns the
offered subset, order, wire value, and default, and every surface resolves that
metadata through the shared resolver.

### 1. Metadata model (`shared/model-capability.ts`)

```ts
export type ReasoningEffortId = string
export type ReasoningWireValue = string | null // null/'' = send no effort field

export interface EffortOption { id: ReasoningEffortId; name: string }
export interface ReasoningEffortOption extends EffortOption { wire: ReasoningWireValue }
export interface ModelReasoning {
  efforts: readonly ReasoningEffortOption[] // declaration order, least → greatest
  defaultEffort?: ReasoningEffortId
}

export interface ModelCapabilityDeclaration {
  thinking?: boolean
  reasoningEfforts?: false | Readonly<Record<ReasoningEffortId, ReasoningWireValue>>
  defaultEffort?: ReasoningEffortId
  fastMode?: boolean
  effort?: readonly ReasoningEffortId[] // legacy read alias, normalized on load/save
}

export interface ModelCapabilities {
  thinking: boolean
  reasoning: ModelReasoning
  fastMode: boolean
  source: 'declared' | 'catalog' | 'default'
}
```

- Level ids are opaque but bounded (`isValidEffortId`: non-empty, safe key
  characters). `off`, `minimal`, `turbo` and arbitrary valid ids are accepted;
  the canonical five survive only as catalog defaults and legacy-migration
  seeds (`CANONICAL_EFFORT_IDS` / `EFFORT_LEVEL_VALUES`).
- Display names derive from the id: canonical ids keep
  `Low / Medium / High / XHigh / Max`, custom ids capitalize the first letter.
- `reasoningEfforts` object key order is display order. A `null` or blank wire
  value means "send no effort field" for that level; a string is sent verbatim
  (trimmed) as the protocol's reasoning field.
- Resolution remains per-field: profile declaration → shipped catalog → fail-soft
  default. `reasoningEfforts: false` declares no levels; absent inherits.
  `defaultEffort` resolves to the declared level when offered, else the catalog
  default when still offered, else undefined.
- Legacy `effort: string[]` arrays normalize to identity maps in array order
  (deduped); `[]` → `false`; the legacy key is never written back. One shared
  normalizer (`normalizeModelCapabilityDeclaration`) is used by the server
  storage path and the settings editor/JSON door.
- `resolveEffortWire(reasoning, requested)` returns the requested level's wire
  when offered; when the request is absent or no longer offered it returns the
  default's wire, else `undefined` — never another offered level. A null wire
  maps to `undefined` (omit the field).
- Shipped catalog: Opus 5 levels, Sonnet 4 levels, Haiku `false`; Opus/Sonnet
  declare `defaultEffort: 'high'`.

### 2. Validation & model settings

- `declarationIssues` (shared by load, write, editor, JSON door) validates id
  shape, non-empty objects, nullable/non-blank wires, offered defaults, and the
  legacy `effort` / `reasoningEfforts` conflict. Load warns and drops; write
  doors refuse atomically with 400.
- Model settings (`Profiles` → model row) replaces the five chips with an
  `Inherit / Custom / None` editor: custom rows have free-form level id and API
  value inputs (blank = send none), Add level / Add Off, delete, duplicate-id
  refusal, and a default-level select visible in both Inherit and Custom modes.
  Row headers show resolved display names plus the default.
- `GET /config` returns the active profile's `modelCapabilities` so the New
  Session dialog resolves model metadata client-side with the shared resolver.
- `GET /profiles` / profile copy / pending-session diffs carry the canonical
  fields (`sameDeclarationMaps` compares normalized fields explicitly).

### 3. Session state, persistence & switching

- `SessionInfo` keeps `effortLevel?: ReasoningEffortId` (explicit intent) and
  projects `effortOptions?: EffortOption[]` / `effortDefault?: ReasoningEffortId`
  from the spawn profile snapshot via `SessionManager.applyCapabilityProjection`.
- A stored `effortLevel` no longer offered is cleared (never aliased) and the
  model default applies. Persistence accepts any valid opaque id.
- `POST /sessions/:id/effort-level` accepts an opaque id or `null`; the route
  shape-checks and the manager refuses unknown/unoffered ids with 400. `null`
  clears the explicit choice. Create-time `effort` is validated against the
  effective (agent-aware) model.
- `NativeSession.setModel` clears the base effort when the base model actually
  changes; agent/preset pinned effort still wins. Agent definitions, presets,
  and session logs accept opaque effort strings (and legacy numeric budgets).
  `supportedModels` reports `reasoning.efforts` ids.

### 4. Wire

- Anthropic writes `output_config.effort = resolveEffortWire(...)`; OpenAI Chat
  writes `reasoning_effort = resolveEffortWire(...)` with no low/medium/high
  clamp. A string wire is sent; null/undefined omits the field; `defaultEffort`
  is materialized when no explicit level exists. Unsupported stored values log
  a warning and fall back to the default/omit rule.
- `off` is orthogonal to the thinking toggle: `off: null` (or blank) sends no
  effort field without touching thinking; gateways needing an explicit value
  declare e.g. `off: 'none'`.

### 5. Client surfaces

- The model seat's effort flyout is the only effort picker; the standalone
  composer effort chip (with its ContextMenu, CSS, and copy keys) was removed.
  The model badge appends the effective level's display name as a readout.
  Default is always listed first in the flyout (no explicit level — the
  model's default applies, even when the model declares a default); choosing
  it posts `{ level: null }`. `Ctrl/⌘+T` cycles the session's level through
  Default + the model's levels and commits immediately; inside the model
  picker it stages the lit model's pick instead. The standalone slider
  (`EffortSlider`) was removed earlier.
- The model seat (`ModelPicker`) is a dropdown anchored above the composer
  model chip (the same portalled popover shell as `AgentPicker`): one flat,
  searchable model list (recents, models, the custom-id row), with the lit
  row showing the level it would run with and a flyout beside the card
  listing Default + that model's levels (plus the lit model's declared
  context window). Picking a level commits model + effort together through
  `POST /sessions/:id/model` (same model → only the effort changes through
  the effort endpoint); picking a row commits the model with its staged level
  when one was stepped, else no explicit level (the model's default applies).
  `←/→` and `Ctrl/⌘+T` step the lit model's level (staged until Enter/click),
  `↑/↓` move the highlight, `Enter` confirms, `Esc` closes. A disabled picker
  (session no longer running) is inert but still dismissable via Escape/outside
  press. The flyout flips left/right and slides inward over the card when
  neither side has room; `.model-picker-seat` widens the card and keeps
  `overflow: visible` for the flyout while the list keeps its own scrollport.
- `NewSessionDialog` derives effort choices from the selected model and resets
  effort to Default on a model change (including preset-driven model changes);
  agent preset/editor effort accepts opaque ids with canonical suggestions and
  display names. zh copy switches 推理强度 → 推理等级.

## Alternatives considered

- **Keep the fixed five-id vocabulary and only add wire values.** Rejected
  during review: DSH's contract is opaque model-owned ids; `off`, `minimal`,
  and custom ids must be declarable. The per-level wire map alone cannot express
  an offered set outside the five ids.
- **Keep transition-only compatibility exports (`ModelCapabilities.effort`,
  `effortLevels`, global ladders).** Rejected after callers migrated: the
  transitional fields were removed once all surfaces read the metadata object;
  only the legacy config `effort` array remains as a read alias.
- **Keep the separate effort chip as the only UI and defer the model seat.**
  Rejected: the approved design requires the model seat in the picker (now a
  flat list + effort flyout). The chip was first kept as a shortcut, then
  removed once the model seat carried the full effort pick — one entry point
  instead of two.
- **Make the model seat a centered modal (opencode's picker).** Tried and
  rejected: the flat list + effort flyout, atomic model+effort commit and
  context-window readout do not need a scrim dialog. The modal replaced the
  composer-anchored dropdown with a centered `<Overlay variant="modal">` and
  added `portalOwnerId` plumbing to the shared overlay just for it; the
  anchored popover carries the same features without the modal chrome.
- **Do not materialize `defaultEffort`.** Rejected: DSH resolves defaults before
  dispatch so the request reflects declared intent; the shipped Claude catalog
  declares `high` to preserve the Anthropic default. Profiles can opt out with
  `reasoningEfforts: false` or a different default.
- **Keep the OpenAI `low/medium/high` clamp.** Rejected: it can send a value
  the model declaration never named; operators declare e.g. `max: 'high'` for
  narrower gateways.
- **Tie `off` to thinking disabled.** Rejected: thinking is already an
  independent control; coupling them gives two controls ownership of one state.
  `off` is an effort level whose wire is blank (or an explicit provider value).
- **Keep the old model-switch carry-over.** Rejected: a route change clears
  the previous model's explicit effort so the new model's default applies,
  removing the silent clamp and stale chip value.

## Consequences

- Settings model rows accept arbitrary opaque ids, API values (blank = omit),
  Add Off, and a default override; the JSON door and PUT refuse the same invalid
  shapes with the shared issue vocabulary. Legacy configs still load and
  re-save canonically.
- Composer/model seat/New Session show exactly the selected model's levels and
  always list Default alongside them (no explicit level — the model's default
  applies); unsupported choices are rejected at entries (400), while stale
  stored values are cleared rather than aliased.
- Anthropic requests for catalog Opus/Sonnet now carry an explicit
  `output_config.effort: 'high'` when no level was chosen; OpenAI-compatible
  gateways receive declared wire values without clamping. `CONFIG.md`
  documents the schema, migration, and the `off`/thinking separation.
- Opaque ids widened session persistence, agent definitions/presets, native
  agent profiles, session-log validation, and the vendored SDK-shaped
  `EffortLevel` type; the model capability resolver remains the single source
  of truth for offered levels, wire values, and defaults.
- Known limitation: the accent emphasis for high levels is keyed to the
  canonical `xhigh`/`max` ids via `data-effort-id`; custom high levels are not
  tinted unless they use those ids. The client shows English display names for
  arbitrary level ids (canonical names stay as shipped).

## Related

- [Declared model capabilities](./2026-12-01-declared-model-capabilities.md) —
  the per-route declaration model this extends; its fixed `effort` array is
  superseded by opaque `reasoningEfforts` + `defaultEffort` (legacy arrays still
  normalize on load).
- [Model capability editor](./2026-12-01-model-capability-editor.md) — the
  settings editor whose effort chips this replaces.
- [Saved and in effect are two different facts](./2026-12-01-capability-save-vs-apply.md)
  — unchanged; reasoning declarations participate in the same pending-session
  diff.
- [Implementation plan](../../../../docs/superpowers/plans/2026-12-18-reasoning-effort-model-settings.md)
  — the staged plan that accompanied this change.
