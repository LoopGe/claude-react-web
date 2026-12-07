# App Plugin effect scope design — host-managed plugin resources

> 2026-12-07, proposed. A design for giving both halves of an App Plugin a
> host-owned, per-activation effect scope: `ctx.effect()` / `ctx.signal` on the
> server, and `host.effect()` / `host.signal` on the client. Every resource a
> plugin registers during activation is torn down automatically on
> disable / uninstall / reload / shutdown, in LIFO order, with a bounded wait
> and error isolation. An activation that fails or times out rolls its effects
> back before the failure is reported.

## Context

App Plugins are the app's extension system (manifest v2, trust model B):
pre-built ESM halves, the service half running in-process with a curated
`PluginCtx`, the client half running in the page with a curated
`PluginClientHostApi`. The full contract is
`docs/plugin-api/` and the implementation lives in
`shared/app-plugins/`, `server/app-plugins/runtime-v2/`, and `src/app-plugins/`.

Today the lifecycle contract is split:

- **Server.** `InProcessPluginRuntime.activate()` calls the module's
  `activate(ctx)`. `deactivate()` clears the runner's command/mention handler
  maps, calls the pool's `disposeTools` sweep, then calls the module's
  `deactivate()` under a 30 s timeout
  (`server/app-plugins/runtime-v2/runner.ts`). Whatever the plugin created
  directly — intervals, listeners, watchers, sockets, async loops — is the
  plugin's own responsibility. On activation failure the runner clears its
  maps and tool leases but has no way to roll back plugin-owned resources.
- **Client.** `ClientPluginRuntimeLoader.activate()` calls
  `activate(hostApi)`; `deactivate()` calls the module's `deactivate()` and
  unregisters the plugin's panels (`src/app-plugins/runtime/client-loader.ts`).
  `docs/plugin-api/client-ui.md` promises that the function returned by
  `activate` runs on teardown, but the loader ignores the return value.

Two gaps were found while designing this:

1. **The client `activate()` return value is ignored.** The documented
   teardown hook does not run.
2. **`engines.pluginApi` is never checked against the host.** The manifest
   validator only checks that the field is a string
   (`shared/app-plugins/manifest-validator.ts`); a plugin built for a newer
   SDK installs on an older host and fails at activation. The API version
   cannot evolve safely until this is fixed.

The problem the effect scope solves: a plugin that does background work has
no single place to register its cleanup, no lifetime signal, no ordering
guarantee, and no rollback when activation fails halfway. Every new host
surface (tool servers, mention sources, transcript importers, widgets)
increases the number of things an author must remember to release.

The Cordis framework (studied as a design reference) demonstrates the value
of scoped effects: every registration is bound to a component lifetime and
unwinds automatically. This design borrows the primitive without importing
the framework or its dependency/service graph — App Plugins remain
independent leaves.

## Goals

- One effect scope per **activation**, never reused across reloads.
- A plugin can register any cleanup: `ctx.effect(execute, label?)` returns a
  disposer; `execute` may return a cleanup function, `void`, or a promise of
  either.
- Teardown is **LIFO**, **idempotent**, **async-aware**, **error-isolated**,
  and **time-bounded**.
- A lifetime `AbortSignal` (`ctx.signal` / `host.signal`) aborts at the start
  of deactivation, before any disposer runs.
- Activation failure or timeout rolls back everything the activation had
  registered.
- Late registration (after teardown started) is refused without executing
  the callback; never creates a resource, never recurses, never throws into
  an unrelated async task.
- Both halves expose the same shape and the same semantics.
- Fully additive to the plugin API: existing plugins keep working.

## Non-goals

- No sandbox, no capability ceiling change. Effects do not alter trust model B.
- No Cordis-style fibers, service registry, dependency injection, isolate
  realms, intercept metadata, or component replacement/HMR.
- No automatic interception of `setTimeout`, `setInterval`, `addEventListener`,
  `EventEmitter.on`, or observers. Not reliably possible across Node and the
  browser; the API is an explicit primitive instead.
