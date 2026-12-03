# Client half (`runtime.client`)

A client plugin is a pre-built ESM bundle that default-exports
`activate(hostApi)`:

```ts
export default function activate(host: PluginClientHostApi) {
  const disposer = host.registerPanel('git', {
    element: document.createElement('div'),
    dispose() {},
  })
  return () => disposer()
}
```

## Host API

```ts
interface PluginClientHostApi {
  readonly pluginId: string
  readonly version: string
  executeCommand(commandId: string, context?: Partial<PluginCommandContext>): Promise<PluginCommandResult>
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void
  registerPanel(panelId: string, mount: PluginPanelMount): () => void
}
```

`registerPanel` accepts only a panel declared in the manifest's
`contributes.panels` (local id). The host owns overlay mutual exclusion and
the shortcut registry; the plugin only provides the surface.

`executeCommand` is the sole path to server-side capabilities. It calls the
plugin's own command route, so the server's `PermissionChecker` remains the
single gate. A client bundle must not call `/api/git/*` with an arbitrary cwd
or any other session endpoint directly unless the host documents it as
client-safe; session-scoped Git HTTP (`/api/sessions/:id/git/*`) is
client-safe and permission-checked.

## Shared scope

- React / ReactDOM are provided by the host. Do not bundle them.
- The plugin may use native DOM, as `plugins/git-panel` does, or React
  components rendered into `mount.element`.
- CSS must use the host theme variables (`--bg`, `--fg`, `--border`, …). The
  host does not sandbox styles; a plugin that hardcodes colors will break in
  the other theme.

## Lifecycle

- `activate` runs once per page load while the plugin is enabled and used.
- The returned function (if any) runs on disable/uninstall/page teardown.
- A thrown error from `activate` is caught by the host's per-plugin error
  boundary; the panel is not mounted and the error appears on the plugin's
  Plugin Center card.

## Panels and header chips

```json
"contributes": {
  "panels": [{ "id": "git", "title": "Git", "location": "chat.overlay" }],
  "headerChips": [{ "id": "git", "title": "Git", "panelId": "git" }]
}
```

The host renders the header chip only while the plugin is enabled **and**
its panel is registered. If the plugin is disabled, uninstalled, or its bundle
fails to load, the host falls back to the core surface (for Git, this is the
legacy `GitPanel`) instead of leaving a dead entry.

## Reference

`plugins/git-panel/src/client.ts` — a fully self-contained panel with no
React import, all reads/writes through `/api/sessions/:id/git/*`.
