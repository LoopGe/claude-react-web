# Session contribution sources — design

Date: 2026-12-02
Status: Phase A+B+C implemented, Phase D pending
Supersedes: the Claude-shaped seam described in
`2026-11-25-native-plugin-skill-discovery-design.md` (G1/G3/G4 keep their
behavior; this design replaces the seam they ride on).

## Problem

Session injection currently has **two** entry points, both shaped around one
producer:

- `NativeSkillPort.listSkills(cwd, enabledPlugins)` — user/project skills plus
  Claude marketplace plugin skills (`server/providers/native/ports.ts:123-130`).
- `NativePluginPort.listContributions(enabledPlugins)` — commands/agents/hooks/
  MCP from the same marketplace store (`ports.ts:161-182`).

Both take `enabledPlugins`, a string[] of `plugin@marketplace` keys that exists
only because the Claude settings model uses that shape. `key` is that same
compound string, `dir` assumes "one plugin = one directory", and skills live on
the *other* port. A second producer — an app plugin contributing agents, a
team/account preset, a different bundle format — would need a third path and a
fourth naming convention. That is the refactor we are pre-empting.

Two facts make this cheap to fix now rather than later:

1. No provider consumes Claude plugin **directories** any more: `server/providers`
   has no `claude` provider, `Options.plugins` survives only in comments and a
   fake test provider. The `.claude-plugin` format is parsed entirely host-side
   inside the Claude adapter directory.
2. There is exactly **one** implementation of `NativePluginPort`
   (`server/providers/native-host-adapters.ts:172`) and its consumers are three
   call sites in `native-session.ts` (`:2553`, `:4801`, `:4973`). Replacing the
   seam costs one adapter plus those three sites.

## Goals

- **G1 — One seam.** Session content injection has exactly one entry point: a
  contribution source registry. No injectable content travels on a second port.
- **G2 — Neutral identity.** A source is addressed by an opaque, namespaced
  `sourceId`. Core never splits on `@`, never reads `enabledPlugins`, never
  assumes a directory.
- **G3 — All five kinds in one payload.** skills, commands, agents, hooks and
  MCP servers are delivered together, so a source cannot be "half supported"
  depending on which port it implements.
- **G4 — Core owns arbitration.** Ordering, namespacing, dedupe, conflict errors
  and trust gating stay in core. Sources supply data; they never receive a
  session handle.
- **G5 — Provenance.** Every delivered item carries its `sourceId` so the UI can
  group by origin and errors can be attributed.
- **G6 — No behavior change today.** Claude marketplace contributions stay
  byte-identical: same skills, same command/agent names, same hook merge order,
  same MCP "user wins" rule.

## Non-goals and anti-goals

- **Not a plugin runtime API yet.** The host API that lets an app plugin
  *register* a source (`ctx.contributions`) is designed here but lands only
  when a second producer exists. Until then the registry has one built-in
  source: the Claude marketplace adapter.
- **Not a sandbox.** Sources are in-process (`runtime-v2/runner.ts` already says
  "trust boundary, not a sandbox"). Trust tiers gate *what* a source may
  contribute, not *whether* its code is isolated.
- **Not a rewrite of the Claude parser.** `marketplace-parser.ts`,
  `contributions.ts`/`skills.ts` internals, `mp-store.ts` persistence and the
  toggle routes keep working; they are re-expressed behind the adapter.
- **Not per-item enable/disable.** Selection stays per source. Per-command
  policy already exists elsewhere and is out of scope.
- **Not a new client API.** The client keeps calling
  `applyFlagSettings({ enabledPlugins })`; the session translates that dict into
  source activation internally (see "Compatibility").

## Data model (Phase A, implemented)

New shared types in `shared/session-contributions/types.ts` (host-free, importable
from `server/providers/native/**`):

