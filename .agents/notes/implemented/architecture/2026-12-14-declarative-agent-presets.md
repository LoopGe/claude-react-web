# Agent Note: Declarative agent presets

Status: implemented

## Problem

Custom agents were stored as an app-owned JSON array (`<stateDir>/agent-definitions.json`).
That shape had no schema validation or per-file diagnostics, no editing story
outside the settings form, and no place for the new product requirement: compose
a new session (persona plus its tool servers, contribution sources, MCP servers
and runtime defaults) from one declarative document. A JSON list is also a poor
review artifact — users cannot read, diff or hand-edit it.

## Decision

### YAML is the writable truth

`<stateDir>/presets/*.yml|*.yaml` — one document per preset — is the user-facing
catalog and the only writable truth (`PresetStore`, `server/preset-store.ts`).
Built-in presets ship as YAML strings in `server/preset-builtins.ts` and are
parsed through the same path, so a shipped preset and a user file cannot drift
in validation. The legacy `agent-definitions.json` is read once, migrated, and
renamed to `agent-definitions.json.migrated` only after every write succeeds.

Each record keeps its raw YAML (the editor saves exactly what the user typed)
and a best-effort document even when parsing failed, so a broken file stays
listable with diagnostics instead of disappearing. Writes are atomic under a
cross-process file lease; a new preset gets a deterministic safe filename, while
an existing hand-named file is repaired in place rather than duplicated.

`PresetStore` implements the existing `AgentStoreReadSurface`. Every valid
record on the active surface is compiled by `compileAgentPreset`
(`shared/agent-preset.ts`) into a `StoredAgentDefinition`, with the preset-only
`composition` block stripped.
Presets have no disabled state: a legacy `enabled: false` in YAML is accepted
and ignored, and `compileAgentPreset` always yields `enabled: true`. `get`,
`list` and `getEnabledDefinitions` (which strips bookkeeping and hooks)
therefore include every valid active preset. Records outside the compiled surface — broken YAML, an unresolvable
`extends`, a duplicate-name loser, a shadowed built-in — are excluded from
`get` / `list` / `getEnabledDefinitions` and therefore from the native provider,
its prompt roster and `POST /sessions` validation; the `/api/presets` catalog
still lists them so the settings UI can show their diagnostics.

`extends` is resolved at read time: agent fields replace wholesale,
`composition.toolServers` merges per key, and `mcpServers` and `thinking`
replace wholesale. Chains hold at most 8 preset levels (7
`extends` edges), with cycle detection, and an unresolvable parent makes the
child invalid.

### Create-time composition

`POST /sessions` accepts an optional `preset` name. The route re-resolves it via
`PresetResolver` (composition references validated against the live catalog
ports), stamps `preset` and `presetRevision` (the SHA-256 of the
raw YAML), and fills only the session fields the body left undefined:
`enabledMcpServers`, `thinking` and `firstPartyTools` (merged preset-first,
body per-key second). An explicit `agent` wins over the preset name; an absent
one falls back to it. Plugin selection (`enabledPlugins`) is deliberately not
a preset field: the only contribution producer today is the Claude plugin
marketplace, so a preset-level plugin subset would reserve a generic option
for one plugin; the new-session dialog keeps that choice session-level. That keeps restart / "New like this"
working after a mid-session persona switch: the copy keeps the live persona and
the preset stays provenance.

Composition happens once, at create. A running session keeps its resolved
tool/MCP set when the user switches personas; the preset is not re-applied.

### Snapshot and resume semantics

The resolved values are persisted in `SessionMeta` (`agent`, `preset`,
`presetRevision`, `mcpServerNames`, `firstPartyTools`, `thinking`, …);
`enabledPlugins` remains a session-level field, not a preset-derived one. Resume, respawn, fork and clear build their options from the
stored meta; none of them resolves the preset file again. Editing or deleting a
preset never changes an existing session (the existing agent drop-guard still
drops an agent name that no longer resolves).

Restart and "New like this" carry the preset name plus their explicit
composition fields. The server re-resolves the name and stamps a fresh
`presetRevision`, but the explicit fields win, so the replacement keeps the
source session's snapshot even if the preset file changed. `presetRevision` is
provenance only — there is deliberately no live comparison against the current
file.

### Why there is no per-session plugin tree

Contribution sources (plugins), first-party tool servers and MCP servers are
global catalogs registered at boot; sessions select subsets by name. A
per-session plugin tree would need its own activation, sandbox, consent and
lifecycle machinery, duplicating the App Plugin model and making tool identity
unstable across resume. A preset is a recipe of references into the one global
catalog, not a bundle of vendored code. The runtime contract is therefore "one
resolved selection per session", not "one plugin installation per session".

