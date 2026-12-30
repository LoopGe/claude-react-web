# `crw-plugin.json` (manifest v2)

The JSON Schema is [`schemas/app-plugin-v2.json`](../../schemas/app-plugin-v2.json).
Set `"$schema": "https://claude-react-web.dev/schemas/app-plugin-v2.json"` in
the manifest for editor completion; the host never fetches it.

## Minimal manifest

```json
{
  "manifestVersion": 2,
  "id": "com.example.acme",
  "name": "Acme Tools",
  "version": "1.0.0",
  "engines": { "claudeReactWeb": "^0.8.0", "pluginApi": "^2.1.0", "node": ">=20" },
  "runtime": { "service": "dist/service.mjs" },
  "permissions": [],
  "contributes": {}
}
```

## Fields

| Field | Required | Notes |
| --- | --- | --- |
| `manifestVersion` | yes | Must be `2`. v1 is retired and reported as `incompatible`. |
| `id` | yes | Lowercase reverse-DNS, immutable after install, max 128 chars. |
| `name` / `version` | yes | Version must be SemVer (`1.0.0`, pre-release suffixes allowed). |
| `icon` | no | Optional relative asset path (`icon.svg`, `assets/icon.png`, …) under the plugin dir. Shown on Plugin Center cards, the detail header and the marketplace catalog through the plugin asset route. |
| `engines.claudeReactWeb` | yes | SemVer range checked against the host package version. |
| `engines.pluginApi` | yes | SemVer range **enforced** against the host's `@claude-react-web/plugin-api` version. Current contract: `^2.14.0` (2.14 added shared contract helper schemas — `rpcParams` / `rpcEmptyInput` / `rpcPassthroughOutput` and field readers — plus the `plugin-testkit` RPC host/client harness; 2.13 added typed RPC contracts: `defineRpc` / `rpcSchema`, `ctx.rpc.register(contract, handlers)`, `host.rpc(contract, options)`, `RpcCallError`, the generic `/api/app-plugins/:pluginId/rpc/:rpcId/:method` route, and bounded contract events via `host.rpc(...).events.on` / `PluginPanelServices.watchRpcEvent`; 2.12 added panel settings primitives — `host.ui.settingsGroup` / `settingsRow` / `switch` / `textField` / `linkButton` — live `PluginPanelViewContext.sessionSettings` / `explicitSessionSettings` / `sessionSettingsEditable` getters, `host.updateSessionSettings`, and `contributes.sessionSettings[].location: "panel"`; 2.11 added the binary panel-media channel: `ctx.panelMedia.publish` for declared panels and `PluginPanelServices.watchPanelMedia`, carried as binary WebSocket/MessagePort envelopes — `image/jpeg` only, ≤256 KiB per frame, ≤12 fps and ≤4 MiB/s per panel+session, latest-wins with no history, returning watcher presence; 2.10 added the host-rendered panel tree: `host.registerPanelView`, `host.ui` builders and `PluginPanelServices.locale`; 2.9 added the panel-scoped state stream: `ctx.panelState.publish` for declared panels and `PluginPanelServices.watchPanelState`, carried by the narrow `app-plugin-panel-state` WebSocket frame with host-assigned revisions and size/rate limits; 2.8 added the memory provider role: `contributes.memoryProvider` + `ctx.memoryProvider`, `contributes.sessionSettings`, and the `memory.provider` permission; 2.7 added `contributes.sessionBadges` + `ctx.sessionBadges.set/clear` for sidebar session-row badges; 2.6 added outbound session subscription via `ctx.session.subscribe` under `sessions.read`; 2.5 added connectors: `contributes.connector` + `ctx.mcpServers` / `ctx.cliAccounts` / `ctx.upstreamSkills`, and plugin approval dialogs via `ui.dialogs`; 2.4 added image content blocks in tool results; 2.3 added client-safe `sessionRpc` + the `clientData` command flag; a 2.14 host still accepts `^2.0.0` / `^2.1.0` / `^2.2.0` / `^2.3.0` / `^2.4.0` / `^2.5.0` / `^2.6.0` / `^2.7.0` / `^2.8.0` / `^2.9.0` / `^2.10.0` / `^2.11.0` / `^2.12.0` / `^2.13.0`, while older hosts keep working with plugins that do not call the newer API surfaces). |
| `engines.node` | yes | SemVer range checked against the running Node major. |
| `runtime.service` | one of service/client | Pre-built ESM `.mjs`, relative to the plugin root. Runs in-process. |
| `runtime.client` | one of service/client | Pre-built ESM `.mjs`, default-exports `activate(hostApi)`. |
| `activationEvents` | no | v2 supports only `"onStartup"` (activate the runtime at host boot). Commands activate the runtime lazily on first use; legacy entries such as `"onCommand:<id>"` are ignored with a validator warning. |
| `permissions` | yes | Array of permission specs. Use `{ "permission": "...", "params": {...} }` for scoped grants. |
| `contributes` | yes | Declarative contribution points; see below. |

