# Agent Note: Claude plugin compatibility as an App Plugin

Status: implemented

## Problem

The host still owns Claude plugin-marketplace compatibility: `server/mp-store.ts`,
`server/session-contributions/claude/`, the `/mp/*` routes, `marketplace-tools`,
and the client marketplace UI all know `.claude-plugin` / `plugin@marketplace`.
The approved direction is that the main project stays Claude-agnostic and the
compatibility ships as the default-installed `claude-plugins` App Plugin.

The blocking question was where a plugin may inject agent-visible content.
`ContributionRegistry` already defines the neutral payload (skill, command,
agent, hook, MCP server) and its own comment names "later an app plugin" as the
intended producer, but the public plugin API exposed no registration path.

## Decision

Expose the registry through `ctx.contributions` and a manifest family:

- Manifest v2 `contributes.contributionSources: { id, title, description?, kinds, priority? }`
  requires `runtime.service` and the new `agent.contributions` permission.
- Every registered source id must start with `<pluginId>:<familyId>:`; the host
  supplies `trust: 'third-party'`, the collision priority, and the kind
  allowlist from the manifest. A source cannot widen its own trust or kinds.
- Registration asserts the permission once, and every `list()`/`describe()`
  re-asserts it; a revoked grant stops the next turn.
- The host wraps `list()` in a 5 s timeout (10 s cap). Composition now fetches
  all selected sources in parallel and merges in priority order, so the pass is
  bounded by the slowest source, not the sum.
- `ContributionRegistry.batch` / `batchAsync` coalesce the one-source-per-bundle
  registration burst into one live-session fan-out. `SessionManager` debounces
  the fan-out (250 ms) and reloads every live session; dormant sessions read the
  fresh snapshot on spawn.
- Selection stays opaque: the existing `enabledPlugins` session field remains
  the carrier, and the new generic routes
  (`/api/contribution-sources`, `/api/sessions/:id/contribution-sources/*`)
  replace the Claude-specific `/mp/enabled-plugins` and
  `/sessions/:id/plugins/*` surfaces in Phase 2.

Phase 1 deliberately leaves the legacy Claude paths working: the native
contribution port still derives its sources from `mp-store`, and the client
still calls the old routes. Switching the client before the Claude sources are
registered through the new seam would empty the plugin pickers.

Phase 2 moves `mp-store`, the Claude source adapter, the marketplace UI, and
`marketplace-tools` into `plugins/claude-plugins`, deletes the legacy modules,
and switches the client to the generic catalog. The session `enabledPlugins`
field survives as an opaque selection list.

The cutover branch implements that end state: `plugins/claude-plugins/` owns
the store/parser/ops/scanning source, registers `marketplace-tools` and the
per-plugin contribution sources, and contributes a plain-DOM settings page
(rendered inside Plugin Center) for marketplace management. Core keeps only
the neutral registry/catalog routes; the client plugin pickers read
`/api/contribution-sources`. Known deferred items: the desktop web-import
pre-screen no longer offers marketplaces at all — the enumeration/POST fields
and the UI section were removed (credentials + MCP only), and a stale
`marketplaces.json` no longer counts as importable content; if marketplace
import returns, it must come from `claude-plugins`, not core. `crw marketplace`
was removed without the generic `crw plugin command` replacement; and the
`@plugin:` envelope block uses the descriptor's identity/description/MCP names
(no per-plugin skills/ships scan).

The Claude read-only auto-memory store follows the same rule: core's auto-memory
port resolves the writable own store plus every plugin-provided
`contributes.memoryStores` directory, and the audit panel renders each store's
manifest title. The bundled `claude-plugins` plugin supplies
`~/.claude/projects/<slug>/memory` and its localized title (through its memory
switch; originally the standalone `claude-memory` plugin). Core no longer
imports `claudeConfigDir` or a Claude-named slug for memory; the shared
`projectSlug` names the encoding neutrally, and the override write-isolation
guard rejects any external store directory rather than a Claude config dir.
Turning the memory switch off or uninstalling the plugin removes the store row; the own store and AGENTS.md remain.

## Phase 4 final state