- No effect scope on `PluginToolContext`: tool handlers are per-call and
  already receive a per-call `AbortSignal`. Their lifetime is the tool call,
  not the plugin.
- No new runtime dependencies.

## Anti-goals

- Effect teardown must never block or fail `disable` / `uninstall` / shutdown.
- The mechanism must not introduce unhandled rejections for plugin code that
  finishes work after deactivation.
- A plugin that declares a compatible API range must not begin failing to
  load purely because this feature shipped.
- The host must not need to know plugin-specific resource types to clean up;
  the scope is generic.

## Constraints

- `@claude-react-web/plugin-api` is a published, self-contained SDK: it must
  not import internal host paths. The host-side implementation lives in
  `shared/app-plugins/`, which both server and client code may import.
- Server logging goes through `createLogger` (`server/log.ts`); labels are
  included in messages. Client diagnostics use `console` (existing plugin
  loader precedent).
- Server code targets Node 20+; the client targets evergreen browsers.
  `AbortController` and `AggregateError` are available in both.
- The published SDK version is `2.0.0` today. Adding members is a minor bump.
- The repository's metrics registry only accepts finite enum labels; plugin
  ids must never become metric labels.

## Public API

### Shared shape (both halves)

```ts
export type PluginDisposable = () => void | Promise<void>

export interface PluginEffectHost {
  /**
   * Aborted when deactivation begins, before the module's `deactivate()` and
   * before any effect disposer runs. Use it to stop long-running work:
   * `addEventListener(..., { signal })`, `events.on(emitter, name, { signal })`,
   * or check `signal.aborted` between steps.
   */
  readonly signal: AbortSignal

  /**
   * Run `execute` now and register its cleanup.
   *
   * - Return a function: that function is the cleanup.
   * - Return `void`: the effect holds no resource.
   * - Return a promise: teardown awaits the setup before running its cleanup;
   *   a rejected setup is logged with its label and does not block other
   *   cleanups.
   * - Throwing synchronously propagates to the caller (activation then fails
   *   and the whole activation is rolled back).
   *
   * The returned handle reverts this effect early; it is idempotent and
   * optional (teardown performs the same cleanup automatically).
   */
  effect(
    execute: () => PluginDisposable | void | Promise<PluginDisposable | void>,
    label?: string,
  ): PluginDisposable
}
```

Mount points:

- Server: `PluginCtx extends PluginEffectHost` (public type in
  `packages/plugin-api/src/types.ts`, host mirror in
  `server/app-plugins/runtime-v2/types.ts`).
- Client: `PluginClientHostApi extends PluginEffectHost` (public type in
  `packages/plugin-api/src/types.ts`, implementation in
  `src/app-plugins/plugin-api.ts`).

### Semantics table

| Situation | Behavior |
| --- | --- |
| `effect(() => () => clearInterval(t))` | Registered; disposed in LIFO order at teardown. |
| `effect(async () => { const c = await open(); return () => c.close() })` | Teardown awaits setup, then closes. Setup rejection is logged; other effects still run. |
| `execute` throws synchronously | Propagates to the caller. The effect is not registered. Activation failure rolls back every effect registered so far. |
| A cleanup throws | Logged with its label; remaining cleanups still run; the scope reports an `AggregateError` to its owner, which logs it; deactivation still completes. |
| `effect()` called after teardown started | Callback is **not executed**; one warning with the label; returns a no-op disposer. |
| The returned revert handle is called twice | Idempotent; the second call does nothing. |
| Revert handle called before teardown | Runs that cleanup immediately (idempotent); teardown skips it. |
| A cleanup calls `effect()` | Refused by the closed-scope rule above; no recursion. |
| `signal` | Aborted at teardown start, before `deactivate()` and before any disposer. The scope is closed at the same moment: teardown begins at `abort()`, not at `dispose()`. |
| Module `deactivate()` / the client returned hook calls `effect()` | Refused (scope already closed); no resource is created during teardown. |

