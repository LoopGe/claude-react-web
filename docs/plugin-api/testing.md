# Testing a plugin

> **Not published yet:** the `@claude-react-web/plugin-api` and
> `@claude-react-web/plugin-testkit` npm packages are not on npm yet. For a
> dependency-free plugin, follow [zero-dependency.md](zero-dependency.md) and
> test `dist/service.mjs` with a small fake `ctx` until the packages ship.

`@claude-react-web/plugin-testkit` provides a fake session-bound tool context,
a server-runtime context that records registrations, and — since plugin API
2.10 — a DOM-free panel UI kit / client host API for tree panel views. It has
no dependency on the host, a live session, a browser or a repository.

```ts
import { describe, expect, it } from 'vitest'
import { defineTool, ok } from '@claude-react-web/plugin-api'
import { createTestToolContext, invokeTool } from '@claude-react-web/plugin-testkit'

const ping = defineTool({
  name: 'ping',
  description: 'Ping',
  input: {},
  handler: async (_args, ctx) => ok(ctx.sessionId),
})

it('runs the handler against a bound session', async () => {
  const result = await invokeTool(ping, {}, createTestToolContext({ sessionId: 's-1' }))
  expect(result.content).toEqual([{ type: 'text', text: 's-1' }])
})
```

For `activate(ctx)` tests, `createTestPluginContext()` records every
`ctx.tools.register` call under `registeredToolServers`; the returned leases
are inert. It also backs `ctx.effect` / `ctx.signal` with a recording scope,
so a test can assert what teardown does:

```ts
const ctx = createTestPluginContext()
await activate(ctx)
await ctx.dispose() // aborts ctx.signal, then runs effect cleanups LIFO
expect(pollingStopped()).toBe(true)
```

`dispose()` is idempotent and safe to await more than once. It mirrors the
host scope: cleanups run last-registered-first, `effect()` calls made during
teardown are refused, and a throwing cleanup does not stop the others — the
failures surface as one `AggregateError` after the walk.

## Panel UI kit

Host-rendered panel views (`host.registerPanelView` + `host.ui`, plugin API
2.10) are plain trees, so they can be unit-tested without a browser or React.
`createTestPanelUiKit()` returns DOM-free typed builders with the published
`PluginPanelUiKit` signatures — each call returns a plain
`{ type, props, children? }` node:

```ts
import { createTestPanelUiKit } from '@claude-react-web/plugin-testkit'

const ui = createTestPanelUiKit()
const tree = ui.page({
  viewKey: 'list',
  children: [
    ui.header({ title: 'Memory', count: 2 }),
    ui.row({ key: 'own:fact.md', title: 'fact.md', chevron: true, onClick: refresh }),
  ],
})
expect(tree.children).toHaveLength(2)
```

`createTestClientHostApi()` provides a typed DOM-free `PluginClientHostApi`
for `activate(host)` tests: it exposes `ui` (including the plugin API 2.12
settings builders `settingsGroup` / `settingsRow` / `switch` / `textField` /
`linkButton`), records
`registerPanelView` / `registerPanel` / `registerSettingsPage` calls under
`registeredPanelViews` / `registeredPanels` / `registeredSettingsPages`, backs
`effect` / `signal` with the same recording scope as
`createTestPluginContext()`, captures `log` calls under `logs`, and rejects
`rpc` / `executeCommand` / `sessionRpc` / `updateSessionSettings` until a test
stubs them (pass `rpc`, `executeCommand`, or `updateSessionSettings` options, or
use the helpers below):

For typed RPC contracts (plugin API 2.14), `createTestRpcHost()` captures
`ctx.rpc.register` registrations and exposes
`invoke(rpcId, method, params, options)` — it validates input/output/declared
errors against the contract, builds the `RpcCallContext`, and records emitted
events under `events`. On the client side, `createTestRpcClientStub(handlers)`
returns a `host.rpc`-compatible function plus a `calls` log:

```ts
const rpcHost = createTestRpcHost({ pluginId: 'com.example.memory' })
const registration = rpcHost.ctx.rpc.register(MemoryRpc, handlers)
const snapshot = await rpcHost.invoke('memory', 'audit', undefined, { sessionId: 's-1' })
registration.events.emit('changed', { revision: 2 }, { sessionId: 's-1' })
expect(rpcHost.events).toHaveLength(1)

const stub = createTestRpcClientStub({ audit: () => snapshot })
const client = createTestClientHostApi({ pluginId: 'com.example.memory', rpc: stub.rpc })
```

```ts
const host = createTestClientHostApi({ pluginId: 'com.example.memory' })
await activate(host)
expect(host.registeredPanelViews.map((entry) => entry.panelId)).toEqual(['memory'])
const view = host.registeredPanelViews[0].definition.create({
  pluginId: host.pluginId,
  panelId: 'memory',
  sessionId: 's-1',
  cwd: '/repo',
  services: { locale: 'en' },
  invalidate: () => {},
  close: () => {},
})
expect(view.render().type).toBe('page')
```

The testkit builders do not render anything: use the host's renderer tests
(`src/app-plugins/panel-ui.test.tsx`) for visual/ARIA behavior. The host's own
pure builders (`src/app-plugins/panel-ui-builders.ts`) are what production
plugins import in tests when asserting exact host node props.

## What the testkit does not do

- It does not run the host's permission checker. A handler that needs
  `git.write` should be tested against the host's Git gateway or with a fake
  `git` object that throws the same `GitError` shape.
- It does not mount a client bundle. For that, use the host's component tests
  and `pluginPanelRegistry` fixtures.
- It does not validate the manifest. Use
  `shared/app-plugins/manifest-validator.ts` directly (it is pure).

## Local install loop

1. Build the plugin: `node build.mjs` → `dist/service.mjs`.
2. Plugin Center → **Add plugin** → the local directory.
3. Enable, then open the plugin's page → **Tool servers** pane to confirm the
   server registered and its tools are listed.
4. After editing source, rebuild and re-install (or use dev-linked install,
   which points at the author's directory; a restart re-activates it).
