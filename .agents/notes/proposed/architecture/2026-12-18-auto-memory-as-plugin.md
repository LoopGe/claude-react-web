# Agent Note: Auto-memory as a bundled App Plugin

Status: proposed

## Problem

The native auto-memory loop — store/index, the turn-start `# Memory` prompt section, per-turn recall with the auxiliary selector, dream consolidation, per-session settings, the audit list and the permission-broker root exemption — lives in the native provider and host core. It was written before the App Plugin contribution surface existed, and it is the last large feature that is not a plugin. Only the instruction chain (`CLAUDE.md` via `memorySources`) and the read-only Claude auto-memory store (`memoryStores`) were extracted; see [claude memory plugin](../../implemented/architecture/2026-12-07-claude-memory-plugin.md) and [consolidate Claude compatibility plugins](../../implemented/architecture/2026-12-16-consolidate-claude-compat-plugins.md).

As a result the memory policy (layout, prompts, thresholds, recall selection, consolidation) cannot be replaced or disabled from Plugin Center, and native core/host keep memory-specific modules (`native/memory.ts`, `native/memory-prefilter.ts`, `native/dream.ts`, `native-host-auto-memory.ts`, the `# Memory` overlay renderer, `NativeAutoMemoryPort`, session `memory` settings and routes, SettingsPanel Memory section). The instruction reader (`AGENTS.md`) is a neutral core convention and stays in core — it is not Claude compatibility and must not move into `claude-plugins`; see [native memory loading and behavior](../../implemented/feature/2026-11-27-native-memory-and-behavior.md).

## Proposal

Move the whole auto-memory loop into one bundled, default-installed, neutral App Plugin `plugins/memory/` (`memory.claude-react-web`), default-on like `claude-plugins`, with the mode decision recorded below: the audit store list lives on the plugin's own `session.side` page, and providers follow a single-active-provider model with priority selection and shadowed diagnostics. Core keeps only generic host contribution points and mechanisms (supplement persistence/injection, the `memory/recall` card frame, task manager, permission broker containment, session settings storage/UI, plugin lifecycle).

This supersedes [native auto-memory](../../implemented/feature/2026-11-27-native-auto-memory.md) once shipped. The `AGENTS.md` instruction reader and the `memorySources` pipeline are untouched.

### Plugin shape