Why late registration is refused rather than thrown: plugin async work often
lands after disable; a throw would become an unhandled rejection, and
executing the callback would create a resource (or recurse) during cleanup.
Refusing is the only behavior that cannot create a new problem.

## EffectScope implementation

New file: `shared/app-plugins/effect-scope.ts`. Pure TypeScript, no Node or
DOM imports, shared by the server runner and the client loader.

```ts
export interface EffectScopeOptions {
  /** Receives warnings and cleanup failures; the owner adds its plugin prefix. */
  onWarn?: (message: string) => void
}

export class EffectScope {
  readonly signal: AbortSignal
  get closed(): boolean
  effect(execute: () => PluginDisposable | void | Promise<PluginDisposable | void>, label?: string): PluginDisposable
  /** Mark the scope closed and abort the signal, without running cleanups. Idempotent. */
  abort(): void
  /** Abort (idempotent) + run every pending cleanup in reverse registration order; idempotent. */
  dispose(): Promise<void>
}
```

Internal entry:

```ts
interface Entry {
  label: string
  reverted: boolean
  setup: Promise<void> | null
  dispose: PluginDisposable | null
}
```

Algorithm:

```
effect(execute, label):
  if closed: warn("effect '<label>' ignored after teardown"); return noop
  entry = { label, reverted: false, setup: null, dispose: null }
  entries.push(entry)
  result = execute()                    // synchronous throw propagates; entry is dropped
  if isThenable(result):
    entry.setup = Promise.resolve(result)
      .then(value => { entry.dispose = asDisposable(value) })
      .catch(error => warn("effect '<label>' setup failed: " + message(error)))
  else:
    entry.dispose = asDisposable(result)
  return () => revert(entry)

revert(entry):
  if entry.reverted: return
  entry.reverted = true
  await entry.setup
  if entry.dispose: await entry.dispose()

abort():
  if closed: return
  closed = true
  controller.abort()

dispose():
  if disposing: return the same promise
  abort()
  errors = []
  for entry of entries reversed:
      if entry.reverted: continue
      try { await revert(entry) }
      catch (error) { warn(...); errors.push(error) }
  entries.clear()
  if errors.length: throw new AggregateError(errors, "effect teardown failed")
```

Notes:

- `closed` is set by `abort()` before the signal fires, so a concurrent
  `effect()` cannot slip in and a teardown hook cannot register a new
  resource. Cleanups still wait for `dispose()`.
- The dispose promise is cached; repeated calls share it (no double teardown).
- `asDisposable` accepts only functions; any other non-nullish value is a
  programming error: warn and treat as no cleanup (do not throw from
  teardown for a type mistake made during setup).
- Labels are diagnostic only. They never reach the UI or metrics.
- The scope does not prefix messages; the owner knows the plugin id.

## Server lifecycle integration

### Runner (`server/app-plugins/runtime-v2/runner.ts`)

Activation:

```
scope = new EffectScope({ onWarn: message => log.warn(`[${pluginId}] ${message}`) })
scope.effect(() => opts.disposeTools, 'host-contributions')   // registered first → runs last
ctx = opts.createContext(register, registerMention, scope)
try:
  await withTimeout(module.activate(ctx), activationTimeoutMs)
catch (error):
  await withTimeout(scope.dispose(), teardownTimeoutMs).catch(teardownError => log.warn(...))
  throw PluginRuntimeError('activate-failed', ...)   // the original error
```

Registration order matters: the pool's existing host sweep (tool-server
leases + transcript service) is registered as the **first** effect, so LIFO
teardown runs plugin effects first and host-owned provisions last.

Deactivation (single teardown lane):

```
activated = false
handlers.clear(); mentionHandlers.clear(); module = null
scope.abort()                                                          // 1. signal + closed
await withTimeout(mod?.deactivate?.(), opts.timeoutMs ?? 30000).catch(log) // 2. module cleanup
await withTimeout(scope.dispose(), teardownTimeoutMs).catch(log)       // 3. effects + host sweep
```

