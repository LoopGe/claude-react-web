# Agent Note: Auto-memory as a bundled App Plugin

Status: implemented

## Problem

The native auto-memory loop — store/index, the turn-start `# Memory` prompt section, per-turn recall with the auxiliary selector, dream consolidation, per-session settings, the audit list and the permission-broker root exemption — lived in the native provider and host core. It was written before the App Plugin contribution surface existed, and it is the last large feature that is not a plugin. Only the instruction chain (`CLAUDE.md` via `memorySources`) and the read-only Claude auto-memory store (`memoryStores`) were extracted; see [claude memory plugin](../architecture/2026-12-07-claude-memory-plugin.md) and [consolidate Claude compatibility plugins](../architecture/2026-12-16-consolidate-claude-compat-plugins.md).

As a result the memory policy (layout, prompts, thresholds, recall selection, consolidation) could not be replaced or disabled from Plugin Center, and native core/host kept memory-specific modules (`native/memory.ts`, `native/memory-prefilter.ts`, `native/dream.ts`, `native-host-auto-memory.ts`, the `# Memory` overlay renderer, `NativeAutoMemoryPort`, session `memory` settings and routes, SettingsPanel Memory section, `nativeDreamAfterMs` / `nativeDreamSessionCount` in config). The instruction reader (`AGENTS.md`) is a neutral core convention and stays in core — it is not Claude compatibility and must not move into `claude-plugins`; see [native memory loading and behavior](../feature/2026-11-27-native-memory-and-behavior.md).

The plugin API exposed no way to own this loop: `memorySources` only feeds instruction files, `memoryStores` is read-only external storage, and the available client surfaces are plugin-level settings pages, panels and session-scoped commands — none of them can contribute a system-prompt section, inject a turn-start recall, run turn-end work, receive writable roots or carry per-session settings.

## Decision

The whole auto-memory loop now lives in one bundled, default-installed, neutral App Plugin `plugins/memory/` (`memory.claude-react-web`), default-on like `claude-plugins`, with the mode decision recorded below: the audit store list lives on the plugin's own `session.side` page, and providers follow a single-active-provider model with priority selection and shadowed diagnostics. Core keeps only generic host contribution points and mechanisms (supplement persistence/injection, the `memory/recall` card frame, task manager, permission broker containment, session settings storage/UI, plugin lifecycle).

This supersedes [native auto-memory](../feature/2026-11-27-native-auto-memory.md). The `AGENTS.md` instruction reader and the `memorySources` pipeline are untouched.

The work landed in plugin API `2.8.0` (main was at `2.7.0` when this shipped).

### Plugin shape

