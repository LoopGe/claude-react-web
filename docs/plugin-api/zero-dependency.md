# Writing a dependency-free plugin (no SDK package)

The `@claude-react-web/plugin-api` npm package is **not published yet**. The
host runtime does not require it: a service half is plain ESM exporting
`activate(ctx)`, and the host supplies the helper APIs on `ctx`. Follow this
guide for every external or generated plugin. If another doc in this folder
shows `import { ... } from '@claude-react-web/plugin-api'`, translate those
calls as described below instead of importing the package.

## Plugin directory

```
my-plugin/
  crw-plugin.json   # manifest v2
  dist/service.mjs  # pre-built plain ESM service half
  README.md
```

`runtime.service` (and a hand-written `runtime.client`) must be relative
`.mjs` paths inside the plugin directory. The host never runs `npm install` or
a build step, so the generated plugin needs no `node_modules` and no
`package.json`.

## Minimal manifest

```json
{
  "manifestVersion": 2,
  "id": "com.example.echo",
  "name": "Echo",
  "description": "Echo text back.",
  "version": "0.1.0",
  "engines": { "claudeReactWeb": "^0.8.0", "pluginApi": "^2.14.0", "node": ">=20" },
  "runtime": { "service": "dist/service.mjs" },
  "permissions": [],
  "contributes": {
    "toolServers": [
      { "id": "echo-tools", "title": "Echo tools", "defaultEnabled": true, "requiresCwd": false }
    ]
  }
}
```

- `id` is lowercase reverse-DNS (`com.example.echo`); tool-server ids are
  global names (prefix them with your plugin name to avoid collisions).
- `engines.pluginApi` must satisfy the host's plugin API version (`^2.14.0`
  for the current host). `engines.claudeReactWeb` must satisfy the host package
  version.
- `permissions` lists only what the code uses (`"storage"`, `"ai.request"`,
  `"sessions.read"`, scoped `{ "permission": "network.fetch", "params": {
  "hosts": ["api.example.com"] } }`, …). The host checks each call.

## Minimal service module

```js
// dist/service.mjs
export default {
  activate(ctx) {
    ctx.tools.register('echo-tools', {
      tools: [
        {
          name: 'echo',
          description: 'Echo the given text.',
          input: { text: ctx.tools.z.string() },
          annotations: { readOnlyHint: true },
          handler: async (args) => ({
            content: [{ type: 'text', text: args.text }],
          }),
        },
      ],
    })
  },
}
```

`export function activate(ctx) {}` (named export) works too. A tool handler
receives `(args, call)` where `call` is bound to the calling session
(`call.sessionId`, `call.cwd`, `call.storage`, `call.config`, `call.secrets`,
`call.network.fetch`, `call.ai.request`, `call.session.send`, `call.log`,
`call.dialogs`, `call.git`, `call.workspace`). Return
`{ content: [{ type: 'text', text }] }` (or an image content block); do not
throw for expected tool failures — return `{ content: [...], isError: true }`.

Long-lived resources (timers, listeners) belong to `ctx.effect(() => () =>
cleanup)` or the passing signal, so disable/uninstall tears them down.

## Translating SDK examples in the other docs

| SDK example | Dependency-free replacement |
| --- | --- |
| `import { definePlugin } from '@claude-react-web/plugin-api'` + `export default definePlugin({ activate(ctx) {…} })` | omit the import; `export default { activate(ctx) {…} }` (or `export function activate(ctx)`) |
| `defineTool(def)` | same object literal, or `ctx.tools.defineTool(def)` |
| `defineToolServer({ tools })` | `{ tools }` passed to `ctx.tools.register(serverId, { tools })` |
| `z.string()` / `z.object(...)` | `ctx.tools.z.string()` / `ctx.tools.z.object(...)` |
| `ok(value)` | `{ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }` |
| `fail(message)` | `{ isError: true, content: [{ type: 'text', text: message }] }` |

Runtime `ctx`/`call` services, manifest fields and contribution points are
the same shapes the other docs describe (those docs type them with the
unpublished SDK).

## Commands, panels and client halves

- Commands, tool servers, connectors, memory sources and other **server-side**
  contributions work as documented: register them in `activate(ctx)` using
  the host-provided objects.
- A client half is a hand-written plain ESM module default-exporting
  `activate(hostApi)`. It cannot import React or the unpublished SDK; simple
  host-rendered tree panels can use the `hostApi`/`host.ui` builders the host
  passes in (see [panel-ui.md](panel-ui.md) for the tree shapes). Complex
  React components would need their own bundled build and are not required
  for tool/command plugins.
- `@claude-react-web/plugin-testkit` is also unpublished; test a plain service
  module by importing the file with Node and passing a small fake `ctx` (or
  exercise it through `plugin_dev_validate` / `plugin_dev_install`).

## Check and install

- Validate in a `/create-plugin` session with `plugin_dev_validate`, or
  install from Extensions → **Add plugin** → **Local directory**.
- The manifest schema is bundled as the `schema` doc topic; `crw-plugin.json`
  must parse as JSON and `node --check dist/service.mjs` must pass.
- Plugin code runs in-process with host trust; keep permissions minimal.
