# App Plugin Effect Scope Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give both halves of an App Plugin a host-owned, per-activation effect scope (`effect` / `signal`) so every resource a plugin registers is torn down LIFO, idempotently, with per-phase budgets and rollback on activation failure, and enforce the SDK version gate that makes the additive API change safe.

**Architecture:** A dependency-free `EffectScope` in `shared/app-plugins/` is created once per activation by the server runner and the client loader. The host binds `effect`/`signal` onto `PluginCtx` and `PluginClientHostApi`; teardown runs signal abort → plugin hooks → effects → panel unregister. A closed-scope gate refuses late registrations on host surfaces that outlive the runtime.

**Tech Stack:** TypeScript (NodeNext for server/shared, Bundler for the client), Vitest, React 19 (client only), Node 20+.

**Spec:** `docs/superpowers/specs/2026-12-07-plugin-effect-scope-design.md`

## Global Constraints

- `packages/plugin-api` is a published, self-contained SDK: it must never import `shared/` or `server/`. Duplicate the public types there; the host mirrors them in `server/app-plugins/runtime-v2/types.ts`.
- No new runtime dependencies.
- Server diagnostics go through `createLogger('app-plugins:v2')` / the runner's existing logger; client warnings use `console.warn` prefixed `[plugin:<id>]`.
- Version constants: public `PLUGIN_API_VERSION = '2.1.0'` (`packages/plugin-api/src/types.ts`), host `HOST_PLUGIN_API_VERSION = '2.1.0'` (`shared/app-plugins/manifest.ts`). A test pins them equal.
- Budgets are per phase. Server: module `deactivate()` keeps `timeoutMs` (30 s default); effect disposal uses `teardownTimeoutMs` (5 s default). Client: each teardown phase is bounded by `CLIENT_TEARDOWN_TIMEOUT_MS = 5000`.
- Teardown failures are logged, never block disable/uninstall/shutdown.
- Effects are not a sandbox; trust model B is unchanged.
- Late registration (after teardown starts) is refused without executing and without throwing.
- Existing behavior is preserved: the client module-level `deactivate()` still runs; an `activate()` return value that is not a function is ignored; `plugins/git-panel` needs no source change (its returned panel disposer is now honored).
- The working tree may contain unrelated in-progress changes. Stage only the files each task names; never `git add -A`.

## Review Focus

These are the failure modes the spec implies but whose tests are easy to forget; each is pinned in the owning task's test list.

1. Late async work calling `effect()` after teardown — must warn, not execute, not throw. (Tasks 1, 2, 3.)
2. A throwing disposer must not stop the remaining cleanups; every failure is logged. (Task 1.)
3. An activation timeout followed by a late `ctx.tools.register` / `host.registerPanel` — refused; inert lease / no panel. (Tasks 2, 4.)
4. A client `activate()` returning a non-function value — ignored, never called. (Task 3.)
5. Disable landing while activation is in flight, then shutdown — idempotent, one cleanup, no double module `deactivate()`. (Tasks 2, 3.)

---

### Task 1: `EffectScope` core

**Files:**
- Create: `shared/app-plugins/effect-scope.ts`
- Create: `shared/app-plugins/effect-scope.test.ts`

**Interfaces:**
- Produces (consumed by Tasks 2–4):
  - `type PluginDisposable = () => void | Promise<void>`
  - `interface PluginEffectHost { readonly signal: AbortSignal; effect(execute: () => PluginDisposable | void | Promise<PluginDisposable | void>, label?: string): PluginDisposable }`
  - `interface EffectScopeOptions { onWarn?: (message: string) => void }`
  - `class EffectScope implements PluginEffectHost` with `readonly signal`, `get closed(): boolean`, `effect(...)`, `abort(): void`, `dispose(): Promise<void>`.

- [ ] **Step 1: Write the failing test file**

`shared/app-plugins/effect-scope.test.ts`:

```ts
import { describe, expect, it, vi } from 'vitest'
import { EffectScope } from './effect-scope.js'

describe('EffectScope', () => {
  it('runs cleanups in LIFO order and dispose is idempotent', async () => {
    const order: string[] = []
    const scope = new EffectScope()
    scope.effect(() => () => { order.push('first') })
    scope.effect(() => () => { order.push('second') })
    await scope.dispose()
    await scope.dispose()
    expect(order).toEqual(['second', 'first'])
  })

  it('reverts an effect early and skips it at teardown', async () => {
    const order: string[] = []
    const scope = new EffectScope()
    const revert = scope.effect(() => () => { order.push('effect') })
    revert()
    revert()
    expect(order).toEqual(['effect'])
    await scope.dispose()
    expect(order).toEqual(['effect'])
  })

  it('awaits an async setup before running its cleanup', async () => {
    const order: string[] = []
    const scope = new EffectScope()
    scope.effect(async () => {
      await Promise.resolve()
      order.push('setup')
      return () => { order.push('cleanup') }
    })
    await scope.dispose()
    expect(order).toEqual(['setup', 'cleanup'])
  })

  it('reports a rejected async setup and still runs other cleanups', async () => {
    const warnings: string[] = []
    const order: string[] = []
    const scope = new EffectScope({ onWarn: (m) => warnings.push(m) })
    scope.effect(async () => { throw new Error('setup boom') }, 'bad-setup')
    scope.effect(() => () => { order.push('cleanup') })
    await scope.dispose()
    expect(warnings.some((m) => m.includes('bad-setup') && m.includes('setup failed'))).toBe(true)
    expect(order).toEqual(['cleanup'])
  })

  it('runs every cleanup and aggregates failures', async () => {
    const order: string[] = []
    const scope = new EffectScope({ onWarn: () => {} })
    scope.effect(() => () => { order.push('first'); throw new Error('first') })
    scope.effect(() => () => { order.push('second') })
    await expect(scope.dispose()).rejects.toBeInstanceOf(AggregateError)
    expect(order).toEqual(['second', 'first'])
  })

  it('aborts the signal before cleanups and closes the scope', async () => {
    const warnings: string[] = []
    const order: string[] = []
    const scope = new EffectScope({ onWarn: (m) => warnings.push(m) })
    scope.signal.addEventListener('abort', () => order.push('abort'))
    scope.effect(() => () => { order.push('cleanup') })
    scope.abort()
    const late = vi.fn(() => () => {})
    scope.effect(late, 'late')
    await scope.dispose()
    expect(order).toEqual(['abort', 'cleanup'])
    expect(late).not.toHaveBeenCalled()
    expect(warnings.some((m) => m.includes('late'))).toBe(true)
  })

  it('refuses an effect registered from a cleanup', async () => {
    const run = vi.fn(() => () => {})
    const scope = new EffectScope({ onWarn: () => {} })
    scope.effect(() => () => { scope.effect(run, 'nested') })
    await scope.dispose()
    expect(run).not.toHaveBeenCalled()
  })

  it('propagates a synchronous execute throw and registers nothing', async () => {
    const scope = new EffectScope()
    expect(() => scope.effect(() => { throw new Error('execute boom') })).toThrow('execute boom')
    await expect(scope.dispose()).resolves.toBeUndefined()
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run shared/app-plugins/effect-scope.test.ts`
Expected: FAIL — cannot resolve `./effect-scope.js`.

- [ ] **Step 3: Implement `EffectScope`**

Create `shared/app-plugins/effect-scope.ts` with exactly the interfaces above. Follow the algorithm in the spec (“EffectScope implementation”): an `entries` array, `entry = { label, reverted, setup, dispose }`; `effect()` refuses when `closed` (warn + no-op, callback not executed), otherwise executes first (sync throw propagates, nothing registered), then registers; thenables attach a `.then`/`.catch` immediately and teardown awaits `setup`; `abort()` sets `closed = true` then `controller.abort()`; `dispose()` caches its promise, calls `abort()`, walks entries in reverse skipping reverted entries, awaits setup then cleanup, collects failures, and throws `new AggregateError(errors, 'effect teardown failed')` only after every entry was attempted. `asDisposable` accepts only functions; any other non-nullish value warns and is treated as no cleanup.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run shared/app-plugins/effect-scope.test.ts`
Expected: PASS, 8 tests.

- [ ] **Step 5: Commit**

```bash
git add shared/app-plugins/effect-scope.ts shared/app-plugins/effect-scope.test.ts
git commit -m "feat(app-plugins): add effect scope primitive"
```

---

### Task 2: Server integration

**Files:**
- Modify: `server/app-plugins/runtime-v2/types.ts` (import + extend `PluginCtx`)
- Modify: `packages/plugin-api/src/types.ts` (public `PluginDisposable` / `PluginEffectHost`; `PluginCtx` extends it)
- Modify: `server/app-plugins/runtime-v2/runner.ts` (`RunnerOptions`, `activate`, `deactivate`)
- Modify: `server/app-plugins/runtime-v2/pool.ts` (`createContext` signature/bindings)
- Test: `server/app-plugins/runtime-v2/runner.test.ts`

**Interfaces:**
- Consumes: `EffectScope`, `PluginEffectHost` from Task 1.
- `RunnerOptions.createContext: (register, registerMention, scope: EffectScope) => PluginCtx` (was two parameters).
- `RunnerOptions.teardownTimeoutMs?: number` (default 5000).
- Produces: `PluginCtx.effect` / `PluginCtx.signal` on both the host and public type surfaces.

- [ ] **Step 1: Update the test helper and add the ordering + rollback tests**

In `runner.test.ts`, change `baseCtx` to accept `scope?: EffectScope` and add:

```ts
effect: scope ? (execute, label) => scope.effect(execute, label) : () => () => {},
signal: scope?.signal ?? new AbortController().signal,
```

Update every `createContext` call to forward the scope, e.g.:

```ts
createContext: (register, registerMention, scope) =>
  baseCtx('com.example.v2', register as any, registerMention as any, scope),