- `plugins/memory/` ships a manifest v2 (`crw-plugin.json`), prebuilt `dist/service.mjs` and `dist/client.mjs`, and owns the ported store, recall/prefilter, prompt-section, dream and audit code plus their tests.
- New role permission `memory.provider` (consent: read/write the memory directory, inject prompt context and recall entries, use the session's auxiliary model for recall and launch a background consolidation subagent for the session). No extra `ai.request` / session permissions: the provider callback context carries host-bound `aux` and `launchSubagent` helpers.
- Manifest contributions: `memoryProvider` (`{ id, title, description?, priority? }`, `priority` defaults to 1000; bundled memory uses 100), `sessionSettings` (the three per-session values `autoMemoryEnabled`, `autoMemoryDirectory`, `autoDreamEnabled`), `configuration` (qualified keys `memory.claude-react-web.dreamAfterMs` default 86400000 and `.dreamSessionCount` default 5, edited in Plugin Center), `panels` (`session.side`, id `memory`, title Memory / 记忆) and one `<pluginId>.rpc` `clientData` command for audit reads.
- The audit panel (`MemoryStoreList`/`MemoryFileDialog` equivalents) moves into the plugin's `session.side` page; session Settings keeps only the plugin-declared settings rows. The `system/memory_recall` card renderer stays host-owned; its frame schema does not change (the plugin returns entry paths).

### Host contribution points (plugin API 2.8.0)

**`contributes.memoryProvider` + `ctx.memoryProvider.register(localId, handler)`**

- Registration requires `runtime.service` and `memory.provider`; permission is checked at registration and before every callback, leases are released on deactivate (same pattern as `memorySources`/`memoryStores`).
- Single active provider: among enabled/registered providers pick the lowest `priority`, tie-break by plugin id then provider id; losers register but receive no callbacks and get a `shadowed` diagnostic surfaced on the plugin record. Switching backends = disable/uninstall the bundled `memory` plugin and enable another.
- Handler contract, called by the host memory-loop adapter for a live native session:
  - `resolve({ sessionId, cwd, settings, externalStores, sessionLogsDir }) → { ownDir, readRoots? } | null`. `null` means memory is disabled for the session (no prompt/recall/turn-end call, no broker exemption, no tool containment). `resolve` is also the settings validation point (a throwing resolve rejects a settings write with 400 before it persists) and creates the store directory/index. `externalStores` is the host-resolved `memoryStores` registry output for the cwd; the host appends them to the roots and rejects an `ownDir` inside any external store.
  - `section({ sessionId, cwd, settings, roots, state, signal }) → string | null` — the `# Memory` section for the main-turn system prompt; time-boxed, fail-soft, called at the main-turn head only.
  - `recall({ sessionId, cwd, settings, roots, queryText, readPaths, state, aux, signal }) → { text, entries: { path }[] } | null` — main user turns only. The host persists `text` as a `session/supplement` (model history), emits the `memory/recall` card frame with the returned paths, and updates nothing else; `aux` is bound to the session's auxiliary model (`profile.recapModel || session.model`) and to the `memoryRecall` usage bucket. Failures/timeouts skip the turn silently.
  - `turnEnd({ sessionId, cwd, settings, roots, state, config, launchSubagent })` — fire-and-forget after `turn/end`; the plugin owns thresholds, the per-cwd lease, dream state and its prompt, and launches the consolidation run through `launchSubagent({ prompt, systemSection?, tools, extraRoots?, model?: 'session' | 'aux', label, subagentType?, silentCompletion? })`. The host validates tools and roots (write ⊆ `ownDir`; read ⊆ own + external + declared `readRoots`), runs the nested `runTurn`, records it as a subagent descriptor/background task with `silentCompletion`, and attributes its usage to `dream`.
  - The audit store list and file read are implemented by the plugin's own `<pluginId>.rpc` `sessionRpc` command (direct filesystem access), using the invoking plugin's effective `sessionSettings` from the command context; the host provider contract has no audit callback.
- `state` is a host-held in-memory object per live session: new on resume/clear/fork (surfaced paths/bytes reset), preserved across in-place compact. It is not persisted; dream completion state is persisted by the plugin.
- Time boxes and fail-soft apply everywhere: a slow/failing/throwing provider never fails a user turn and degrades to no section, no recall, or no consolidation.

**`contributes.sessionSettings` + generic per-session settings**

- Declarative schema subset (`boolean` / `string` / `enum` properties with localized title/description/placeholder, a typed default and enum values), similar to `configuration`.
- Persisted on `SessionMeta.pluginSettings[pluginId]` (explicit values only; `null` clears back to the schema default), exposed on `SessionInfo`, carried on fork/clear at the sites that carry `memory` today, and retained on resume.
- `POST /sessions/:id/plugin-settings/:pluginId` validates types, calls the active provider's `resolve` with the candidate settings (with the session's other effective settings), then persists, refreshes live provider roots and broker roots, and returns the session.
- SettingsPanel's General tab renders plugin-declared session settings sections generically; the hardcoded memory block, `memorySupported` capability gate and `panel.memory.*` copy leave the host. No active memory provider → no settings section and no memory loop.
- `SessionCommandContext` gains the invoking plugin's effective `sessionSettings`, so the audit RPC resolves roots without caching callback state.

### Core / host changes