```ts
export type ContributionKind = 'skill' | 'command' | 'agent' | 'hook' | 'mcpServer'

/** One activated-or-not producer of session content. */
export interface ContributionSource {
  /** Opaque, namespaced: 'claude-marketplace:foo/bar', 'app-plugin:translator'. */
  id: string
  trust: 'core' | 'first-party' | 'third-party'
  /** Lower wins a collision; equal priority keeps registration order. */
  priority: number
  /** Kinds this source may emit; composition rejects anything undeclared. */
  kinds: readonly ContributionKind[]
  /** Resolve the current payload. Called on spawn, reload and toggle. */
  list(query: SourceQuery): Promise<SourcePayload>
}

export interface SourceQuery {
  sessionId: string
  cwd: string
  providerId: string
}

export interface SourcePayload {
  /** Prefix authority for commands/agents, read FRESH by the source (a plugin's
   *  manifest name), never a catalog guess. */
  namespace: string
  skills?: SkillRecord[]
  commands?: ContributionCommand[]
  agents?: StoredAgentDefinition[]
  hooks?: SessionHooksConfig
  mcpServers?: Record<string, unknown>
  errors?: ContributionError[]
}

export interface ContributionCommand {
  name: string            // bare; may carry the source's own subdir namespace
  description: string
  argumentHint: string
  body: string
}
```

`SkillRecord`, `StoredAgentDefinition`, `SessionHooksConfig` and the MCP server
map are reused as-is — they are already the host-side models the catalog
consumes, so a source never re-encodes a skill or an agent into a second dialect.
Skills arrive already named `<namespace>:<skill>` (the loader owns that derivation);
commands and agents arrive bare and are qualified as `<namespace>:<name>` by
composition.

Composition output (`server/session-contributions/compose.ts`) is the flat,
already-arbitrated `SessionContributionSnapshot`: `skills`, `commands`
(`ComposedCommand` with `sourceId` + `namespace`), `agents` (`ComposedAgent`),
merged `hooks`, first-wins `mcpServers` (null-prototype), and `errors` carrying
`sourceId`.

## Registry and composition

`server/session-contributions/registry.ts`:

```ts
class ContributionRegistry {
  register(source: ContributionSource): () => void
  setActive(sessionId: string | null, sourceId: string, active: boolean): void
  isActive(sessionId: string, sourceId: string): boolean
  activeEntries(sessionId: string): ContributionEntry[]
  snapshot(query: SourceQuery): Promise<SessionContributionSnapshot>
  clearSession(sessionId: string): void
  onChange(listener: (sourceIds: readonly string[]) => void): () => void
  notify(sourceIds: readonly string[]): void
}
```

- Activation is `(sessionId | null, sourceId) → boolean`, with `null` meaning
  the global default and `undefined` the source being ACTIVE. Adapters register
  only the sources that are currently enabled, then disable the ones the user
  turned off; a disabled source contributes nothing without being unregistered.
- `register` is the only way content enters. It notifies on registration and
  disposal, and `setActive` notifies too: state mutations fan out as part of the
  call, so no caller can forget the push. Trust is RECORDED now and enforced at
  host-API registration (Phase D), where the registrant identity is known;
  composition consumes the declared trust but cannot verify it on its own.
- `onChange` + `notify` is the single live-update fan-out. Today's
  `applyPluginToggleToLiveSessions` becomes `registry.setActive(...)` alone, and
  the session listener re-pulls and `applyFlagSettings` the fresh snapshot
  through the same plumbing it uses now. `notify` remains for external changes
  (a marketplace refresh that re-scanned a source in place).

`server/session-contributions/compose.ts`:

1. Drop sources whose payload emits a kind outside `source.kinds` (error, not
   silent).
2. Qualify names: `skill`, `command`, `agent` become `<namespace>:<name>`.
   Namespaces are allocated by core; a source cannot claim another's.
3. Dedupe: skills by realpath, commands/agents by qualified name, MCP servers by
   server name (user config wins), hooks concatenated in ascending `priority`
   within the same event.
4. Conflict on the same qualified name from two sources: keep the lower
   `priority`, record a `ContributionError` for the loser. Never silently
   overwrite.
5. Return a `SessionContributionSnapshot` — a flat, already-arbitrated payload.