```

Add these tests:

```ts
it('tears down in order: signal abort, module deactivate, effects LIFO, host sweep', async () => {
  const events: string[] = []
  const runtime = new InProcessPluginRuntime({
    pluginId: 'com.example.v2',
    servicePath: '/virtual.mjs',
    disposeTools: () => events.push('host-sweep'),
    createContext: (register, registerMention, scope) =>
      baseCtx('com.example.v2', register as any, registerMention as any, scope),
    loadModule: async () => ({
      default: {
        activate: (ctx: PluginCtx) => {
          ctx.signal.addEventListener('abort', () => events.push('abort'))
          ctx.effect(() => () => events.push('effect-1'), 'one')
          ctx.effect(() => () => events.push('effect-2'), 'two')
        },
        deactivate: () => events.push('module'),
      },
    }),
  })
  await runtime.activate()
  await runtime.deactivate('disable')
  expect(events).toEqual(['abort', 'module', 'effect-2', 'effect-1', 'host-sweep'])
})

it('rolls back effects when activation throws', async () => {
  const events: string[] = []
  const runtime = new InProcessPluginRuntime({
    pluginId: 'com.example.v2',
    servicePath: '/virtual.mjs',
    createContext: (register, registerMention, scope) =>
      baseCtx('com.example.v2', register as any, registerMention as any, scope),
    loadModule: async () => ({
      default: {
        activate: (ctx: PluginCtx) => {
          ctx.effect(() => () => events.push('rollback'))
          throw new Error('boom')
        },
      },
    }),
  })
  await expect(runtime.activate()).rejects.toMatchObject({ code: 'activate-failed' })
  expect(events).toEqual(['rollback'])
})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run server/app-plugins/runtime-v2/runner.test.ts`
Expected: FAIL — `ctx.effect`/`ctx.signal` do not exist and `createContext` receives no scope.

- [ ] **Step 3: Implement the runner scope**

In `runner.ts`:
- Import `EffectScope` from `../../../shared/app-plugins/effect-scope.js`.
- Add `private scope: EffectScope | null = null` and `teardownTimeoutMs?: number` to `RunnerOptions` (default constant `DEFAULT_TEARDOWN_TIMEOUT_MS = 5_000`).
- In `activate()`: create the scope first with `onWarn: (message) => log.warn('[' + this.opts.pluginId + '] ' + message)`; register the host sweep as the first effect when `disposeTools` exists (`scope.effect(() => this.opts.disposeTools, 'host-contributions')`); define the `register` / `registerMention` closures before `createContext`; pass `scope` as the third argument. Wrap everything from module load onward in try/catch: on any throw, `await withTimeout(scope.dispose(), teardownTimeoutMs)` (catch and log teardown failures), clear the field if it is still this scope, then rethrow the original error (preserving `no-activate` codes).
- In `deactivate()`: take the scope into a local and null the field; remove the direct `this.opts.disposeTools?.()` call; call `scope?.abort()` before the module hook; keep the module `deactivate()` under the existing `timeoutMs` budget; then `await withTimeout(scope.dispose(), teardownTimeoutMs)`; both phases catch and log.
- On success, keep the scope field set (needed by `deactivate`/`reload`).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run server/app-plugins/runtime-v2/runner.test.ts`
Expected: PASS, including the two new tests.

- [ ] **Step 5: Add the timeout + late-effect tests**

