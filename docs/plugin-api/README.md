# Plugin authoring guide (manifest v2)

This directory is the public authoring contract for Claude React Web App
Plugins. It documents the **only** shapes the host accepts; the implementation
lives in `shared/app-plugins/`, `server/app-plugins/runtime-v2/`, and
`server/tool-servers/`.

> **The `@claude-react-web/plugin-api` npm package is not published yet.**
> External and generated plugins should follow
> [zero-dependency.md](zero-dependency.md): plain ESM exporting `activate(ctx)`
> and using the host-provided `ctx` APIs. The TypeScript snippets in the other
> documents are the internal SDK/reference shapes; translate their SDK helpers
> as described in that guide instead of importing the package.

| Document | Covers |
| --- | --- |
| [zero-dependency.md](zero-dependency.md) | **Start here:** plain ESM plugin with no npm install / build; SDK-helper translation table |
| [manifest.md](manifest.md) | `crw-plugin.json`, ids, engines, permissions, contribution points |
| [sessions.md](sessions.md) | `ctx.session`: send/interrupt/read/compact and outbound event subscription (`ctx.session.subscribe`) |
| [session-badges.md](session-badges.md) | `contributes.sessionBadges` + `ctx.sessionBadges`: plugin glyphs on sidebar session rows |
| [connectors.md](connectors.md) | connector plugins: `contributes.connector`, `ctx.mcpServers`, `ctx.cliAccounts`, `ctx.upstreamSkills`, host account UI/transport |
| [effects.md](effects.md) | `ctx.effect` / `host.effect`: resource lifetime, teardown order, `signal`, migration |
| [tool-provider.md](tool-provider.md) | `contributes.toolServers` + `ctx.tools.register`, lease semantics, diagnostics |
| [memory-provider.md](memory-provider.md) | `contributes.memoryProvider` + `ctx.memoryProvider`, single active provider by priority, `contributes.sessionSettings` |
| [rpc.md](rpc.md) | typed plugin RPC contracts (`defineRpc` / `ctx.rpc.register` / `host.rpc`) and contract events |
| [client-ui.md](client-ui.md) | `runtime.client`, `activate(hostApi)`, panels/header chips, host services, shared scope |
| [panel-ui.md](panel-ui.md) | host-rendered panel tree (`host.registerPanelView` + `host.ui`, plugin API 2.10): node builders, lifecycle, focus/scroll/a11y, i18n |
| [git-client.md](git-client.md) | `@claude-react-web/plugin-client`: typed session-scoped Git HTTP + snapshot frames |
| [testing.md](testing.md) | `@claude-react-web/plugin-testkit` and a local install loop |

## The shape of a plugin

```
my-plugin/
  crw-plugin.json      # manifest v2
  dist/service.mjs     # optional in-process server half
  dist/client.mjs      # optional client half, default-exports activate(hostApi)
  README.md
```

Rules that are enforced, not advisory:

- `runtime.service` / `runtime.client` must be **pre-built `.mjs`** and
  relative. The host never runs `npm install` or a build script for a plugin.
- `engines.pluginApi` is required in v2 and enforced; the current contract is
  `^2.14.0` (2.14 adds shared RPC contract helper schemas — `rpcParams` /
  `rpcEmptyInput` / `rpcPassthroughOutput` and field readers — plus the
  `plugin-testkit` RPC test host/client stub; 2.13 adds typed RPC contracts:
  `defineRpc` / `rpcSchema`, `ctx.rpc.register(contract, handlers)`,
  `host.rpc(contract, options)`, `RpcCallError`, the generic
  `/api/app-plugins/:pluginId/rpc/:rpcId/:method` route, and bounded contract
  events delivered via `host.rpc(...).events.on` /
  `PluginPanelServices.watchRpcEvent`; 2.12 adds panel settings primitives —
  `host.ui.settingsGroup` / `settingsRow` / `switch` / `textField` /
  `linkButton` — live `PluginPanelViewContext` session-settings getters,
  `host.updateSessionSettings`, and `contributes.sessionSettings[].location:
  "panel"`; 2.11 adds the binary panel-media channel:
  `ctx.panelMedia.publish` + `PluginPanelServices.watchPanelMedia`, carried as
  binary WebSocket envelopes; 2.10 added the host-rendered panel tree:
  `host.registerPanelView`, `host.ui` builders and
  `PluginPanelServices.locale`; 2.9 added the panel-scoped state stream:
  `ctx.panelState.publish` + `PluginPanelServices.watchPanelState`). A 2.14
  host still accepts older `^2.x` manifests (`^2.0.0` … `^2.13.0`); plugins
  that use a newer surface should declare the minimum range they actually
  need (for example `^2.13.0` or `^2.14.0`) so an older host reports them
  incompatible instead of silently omitting the new API. See [rpc.md](rpc.md).
- Long-lived resources — timers, observers, subscriptions, listeners — belong
  to the activation lifetime: register them through `ctx.effect` /
  `host.effect`, or bind listeners to `ctx.signal` / `host.signal`. A bare
  `setInterval` or `addEventListener` outlives disable; the host tears down
  scoped resources with the activation. See [effects.md](effects.md).
- `contributes` is the complete declarative surface. A `ctx.tools.register`
  for an id not declared in `contributes.toolServers` is rejected.
- Permissions are checked per call; `git.write` / `git.sync` accept an
  optional exact `operations` allowlist. An explicit empty list is
  **fail-closed** (no operations), not "all".
- Bundled plugins are selected by launcher code, never by a manifest claim.
  A third-party manifest cannot make itself bundled.

## Trust model

v2 server halves run **in the host process**. This is trust model B: the code
shares memory, filesystem access, and credentials with the host. Permissions
are consent + host-API feature flags, not a sandbox. The install/enable gates
(inspect first, explicit trust notice, prebuilt-only, rollback) are the
boundary. See `docs/superpowers/specs/2026-12-01-plugin-center-design.md`.

## Reference implementations

- `plugins/git-tools` — server-only Tool Provider (26 tools, session-bound Git).
- `plugins/linear`, `plugins/notion`, `plugins/tencent-docs` — connectors using
  `ctx.mcpServers.register` and the host OAuth account flow.
- `plugins/wecom` — CLI connector using `ctx.cliAccounts`, `ctx.upstreamSkills`, and a
  skill contribution source.
- `plugins/feishu` — CLI connector using `ctx.cliAccounts` and a packaged skill contribution
  source, with a pinned vendor CLI package installer.
- `plugins/dingtalk` — CLI connector with pinned release/guide archives and in-process archive
  extraction.
- `plugins/tencent-meeting` — CLI connector using `ctx.cliAccounts` and `ctx.upstreamSkills`,
  with a pinned `@tencentcloud/tmeet` package.
- `plugins/git-panel` — client-only panel, no server half.
- `examples/hello-plugin` — minimal server-only example.
- `@claude-react-web/plugin-client` — unpublished client SDK for
  session-scoped Git HTTP and host-pushed snapshots.

## Scaffold

```bash
node packages/create-plugin/index.mjs my-plugin
```

It writes a dependency-free plugin: `crw-plugin.json`, `dist/service.mjs`
(plain ESM using the host-provided `ctx` APIs) and a README. No `npm install`
or build step is needed — edit `dist/service.mjs` directly. It never
overwrites: every target is checked before the first write, so a refusal
leaves the directory untouched.