### Engine range grammar

All three `engines` ranges are checked by the host's small comparator matcher
(`satisfiesRange`), not a full SemVer range parser. It accepts exactly one
comparator:

- exact: `2.1.0`
- caret: `^2.1.0`
- tilde: `~2.1.0`
- comparison: `>=2.1.0`, `>2.1.0`, `<=2.1.0`, `<2.1.0`

Missing version segments are padded (`>=20` is `>=20.0.0`). Compound ranges
(`>=2.0.0 <3.0.0`), `||` unions, hyphen ranges (`2.0.0 - 2.1.0`), and wildcards
(`2.x`, `*`) are not supported. A malformed or unsupported range does not
match, so the manifest is reported as `incompatible`.

Bundled marketplace plugins declare the **minimum** `engines.pluginApi` range
they actually need, not necessarily the current host API, so the separate
`plugins/` marketplace keeps working on older hosts. The expected range per
bundled plugin is pinned in `plugins/manifest-consistency.test.ts`; update that
table (and this policy note) in the same change when a plugin adopts a newer
API surface.

## Contribution points

| Key | Shape | Consumer |
| --- | --- | --- |
| `commands` | `{ id, title, category?, when?, clientData? }` | Command palette and plugin commands |
| `contextMenus` | `{ id, location, commandId, title }` | Message/session/git context menus |
| `actions` | `{ id, location, commandId, title }` | `chat.header`, `chat.composer`, `sidebar.footer` |
| `panels` | `{ id, title, location? }` | Session panel (v2 client runtime): `chat.overlay` (default) or `session.side` (a side-panel page on wide viewports, overlay fallback when narrow; since 2.2) |
| `headerChips` | `{ id, title, panelId }` | Always-visible chip that opens a panel |
| `sessionBadges` | `{ id, title, icon?, order? }` | Sidebar session-row glyphs marked at runtime via `ctx.sessionBadges.set/clear` (server-only; since 2.7) |
| `toolServers` | `{ id, title, defaultEnabled, requiresCwd }` | In-process MCP Tool Provider |
| `settingsPages` | `{ id, title, description? }` | Per-plugin page inside Plugin Center |
| `widgets` | `{ id, location, kind }` | `global.bottomLeft` / `stat-grid` |
| `configuration` | `{ properties: [...] }` | Declarative settings form |
| `statusIndicators` | see `shared/app-plugins/contributions.ts` | Working-indicator replacement |
| `mentionSources` | see `shared/app-plugins/contributions.ts` | `@prefix` mention family |
| `memorySources` | `{ id, title, description? }` | Read-only instruction files for the workspace-instruction context (`ctx.memory.register`; `read({ cwd, dirs?, candidates?, maxSourceBytes? })` may report `unavailable` candidates) |
| `memoryStores` | `{ id, title, description? }` | Read-only memory store root merged into the auto-memory audit (`ctx.memoryStores.register`) |
| `memoryProvider` | `{ id, title, description?, priority? }` | The plugin owns the session memory loop (`ctx.memoryProvider.register`, needs `memory.provider` + `runtime.service`; since 2.8). At most one active provider by priority; others are shadowed with a diagnostic. See [memory-provider.md](memory-provider.md) |
| `sessionSettings` | `{ id, title, description?, location?, properties }` | Per-session settings section; properties are `boolean` / `string` / `enum` with localized title/description/placeholder and a typed default (since 2.8). `location`: `settings` (default) renders in Session Settings → General; `panel` leaves rendering to the plugin's own panel via `host.ui` settings primitives (since 2.12). Validation, defaults, `SessionCommandContext.sessionSettings` and the shadowed-provider suppression apply in both cases |
| `transcriptImporters` | `{ id, title, format, roots }` | Resume-source provider |
| `contributionSources` | `{ id, title, kinds, priority? }` | Session-contribution family registered through `ctx.contributions` (needs `agent.contributions` + `runtime.service`) |
| `connector` | `{ kind: 'mcp' \| 'cli', title?, description?, icon? }` | Static connector metadata for the Plugin Center catalog (since 2.5); requires `runtime.service` and the matching permission (`mcp.register` for `mcp`, `process.execute` for `cli`). A plugin declares at most one connector |