- `plugins/memory/` ships a manifest v2 (`crw-plugin.json`, `engines.pluginApi: ^2.8.0`), prebuilt `dist/service.mjs` and `dist/client.mjs`, and owns the ported store, recall/prefilter, prompt-section, dream and audit code plus their tests.
- New role permission `memory.provider` (consent: read/write the memory directory, inject prompt context and recall entries, use the session's auxiliary model for recall and launch a background consolidation subagent for the session). No extra `ai.request` / session permissions: the provider callback context carries host-bound `aux` and `launchSubagent` helpers.
- Manifest contributions: `memoryProvider` (`{ id, title, description?, priority? }`, `priority` defaults to 1000; bundled memory uses 100), `sessionSettings` (the three per-session values `autoMemoryEnabled`, `autoMemoryDirectory`, `autoDreamEnabled`), `configuration` (qualified keys `memory.claude-react-web.dreamAfterMs` default 86400000 and `.dreamSessionCount` default 5, edited in Plugin Center), `panels` (`session.side`, id `memory`, title Memory / 记忆) and one `<pluginId>.rpc` `clientData` command for audit reads.
- The audit panel (`MemoryStoreList`/`MemoryFileDialog` equivalents) lives on the plugin's `session.side` page (self-contained bilingual client, `sessionRpc` ops `audit` / `file`); session Settings keeps only the plugin-declared settings rows. The `system/memory_recall` card renderer stays host-owned; its frame schema does not change (the plugin returns entry paths).

### Host contribution points (plugin API 2.8.0)

Four design rules bound every addition:

- **Role-bound capabilities, not generic hooks.** The only consumer is the memory loop, so the surface is a `memoryProvider` role plus a declarative `sessionSettings` schema — not a general prompt-section / turn-hook / background-agent plugin API. Generalizing those is a separate product/permission decision (see Alternatives).
- **Host owns durable state and UI, the plugin owns policy and storage.** The host persists supplements, emits the recall card, tracks read paths, holds live-session state, enforces root containment and records background tasks. The plugin decides layout, prompts, thresholds, selection and consolidation.
- **Hot-path fail-soft.** Every provider callback is time-boxed and swallows errors: a slow, failing or revoked provider degrades to no section, no recall, or no consolidation, and never fails the user turn.
- **Plugin code is trusted, permissions are consent UX.** The enforced boundaries are manifest gating, permission re-checks before every callback, host root validation with realpath containment, and the subagent tool allowlist — not a sandbox.

Contribution points and their host consumers:

| Surface | Declaration | Runtime binding | Permission | Host consumer |
| --- | --- | --- | --- | --- |
| `memoryProvider` | `contributes.memoryProvider` (singular) | `ctx.memoryProvider.register(localId, handler)` | `memory.provider` | `MemoryProviderRegistry` + `server/memory-providers/host-memory-loop.ts`; native `NativeMemoryLoopPort` (provider handle `ProviderMemoryLoopPort`); permission broker |
| `sessionSettings` | `contributes.sessionSettings[]` | declared only | none (plugin must be enabled) | generic Session Settings rows (`src/components/settings/PluginSessionSettings.tsx`), `SessionMeta.pluginSettings`, `POST /api/sessions/:id/plugin-settings/:pluginId`, `SessionCommandContext.sessionSettings` |
| `configuration` | `contributes.configuration` (existing) | `ctx.config.get()` | none | Plugin Center config form; dream thresholds |

#### `contributes.memoryProvider` + `ctx.memoryProvider.register`

- Singular per plugin (`{ id, title, description?, priority? }`). Requires `runtime.service` and `memory.provider`.
- Registration is manifest-gated (local id or qualified `<pluginId>.<id>` must match the declaration), asserts `memory.provider` at registration, and returns a lease disposed on deactivate — the `memorySources` / `memoryStores` precedent.
- The registry entry exposes `assertAllowed`, and the host re-checks the permission before every callback (and on every sync roots lookup), so revoking the grant stops the next callback/roots read rather than waiting for deactivation.
- **Single active provider.** Among enabled, registered providers the host picks the lowest `priority`, tie-broken by plugin id then provider id (`server/memory-providers/registry.ts`). Other registered providers stay registered but receive no callbacks and get a `shadowed` diagnostic surfaced on their Plugin Center record. Switching backends = disable/uninstall the active provider and enable another.
- Selection is dynamic: when the active provider changes (deactivate, reload, permission revoke, another plugin activating with a better priority), a live session re-resolves roots lazily and fails closed to `null` until the fresh resolve settles.

#### Handler contract

Called by the host memory-loop adapter (`server/memory-providers/host-memory-loop.ts`) for a live native session:

```ts
interface PluginMemoryProviderHandler {
  resolve(input: {
    sessionId: string
    cwd: string
    settings: Record<string, unknown>
    externalStores: Array<{ id: string; title: LocalizedText; dir: string }>
    sessionLogsDir: string
  }): { ownDir: string; readRoots?: string[] } | null | Promise<{ ownDir: string; readRoots?: string[] } | null>
  section(input: SessionContext & { signal: AbortSignal }): string | null | Promise<string | null>
  recall(input: SessionContext & {
    queryText: string
    readPaths: readonly string[]
    aux: { request(req: AuxRequest): Promise<string> }
    signal: AbortSignal
  }): { text: string; entries: Array<{ path: string }> } | null | Promise<{ text: string; entries: Array<{ path: string }> } | null>
  turnEnd(input: SessionContext & {
    config: Record<string, unknown>
    launchSubagent(req: SubagentRequest): Promise<{ runId: string; settled: Promise<{ isError: boolean; text: string }> }>
  }): void | Promise<void>
}

// SessionContext = { sessionId, cwd, settings, roots: { ownDir, externalStores, readRoots }, state }
```

- **`resolve`** returns the session's writable root plus any extra read-only roots, or `null` when memory is disabled for the session (no prompt section, recall, turn-end call, broker exemption or tool containment). It is also the settings validation point: the host calls it with candidate settings before a session-settings write persists and rejects the write with 400 when it throws. It is the provider's place to create the store directory/index. `externalStores` is the host-resolved `memoryStores` registry output for the cwd.
- **`section`** returns the prompt section for the main-turn system prompt; the host places it in the generic prompt-slot location (`# Memory` is the bundled plugin's own heading, not a core string). Called at the main-turn head only, never for subagent turns.
- **`recall`** runs at the head of a main user turn only and may return `null`. The host persists `text` as a `session/supplement` (model history), emits the `memory/recall` card frame from `entries`, and passes the model-read paths the host tracked (`readPaths`) for already-read exclusion. `aux` is bound to the session's auxiliary model (`profile.recapModel ?? session.model`) and its usage is accounted under the `memoryRecall` bucket. The host does not persist provider-chosen read state; the plugin keeps any budget/cursor in `state`.
- **`turnEnd`** runs fire-and-forget after `turn/end`. The plugin owns thresholds, the per-cwd single-flight lease, dream state and its prompt, and starts consolidation through `launchSubagent`:
  `{ prompt, systemSection?, tools, extraRoots?: { read?, write? }, model?: 'session' | 'aux', label, subagentType?, silentCompletion? }`. The host validates the request (tool allowlist; `write` ⊆ `ownDir`; `read` ⊆ own + external + provider `readRoots`), runs the nested `runTurn`, records it as a subagent descriptor/background task with `silentCompletion`, and attributes its usage to the `dream` bucket. Failure/timeout logs and releases; it never surfaces into the user turn.
- **`state`** is a host-held in-memory object per live session: new on resume/clear/fork (surfaced paths/bytes reset), preserved across in-place compact, not persisted. Dream completion state is persisted by the plugin (`ctx.storage`).
- A settings `resolve` returning an `ownDir` that is relative/blank, inside an external store, or a `readRoots` entry that is not an absolute path is rejected by the host; only existing external-store directories are surfaced.

#### Host-owned loop seam

- The native provider keeps a neutral per-session `NativeMemoryLoopPort` (`ready()`, `roots()`, `section(signal)`, `recall(input)`, `turnSettled()`; `server/providers/native/ports.ts`), passed through the provider session handle as the structurally identical `ProviderMemoryLoopPort` (`CreateSessionOptions.memoryLoop`, `server/providers/types.ts`) and backed by the host memory-loop adapter. The session calls it only at the existing turn-start/turn-end points; the memory policy itself lives only in the plugin.
- The session keeps supplement persistence/queueing, the `memory/recall` frame emission, read tracking for main-turn tool reads under the provider roots, `mainExtraRoots()` (own write; own + external read; provider `readRoots` are broker-exemption only and stay outside main-thread tool containment) and the turn-end call site. Subagent turns still get no memory roots.
- `launchBackgroundAgentRun` (`server/providers/native/background-agent.ts`) is the native-session background-subagent runner exposed through the provider session handle as `launchBackgroundAgent(req)`; the `turnEnd` `launchSubagent` helper is the provider-bound entry point. It is not exposed to arbitrary plugins yet (no second consumer).
- The permission broker reads a generic live root view (`session.memoryAccess?.()`) instead of core-derived `session.memoryRoots` + `getAutoMemoryRoots()` + hardcoded `SessionMeta.memory` flags. It returns `null` when no provider is active, the provider is disabled, its permission was revoked, or `resolve` returned no roots. `memory-permission.ts` is the generic root-exemption helper (realpath containment; write only inside `own`; `dontAsk` opt-out; write isolation).
- Root resolution is async at spawn and on session-settings change. A monotonic resolve token ensures a stale in-flight resolve never overwrites roots from a newer validation or re-seed, and sync consumers fail closed to `null` until a fresh resolve settles.

#### Time boxes, failure posture, invalidation

- `resolve`: 5000 ms budget (`MEMORY_RESOLVE_TIMEOUT_MS`). `section` / `recall` and each `aux.request`: 2000 ms budget (`MEMORY_CALLBACK_TIMEOUT_MS`). Every callback receives an `AbortSignal` that aborts on turn abort or deadline; the host races the promise, so a provider that ignores the signal still cannot stall the turn.
- Any thrown error, rejection, deadline, malformed return value or revoked permission degrades to the neutral result for that callback (`null` roots / no section / no recall / no consolidation) with a host log line. None is surfaced as a user-turn error.
- Deactivation/uninstall disposes the provider lease; the next callback and sync root lookup see no active provider. A reload replaces the entry, so in-flight callbacks from the old generation check provider identity and stop.

#### `contributes.sessionSettings` + generic per-session settings

- Declarative schema subset (`boolean` / `string` / `enum` properties with localized `title` / `description` / `placeholder`, a typed `default` and enum values), similar to `configuration`. Grouped in sections with localized `title` / `description`; property keys are plugin-local.
- Persisted on `SessionMeta.pluginSettings[pluginId]` (explicit values only; `null` clears back to the schema default), exposed on `SessionInfo`, carried across fork/clear at the sites that previously carried `memory`, and retained on resume. Only validated explicit values survive.
- `POST /api/sessions/:id/plugin-settings/:pluginId` validates the partial patch against the declared schema (unknown keys, type mismatches, invalid enum values, control characters, strings over 4096 characters → 400), then calls the active memory provider's `resolve` with the candidate settings (merged with the session's other effective settings) before persisting; a throwing `resolve` rejects the write with 400 and leaves the record untouched. On success the loop has cached the freshly resolved roots so the broker and tool containment update immediately, and the route returns `{ session }`.
- SettingsPanel's General tab renders plugin-declared session settings sections generically from each enabled/compatible plugin's resolved contributions (`PluginSessionSettingsSections`), with effective defaults, one-click switches, reset links and synced commit drafts; the hardcoded memory block, `memorySupported` capability gate and `panel.memory.*` copy leave the host. No contributing plugin → no settings section; no active memory provider → no memory loop. Sections declared with `location: 'panel'` are omitted from General: since plugin API 2.12 the bundled memory plugin renders its own section inside the Memory `session.side` page via the host-rendered panel settings primitives (`host.ui.settingsGroup` / `settingsRow` / `switch` / `textField` / `linkButton`), the live `PluginPanelViewContext.sessionSettings` getters and `host.updateSessionSettings`; validation, defaults, `SessionCommandContext.sessionSettings` and shadowed-provider suppression are unchanged. See [panel settings primitives](2026-12-27-panel-settings-primitives.md).
- `SessionCommandContext` gains the invoking plugin's effective `sessionSettings` (defaults + validated overrides). The audit `sessionRpc` command uses them together with the plugin's last validated roots to compute the store view.

### Core / host changes

- `server/providers/native/memory.ts`, `memory-prefilter.ts`, `dream.ts` and `server/providers/native-host-auto-memory.ts` move into the plugin (implemented with direct filesystem access via `ctx.paths.stateDir`, host-import-free like the `claude-plugins` memory reader).
- `NativeAutoMemoryPort` is removed from `server/providers/native/ports.ts`; `NativeMemoryPort` (instruction memory) and `memorySources` stay.
- `SessionManager` drops `setMemorySettings` / memory normalization / `mirrorMemorySettings` / `refreshMemoryRoots` / `getMemoryStore` / `readMemoryFile` and `/sessions/:id/memory[/file]`; `supportsMemory` / `hostAutoMemoryStore` / `SessionInfo.memorySupported` / `SessionMemorySettings` are removed. The spawn seed, settings mirror, fork / clear carrying and live root refresh are replaced by the host memory-loop adapter and generic `pluginSettings`.
- `server/config.ts` loses `nativeDreamAfterMs` / `nativeDreamSessionCount` (moved to plugin configuration).
- The 2026-12-22 session-state split (`server/session-turn.ts`, `session-usage-compaction.ts`, `session-context-usage.ts`) owns the turn start/end and compaction seams; the memory-loop port attaches where the session controller owns turn boundaries and stays provider-neutral.
- New host modules: `server/memory-providers/registry.ts` (active selection and shadow diagnostics), `server/memory-providers/host-memory-loop.ts` (callback time boxes, root validation, state, aux/usage binding, subagent launch, broker access view), `server/app-plugins/runtime-v2/memory-provider.ts` (`ctx.memoryProvider` binding), `shared/app-plugins/memory-provider.ts` (shared handler contract), `shared/app-plugins/session-settings.ts` (schema validation, effective settings), `server/app-plugins/memory-config-migration.ts` (legacy config migration).
- Manifest/schema surface: `PluginContributions` gains `memoryProvider` and `sessionSettings`; `AppPluginPermission` gains `memory.provider`; `schemas/app-plugin-v2.json` and the authoring SDK (`packages/plugin-api`, `packages/plugin-testkit`) expose the new types and a memory-provider test helper; `docs/plugin-api/memory-provider.md` documents the contract.
- `memorySources` (instruction files) and `memoryStores` (read-only external store registry) stay in core; the host passes the resolved external stores to the active memory provider.

### Data and migration

- Own store path stays `<stateDir>/native-memory/<projectSlug(cwd)>/`; no memory-file move. The plugin validates overrides (no `..`, not inside an external store, realpath guard) and creates the directory/index; the host keeps the generic guard that `ownDir` is not inside an external store.
- On load, legacy `SessionMeta.memory` migrates into `pluginSettings['memory.claude-react-web']` (same key names) and is dropped from persistence (`server/session-meta.ts`). A legacy *relative* `autoMemoryDirectory` (previously resolved against the server process cwd) is now rejected by the plugin's `resolve` — fail-closed: memory stays off for that session until the override is reset or made absolute (or `~/…`).
- Legacy `config.json` `nativeDreamAfterMs` / `nativeDreamSessionCount` are migrated once into the plugin configuration file (`<stateDir>/app-plugins/data/memory.claude-react-web/config.json`) on boot, then removed from `config.json` (`server/app-plugins/memory-config-migration.ts`).
- Dream completion state moves to plugin `ctx.storage` global storage keyed per cwd (host storage has cross-process read-merge-write locks; this also fixes the in-process-only `dream-state.json` serialization); first activation migrates the legacy `native-memory/dream-state.json`. The running per-cwd lease remains process-local (same as today).
- Default install adds `memory` to `DEFAULT_INSTALLED_BUNDLED` (handled-once marker: upgrades install it once, uninstall sticks). Disabling/uninstalling leaves memory files on disk (like `claude-plugins`) and stops the prompt section, recall, dream and broker exemption.

## Alternatives considered

**Keep the memory loop in core and add only a Plugin Center settings/panel shell.** Looks like a plugin without changing ownership; rejected because the user asked for full pluginization and the policy would stay unreplaceable and core-coupled.

**Put `AGENTS.md` into `claude-plugins` or the memory plugin.** Rejected: `AGENTS.md` is a cross-agent neutral convention (`CLAUDE.md` is Claude-specific compatibility). Moving it would make neutral instructions disappear when a Claude-compatibility or memory plugin is disabled. It stays in core.

**Let any plugin register arbitrary turn hooks, prompt sections, and background agents.** A generic event/prompt API was considered; rejected for this change because its only consumer is the memory provider. The provider contract carries `aux`/`launchSubagent` as role-bound capabilities; generalizing plugin hooks/subagents is a separate product/permission decision.

**Multiple active memory providers writing stores simultaneously.** Rejected: several writable stores with several `# Memory` sections and overlapping recall makes prompt ownership ambiguous. Read-only external stores already cover the "merge another store" case via `memoryStores`; full replacement uses the single-active-provider model.

**Expose a writable `memoryStores` variant instead of a provider role.** Rejected: a writable external store gives the plugin no prompt/recall/turn-end voice, so the policy still has to live in core. Roots and loop ownership belong to the same role.

**Keep the audit list inside session Settings instead of a plugin panel.** Would need a generic client mount slot inside the host Settings panel. Rejected in favor of the plugin's own `session.side` page (the existing panel contribution), keeping Settings to declarative rows.

**Keep old `/sessions/:id/memory` routes and core memory modules as fallback.** Rejected per the repository's no-shim rule; migration is data-level only, and the core implementation is deleted once the plugin takes over.

## Verification

- With the bundled `memory` plugin enabled, native sessions have parity: `# Memory` prompt section, turn-start recall (`session/supplement` + `memory/recall` card + read-state/budget exclusion), per-cwd dream consolidation (thresholds, lease, failure release/retry, session-log read, write confined to own dir), audit list with own + `memoryStores` read-only entries, and per-session enabled/directory/dream settings — all driven by the plugin.
- Core grep: no memory store/recall/dream/prompt-section policy modules remain in `server/providers/native/` or `server/providers/native-host-*`; only the neutral loop port and generic mechanisms.
- `AGENTS.md` instruction loading and `claude-plugins` `memorySources` / `memoryStores` behavior unchanged.
- Permission broker exemption covers exactly `ownDir` write and `ownDir` + external + `readRoots` read, realpath-guarded, off under `dontAsk` and when the provider is disabled; main-turn tools cannot reach the session-log tree.
- Session settings are generic (`pluginSettings`), rendered from plugin contributions, validated before persistence, carried across fork/clear/resume; legacy `session.memory` and config keys migrate losslessly.
- Disabling/uninstalling the memory plugin (or revoking `memory.provider`) stops all memory effects with no user-turn error and no deletion of memory files; a second enabled provider is shadowed with a diagnostic.
- Plugin Center lists the default-installed `memory` plugin with its configuration form and `session.side` audit page; the `system/memory_recall` card and UsagePanel's `memoryRecall` / `dream` buckets keep working.
- Tests: ported plugin unit tests, host contract tests (priority/shadow, permission revoke, timeouts, roots validation), session-settings storage/UI/migration tests, default-install tests, adapted e2e memory loop test, i18n copy gate, typecheck and lint.

## Consequences

- Memory sits on the hot path (every main turn's prompt and recall). A plugin timeout/error must stay fail-soft; the host time boxes and swallowing contract are the guard.
- The cutover touches session lifecycle seams (spawn seed, turn start/end, compact, fork/clear) that recent refactors moved into turn/usage controllers; the `state` object lifetime, provider-identity invalidation and tool/broker root refresh must match the old seed/refresh semantics or prompt caching/containment regress.
- The dream run depends on nested subagent machinery and the session-log read root; a generalized background-agent path must preserve descriptor ordering, silent completion, task visibility and failure release.
- The broker exemption is now driven by plugin-returned roots, so root validation must stay realpath-based and fail closed; otherwise a malicious or buggy provider could widen the auto-approval surface beyond its own store. The subagent launcher likewise rejects tools outside the allowlist and roots beyond `write ⊆ ownDir` / `read ⊆ provider roots`.
- Default-install migration runs against existing `native-memory/` stores and `sessions.json`; the migration must be idempotent and leave the store bytes untouched.
- Removing host memory copy and components moves i18n strings into plugin-localized text; the i18n copy gate and dictionary parity must stay green.
- Provider switch/disable changes user-visible behavior (no memory) with no in-chat warning; documented as the same deliberate-uninstall posture as `claude-plugins`.

## Related

- [Native auto-memory](../feature/2026-11-27-native-auto-memory.md) — the subsystem this decision moves into a plugin.
- [Native memory loading and behavior](../feature/2026-11-27-native-memory-and-behavior.md) — instruction memory (`AGENTS.md`) that stays in core.
- [Read-only auto-memory audit surface](../feature/2026-12-03-native-memory-audit.md), [auto-memory index refresh at the main-turn head](../feature/2026-12-03-native-memory-index-refresh.md) and [deterministic lexical prefilter for memory recall](../feature/2026-12-03-native-memory-recall-prefilter.md) — the in-core audit/index/prefilter behavior that now lives in the bundled plugin.
- [Claude memory plugin](../architecture/2026-12-07-claude-memory-plugin.md) and [consolidate Claude compatibility plugins](../architecture/2026-12-16-consolidate-claude-compat-plugins.md) — the `memorySources`/`memoryStores` precedents and the plugin's read-only Claude store.
- [App plugins](../../../docs/plugins.md) — current contribution surface and desired/runtime model.
- [Memory provider contract](../../../../docs/plugin-api/memory-provider.md) — the published plugin API contract.