- `scope.dispose()` aborts again (idempotent) and runs cleanups in LIFO order.
- A failing or hanging phase is logged and does not stop the next phase.
- **Budgets are per phase.** The module `deactivate()` keeps the existing
  `timeoutMs` budget (30,000 ms default); effect disposal gets the new
  `RunnerOptions.teardownTimeoutMs`, default **5,000 ms**. They are
  independent: a slow module hook does not eat the effect budget, and a
  hanging cleanup does not extend the module wait. Activation keeps its
  existing budget as well.
- Because `scope.abort()` closes the scope, a module `deactivate()` that
  calls `ctx.effect()` is refused with a warning instead of registering a
  new resource during teardown.
- The host cannot forcibly stop in-process code; a budget only stops
  waiting. This matches the existing `deactivate()` behavior and is
  documented.
- `reload()` keeps its current shape (`deactivate('reload')` then
  `activate()`); a fresh scope is created per activation.
- The pool's activation-race path (`runtime.deactivate('activation-race')`)
  uses the same teardown lane.

### Pool (`server/app-plugins/runtime-v2/pool.ts`)

- `createContext(register, registerMention, scope)` gains the scope argument;
  the returned `PluginCtx` spreads `scope.effect` and `scope.signal`.
- `disposeTools` stays where it is built (it owns leases and the transcript
  service); the runner registers it as the first effect. No separate call
  remains in `deactivate()`.
- No change to permission checking, grants, or plugin identity.

### The closed gate covers host registration surfaces

Effects are not the only things that can outlive a runtime. After an
activation timeout the module keeps running; a late `ctx.tools.register`
would append a lease to the pool after the host sweep already ran, and a
late client `registerPanel` would leave a panel behind because the loader
unregistered the plugin's panels earlier in the lane. The same closed check
guards the surfaces that outlive the runtime:

- Server `ctx.tools.register`: when the scope is closed, warn and return an
  inert lease (`active: false`, no-op `dispose`) instead of registering.
- Server `ctx.commands.register` / `ctx.mentions.register` /
  `ctx.transcripts.register`: the runner's maps are per-runtime; a late call
  is ignored with a warning (it would otherwise collide on a later reload).
- Client `host.registerPanel`: when the scope is closed, warn and return a
  no-op disposer; the lane has already unregistered the plugin's panels.

These checks live with the host that owns each surface (pool, runner, client
loader/host API), not inside `EffectScope`; the scope only exposes `closed`.

### Types

- `PluginCtx` in `server/app-plugins/runtime-v2/types.ts` and
  `packages/plugin-api/src/types.ts` extends `PluginEffectHost`.
- `PluginToolContext` is unchanged.

## Client lifecycle integration

### Loader (`src/app-plugins/runtime/client-loader.ts`)

Per activation:

```ts
const scope = new EffectScope()
const hostApi = createPluginHostApi(id, version, { scope })   // effect + signal bound
const returned = await candidate.activate(hostApi)
if (typeof returned === 'function') runtime.teardown = returned
```

- **Activation failure:** `await scope.dispose()` (rollback), then delete the
  entry and unregister the plugin's panels (existing behavior).
- **Activation race** (disable/uninstall lands while `activate()` is running):
  the existing entry-identity check runs the same teardown lane described
  below before returning.
- **Deactivation order** (one shared teardown lane, also used by the race
  path):
  1. `scope.abort()` — signal aborts and the scope closes; no new effects or
     panels can be registered from here on;
  2. `await withTimeout(runtime.teardown?.(), CLIENT_TEARDOWN_TIMEOUT_MS)` —
     the activation-specific hook returned by `activate()` (fixes the
     existing gap); a throwing hook is logged and swallowed;
  3. `await withTimeout(moduleDeactivate?.(), CLIENT_TEARDOWN_TIMEOUT_MS)` —
     the module-level `deactivate()` export, still honored (existing
     behavior, fully additive);
  4. `await withTimeout(scope.dispose(), CLIENT_TEARDOWN_TIMEOUT_MS)` —
     plugin effects LIFO;
  5. `pluginPanelRegistry.unregisterPlugin(id)` — panels last, so plugin
     cleanup can still touch its own DOM.