```ts
it('refuses effects registered after deactivation', async () => {
  const run = vi.fn(() => () => {})
  let captured: PluginCtx | undefined
  const runtime = new InProcessPluginRuntime({
    pluginId: 'com.example.v2',
    servicePath: '/virtual.mjs',
    createContext: (register, registerMention, scope) =>
      baseCtx('com.example.v2', register as any, registerMention as any, scope),
    loadModule: async () => ({ default: { activate: (ctx: PluginCtx) => { captured = ctx } } }),
  })
  await runtime.activate()
  await runtime.deactivate('disable')
  captured!.effect(run, 'late')
  expect(run).not.toHaveBeenCalled()
})

it('bounds effect teardown without rejecting deactivate', async () => {
  const runtime = new InProcessPluginRuntime({
    pluginId: 'com.example.v2',
    servicePath: '/virtual.mjs',
    teardownTimeoutMs: 10,
    createContext: (register, registerMention, scope) =>
      baseCtx('com.example.v2', register as any, registerMention as any, scope),
    loadModule: async () => ({
      default: { activate: (ctx: PluginCtx) => { ctx.effect(() => () => new Promise<void>(() => {})) } },
    }),
  })
  await runtime.activate()
  await expect(runtime.deactivate('disable')).resolves.toBeUndefined()
})
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `npx vitest run server/app-plugins/runtime-v2/runner.test.ts`
Expected: PASS.

- [ ] **Step 7: Update the pool `createContext`**

In `pool.ts` (around line 198), change the callback to `(register, registerMention, scope)` and spread the bindings into the returned context:

```ts
effect: (execute, label) => scope.effect(execute, label),
signal: scope.signal,
```

Then run: `npx vitest run server/app-plugins/runtime-v2/manager-integration.test.ts`
Expected: PASS (existing behavior unchanged).

- [ ] **Step 8: Commit**

```bash
git add server/app-plugins/runtime-v2/types.ts packages/plugin-api/src/types.ts \
  server/app-plugins/runtime-v2/runner.ts server/app-plugins/runtime-v2/pool.ts \
  server/app-plugins/runtime-v2/runner.test.ts
git commit -m "feat(app-plugins): host server plugin effects on the activation scope"
```

---

### Task 3: Client integration

**Files:**
- Modify: `packages/plugin-api/src/types.ts` (`PluginClientHostApi` extends `PluginEffectHost`)
- Modify: `src/app-plugins/plugin-api.ts` (face + `createPluginHostApi` scope option)
- Modify: `src/app-plugins/runtime/client-loader.ts` (`ClientLoaderOptions`, runtime, activate/deactivate)
- Test: `src/app-plugins/runtime/client-loader.test.ts`

**Interfaces:**
- Consumes: `EffectScope`, `PluginEffectHost` from Task 1.
- `createPluginHostApi(pluginId: string, version: string, opts: PluginApiOptions & { scope: EffectScope }): PluginClientHostApi`.
- `ClientLoaderOptions.hostApi?: (info: ClientBundleInfo, scope: EffectScope) => PluginClientHostApi`.
- `ClientLoaderOptions.teardownTimeoutMs?: number` (test seam; default `CLIENT_TEARDOWN_TIMEOUT_MS = 5_000`).
- Internal `PluginClientRuntime` becomes `{ deactivate?(): ...; teardown?(): ...; scope: EffectScope }`.

- [ ] **Step 1: Write the failing tests**

Add to `client-loader.test.ts` (import the host type: `import type { PluginClientHostApi } from '../plugin-api'`):

```ts
it('runs signal abort, the returned teardown, module deactivate and effects in order', async () => {
  const events: string[] = []
  const loader = new ClientPluginRuntimeLoader({
    fetcher: bundleFetch(),
    importBundle: async () => ({
      default: {
        activate(host: PluginClientHostApi) {
          host.signal.addEventListener('abort', () => events.push('abort'))
          host.effect(() => () => events.push('effect'))
          return () => events.push('returned')
        },
        deactivate() { events.push('module') },
      },
    }),
  })
  await loader.activate({ id: 'p', version: '1' })
  await loader.deactivate('p')
  expect(events).toEqual(['abort', 'returned', 'module', 'effect'])
})

it('rolls back effects when activate throws', async () => {
  const events: string[] = []
  const loader = new ClientPluginRuntimeLoader({
    fetcher: bundleFetch(),
    importBundle: async () => ({
      default: {
        activate(host: PluginClientHostApi) {
          host.effect(() => () => events.push('rollback'))
          throw new Error('boom')
        },
      },
    }),
  })
  await expect(loader.activate({ id: 'p', version: '1' })).rejects.toThrow('boom')
  expect(events).toEqual(['rollback'])
  expect(loader.isActive('p')).toBe(false)
})

it('ignores a non-function activate return', async () => {
  const loader = new ClientPluginRuntimeLoader({
    fetcher: bundleFetch(),
    importBundle: async () => ({ default: { activate: () => 42 } }),
  })
  await loader.activate({ id: 'p', version: '1' })
  await expect(loader.deactivate('p')).resolves.toBeUndefined()
})