The final sweep removed the dead CLI-transcript re-exports from
`server/compat/claude-compat.ts` (the native fallbacks that still locate CLI
JSONL files are pinned by the guard test's allowlist), pinned the core files
that still import `claude-config-dir` directly as an explicit allowlist, fixed
the bundled-plugin roster (`claude-plugins` was missing from
`BUNDLED_PLUGIN_IDS`, which failed the catalog test and marked its contribution
sources as installed rather than bundled), synced
`@claude-react-web/plugin-api` to 2.3.0 and the bundled catalog
entries (a new catalog test now pins entry versions to the plugin manifests), and restored the plugin-api README (a 2.2 commit had globally
replaced `t` with `h`, breaking every link). Assistant-facing tool-status copy
now says "the assistant" instead of "Claude".

The remaining Claude CLI compatibility is deliberately confined to one seam
(`server/claude-config-dir.ts` + `server/compat/claude-compat.ts`) and its
call sites:

- MCP import (`/mcp-config/claude-import`) — needs a host-side setup-importer
  API that does not exist yet (the former setup prefill endpoint
  `/config/claude-defaults` was removed);
- the user skills root (`~/.claude/skills`) — changing it would move existing
  users' skills;
- custom `.claude/commands` discovery — moving it to a contribution source would
  rename every slash command (`/<plugin>:<name>`), so the neutral core keeps a
  host-supplied `commandsUserRoot`;
- the opt-in `claudeHooksPath` settings-file hooks bridge;
- the `claude.projects` transcript root for the bundled `claude-plugins`
  transcript importer (originally `claude-adoption`) and the native
  transcript-reader fallbacks.

These are documented gaps, not marketplace/memory knowledge leaking back into
core: core names Claude only where it still talks to the CLI's files on the
user's behalf.

On 2026-12-24 the last Claude-plugin-specific core UI surface was removed: the
session-settings Plugins tab (`PluginCard`, `pluginGroups`, the vendored `Plugin`
shape, `pluginTagOf` description-tag detection, the `(plugin) ` description
prefix native skill rows emitted, and the `CommandPicker` plugin grouping) is
gone. It had been a dead Claude-SDK shape on native — `reloadPlugins` returns
`{ skills }`, and native qualifies contributed names as `namespace:name` instead
of tagging descriptions — so every skill and agent fell into one "Built-in"
group. Global marketplace management stays in the `claude-plugins` Plugin Center
settings page, creation-time per-session selection stays in `NewSessionDialog`
over the generic `/contribution-sources` catalog, and the neutral contribution
registry, catalog routes, and `enabledPlugins` selection tokens stay. This
supersedes the settings plugins-tab gate recorded in the
[native capability gating projection](../feature/2026-11-26-native-gating-projection.md)
and the [native default flip](../feature/2026-11-27-native-default-flip.md).

## Alternatives considered

**Keep compatibility in core but hide it behind a setting.** Rejected: the
goal is a Claude-agnostic core, and a setting leaves the format knowledge in
`server/`.

**Generic marketplace core + format-adapter plugins.** Viable but keeps a
marketplace subsystem in core and adds a second plugin API (format adapters).
Full extraction has one owner (the plugin owns the store and the sources) and
a cleaner end state.

**Compose source payloads sequentially.** Simpler, but one slow plugin source
would add its full timeout to every turn. Parallel fetch + ordered merge keeps
first-wins dedupe and the conflict report deterministic.

## Consequences

- The three Claude compatibility plugins were later folded into one
  `claude-plugins` plugin with per-capability configuration switches; see
  [consolidate Claude compatibility plugins](2026-12-16-consolidate-claude-compat-plugins.md).
- The cutover shipped: `claude-plugins` owns the marketplace store, parser,
  ops, contribution sources, `marketplace-tools`, and the Plugin Center settings
  page. Uninstalling it removes the marketplace capability and its agent
  contributions without affecting the App Plugin marketplace, MCP, or
  `AGENTS.md` memory.
- `agent.contributions` is a published, long-lived API (`packages/plugin-api`,
  `plugin-testkit`, `schemas/app-plugin-v2.json`); it must stay stable.
- An App Plugin can change the agent surface (commands/agents/hooks/MCP). The
  permission is consent UX, not a sandbox; the trust model is unchanged.
- `ctx.contributions` is server-only; client-only manifests cannot declare it.
- A hung source costs up to the timeout on a turn start; the per-source timeout
  bounds it but does not cancel the underlying work (no cancellation contract
  yet).
- Phase 1 shipped one release before its production consumer, so the API was
  documented as available only after Phase 2 landed.
- The remaining Claude CLI compatibility list is in "Phase 4 final state"; moving
  those surfaces needs new plugin APIs or would change user-visible identifiers.