- **Budgets:** each client phase is bounded by
  `CLIENT_TEARDOWN_TIMEOUT_MS = 5000`. A hanging hook or cleanup is logged
  and the lane continues. `shutdown()` awaits plugins serially, so a bound is
  required to keep app teardown responsive.
- Idempotent: repeated `deactivate()` returns; a failed activation leaves no
  half-live runtime (existing invariant, now including effects).

### Client host API (`src/app-plugins/plugin-api.ts`)

`createPluginHostApi` accepts the scope from the loader and exposes
`effect` / `signal`. The panel registry keeps single ownership in the loader;
`registerPanel` is not additionally registered as an effect (double
disposal would be harmless but adds no value).

### Recommended plugin patterns

```ts
export default function activate(host: PluginClientHostApi) {
  const observer = new MutationObserver(refresh)
  observer.observe(document.body, { childList: true })
  host.effect(() => () => observer.disconnect(), 'observe-body')

  const timer = setInterval(refresh, 5000)
  host.effect(() => () => clearInterval(timer), 'poll')

  document.addEventListener('keydown', onKey, { signal: host.signal })
}
```

This is why v1 does not add `ctx.on()` / `ctx.timeout()` helpers: the
standard `AbortSignal` composition (`addEventListener` options, Node's
`events.on(emitter, name, { signal })`) plus `effect` covers the real cases.

## Versioning, compatibility, and the pluginApi gate

### Versions

- `packages/plugin-api`: `PLUGIN_API_VERSION` `2.0.0 → 2.1.0`; package
  version `2.0.0 → 2.1.0`.
- Host: new `HOST_PLUGIN_API_VERSION = '2.1.0'` in
  `shared/app-plugins/manifest.ts`.
- The published SDK cannot import host internals, so the two constants are
  duplicated by design and pinned equal by a test (the repo's established
  pattern for duplicated contracts).
- Additive: manifests declaring `^2.0.0` remain installable; plugins that use
  effects should declare `^2.1.0`.

### Enforce `engines.pluginApi` (required for safe evolution)

`shared/app-plugins/manifest-validator.ts` changes from shape-only to range
validation against `HOST_PLUGIN_API_VERSION`:

- v2 manifest without `engines.pluginApi` → error ("required for v2");
- range not satisfied by the host API version → error naming both;
- v1 manifests keep the optional shape check (v1 is retired anyway; the host
  only accepts v2 per `manifest.ts`, but the validator still has the branch).

Audit before shipping: `plugins/*`, `examples/*`, `fixtures/app-plugins/*`,
and all test manifests. A wrong range now surfaces as `incompatible` with a
clear `lastError` instead of a crash at activation.

### Old-host compatibility for plugin authors

Document a feature-detect for plugins that want to run on both:

```ts
if (!ctx.effect) { /* 2.0 host: fall back to manual cleanup */ }
```

## Testing plan

### New: `shared/app-plugins/effect-scope.test.ts`

1. LIFO order across several effects.
2. Revert handle: idempotent; early revert runs immediately; teardown skips.
3. `dispose()` idempotent; concurrent calls share one teardown.
4. Synchronous `execute` throw propagates and leaves no entry.
5. Async setup: teardown awaits setup before cleanup; rejection is reported
   and does not block other cleanups.
6. Cleanup throw: all cleanups run; `AggregateError` contains every failure.
7. After teardown starts, `effect()` does not execute the callback, warns
   once with the label, returns a no-op.
8. `signal` is aborted before the first cleanup.
9. A cleanup that calls `effect()` is refused, no recursion.
10. `abort()` closes the scope (a later `effect()` is refused) but does not
    run cleanups; `dispose()` afterwards runs them.

### Extend: `server/app-plugins/runtime-v2/runner.test.ts`

1. Deactivation order: signal abort → module `deactivate()` → plugin effects
   → host sweep (tool leases / transcripts).
