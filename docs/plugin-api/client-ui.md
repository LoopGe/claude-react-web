# Client half (`runtime.client`)

A client plugin is a pre-built ESM bundle that default-exports
`activate(hostApi)`:

```ts
export default {
  activate(host: PluginClientHostApi) {
    const disposer = host.registerPanel('git', (container, ctx) => {
      const el = document.createElement('div')
      el.textContent = `Git for ${ctx.sessionId}`
      container.append(el)
      return () => el.remove()
    })
    return () => disposer()
  },
}
```

## Host API

```ts
interface PluginClientHostApi {
  readonly pluginId: string
  readonly version: string
  readonly signal: AbortSignal
  effect(
    execute: () => PluginDisposable | void | Promise<PluginDisposable | void>,
    label?: string,
  ): PluginDisposable
  executeCommand(commandId: string, context?: Partial<PluginCommandContext>): Promise<PluginCommandResult>
  /** Plugin API 2.13: call a typed RPC contract registered by the service half
   *  (`ctx.rpc.register`). See [rpc.md](rpc.md). */
  rpc<C extends RpcContract>(contract: C, options?: { sessionId?: string }): RpcClient<C>
  /** @deprecated since plugin API 2.13 — use `rpc` instead. */
  sessionRpc(sessionId: string, op: string, params?: unknown): Promise<unknown>
  /** Plugin API 2.12: write a partial patch to THIS plugin's per-session
   *  settings (`null` resets one key to the schema default). */
  updateSessionSettings(
    sessionId: string,
    patch: Record<string, boolean | string | null>,
  ): Promise<void>
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void
  registerPanel(panelId: string, mount: PluginPanelMount): () => void
  /** Mount a page declared in `contributes.settingsPages` inside Plugin Center. */
  registerSettingsPage(pageId: string, mount: PluginPanelMount): () => void
  /** Host-rendered panel tree builders (plugin API 2.10; plain objects — the
   *  host renders React). Panel-only; see [panel-ui.md](panel-ui.md). */
  readonly ui: PluginPanelUiKit
  /** Preferred panel registration (plugin API 2.10): host renders the UI tree
   *  returned by `definition.create(ctx).render()`. */
  registerPanelView(panelId: string, definition: PluginPanelViewDefinition): () => void
}
```

`host.effect` and `host.signal` are the activation lifetime surface: put
every timer, listener, and observer through them so disable and uninstall
leave nothing running. The semantics (LIFO cleanups, async setup, late
registration, `signal` patterns) are in [effects.md](effects.md).

`registerPanel` accepts only a panel declared in the manifest's
`contributes.panels` (local id). The host owns overlay mutual exclusion and
the shortcut registry; the plugin only provides the surface.

`registerPanel` is the raw-DOM escape hatch: the plugin receives a container
and owns DOM, CSS and cleanup. **New panels should use
`host.registerPanelView(panelId, definition)` instead**: the plugin returns a
plain UI tree built with `host.ui.*` and the host renders it with its own
design-language components, icons, Markdown, clipboard and focus management.
Both registrations share the same panel manifest declaration, hosts,
`PluginPanelServices` and activation lifetime. One surface per panel id:
re-registering the same kind replaces the previous entry, while a cross-kind
registration is ignored with a warning and returns a no-op disposer — the
first registered kind wins. The
full tree contract (builders, lifecycle, focus/scroll, i18n, security) is in
[panel-ui.md](panel-ui.md). `host.ui` is panel-only — settings pages keep
`registerSettingsPage` and the CSS kit below.

`executeCommand` is the sole path to server-side capabilities. It calls the
plugin's own command route, so the server's `PermissionChecker` remains the
single gate. A client bundle must not call `/api/git/*` with an arbitrary cwd
or any other session endpoint directly unless the host documents it as
client-safe; session-scoped Git HTTP (`/api/sessions/:id/git/*`) is
client-safe and permission-checked.