it('bounds a hanging teardown hook and still deactivates', async () => {
  const loader = new ClientPluginRuntimeLoader({
    fetcher: bundleFetch(),
    teardownTimeoutMs: 10,
    importBundle: async () => ({ default: { activate: () => () => new Promise<void>(() => {}) } }),
  })
  await loader.activate({ id: 'p', version: '1' })
  await expect(loader.deactivate('p')).resolves.toBeUndefined()
})
```

Extend the existing “tears down a runtime whose activate() finished after a deactivate landed” test so the module also registers an effect and returns a teardown hook; after `await pending`, assert each ran exactly once.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/app-plugins/runtime/client-loader.test.ts`
Expected: FAIL — `host.effect` / `host.signal` are missing; the returned hook is not called.

- [ ] **Step 3: Implement the client path**

`src/app-plugins/plugin-api.ts`: `PluginClientHostApi extends PluginEffectHost` (import the type from `../../shared/app-plugins/effect-scope.js`); `PluginApiOptions` gains `scope: EffectScope` (required on the host implementation). Return `effect: (execute, label) => scope.effect(execute, label)` and `signal: scope.signal`.

`src/app-plugins/runtime/client-loader.ts`:
- `ClientLoaderOptions`: `hostApi?: (info, scope) => PluginClientHostApi`; `teardownTimeoutMs?: number`.
- `PluginClientRuntime`: add `teardown?` and `scope`.
- `activate()`: create `const scope = new EffectScope({ onWarn: (m) => console.warn('[plugin:' + info.id + '] ' + m) })`; build the host API with `(this.opts.hostApi ?? ((i, s) => createPluginHostApi(i.id, i.version, { scope: s })))(info, scope)`; capture `const returned = await candidate.activate(hostApi)`; build the runtime with `teardown: typeof returned === 'function' ? returned : undefined`, `deactivate` from the module, and `scope`. On success/`teardown race`, use `this.teardownRuntime(runtime)` instead of calling only `runtime.deactivate?.()`. On activation failure, `await scope.dispose()` (log failures), delete the entry, unregister panels.
- Add `private async teardownRuntime(runtime)`: `runtime.scope.abort()`; then three bounded phases in order — `runtime.teardown`, `runtime.deactivate`, `() => runtime.scope.dispose()` — each through a local `runPhase(work, label)` that wraps `Promise.resolve().then(work)` in a timeout (`this.opts.teardownTimeoutMs ?? CLIENT_TEARDOWN_TIMEOUT_MS`) and logs/swallows failures.
- `deactivate(id)`: delete the entry; if `entry.runtime`, `await this.teardownRuntime(entry.runtime)`; always `pluginPanelRegistry.unregisterPlugin(id)` last; keep the no-entry branch unregistering panels.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run src/app-plugins/runtime/client-loader.test.ts src/app-plugins/plugin-api.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/plugin-api/src/types.ts src/app-plugins/plugin-api.ts \
  src/app-plugins/runtime/client-loader.ts src/app-plugins/runtime/client-loader.test.ts