2. Activation throw rolls back all effects and releases tool leases.
3. Activation timeout rolls back the same way.
4. Teardown timeout does not block `deactivate()` from returning; the module
   hook keeps its own budget, separate from the effect budget.
5. Repeated `deactivate()` is safe.
6. A module `deactivate()` that calls `ctx.effect()` is refused (scope closed
   by the preceding `abort()`).

### Extend: pool integration (`runtime-v2/manager-integration.test.ts` or a focused new test)

- A test plugin registers an interval plus a tool server; after disable the
  interval is stopped and the fake registry's lease is disposed.
- Ordering assertion: plugin effect cleanup runs before the host lease sweep.
- A `ctx.tools.register` that lands after teardown returns an inert lease
  (`active: false`) and does not touch the registry.

### Extend: `src/app-plugins/runtime/client-loader.test.ts`

1. The function returned by `activate` runs exactly once on deactivate.
2. Effects run on deactivate.
3. Activation failure rolls back effects and unregisters panels.
4. Disable during activation still tears the scope down.
5. Repeated deactivate is idempotent.
6. The module-level `deactivate()` still runs, after the returned hook and
   before the effects.
7. A hanging hook is bounded and the lane continues.
8. A `registerPanel` call after teardown is refused and leaves no panel.

### Testkit

`createTestPluginContext()` returns a context implementing `PluginEffectHost`
with a small **in-package recording scope**: `effect` records cleanups and
`dispose()` runs them LIFO; `dispose()` also aborts the signal. It cannot
import the host's `EffectScope` because `packages/plugin-testkit` is a
separately published package that only depends on
`@claude-react-web/plugin-api`; the host's real scope semantics are unit
tested in `shared/`. The testkit's implementation is for author assertions
("my plugin cleaned up"), not for validating host behavior. Its
`@claude-react-web/plugin-api` peer/dev range moves to `^2.1.0`, since its
returned `PluginCtx` now includes the new required members. Keep
`createTestToolContext()` unchanged.

### Version tests

- `PLUGIN_API_VERSION === HOST_PLUGIN_API_VERSION`.
- Validator: `^2.1.0` accepted; `^2.0.0` accepted (host 2.1 satisfies it);
  `^3.0.0` rejected; missing on v2 rejected; non-string rejected.

## Documentation and examples

| File | Change |
| --- | --- |
| `docs/plugin-api/effects.md` | New: semantics, ordering, error isolation, late registration, signal patterns, migration. |
| `docs/plugin-api/client-ui.md` | Correct the lifecycle section: the returned disposer now actually runs; document effect/signal. |
| `docs/plugin-api/testing.md` | Testkit cleanup assertions; local install loop unchanged. |
| `docs/plugin-api/README.md` | Add effects.md to the table; add "resources belong in `ctx.effect`" to the enforced rules. |
| `docs/plugin-api/manifest.md` | Note the enforced `engines.pluginApi` range and the 2.1 SDK. |
| `packages/plugin-api/src/index.ts` | Export `PluginDisposable`, `PluginEffectHost`; bump the version constant. |
| `examples/hello-plugin` | Add an interval + effect demonstration. |
| `plugins/git-panel` | Move its window/DOM listeners onto effect/signal (validates the API on a real plugin). |

## Rollout

| Phase | Content |
| --- | --- |
| 1 | `shared/app-plugins/effect-scope.ts` + unit tests. |
| 2 | Runner/pool/types integration + server tests. |
| 3 | Client loader/host API integration, the returned-disposer fix, client tests. |
| 4 | Version constant, validator enforcement, manifest audit, testkit, docs, examples. |

Phases 1–4 ship together; the feature is not usable end-to-end before the
version gate is enforced. Optional follow-ups (not part of this design):
`ctx.on()` / `ctx.timeout()` conveniences, an effect-failure counter metric
(finite labels only, e.g. phase), auto-registration of every host disposer.

## Risks and trade-offs

