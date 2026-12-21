# Per-model reasoning levels in model settings — implementation plan (revised)

**Status:** implemented across seven local commits on `main` (not pushed).

**Goal:** Replace the fixed global effort ladder with DSH-style per-model
reasoning metadata (opaque offered level ids, display names, API/wire values,
default level) declared in model settings and consumed everywhere the app
gates, displays, or sends reasoning effort, including a two-level model seat.

**Spec:** [.agents/notes/implemented/feature/2026-12-18-reasoning-effort-model-settings.md](../../.agents/notes/implemented/feature/2026-12-18-reasoning-effort-model-settings.md)

## Key decisions

- **Opaque ids:** `ReasoningEffortId = string`; arbitrary valid ids (`off`,
  `minimal`, custom) are declarable. Canonical `low/medium/high/xhigh/max` are
  only catalog seeds and legacy-migration defaults.
- **Declaration shape:** `ModelCapabilityDeclaration.reasoningEfforts?: false |
  Record<id, wire | null>` + `defaultEffort?: id`; legacy `effort: id[]` remains
  a read alias normalized to an identity map in array order.
- **Wire values:** string = sent verbatim (trimmed) in `output_config.effort`
  (Anthropic) / `reasoning_effort` (OpenAI Chat); `null`/blank = omit the effort
  field (off). `off` is orthogonal to the thinking toggle.
- **Defaults:** materialized at request build when the session has no explicit
  choice; the shipped Claude catalog declares `high`.
- **Validation:** strict at entry points (400); stale stored values clear to the
  model default; never clamp/alias to another level.
- **Session flow:** model switch clears explicit session effort; agent/preset
  pinned effort wins; opaque ids flow through persistence, agents, presets,
  native session logs and the SDK-shaped `EffortLevel` type.
- **UI:** model settings edits per-model levels/API values/default; New Session
  derives choices from the selected model; composer model seat gets a DSH-style
  root Model/Effort menu with an Effort pane; the standalone effort chip remains
  as a shortcut using the same session metadata.

## Steps / commits

1. **Shared contract** (`027f5d4b`): opaque `ReasoningEffortId`, `ReasoningWireValue`,
   `ModelReasoning`/`EffortOption`, catalog + resolver + `resolveEffortWire`,
   validation issues, legacy normalization.
2. **Model settings** (`0a8f02ca`): profile canonicalization via shared
   `normalizeModelCapabilityDeclaration`; Inherit/Custom/None reasoning-levels
   editor (free-form ids, API values, Add Off, duplicate guard, default select
   in Inherit/Custom); i18n + CONFIG.md.
3. **Session + wire** (`94b3768e`): `effortOptions`/`effortDefault` projection,
   strict set/create validation (null clears), stale clear on switch, opaque
   persistence/agents/presets, native model-switch clear, Anthropic/OpenAI wire
   mappings, default materialization, remove OpenAI clamp, widen SDK-shaped
   effort types. (Provider/wire work was folded into this commit.)
4. **Provider test updates** (`a4811a37`): default materialization expectations
   and test model capabilities for agent-profile e2e.
5. **Client surfaces** (`3f06fd3b`): composer shortcut chip/slider, New Session
   model-derived effort + reset, agent preset free-text id control, `GET /config`
   modelCapabilities, remove `effortLevels`/global ladder constants, zh copy.
6. **Model seat** (`f8004f39`): two-level Model/Effort menu in `ModelPicker`,
   effort pane with Default row only when no default, model · effort trigger,
   focus/arrow navigation, pane-aware positioning; standalone chip retained.
7. **Docs + gates** (this commit): Agent Note, plan doc, cross-links, final
   verification.

## Verification

- Targeted vitest suites: shared capability resolver; profile/settings editor;
  session manager/routes/persistence; Anthropic/OpenAI wire builders; native
  session/agent profile e2e; New Session/EffortSlider/ModelPicker/AgentPreset.
- Gates: `npm run typecheck`, `npm run lint`, `npm run verify:agent-notes`,
  `npm run verify:i18n-copy`, focused tests, `npm run build`.
- Known limitation: high-level accent emphasis is keyed to canonical
  `xhigh`/`max` via `data-effort-id`; custom high ids are not tinted.