git commit -m "feat(app-plugins): host client plugin effects and honor activate teardown"
```

---

### Task 4: Closed gate for late registrations

**Files:**
- Modify: `server/app-plugins/runtime-v2/runner.ts` (command/mention register closures)
- Modify: `server/app-plugins/runtime-v2/pool.ts` (wrap `tools`, `transcripts`, `mentions`, `widgets`)
- Modify: `src/app-plugins/plugin-api.ts` (`registerPanel`)
- Tests: `runner.test.ts`, `manager-integration.test.ts`, `client-loader.test.ts`

**Interfaces:**
- Consumes: `EffectScope.closed` (Task 1), the scope bindings (Tasks 2–3).
- Produces: a late `ctx.tools.register` returns `{ serverId, leaseId: 'inactive:<serverId>', active: false, dispose() {} }`; late command/mention/transcript/widget/panel calls warn and do nothing.

- [ ] **Step 1: Write the failing tests**

Runner — a late command registration is ignored:

```ts
it('ignores a command registration after deactivation', async () => {
  let captured: PluginCtx | undefined
  const runtime = new InProcessPluginRuntime({
    pluginId: 'com.example.v2',
    servicePath: '/virtual.mjs',
    createContext: (register, registerMention, scope) =>
      baseCtx('com.example.v2', register as any, registerMention as any, scope),
    loadModule: async () => ({ default: { activate: (ctx: PluginCtx) => { captured = ctx } } }),
  })
  await runtime.activate()
  await runtime.deactivate('disable')
  captured!.commands.register('late', () => ({ type: 'none', invocationId: 'i' }))
  expect(runtime.commandIds).toEqual([])
})
```

Manager — a late tool registration gets an inert lease (declare a unique id such as `late-tools-${Date.now()}` in `contributes.toolServers` via the existing `extraContributes` parameter; the module stores its ctx on `globalThis.__lateCtx`; clean that key in `afterEach`):

```ts
const lease = (globalThis as any).__lateCtx.tools.register(lateToolsId, { tools: [] })
expect(lease.active).toBe(false)
expect(toolServerRegistry.get(lateToolsId)).toBeUndefined()
```

Client — a late panel registration is refused:

```ts
it('refuses a panel registration after deactivation', async () => {
  let captured: PluginClientHostApi | undefined
  const loader = new ClientPluginRuntimeLoader({
    fetcher: bundleFetch(),
    importBundle: async () => ({ default: { activate(host: PluginClientHostApi) { captured = host } } }),
  })
  await loader.activate({ id: 'p', version: '1' })
  await loader.deactivate('p')
  const off = captured!.registerPanel('git', () => {})
  expect(pluginPanelRegistry.get('p', 'git')).toBeNull()
  expect(() => off()).not.toThrow()
})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run server/app-plugins/runtime-v2/runner.test.ts server/app-plugins/runtime-v2/manager-integration.test.ts src/app-plugins/runtime/client-loader.test.ts`
Expected: FAIL — the late calls go through (or throw) instead of being refused.

- [ ] **Step 3: Implement the gate**

- `runner.ts`: the `register` / `registerMention` closures return early with a warning when `scope.closed` (the scope is in scope during activation).
- `pool.ts`: inside `createContext`, wrap the surfaces built before the scope existed:
  - `tools`: `{ ...tools, register(serverId, provider) { if (scope.closed) { warn; return inertLease } return tools.register(serverId, provider) } }`.
  - `transcripts`: `{ register(localId, handler) { if (scope.closed) { warn; return { dispose() {} } } return transcripts.register(localId, handler) } }`.
  - `widgets`: `{ update(widgetId, payload) { if (scope.closed) { warn; return } widgets.update(widgetId, payload) } }`.
  - `mentions`: check `scope.closed` before the existing declared-id validation.
- `src/app-plugins/plugin-api.ts`: `registerPanel` returns a no-op disposer with a warning when `scope.closed`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: the same three files.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/app-plugins/runtime-v2/runner.ts server/app-plugins/runtime-v2/pool.ts \
  src/app-plugins/plugin-api.ts server/app-plugins/runtime-v2/runner.test.ts \
  server/app-plugins/runtime-v2/manager-integration.test.ts \
  src/app-plugins/runtime/client-loader.test.ts
git commit -m "fix(app-plugins): refuse host registrations after teardown"
```

---

### Task 5: SDK version gate

**Files:**
- Modify: `packages/plugin-api/src/types.ts:7` (`PLUGIN_API_VERSION`)
- Modify: `packages/plugin-api/package.json` (version)
- Modify: `shared/app-plugins/manifest.ts` (host constant)
- Modify: `shared/app-plugins/manifest-validator.ts:120-139` (engine check)
- Test: `shared/app-plugins/manifest-validator.test.ts`, new `shared/app-plugins/manifest.test.ts`
- Audit: every v2 manifest fixture

**Interfaces:**
- Produces: `HOST_PLUGIN_API_VERSION: string` exported from `shared/app-plugins/manifest.ts`; `PLUGIN_API_VERSION = '2.1.0'` exported from the SDK.

- [ ] **Step 1: Write the failing tests**

New `shared/app-plugins/manifest.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import { HOST_PLUGIN_API_VERSION } from './manifest.js'
import { PLUGIN_API_VERSION } from '../../packages/plugin-api/src/types.js'

describe('plugin API version', () => {
  it('pins the published SDK version to the host API version', () => {
    expect(PLUGIN_API_VERSION).toBe(HOST_PLUGIN_API_VERSION)
  })
})
```

Add to `manifest-validator.test.ts` (and add `pluginApi: '^2.0.0'` to the shared `base` fixture):

