# Migrating an App Plugin from v1 to v2

As of Phase 1g the host no longer runs v1 plugins. A `crw-plugin.json` with
`"manifestVersion": 1` loads as `incompatible`; the settings page shows the
validation error and points here. The v1 stdio subprocess runtime
(`plugin-process*`, `rpc-peer`, `host/host-api`) has been removed.

## 1. Manifest

```json
{
  "manifestVersion": 2,
  "engines": {
    "claudeReactWeb": "^2.5.0",
    "node": ">=20",
    "pluginApi": "^2.0.0"
  },
  "runtime": { "service": "dist/service.mjs" }
}
```

- `runtime.service` is a pre-built ESM module loaded **in-process**.
- `runtime.client` is optional; add it only if the plugin contributes UI
  (`panels`, `headerChips`, `settingsPages`, or a command that renders a
  host surface).
- v2-only contribution points require `runtime.client`, except the
  server-only `transcriptImporters` and `memorySources`, which need only
  `runtime.service`.

## 2. Service entry

v1 spoke newline-delimited JSON-RPC over stdio and read commands from
`process.stdin`. v2 exports a lifecycle object:

```js
export default {
  activate(ctx) {},
  deactivate() {},
}
```

`ctx` replaces the old Host API:

| v1 host call | v2 |
| --- | --- |
| `app.storage.get/set` | `ctx.storage.get/set` |
| `app.ai.request` | `ctx.ai.request` |
| `app.network.fetch` | `ctx.network.fetch` |
| `app.event` (widgets) | `ctx.widgets.update(widgetId, payload)` |
| `app.sessions.subscribe` (v1 session RPC) | removed with the RPC surface; v2 plugins subscribe in-process via `ctx.session.subscribe(sessionId, onEvent)` (plugin API 2.6, `sessions.read`) |
| command dispatch | `ctx.commands.register('run', handler)` |
| mention source | `ctx.mentions.register('issues', { candidates, resolve })` |

Command ids registered with `ctx.commands.register` use the **local slug**
(`run`). The manifest still declares fully qualified ids
(`<pluginId>.run`), and the host strips the prefix before lookup.

Mention sources follow the same convention: register the **local slug** (`issues`)
from a source declared in `contributes.mentionSources` (whose `id` stays fully
qualified, `<pluginId>.issues`, and whose `prefix` ends in `:`, e.g. `issues:`).
Registering an undeclared source throws inside `activate()`, which fails the
activation — the host will not serve a menu the manifest never declared. Either
handler may be omitted; a call to the missing one is `mention-not-found`. Both
inherit the command envelope (timeout, abort, typed `PluginRuntimeError`), and a
failure only leaves the typed token literal in the outgoing message.

Widget pushes are validated against `contributes.widgets` and rate-limited
(300/min per plugin); undeclared ids and malformed `stat-grid` payloads are
dropped with a warning.

## 3. Configuration and permissions

Configuration keys are still fully qualified (`<pluginId>.<key>`). Read them
through `ctx.configuration.get(key)` once in `activate`; they are re-read on
`reload` after a settings save. Permission names are unchanged.

## 4. Client bundle (optional)

A client bundle default-exports `activate(hostApi)`. The host serves it from
`GET /api/app-plugins/:id/client.js` and imports it with a shared React scope;
do not bundle React. `hostApi.executeCommand` and `hostApi.log` are available
today; surface mounting arrives with the Phase 2 client surface.