## Port replacement

`server/providers/native/ports.ts`:

```ts
export interface NativeContributionPort {
  /** Already composed: no plugin@marketplace logic reaches the core. */
  list(query: SourceQuery): Promise<SessionContributionSnapshot>
}
```

- `NativeHostPorts.plugin` is deleted; `contribution?: NativeContributionPort`
  takes its place (absent = empty snapshot, same degradation contract).
- `NativeSkillPort.listSkills(cwd)` loses its second argument. Plugin skills
  arrive in `snapshot.skills`; `NativeSkillCatalog` appends them after the
  user/project roots and dedupes by realpath, exactly as it does today for the
  plugin roots it currently receives.
- `native-session.ts:2553` becomes `contributionPort.list({ sessionId, cwd,
  providerId })`; the command-surface commit, `commandsReady` gate (`:4801`) and
  the toggle path (`:4973`) keep their shape. `:4973`'s "enumerate all keys"
  becomes `registry.activeSourceIds(sessionId)`.
- The two merge helpers `mergePluginHooks` / `mergePluginMcpServers` stay in
  `native-session.ts`, but now merge *snapshot* hooks/MCP with the user's
  settings-file hooks and user MCP map. They no longer know about plugins.

## Claude adapter

`server/session-contributions/claude/source.ts` wraps the Claude loaders in the
same directory (`contributions.ts`, `skills.ts`):

- One source **per enabled plugin entry**, id `claude-marketplace:<marketplace>/<plugin>`,
  namespace = plugin name, trust `third-party`, kinds = all five.
- `list()` delegates to `listClaudePluginContributions` for that one entry, and
  to `listClaudePluginSkills` for its skills. Parsing, containment checks, module
  refusal, and error kinds are unchanged.
- The marketplace store, clone layout and `enabledPlugins` persistence stay.
  The adapter derives initial activation from `store.getEnabledPluginEntries()`;
  the toggle route calls `registry.setActive` instead of pushing a raw dict to
  sessions.
- Manager invalidation (`refresh`, `remove`, plugin version change) calls
  `registry.invalidate(sourceIds)`.

This is where the `.claude-plugin` format knowledge lives. Moving it into an app
plugin later is a file move plus `ctx.contributions.registerSource(...)`; core
never learns the format.

## Host API (designed now, shipped with the second producer)

```ts
// Extends the runtime-v2 ctx.
contributions: {
  /** Registers a source; returns a disposer. Requires `sessions.contribute`. */
  registerSource(source: SourceContribution): () => void
  /** Re-pull after the plugin's own state changed. */
  invalidate(): Promise<void>
}
```

Two permissions, split by blast radius:

- `sessions.contribute` — skills, commands, agents (data only).
- `sessions.contribute.execute` — hooks and MCP servers (these run commands).
  A source declaring either kind without this permission is rejected at
  registration, not at composition time.

Default install stays first-party only and needs a persisted tombstone, as
established earlier: an uninstalled default plugin must not resurrect its source.

## Compatibility

- Client and routes keep `applyFlagSettings({ enabledPlugins: {key: bool} })`.
  `NativeSession` translates the dict: `key` → source id through the adapter's
  key map, then `registry.setActive`. No client migration.
- `enabledPlugins` in `marketplaces.json` stays the persisted Claude-side truth;
  the registry's activation map is derived, not duplicated, for Claude sources.
- `GET /api/mp/enabled-plugins` stays for the plugin picker. A generic
  `GET /api/session-contributions/sources` can wait for the second producer.

## Migration plan

**Phase A — types, registry, adapter (no behavior change).**
Implemented 2026-12-02: `shared/session-contributions/types.ts`,
`server/session-contributions/registry.ts`, `compose.ts` and `claude/`
(`source.ts` — originally `claude-marketplace.ts` — plus the moved loaders).
Sixteen unit tests cover ordering, qualification, collision, kind refusal, skill
realpath dedupe, hook/MCP merge, hostile MCP names, activation overrides and
listener fan-out. Nothing calls the registry yet; `npm run typecheck` and the
three new test files are green. Exit gate: typecheck + new tests green.