- `server/providers/native/memory.ts`, `memory-prefilter.ts`, `dream.ts` and `server/providers/native-host-auto-memory.ts` move into the plugin (implemented with direct filesystem access via `ctx.paths.stateDir`, host-import-free like the `claude-plugins` memory reader).
- Native provider keeps a neutral per-session `NativeMemoryLoopPort` (`ready()`, `roots()`, `section()`, `recall()`, `turnSettled()`), backed by the host — the memory policy itself lives only in the plugin. The session keeps supplement persistence/queueing, the `memory/recall` frame emission, read tracking (`readPaths` passed to recall), `mainExtraRoots()` (own write; own + external read; subagent turns still get no memory roots) and the turn-end call site.
- `startDreamRun` is generalized into a native-session background-subagent runner exposed via the provider session handle (`launchBackgroundAgent`), used by the memory-provider `launchSubagent` callback; it is not exposed to arbitrary plugins yet (no second consumer).
- Permission broker root exemption reads the active provider's resolved roots instead of `getAutoMemoryRoots` + hardcoded session memory roots: write only `ownDir`, read `ownDir + externalStores + readRoots`; realpath containment, the `dontAsk` opt-out and write isolation stay. `memory-permission.ts` becomes the generic root-exemption helper.
- `SessionManager` drops `setMemorySettings` / memory normalization / `getMemoryStore` / `readMemoryFile` and `/sessions/:id/memory[/file]`; provider root resolution is async at spawn and on session-settings change. `supportsMemory` / `hostAutoMemoryStore` / `SessionInfo.memorySupported` are removed.
- `server/config.ts` loses `nativeDreamAfterMs` / `nativeDreamSessionCount` (moved to plugin configuration).
- `memorySources` (instruction files) and `memoryStores` (read-only external store registry) stay in core; the host passes the resolved external stores to the active memory provider.

### Data and migration

- Own store path stays `<stateDir>/native-memory/<projectSlug(cwd)>/`; no memory-file move. The plugin validates overrides (no `..`, not inside an external store, realpath guard) and creates the directory/index; the host keeps a generic guard that `ownDir` is not inside an external store.
- On load, legacy `SessionMeta.memory` migrates into `pluginSettings['memory.claude-react-web']` (same key names) and is dropped from persistence.
- Legacy `config.json` `nativeDreamAfterMs` / `nativeDreamSessionCount` are migrated once into the plugin configuration keys, then removed from the config schema.
- Dream completion state moves to plugin `ctx.storage` global storage keyed per cwd (host storage has cross-process read-merge-write locks; this also fixes the in-process-only `dream-state.json` serialization); first activation migrates the legacy `native-memory/dream-state.json`. The running per-cwd lease remains process-local (same as today).
- Default install adds `memory` to `DEFAULT_INSTALLED_BUNDLED` (handled-once marker: upgrades install it once, uninstall sticks). Disabling/uninstalling leaves memory files on disk (like `claude-plugins`) and stops the prompt section, recall, dream and broker exemption.

## Alternatives considered

**Keep the memory loop in core and add only a Plugin Center settings/panel shell.** Looks like a plugin without changing ownership; rejected because the user asked for full pluginization and the policy would stay unreplaceable and core-coupled.

**Put `AGENTS.md` into `claude-plugins` or the memory plugin.** Rejected: `AGENTS.md` is a cross-agent neutral convention (`CLAUDE.md` is Claude-specific compatibility). Moving it would make neutral instructions disappear when a Claude-compatibility or memory plugin is disabled. It stays in core.

**Let any plugin register arbitrary turn hooks, prompt sections, and background agents.** A generic event/prompt API was considered; rejected for this change because its only consumer is the memory provider. The provider contract carries `aux`/`launchSubagent` as role-bound capabilities; generalizing plugin hooks/subagents is a separate product/permission decision.

**Multiple active memory providers writing stores simultaneously.** Rejected: several writable stores with several `# Memory` sections and overlapping recall makes prompt ownership ambiguous. Read-only external stores already cover the "merge another store" case via `memoryStores`; full replacement uses the single-active-provider model.