```ts
it('enforces the pluginApi range against the host API version', () => {
  const withApi = (pluginApi?: string) => ({
    ...base,
    engines: { ...base.engines, ...(pluginApi === undefined ? {} : { pluginApi }) },
  })
  expect(validateManifest(withApi('^2.0.0'), opts).ok).toBe(true)
  expect(validateManifest(withApi('^2.1.0'), opts).ok).toBe(true)
  expect(validateManifest(withApi('^3.0.0'), opts).errors.join(' ')).toContain('2.1.0')
  expect(validateManifest(withApi(undefined), opts).errors.join(' ')).toContain('engines.pluginApi is required for manifest v2')
  expect(validateManifest({ ...base, engines: { ...base.engines, pluginApi: 2 as any } }, opts).errors.join(' ')).toContain('engines.pluginApi must be a string range')
})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run shared/app-plugins/manifest.test.ts shared/app-plugins/manifest-validator.test.ts`
Expected: FAIL — `HOST_PLUGIN_API_VERSION` is missing and the range is not enforced.

- [ ] **Step 3: Implement the constants and enforcement**

- `packages/plugin-api/src/types.ts`: `PLUGIN_API_VERSION = '2.1.0'`.
- `packages/plugin-api/package.json`: `"version": "2.1.0"`.
- `shared/app-plugins/manifest.ts`: `export const HOST_PLUGIN_API_VERSION = '2.1.0'`.
- `shared/app-plugins/manifest-validator.ts`: import `HOST_PLUGIN_API_VERSION` and `satisfiesRange`; for v2 require a string `engines.pluginApi` and check `satisfiesRange(HOST_PLUGIN_API_VERSION, eng.pluginApi)`, with the two messages used in the test; keep the shape-only check for v1.

- [ ] **Step 4: Run the tests and audit every manifest fixture**

Run: `npx vitest run shared/app-plugins/manifest.test.ts shared/app-plugins/manifest-validator.test.ts`
Expected: PASS.

Then run: `grep -rn '"pluginApi"' plugins examples fixtures shared server packages --include=*.json --include=*.ts | head -60`
Every v2 manifest/fixture must declare a range the host satisfies. Add `pluginApi: '^2.0.0'` (or `^2.1.0` when the fixture uses effects) where missing.

- [ ] **Step 5: Run the affected suites**

Run: `npx vitest run shared/app-plugins server/app-plugins`
Expected: PASS. Fix any fixture the new rule rejects by adding the missing range (the validator error names the manifest id).

- [ ] **Step 6: Commit**

```bash
git add packages/plugin-api/src/types.ts packages/plugin-api/package.json \
  shared/app-plugins/manifest.ts shared/app-plugins/manifest-validator.ts \
  shared/app-plugins/manifest.test.ts shared/app-plugins/manifest-validator.test.ts
git commit -m "feat(app-plugins): bump the plugin API to 2.1 and enforce engines.pluginApi"
```

---

### Task 6: Testkit, docs, and example

**Files:**
- Modify: `packages/plugin-testkit/src/index.ts:85`
- Modify: `packages/plugin-testkit/package.json` (version + peer range)
- Test: `packages/plugin-testkit/test/testkit.test.ts`
- Create: `docs/plugin-api/effects.md`
- Modify: `docs/plugin-api/README.md`, `docs/plugin-api/client-ui.md`, `docs/plugin-api/testing.md`, `docs/plugin-api/manifest.md`
- Modify: `examples/hello-plugin/src/service.ts`, `examples/hello-plugin/crw-plugin.json`

**Interfaces:**
- `createTestPluginContext(options?)` returns `PluginCtx & { registeredToolServers: ...; dispose(): Promise<void> }`; its `effect`/`signal` are backed by an in-package recording scope (LIFO cleanups, signal aborts on `dispose()`).

- [ ] **Step 1: Write the failing testkit test**

Add to `packages/plugin-testkit/test/testkit.test.ts`:

```ts
it('runs recorded effect cleanups LIFO on dispose and aborts the signal', async () => {
  const order: string[] = []
  const ctx = createTestPluginContext()
  ctx.signal.addEventListener('abort', () => order.push('abort'))
  ctx.effect(() => () => order.push('first'))
  ctx.effect(() => () => order.push('second'))
  await ctx.dispose()
  expect(order).toEqual(['abort', 'second', 'first'])
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run packages/plugin-testkit/test/testkit.test.ts`
Expected: FAIL — `ctx.effect` / `ctx.dispose` are missing.

- [ ] **Step 3: Implement the recording scope**

Inside `packages/plugin-testkit/src/index.ts` (no imports outside the package): a small `RecordingScope` with `signal`, `effect()` (records the returned function; returns a revert that removes it), and `dispose()` (aborts, then runs recorded cleanups in reverse). `createTestPluginContext` spreads `effect: (execute, label) => scope.effect(execute, label)`, `signal: scope.signal`, and `dispose: () => scope.dispose()`. Bump the package to `2.1.0` and the `@claude-react-web/plugin-api` peer range to `^2.1.0`.