### Built-in / custom precedence and repair

Custom presets beat built-ins. A shadowed built-in stays listable as an inactive
record with a warning; two custom files declaring the same name keep the first
in sorted scan order, and the loser stays listable with a duplicate-name
warning. `GET /api/presets` collapses each name onto its active winner and folds
every loser's diagnostics into that row; `GET /api/presets/:name` also resolves
the active winner first, so `PUT` / `DELETE` act on the winning record (or are
refused when it is built-in). Shadowed and duplicate losers are therefore
list-only via the API and must be repaired or deleted on disk. A broken file
whose name has no active winner is addressable by name, and its raw YAML stays
editable so the settings editor can repair that case in place.

### Migration

`PresetStore.load()` runs the one-shot migration before scanning. Each valid
legacy definition becomes a YAML preset with an empty `composition`; names that
already exist (including built-ins) and occupied target paths are skipped, and
the JSON file is renamed only after every write succeeds (a failure leaves it in
place for the next boot). The migration reuses `coerceStoredAgentDefinition`, so
JSON coercion rules are unchanged.

## Known limitations

- **Assets stay global.** Tool servers, contribution sources and MCP servers can
  only be SELECTED per session; a preset cannot ship plugin code, per-preset
  hooks from plugin sources, or an isolated MCP installation. A preset that
  references a name which is later removed from the global catalog fails
  resolution for new sessions (existing sessions keep their snapshot).
- **Duplicate/shadow repair.** A broken custom file whose name collides with a
  healthy built-in makes that name resolve to the built-in: `/presets/:name`
  returns the built-in, `PUT` / `DELETE` answer 403, and `GET /api/presets`
  folds the broken file's diagnostics into the built-in's row. A losing
  duplicate is likewise list-only — `/presets/:name`, `PUT` and `DELETE` all
  resolve the active winner. Both cases must be repaired or deleted on disk;
  only a name with no active winner (for example, the only file for that name
  is broken) resolves to the inactive record so its raw YAML stays editable.
- **No live drift detection.** `presetRevision` records what the YAML looked like
  at create time. A later edit does not mark the session as stale; the composer
  badge shows the live persona and the preset name as provenance, not a diff.
- **Restart omits some legacy choices.** `thinking`, `systemPrompt` and similar
  fields that the restart payload never carried are still not copied; a preset
  can therefore re-supply its own `thinking` on restart even though the source
  session may have diverged.
- **Persona switches do not recompose.** Switching the main-thread agent leaves
  the preset's tool/MCP/source snapshot in place; the preset name remains as
  provenance and the badge makes the difference explicit.

## Alternatives considered

**Keep `agent-definitions.json` and add a `composition` key.** Rejected: no
per-file validation/diagnostics, no readable edit path, and two writers for the
same catalog during rollout.

**Resolve the preset on every resume instead of snapshotting.** Rejected: one
preset edit would silently change every existing session composed from it, and
deleting a preset would make its sessions unresumable. The snapshot is the
contract.

**Build a per-session plugin tree.** Rejected: activation, sandboxing, consent
and cleanup would duplicate the global App Plugin runtime, and tool identity
would drift across resume. Selection-by-name keeps one catalog.

**Store only `presetRevision` (no name).** Rejected: a hash cannot label a
session or explain provenance to the user.

**Reject an explicit `agent` that differs from the preset on create.** This was
the initial Task 7 rule; it makes restart / "New like this" fail with a 400
after a mid-session persona switch, or forces the client to drop either the live
persona or the preset label. Explicit agent winning matches the body-wins rule
used for every other composition field.

**Live hash comparison in the persona badge.** Rejected for now: every panel
would need a live preset catalog read, the chip would churn on unrelated file
edits, and the requirement is provenance, not drift enforcement.

## Consequences

- One editor-friendly file per preset; the settings list/editor/preview and the
  new-session picker all read `/api/presets`, and there is no JSON split-brain.
- Existing sessions are immutable snapshots: preset edits affect only new
  sessions, while restart/new-like-this re-stamp the revision but keep the
  explicit composition.
- The composer persona badge keeps showing the live persona and adds the preset
  name as provenance (with a "differs" wording after a switch); it does not
  claim the session still matches the file.
- Global assets remain the limiting factor for isolation: presets compose a
  selection, they do not package one.
- The legacy JSON is one-way migrated and kept as `.migrated` for recovery and
  manual inspection.