For a global surface (a settings page) pass arguments as
`executeCommand(id, { params })`; the server forwards them on the command
context and the handler reads `context.params`. A client-initiated result is
returned to the panel, never rendered by the host.

A `contributes.settingsPages` page mounts through `registerSettingsPage`; the
host normalises a local page id to `<pluginId>.<local>` before lookup, so a
bundle may register either form. Settings pages mount with an empty
`sessionId`, a no-op `close`, and the host's `translate` / `translatePlural`
services bound to the shared `pluginPanels` namespace, so settings copy can
follow the active locale; they have no live session or toast bridge.

## Session RPC (client-safe data)

> **Deprecated since plugin API 2.13.** Prefer a typed RPC contract
> (`ctx.rpc.register` + `host.rpc(contract, options)`); see [rpc.md](rpc.md).
> `sessionRpc` remains supported unchanged for existing plugins.

`sessionRpc` is the client-safe bridge for a panel that needs its own
session-scoped data — for example analysis state the plugin's service half
already holds. It POSTs
`/api/app-plugins/:pluginId/sessions/:sessionId/rpc` with
`{ op, params }` and resolves to the parsed `data`.

The route is deliberately narrow:

- Only the plugin's local `rpc` command (declared as `<pluginId>.rpc`) with
  `clientData: true` is invocable. A manifest without that exact command and
  flag gets **403**.
- The call is bound to a real session with a cwd (**404** otherwise); a
  disabled or unusable plugin is **409**.
- The command runs with a `SessionCommandContext` plus `op` / `params` and
  must return a notification whose content is `{ kind: 'text', text }`
  holding JSON. The route unwraps that JSON into `{ ok: true, data }`; a
  non-text result or invalid JSON is **502**.
- Requests are capped at 64 KiB and responses at 2 MiB. Handler failures
  surface as **422** with the command's typed error code.

This is DATA, not a host-rendered result: the host never turns a
client-initiated result into a toast, popover, or dialog. `sessionRpc`
throws an error implementing the SDK's `SessionRpcError` interface, carrying
the server's `code` and the HTTP `status`.

## Session settings (plugin API 2.12)

A plugin that declares `contributes.sessionSettings` can render and edit its
per-session settings inside its own panel:

- **Read** them from the panel view context
  (`PluginPanelViewContext.sessionSettings` / `explicitSessionSettings` /
  `sessionSettingsEditable` — live getters, see
  [panel-ui.md](panel-ui.md#session-settings)).
- **Write** through `host.updateSessionSettings(sessionId, patch)`. It POSTs
  the host's validated plugin-settings route for the calling plugin's own id
  (`/api/sessions/:id/plugin-settings/:pluginId`), so the plugin cannot write
  another plugin's settings. `null` clears one key back to the schema default.
  The server validates the patch against the declared schema (and, for a
  memory provider's settings, runs its `resolve` before persisting); a
  rejection throws an `Error` carrying the server message. On success the
  session update is broadcast and the panel's live `sessionSettings` getters
  reflect the new values.

To move a declared section out of Session Settings → General into the
plugin's own panel, set `"location": "panel"` on that section in the manifest
(see [manifest.md](manifest.md)). Sections default to `location: "settings"`.

## Host services

The host passes a small, optional `services` object through the panel context
(`ctx.services`). It is not a general-purpose API: each entry is a bridge the
host owns because a self-contained bundle cannot import the app's toast hub
or WebSocket hub. The frame type is the SDK's `GitSnapshotFrame`.

```ts
interface PluginPanelServices {
  notify?(level: 'info' | 'success' | 'error', message: string): void
  watchGitSnapshot?(listener: (frame: GitSnapshotFrame) => void): () => void
  /** Latest panel state published by this plugin via ctx.panelState.publish,
   *  scoped to this plugin + declared panel + session. Optional: older hosts
   *  lack the stream and the panel keeps its poll fallback. */
  watchPanelState?(
    pluginId: string,
    panelId: string,
    listener: (update: { revision: number; state: unknown }) => void,
  ): () => void
  /** Binary media frames published by this plugin via ctx.panelMedia.publish
   *  (plugin API 2.11), scoped to this plugin + declared panel + session.
   *  Optional: older hosts lack the stream; fall back as appropriate. */
  watchPanelMedia?(
    pluginId: string,
    panelId: string,
    listener: (update: {
      streamId: string
      seq: number
      mimeType: string
      width: number
      height: number
      capturedAt: number
      bytes: Uint8Array
    }) => void,
  ): () => void
  translate?(key: string, params?: Record<string, string | number>): string
  translatePlural?(base: string, count: number, params?: Record<string, string | number>): string
  /** Active app locale id (e.g. `en` / `zh`). Live in panel views and
   *  settings-page mounts; absent on older hosts. */
  locale?: string
}
```

`watchPanelState` is the client half of plugin API 2.9's panel state stream:
the service half calls `ctx.panelState.publish(panelId, sessionId, state)`
with a JSON object (≤64 KiB; host rate-limits and assigns a monotonic
`revision` per panel/session). The host never replays history — fetch the
initial snapshot with a typed RPC method (`host.rpc(...)`) on mount and
reconcile on a revision gap.

`watchPanelMedia` is the client half of plugin API 2.11's binary panel-media
channel. The service half calls
`ctx.panelMedia.publish(panelId, sessionId, frame)` with an encoded frame
(`{ streamId, seq, mimeType: 'image/jpeg', width, height, capturedAt, bytes }`;
`bytes` is a non-empty `Uint8Array` ≤256 KiB, `streamId` ≤128 chars,
dimensions ≤16384). The host validates that the panel is declared in the
manifest and that the session is non-empty, enforces ≤12 frames and ≤4 MiB
per 1000 ms per panel+session (over-budget or invalid frames are dropped with
a warning), and returns `true` only when at least one panel viewer is
subscribed — use it to stop capturing when nobody watches. A frame dropped by
a slow socket's backpressure still counts as watched.

`publish` encodes the frame once into a binary envelope (4-byte little-endian
header length + UTF-8 JSON header + payload bytes) and fans it out over the
tab's WebSocket / desktop MessagePort as a binary message to connections that
sent `app-plugin-media-subscribe` for that `(pluginId, panelId, sessionId)`
key. Frames are latest-wins: no history is replayed and nothing is cached, so
a panel that mounts late just waits for the next frame. The client decodes
with the shared `decodePluginPanelMediaFrame`; envelopes for another
plugin/panel/session are ignored. Older hosts have no `watchPanelMedia` (and
no `ctx.panelMedia.publish`), so guard both sides and keep a fallback. A 2.11
host still accepts older `^2.x` manifests; declare `^2.11.0` when using this
channel.

Every entry is optional so a plugin keeps working against an older host (with
its own fallback, e.g. a local toast or a poll loop). `translate` /
`translatePlural` resolve keys in the host's shared plugin-panel namespace
(`pluginPanels`); a plugin should pass its own English string as the fallback
for when the service is absent or the key is missing.

## Settings page UI kit

The host stylesheet is global: a settings page mounts in the same document as
the host chrome, so the host's Settings primitives apply directly and follow
the active theme and skin. Build the page from this kit instead of bespoke
CSS; anything the kit does not cover must use the host theme variables.

The host already renders the page title and description from the manifest
(`contributes.settingsPages`), so the mounted root starts with the page
content:

```html
<div class="settings-stack">
  <div class="plugin-settings-toolbar">
    <button type="button" class="btn btn-sm">Refresh</button>
  </div>
  <div class="plugin-settings-status" role="status"></div>
  <section class="settings-group">
    <div class="settings-group-head">
      <h4>Always allowed</h4>
      <span class="settings-group-desc">
        Revoking an always grant does not interrupt sessions that already have access.
      </span>
    </div>
    <div class="settings-row">
      <div class="settings-row-text">
        <span class="settings-row-title">Editor</span>
        <span class="settings-row-hint">C:\Program Files\Editor\editor.exe</span>
      </div>
      <div class="settings-row-control">
        <button type="button" class="btn btn-sm">Revoke</button>
      </div>
    </div>
    <div class="settings-row">
      <span class="settings-row-hint">No applications are always allowed.</span>
    </div>
  </section>
</div>
```

| Area | Classes |
| --- | --- |
| Layout | `settings-stack`, `settings-group`, `settings-group-head`, `settings-group-head-row`, `settings-group-desc`, `settings-group-body`, `settings-carded-group-body` |
| Rows | `settings-row`, `settings-row-text`, `settings-row-title`, `settings-row-hint`, `settings-row-control` (`settings-row stack` places the control under the text) |
| Cards | `settings-card`, `settings-card-head`, `settings-card-toggle`, `settings-card-name`, `settings-card-meta`, `settings-card-path` |
| Forms | `settings-field`, `settings-apply-btn` |
| Notes / status | `settings-empty-note`, `settings-note`, `plugin-settings-toolbar`, `plugin-settings-status` (`data-kind="warn"` / `"error"`), `status-badge`, `status-badge-warn`, `status-badge-danger`, `status-badge-accent`, `u-warn-text`, `u-error-text` |
| Controls | `btn`, `btn-sm`, `btn-primary`, `btn-danger`, `btn-icon`, `settings-section-head-actions`, `input`, `select` |

Rules:

- A `settings-group` is one subsection of the page: its head carries the
  title and optional description, its `settings-row` children are the
  full-bleed entries with dividers between them. Use `settings-group-body`
  for a padded block instead of rows.
- A list inside a group body may use cards instead of rows:
  `settings-group-body settings-carded-group-body` holds `settings-card`
  items. The card head has a `settings-card-toggle` button (`aria-expanded`)
  with `settings-card-name` + `settings-card-meta`, optional
  `status-badge`s, and a `settings-section-head-actions` button group;
  `settings-card-path` renders a path/URL line, and further `settings-row`s or
  notes expand under it.
- A form field is `settings-field` (a `<label>` plus an `input` / `select`);
  an apply or submit button inside a group body takes `settings-apply-btn`.
- Empty lists inside a group are a `settings-row` carrying a
  `settings-row-hint` (a carded group body may use `settings-note` instead);
  panel-level empty states use `settings-empty-note`.
- Use the shared buttons (`btn`, `btn-sm`, `btn-primary`, `btn-danger`) and
  fields (`input`, `select`) instead of styling new controls, and never
  hardcode colours — the tokens do the theme work (same rule as
  [Shared scope](#shared-scope)).
- The kit is a public contract: `src/styles/plugin-settings-kit.test.ts`
  checks that every class listed here has a rule in the host stylesheets.
  Adding or renaming a class means updating this section, the CSS, and the
  test list together.

## Session-scoped Git client

`@claude-react-web/plugin-client` is the typed wrapper for the canonical Git
HTTP routes of one session:

```ts
import { createGitClient, watchGitSnapshots } from '@claude-react-web/plugin-client'

const git = createGitClient({ sessionId: ctx.sessionId })
const status = await git.status()          // GET  /api/sessions/:id/git/status
await git.stage({ paths: ['src/a.ts'] })   // POST /api/sessions/:id/git/stage

const stop = watchGitSnapshots(ctx.services, (frame) => {
  // frame.status / frame.branches / frame.stashes — no refetch
})
```

It has no `cwd` parameter: every call is bound to the session and the host
resolves the work tree. `watchGitSnapshots` binds the host's
`services.watchGitSnapshot` bridge (a WebSocket push, not SSE) and returns a
no-op unsubscribe when the host has no live channel. See
[git-client.md](git-client.md) for the full method table and error shape.

## Shared scope

- **React / ReactDOM are not importable from a plugin bundle today.** The
  host loads a client bundle as a self-contained ESM module from a blob URL;
  there is no import map or global that supplies `react`, and no plugin bundle
  imports it. Do not bundle React either. Use the host-rendered panel tree
  (`host.registerPanelView` + `host.ui`, [panel-ui.md](panel-ui.md)) to get
  host React components without an import.
- A raw-DOM panel (`host.registerPanel`) receives a container and may use
  native DOM inside it. The plugin owns that DOM's lifecycle, focus and
  styling; the host's tree renderer remains the bridge for host components.
- CSS must use the host theme variables (`--bg`, `--fg`, `--border`, …). The
  host does not sandbox styles; a plugin that hardcodes colors will break in
  the other theme. Settings pages should build on the
  [Settings page UI kit](#settings-page-ui-kit).

## Lifecycle

- `activate` runs once per page load while the plugin is enabled and used.
- Deactivation (disable, uninstall, page teardown) runs in a fixed order, and
  each async phase is bounded at 5 s so one hung phase cannot stall the rest:
  1. `host.signal` aborts — everything bound to the signal stops first.
  2. The function `activate()` returned (if any) runs.
  3. The bundle's module-level `deactivate()` runs (if exported).
  4. The activation's effects are disposed LIFO.
  5. The plugin's panels are unregistered.

  Step 5 is the loader's OWN final unregister. When `activate()` returns the
  panel disposer (a common pattern), that returned hook runs at
  step 2 — before the module `deactivate()` and before the effect cleanups —
  so the panel is already gone while effects are disposed. Do not rely on your
  panel being mounted during effect cleanup when your returned hook
  unregisters it.

  Late registrations after teardown starts are refused: `host.effect` never
  executes its callback and returns a no-op disposer, and
  `host.registerPanel` / `host.registerPanelView` return a no-op disposer
  without registering a panel. All log a warning;
  the full closed-gate table (including server-side surfaces) is in
  [effects.md](effects.md#the-closed-gate-for-host-registrations).
- A thrown error from `activate` is caught by the host's per-plugin error
  boundary; the activation scope is rolled back (signal aborts, registered
  effects are disposed), no panel is left registered, and the error appears
  on the plugin's Plugin Center card.

## Panels and header chips

```json
"contributes": {
  "panels": [{ "id": "git", "title": "Git", "location": "chat.overlay" }],
  "headerChips": [{ "id": "git", "title": "Git", "panelId": "git" }]
}
```

### Side-panel pages (`session.side`, plugin API 2.2)

```json
"contributes": {
  "panels": [{ "id": "notes", "title": "Notes", "icon": "git", "location": "session.side" }]
}
```

On wide viewports a `session.side` panel is a page of the session's side
panel: `crw-resource://plugin/<pluginId>/<panelId>`, listed in the side
panel's `+` menu (and opened by the plugin's header chip, if it has one).
The host mounts the same panel surface into the page — either
`registerPanelView` (host-rendered tree, view kept alive with live `cwd` /
`services` / `locale` getters) or `registerPanel` (raw DOM) — with the same
`PluginPanelServices`; `close()` closes the page tab. A DOM page stays mounted
while another page shows, so keep state in the DOM as usual. The page uses
the side panel's single width (the user's choice; every page shares it), so
lay the surface out fluidly from 280 px up. Narrow viewports have no side panel,
so the same panel opens as the `chat.overlay` overlay instead (reachable
through a header chip). A page whose plugin is disabled shows "Not available"
until the plugin comes back or the user closes the tab.

The host renders the header chip only while the plugin is enabled **and**
its panel is registered. If the plugin is disabled, uninstalled, or its bundle
fails to load, there is no surface: the app has no core fallback panel. The
plugin is the feature, so a dead plugin is visible rather than silently
replaced by a second implementation.

## Reference

- [git-client.md](git-client.md) — the typed `@claude-react-web/plugin-client`
  wrapper for `/api/sessions/:id/git/*`.
- [panel-ui.md](panel-ui.md) — host-rendered panel tree (`registerPanelView` + `host.ui`).
- [testing.md](testing.md) — the testkit's `createTestPluginContext()` and
  `createTestPanelUiKit()`.
- [effects.md](effects.md) — activation-scoped `effect` / `signal` teardown.