- [ ] **Step 4: Run the testkit test**

Run: `npx vitest run packages/plugin-testkit/test/testkit.test.ts`
Expected: PASS.

- [ ] **Step 5: Write the docs and example**

- New `docs/plugin-api/effects.md`: the two-member API, the semantics table (LIFO, async setup, throwing disposer, late registration, revert handle), the signal patterns (`addEventListener(..., { signal })`, Node `events.on(..., { signal })`), activation-failure rollback, the pluginApi 2.1 requirement, and a migration note (additive; feature-detect on older hosts).
- `docs/plugin-api/README.md`: add `effects.md` to the table and a rule that long-lived resources belong in `ctx.effect`.
- `docs/plugin-api/client-ui.md`: the lifecycle section now lists signal abort → returned hook → module `deactivate()` → effects → panel unregister, and documents `host.effect` / `host.signal`.
- `docs/plugin-api/testing.md`: document `createTestPluginContext().dispose()`.
- `docs/plugin-api/manifest.md`: note that `engines.pluginApi` is enforced and the current contract is `^2.1.0`.
- `examples/hello-plugin`: add one effect cleanup (e.g. a 1 s interval cleared by `ctx.effect`) and set `engines.pluginApi` to `^2.1.0`.

- [ ] **Step 6: Verify the example builds and the workspace typechecks**

Run: `node examples/hello-plugin/build.mjs`
Expected: writes `examples/hello-plugin/dist/service.mjs` with no error.

Run: `npm run typecheck`
Expected: PASS across all configs.

- [ ] **Step 7: Commit**

```bash
git add packages/plugin-testkit/src/index.ts packages/plugin-testkit/package.json \
  packages/plugin-testkit/test/testkit.test.ts docs/plugin-api examples/hello-plugin
git commit -m "docs(app-plugins): document effects and cover them in the testkit"
```

---

## Self-Review

**1. Spec coverage**

| Spec section | Task |
| --- | --- |
| Public API (`PluginEffectHost`, `EffectScope`) | 1 |
| Semantics table (LIFO, async, errors, late registration, signal) | 1 |
| EffectScope implementation / abort-closes | 1 |
| Server lifecycle (runner, pool, per-phase budgets, rollback) | 2 |
| Client lifecycle (loader, returned hook, module deactivate, budgets, race) | 3 |
| Closed gate for host registration surfaces | 4 |
| Versions + `engines.pluginApi` enforcement | 5 |
| Testkit, docs, examples | 6 |
| Existing gaps: client return value, pluginApi range | 3, 5 |

**2. Step scan.** Every test step names the file and the assertions; every implementation step names the signature and the values the spec pins. No “handle edge cases” or TBD lines.

**3. Type consistency.** `EffectScope`, `PluginDisposable`, `PluginEffectHost`, `teardownTimeoutMs`, `CLIENT_TEARDOWN_TIMEOUT_MS`, `createContext(register, registerMention, scope)`, `hostApi(info, scope)`, and `HOST_PLUGIN_API_VERSION` are used with the same names in every task that touches them.

**4. Review Focus mapping.** (1) late effects: Task 1 “aborts the signal…closes the scope”, Task 2 “refuses effects registered after deactivation”, Task 4 late command/panel; (2) throwing disposer: Task 1 “aggregates failures”; (3) timeout + late host registration: Task 2 timeout test, Task 4 manager/client tests; (4) non-function return: Task 3; (5) activation race + shutdown: Task 3 race test, Task 2 idempotent deactivate.

**5. Proportion.** Code blocks are test assertions and signatures, not implementation bodies; the `EffectScope` body is described in one paragraph and deferred to the spec’s algorithm.

## Deviations from the spec

- **`plugins/git-panel` is not migrated.** Its only global is an id-guarded `<style>` element; its poll timer and DOM listeners are mount-scoped and already cleaned by the panel mount disposer. Its `activate()` already returns `host.registerPanel(...)`, which Task 3 now honors — that pattern is covered by the client-loader test. The spec’s “move git-panel listeners onto effect/signal” line is superseded by this finding.
- **`ctx.widgets.update` joins the closed gate.** A late widget push after disable would re-add a cached payload the manager just cleared; the spec’s closed-gate list is extended to widgets for the same reason.
- **Test-seam timeout options.** `RunnerOptions.teardownTimeoutMs` and `ClientLoaderOptions.teardownTimeoutMs` are exposed primarily so tests can use 10 ms instead of waiting 5 s; production defaults match the spec.