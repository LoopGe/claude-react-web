# Memory provider (plugin API 2.8.0)

> Status: introduced in the 2.8.0 contract (manifest contributions,
> permission, `ctx.memoryProvider` registration, single-active provider
> selection and shadowed diagnostics, and generic per-session `sessionSettings`
> persistence/UI/command context). The host memory-loop adapter
> (`server/memory-providers/host-memory-loop.ts`) and the default-installed
> bundled `plugins/memory` plugin (`memory.claude-react-web`) implement and
> consume the handler contract.

A plugin that declares `contributes.memoryProvider` owns the session memory
loop: the memory store and index, the `# Memory` prompt section, turn-start
recall, and turn-end consolidation. The host keeps the generic mechanisms —
durable `session/supplement` injection, the `system/memory_recall` card, the
permission broker's root exemption, the task manager and the background
subagent runner — and calls the registered provider for a live native session.

## Manifest

```json
{
  "permissions": ["memory.provider"],
  "runtime": { "service": "dist/service.mjs" },
  "contributes": {
    "memoryProvider": {
      "id": "auto-memory",
      "title": { "en": "Auto-memory", "zh": "自动记忆" },
      "description": "Learned memory store, recall and consolidation",
      "priority": 100
    },
    "sessionSettings": [
      {
        "id": "memory",
        "title": { "en": "Memory", "zh": "记忆" },
        "properties": [
          { "key": "autoMemoryEnabled", "type": "boolean", "title": "Auto-memory", "default": true }
        ]
      }
    ],
    "configuration": { "properties": [] }
  }
}
```

- `memoryProvider` is singular per plugin and requires `runtime.service` plus
  the `memory.provider` permission. `priority` is optional (default 1000,
  lower wins).
- `sessionSettings` declares per-session settings sections (localized
  `title` / `description` / `placeholder`, typed `default`, `enum` values,
  optional `location`: `settings` default or `panel`). Property keys are
  plugin-local and unique within their section.
- `configuration` properties keep the existing plugin-configuration shape
  (qualified keys); `ctx.config.get()` returns them.

## Registration

```ts
export default {
  activate(ctx) {
    const lease = ctx.memoryProvider.register('auto-memory', handler)
    ctx.effect(() => () => lease.dispose())
  },
}
```

The local id (or the qualified `<pluginId>.auto-memory`) must match the
manifest declaration. Registration asserts `memory.provider`; the registered
entry exposes `assertAllowed` so the host re-checks the permission before every
callback. A lease is released when the plugin deactivates.

### Single active provider

Among enabled, registered providers the host activates exactly one: the
lowest `priority`, tie-broken by plugin id then provider id. Other providers
stay registered but receive no callbacks and their Plugin Center record gets a
`shadowed` diagnostic. To switch backends, disable/uninstall the active
provider plugin and enable the alternative.

## Handler contract

```ts
interface PluginMemoryProviderHandler {
  resolve(input: {
    sessionId: string
    cwd: string
    settings: Record<string, unknown>
    externalStores: Array<{ id: string; title: LocalizedText; dir: string }>
    sessionLogsDir: string
  }): MemoryProviderRoots | null | Promise<MemoryProviderRoots | null>

  section(input: {
    sessionId: string; cwd: string
    settings: Record<string, unknown>
    roots: MemoryProviderRootsView
    state: Record<string, unknown>
    signal: AbortSignal
  }): string | null | Promise<string | null>

  recall(input: {
    sessionId: string; cwd: string
    settings: Record<string, unknown>
    roots: MemoryProviderRootsView
    state: Record<string, unknown>
    queryText: string
    readPaths: readonly string[]
    aux: { request(req: { purpose: string; system: string; userContent: string; maxTokens?: number; signal?: AbortSignal }): Promise<string> }
    signal: AbortSignal
  }): { text: string; entries: Array<{ path: string }> } | null | Promise<...>

  turnEnd(input: {
    sessionId: string; cwd: string
    settings: Record<string, unknown>
    roots: MemoryProviderRootsView
    state: Record<string, unknown>
    config: Record<string, unknown>
    launchSubagent(req: PluginMemoryProviderSubagentRequest): Promise<{
      runId: string
      settled: Promise<{ isError: boolean; text: string }>
    }>
  }): void | Promise<void>
}
```

- `resolve` returns `{ ownDir, readRoots? }`, or `null` when the session has
  memory disabled. It is also the
  settings validation point: throwing rejects a session-settings write before
  it persists. The host combines `ownDir` and
  `externalStores` (from `memoryStores` plugins) into `roots`, rejects an
  `ownDir` inside an external store, and grants the permission broker only the
  roots returned here: writes inside `ownDir`, reads inside `ownDir`, the
  external stores and `readRoots`.
- `section` returns the `# Memory` prompt section for main turns; it is
  time-boxed and fail-soft.
- `recall` runs at the main user turn head and may return `null` to skip the
  turn. The host persists `text` as a `session/supplement` (wrapped into model
  history) and emits the `system/memory_recall` card from `entries`. `aux` uses
  the session's auxiliary model and is accounted under `memoryRecall`.
- `turnEnd` runs fire-and-forget after turn/end. `launchSubagent` starts a
  bounded background subagent in the session (tool allowlist, `extraRoots`,
  `model: 'aux' | 'session'`, label, silent completion); the host records it
  as a subagent task and accounts its usage under `dream`. Write roots must
  stay inside `ownDir`; read roots stay inside the provider roots.
- `state` is a host-held in-memory object per live session: fresh on
  resume/clear/fork, preserved across in-place compact. It is not persisted.
- Any failure, timeout or revoked permission degrades to "no section / no
  recall / no consolidation" and never fails the user turn.

## Session settings

- A plugin's `sessionSettings` sections default to rendering in Session
  Settings (General) from the plugin's resolved contributions (enabled +
  compatible plugins only); properties render as boolean switches, text
  inputs, or enum selects with localized title/description/placeholder and a
  reset-to-default link. Since plugin API 2.12 a section may declare
  `location: 'panel'`: General omits it and the plugin's own panel renders the
  rows via the `host.ui` settings primitives and live
  `PluginPanelViewContext` session-settings getters, writing through
  `host.updateSessionSettings` (the same validated route below). The bundled
  memory plugin uses `location: 'panel'` in its Memory side-panel page; the
  enum select has no panel primitive yet.
- Explicit values persist on the session record (`pluginSettings[pluginId]`,
  only boolean/string values, keyed by plugin id); `null` clears a value back
  to the schema `default`. Explicit settings are validated against the
  declared schema (unknown keys, type mismatches, invalid enum values, control
  characters and over-long strings are rejected) and survive resume, fork and
  clear.
- `POST /api/sessions/:id/plugin-settings/:pluginId` applies a partial patch
  for a live session and returns `{ session }`; the plugin must be enabled and
  declare `sessionSettings` (otherwise 404), and an invalid patch is a 400.
- `SessionCommandContext.sessionSettings` carries the invoking plugin's
  effective values (schema defaults + validated explicit overrides) for
  session-scoped commands, such as an audit RPC.