A connector plugin registers its integration at activation through
`ctx.mcpServers`, `ctx.cliAccounts`, or `ctx.upstreamSkills`; see
[connectors.md](connectors.md) for the full contract, permissions, and host UI.

`panels`, `headerChips`, `transcriptImporters`, `settingsPages`, and
`contributionSources` are **v2-only**. A v2 manifest without a
`runtime.client` may not declare `panels` / `headerChips` /
`settingsPages`; the host rejects them as dead weight. `contributionSources`,
`memoryProvider`, and `sessionSettings` are server-only and do not need a
client module.

Ids for `panels`, `headerChips`, `settingsPages`, `transcriptImporters`,
`contributionSources`, `memoryProvider`, and `sessionSettings` are
**plugin-local** (`git`); the host qualifies them to `<pluginId>.git`. Command
ids and `toolServers[].id` remain global.

A `contributionSources` family is a trust/kind allowlist, not the source
itself. Every source registered at runtime must carry an id prefixed
`<pluginId>:<familyId>:` (for example
`com.example.marketplace:marketplace:review@official`); the host supplies
`trust: 'third-party'` and intersects the source's kinds with the declared
list. The family declares `runtime.service` and the `agent.contributions`
permission; registration is refused otherwise.

A command may set `clientData: true` to opt into the client-safe session RPC
route (`POST /api/app-plugins/:pluginId/sessions/:sessionId/rpc`). The
invocable command must be the plugin's local `rpc` command (manifest id
`<pluginId>.rpc`). Only such a command can be invoked by that route; the
handler must return a notification whose content is JSON text, which the
route unwraps into `{ ok: true, data }`. Client-initiated results are data,
not host-rendered command results (no toast/popover). This flag is how a
plugin panel reads session-scoped state without abusing the host-rendered
command-result contract.

## Permissions

```json
{
  "permission": "git.write",
  "params": { "operations": ["stage", "unstage", "commit"], "purpose": "Expose git writes to the agent" }
}
```

- `network.fetch` takes `hosts` (bare host or `*.example.com`).
- `git.write` / `git.sync` take `operations`. Omitted = the whole tier;
  an explicit empty array = **no operations**.
- `git.sync` is separate from `git.write`: pull/push need their own grant.
- `mcp.register` takes `servers` (managed MCP server names), `process.execute`
  takes `programs` (vendor CLI program names), and `skills.upstream` takes
  `repositories` (`owner/repo`). For all three, omitted = a broad grant;
  an explicit empty or fully-invalid list is **fail-closed**, and a narrowed
  list that later grows (or becomes broad) requires re-consent.
- Unknown permission names are dropped with a warning; they never silently
  enable a capability.

## Validation diagnostics

The host returns `errors` (block registration) and `warnings` (shown but do
not block). `engines.pluginApi` is a hard gate: a v2 manifest without it, or
with a range the running API version does not satisfy, is an error — the
plugin is reported as `incompatible` and never loaded. Common errors:

- `manifestVersion 1 is no longer supported`
- `engines.claudeReactWeb … not satisfied by host …`
- `engines.pluginApi is required for manifest v2`
- `engines.pluginApi … not satisfied by host API …`
- `runtime.service must be a pre-built .mjs module`
- `runtime.client requires manifestVersion 2`
- `contributes.panels requires runtime.client`

The Plugin Center shows the same diagnostics on the plugin's card, plus the
live runtime state (`incompatible`, `corrupted`, `quarantined`, …).