**Keep the audit list inside session Settings instead of a plugin panel.** Would need a generic client mount slot inside the host Settings panel. Rejected in favor of the plugin's own `session.side` page (the existing panel contribution), keeping Settings to declarative rows.

**Keep old `/sessions/:id/memory` routes and core memory modules as fallback.** Rejected per the repository's no-shim rule; migration is data-level only, and the core implementation is deleted once the plugin takes over.

## Acceptance criteria

- With the bundled `memory` plugin enabled, native sessions have parity: `# Memory` prompt section, turn-start recall (`session/supplement` + `memory/recall` card + read-state/budget exclusion), per-cwd dream consolidation (thresholds, lease, failure release/retry, session-log read, write confined to own dir), audit list with own + `memoryStores` read-only entries, and per-session enabled/directory/dream settings — all driven by the plugin.
- Core grep: no memory store/recall/dream/prompt-section policy modules remain in `server/providers/native/` or `server/providers/native-host-*`; only the neutral loop port and generic mechanisms.
- `AGENTS.md` instruction loading and `claude-plugins` `memorySources` / `memoryStores` behavior unchanged.
- Permission broker exemption covers exactly `ownDir` write and `ownDir` + external + `readRoots` read, realpath-guarded, off under `dontAsk` and when the provider is disabled; main-turn tools cannot reach the session-log tree.
- Session settings are generic (`pluginSettings`), rendered from plugin contributions, validated before persistence, carried across fork/clear/resume; legacy `session.memory` and config keys migrate losslessly.
- Disabling/uninstalling the memory plugin (or revoking `memory.provider`) stops all memory effects with no user-turn error and no deletion of memory files; a second enabled provider is shadowed with a diagnostic.
- Plugin Center lists the default-installed `memory` plugin with its configuration form and `session.side` audit page; the `system/memory_recall` card and UsagePanel's `memoryRecall` / `dream` buckets keep working.
- Tests: ported plugin unit tests, host contract tests (priority/shadow, permission revoke, timeouts, roots validation), session-settings storage/UI/migration tests, default-install tests, adapted e2e memory loop test, i18n copy gate, typecheck and lint.

## Risks

- Memory sits on the hot path (every main turn's prompt and recall). A plugin timeout/error must stay fail-soft; the host time boxes and swallowing contract are the guard.
- The cutover touches session lifecycle seams (spawn seed, turn start/end, compact, fork/clear) that were written around the in-core memory state; the `state` object lifetime and tool/broker root refresh must match the old seed/refresh semantics or prompt caching/containment regress.
- The dream run depends on nested subagent machinery and the session-log read root; a generalized background-agent path must preserve descriptor ordering, silent completion, task visibility and failure release.
- Default-install migration runs against existing `native-memory/` stores and `sessions.json`; the migration must be idempotent and leave the store bytes untouched.
- Removing host memory copy and components moves i18n strings into plugin-localized text; the i18n copy gate and dictionary parity must stay green.
- Provider switch/disable changes user-visible behavior (no memory) with no in-chat warning; documented as the same deliberate-uninstall posture as `claude-plugins`.

## Related

- [Native auto-memory](../../implemented/feature/2026-11-27-native-auto-memory.md) — the subsystem this proposal moves into a plugin.
- [Native memory loading and behavior](../../implemented/feature/2026-11-27-native-memory-and-behavior.md) — instruction memory (`AGENTS.md`) that stays in core.
- [Claude memory plugin](../../implemented/architecture/2026-12-07-claude-memory-plugin.md) and [consolidate Claude compatibility plugins](../../implemented/architecture/2026-12-16-consolidate-claude-compat-plugins.md) — the `memorySources`/`memoryStores` precedents and the plugin's read-only Claude store.
- [App plugins](../../../docs/plugins.md) — current contribution surface and desired/runtime model.