| Risk | Mitigation |
| --- | --- |
| Deactivation latency grows with async cleanups | Per-phase budgets: module hook keeps its existing 30 s, effect disposal gets 5 s; the client bounds each phase at 5 s. A timeout stops waiting and logs; disable still completes. |
| A cleanup hangs forever | In-process trust boundary; the host cannot kill code. Same limitation as today's `deactivate()` timeout; documented. |
| Client `activate()` return value changes from ignored to honored | Only functions are treated as teardowns; release note; this restores the documented contract. |
| Enforcing `pluginApi` marks existing manifests incompatible | Audit bundled/examples/fixtures first; the failure is explicit (`incompatible` + `lastError`), never a silent load. |
| Authors bypass the mechanism with raw timers | Documented convention and examples; not preventable in-process, and not a sandbox claim. |
| Late `effect()` is silently skipped | Warn log with label; documented. |
| Duplicated API version constants drift | Equality test pins them. |

### Alternatives rejected

- **Require `activate()` to return a disposer only.** Covers neither
  resources registered early in activation nor per-resource rollback; the
  return hook is kept as a complement, not the mechanism.
- **AsyncLocalStorage auto-tracking.** Cannot reliably capture timers or DOM
  listeners, especially in the browser.
- **A disposer on every Host API method.** Covers host resources only, not
  plugin-owned resources, and bloats every signature.
- **Adopt Cordis wholesale.** Conflicts with CRW's leaf-plugin model, trust
  boundary, manifest contract, and Plugin Center product design (decided
  earlier; not reopened here).

## Acceptance criteria

- [ ] A plugin creating intervals/listeners/observers leaves nothing running
      after disable, on both server and client (one test plugin per half).
- [ ] Activation failure or timeout leaves no resource behind; tool leases
      are released.
- [ ] A throwing cleanup does not stop other cleanups; every failure is
      logged.
- [ ] The client `activate()` return value runs exactly once.
- [ ] `effect()` after teardown only warns and never executes.
- [ ] `signal` aborts at deactivation start; the scope is closed from that
      moment.
- [ ] Late host registrations after teardown (`ctx.tools.register`,
      `host.registerPanel`) are refused and leave no lease/panel.
- [ ] The client module-level `deactivate()` still runs.
- [ ] `engines.pluginApi: ^2.1.0` is rejected on a 2.0 host; `^2.0.0` passes
      on a 2.1 host.
- [ ] Existing tests pass; testkit and docs updated.

## What is left to the builder

- Exact warning/error message wording (keep the label and plugin prefix).
- Internal naming beyond the public API (`EffectScope`, entry fields).
- Whether `EffectScope` exposes a `settled`/`disposed` promise in addition to
  `signal` (only if a caller needs it; not required by this design).
- Test fixture shapes and how the fake tool-server registry records disposal.
- Whether the client's per-phase race helper is a local copy or shared with
  the server's `withTimeout`; the design only requires the behavior.
- The exact shape of the inert tool-server lease returned by a closed
  registry (the public type already has `active` and `dispose`).

## My calls (made during this design)

- Late registration is refused without executing, not thrown (avoids
  unhandled rejections and recursion).
- `abort()` closes the scope, not just the signal: teardown starts there, so
  a module `deactivate()` or the client returned hook cannot register new
  effects.
- The client `activate()` return value is honored in the same change (fixing
  a documented-but-unimplemented contract) rather than deferred.
- The client module-level `deactivate()` is still honored; the order is
  returned hook → module `deactivate()` → effects → panel unregister.
- The closed gate also covers host registration surfaces that outlive the
  runtime (`ctx.tools.register`, `host.registerPanel`, runner maps), so a
  late registration cannot leak after the sweep.
- The testkit uses an in-package recording scope rather than importing the
  host's `EffectScope` (the testkit is a separately published package).
- `engines.pluginApi` enforcement ships with this change; additive API
  evolution is unsafe without it.
- The host's existing `disposeTools` sweep becomes the first registered
  effect, preserving "dependents first, provider last" under LIFO.
- Budgets are per phase: the server module hook keeps its existing 30 s,
  effect disposal gets 5 s, and each client phase is bounded at 5 s.