**Phase B — swap the ports.**
Implemented 2026-12-02: `ports.plugin` → `ports.contribution`
(`NativeContributionPort.list(query)` + `listSelectionTokens()`), and
`NativeSkillPort.listSkills(cwd, contributed)` — the plugin half now arrives as
composed `SkillRecord`s, with the writable-root realpath dedupe still host-side.
`native-session.ts` owns ONE contribution load per spawn/reload (`contributionReady`,
generation-fenced) that both the skill and command readers await; every
projection (skills / commands / agents / hooks / MCP / errors) commits from that
snapshot. The host port re-derives the Claude sources on every call, so a live
marketplace add/remove/toggle is visible to `reloadSkills` without a provider
restart. Per-session pinning stays a client-compatible `{pluginKey: bool}` map
translated to `SourceQuery.selection` (opaque tokens; `selectionKey` on the
source). `pluginAgentDefs`/`pluginCommandRows` now project composed data and no
longer arbitrate collisions — composition does. `PluginContributions` and
friends left `ports.ts` with the port swap; Phase C moved the loader and deleted
those shapes. Exit gate: typecheck, ESLint, and the Claude adapter tests,
`agent-lookup`, `native-session`, `session-manager`,
`session-manager-skills`, `e2e-plugin-parity` green.

**Phase C — the Claude adapter owns its format (implemented).**
`server/session-contributions/claude/` now holds `source.ts` (marketplace → source
projection), `contributions.ts` (commands/agents/hooks/MCP scanner) and
`skills.ts` (skill scanner), with tests beside them. `PluginContributions`,
`PluginCommand` and `PluginContributionError` are deleted: the per-plugin record
is the adapter-local `ClaudePluginContribution`, and its `commands`/`errors` use
the shared `ContributionCommand`/`ContributionError`. `.claude-plugin` manifest
constants and `plugin@marketplace` splitting exist only inside this directory.
`server/session-manager-skills.ts` still calls `listClaudePluginSkills` for
dynamic-disable overrides — that is compat translation (session state → contributed
skill names), not core. Exit gate: no `@` splitting outside the Claude adapter
(the marketplace store's own key parser excepted), no `enabledPlugins` outside
the adapter and compat translation.

**Phase D — app-plugin host API (only when a second producer exists).**
`ctx.contributions.*`, the two permissions, default-install tombstone. Migrate
the Claude adapter into a bundled app plugin if the cost/benefit still holds.

## Risks

- **Two catalog legs.** Plugin skills currently load through
  `NativeSkillCatalog`'s plugin roots. Merging them into the snapshot touches
  skill dedupe and `/` command grouping; parity tests must assert identical
  qualified names and identical realpath dedupe against user/project skills.
- **Hook merge order.** Today "earlier plugin wins" per event. The priority
  model must reproduce that order for the Claude adapter, or hooks silently
  change behavior.
- **Toggle latency.** Moving the toggle to `setActive + invalidate` adds one
  registry hop; `e2e-plugin-parity.test.ts` covers live enable/disable on a
  pinned session and must stay green.
- **Registry churn.** One source per plugin entry means refresh/remove
  unregisters and re-registers several sources; `invalidate` must batch, not
  reload once per source.

## Decisions (resolved 2026-12-02)

1. **Source granularity — one source per plugin entry.** Activation, toggling and
   invalidation all operate on a single plugin's source id. A marketplace is not
   a unit of selection.
2. **Permission split — two permissions now.** `sessions.contribute` covers
   skills/commands/agents; `sessions.contribute.execute` covers hooks and MCP
   servers. Registration rejects a source that declares an execute-kind without
   the second permission.
3. **Phase C timing — immediately after Phase B.** `PluginContributions`,
   `PluginCommand` and `PluginContributionError` are deleted from `ports.ts` in
   the same change series that swaps the port; `.claude-plugin` parsing moves
   under the adapter.

