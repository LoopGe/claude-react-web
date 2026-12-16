# Testing a plugin

`@claude-react-web/plugin-testkit` provides a fake session-bound tool context
and a server-runtime context that records registrations. It has no dependency
on the host, a live session, or a repository.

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
