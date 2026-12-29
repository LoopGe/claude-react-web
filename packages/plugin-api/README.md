# @claude-react-web/plugin-api

SDK for authoring Claude React Web **App Plugins (manifest v2)**.

A plugin is a directory with a `crw-plugin.json` manifest and pre-built ESM
entries (`.mjs`). The host never builds a plugin; `runtime.service` and
`runtime.client` are imported as finished modules. The server half runs
in-process and receives a session-bound `ctx`; the client half receives
`PluginClientHostApi`.

## Quick start

```ts
// src/service.ts
import { definePlugin, defineTool, defineToolServer, ok, z } from '@claude-react-web/plugin-api'

export default definePlugin({
  activate(ctx) {
    ctx.tools.register('acme-tools', defineToolServer({
      tools: [
        defineTool({
          name: 'ping',
          description: 'Return the bound session id.',
          input: { message: z.string().optional() },
          annotations: { readOnlyHint: true },
          handler: async (_args, toolCtx) => ok({ sessionId: toolCtx.sessionId }),
        }),
      ],
    }))
  },
})
```

```bash
esbuild src/service.ts --bundle --format=esm --platform=node --outfile=dist/service.mjs
```

Tool results may also carry standard MCP image blocks
(`{ type: 'image', data: base64, mimeType }`) next to text blocks; the host
validates them, stores durable references, and delivers real images to the
model and the transcript UI. See [`docs/plugin-api/tool-provider.md`](../../docs/plugin-api/tool-provider.md#image-results-plugin-api-24).

## Manifest (v2)

```json
{
  "$schema": "https://claude-react-web.dev/schemas/app-plugin-v2.json",
  "manifestVersion": 2,
  "id": "com.example.acme",
  "name": "Acme Tools",
  "version": "1.0.0",
  "engines": { "claudeReactWeb": "^0.8.0", "pluginApi": "^2.0.0", "node": ">=20" },
  "runtime": { "service": "dist/service.mjs" },
  "permissions": ["git.read"],
  "contributes": {
    "toolServers": [
      { "id": "acme-tools", "title": "Acme tools", "defaultEnabled": true, "requiresCwd": true }
    ]
  }
}
```

`contributes.toolServers` is the **only** way a plugin may register a Tool
Provider. The host rejects a registration for an id the manifest does not
declare, and every tool call re-checks the lease, so disabling or uninstalling
a plugin fails closed even while a live session still holds the old server.

## Host surface

| Area | What the plugin gets |
| --- | --- |
| `ctx.tools` | `z`, `defineTool`, `register(serverId, provider)` |
| `ctx.git` | `forSession(sessionId)` → full `SessionGitApi`; no cwd handling |
| `ctx.session` | `read`, `send`, `interrupt`, `list`, `contextUsage`, `compact`, `subscribe(sessionId, onEvent)` (live outbound event stream; needs `sessions.read`) |
| `ctx.workspace` | `read(sessionId, path)`, `write(sessionId, path, content)` |
| `ctx.storage` / `ctx.secrets` / `ctx.config` / `ctx.ai` / `ctx.network` | Permission-gated host services |
| `ctx.commands` / `ctx.mentions` / `ctx.transcripts` / `ctx.memory` / `ctx.widgets` | Registration for manifest-declared contribution points |
| `ctx.rpc` / `host.rpc` | Typed RPC contracts (`defineRpc`, `rpcSchema` from `@claude-react-web/plugin-api/rpc`): `ctx.rpc.register(contract, handlers)` on the server, `host.rpc(contract, { sessionId? })` on the client, declared errors as `RpcCallError`, and bounded contract events via `.events.on(...)` / `services.watchRpcEvent` (since 2.13). See [`docs/plugin-api/rpc.md`](../../docs/plugin-api/rpc.md) |
| `ctx.sessionBadges` | `set(badgeId, sessionId)`, `clear(badgeId, sessionId?)` — sidebar session badges declared in `contributes.sessionBadges` (since 2.7) |
| `ctx.memoryProvider` | `register(localId, handler)` — session memory loop declared in `contributes.memoryProvider` (needs `memory.provider`); one active provider by priority, others shadowed (since 2.8). See [`docs/plugin-api/memory-provider.md`](../../docs/plugin-api/memory-provider.md) |
| `contributes.sessionSettings` | Declarative per-session settings sections rendered in Session Settings → General, or in the plugin's own panel with `location: 'panel'` (since 2.12) via the `host.ui` settings primitives and live `PluginPanelViewContext.sessionSettings` / `explicitSessionSettings` / `sessionSettingsEditable` getters; `host.updateSessionSettings` writes a plugin-scoped patch (since 2.12). Effective values reach the plugin's session commands as `SessionCommandContext.sessionSettings` (since 2.8) |
| `host.registerPanelView` / `host.ui` | Host-rendered panel tree (since 2.10): return plain nodes built with `host.ui.*` (`page`, `header`, `card`, `list`, `row`, `markdown`, `copyField`, …) and the host renders React with its design language, icons, Markdown, clipboard and focus management. `PluginPanelServices.locale` carries the active app locale. See [`docs/plugin-api/panel-ui.md`](../../docs/plugin-api/panel-ui.md) |
| `ctx.panelState` / `ctx.panelMedia` | Panel-scoped streams for declared panels: `ctx.panelState.publish(panelId, sessionId, state)` (2.9, latest JSON state + revision) and `ctx.panelMedia.publish(panelId, sessionId, frame)` (2.11, binary `image/jpeg` frames ≤256 KiB, ≤12 fps / ≤4 MiB/s, latest-wins; returns watcher presence). Panels subscribe through `PluginPanelServices.watchPanelState` / `watchPanelMedia` (optional on older hosts). |

Permissions are **consent + feature flags**, not a sandbox: a v2 plugin runs
in the host process (see the Plugin Center design's trust model B). Install
only code you trust.

## Client half

`runtime.client` default-exports `activate(hostApi)`. A client bundle is a
self-contained ESM module — React is **not** importable from it (do not bundle
React either). Panels are declared in `contributes.panels` and registered
through `hostApi.registerPanelView(localId, { create(ctx) })` returning a
host-rendered UI tree built with `hostApi.ui` (the preferred surface, since
2.10); raw-DOM panels may still use `hostApi.registerPanel(localId, mount)`.

See [`docs/plugin-api`](../../docs/plugin-api) for the authoring guide,
including the panel tree contract (`panel-ui.md`), the client UI, testing and
effects contracts.
