# Effects: plugin resource lifetime

Every activation gets a lifetime surface: `ctx.effect` / `ctx.signal` in a
server half, `host.effect` / `host.signal` in a client half. The host owns one
scope per activation, so disable, uninstall, reload, and shutdown run every
cleanup registered through it — timers, listeners, observers, subscriptions,
and connections cannot outlive the plugin.

```ts
export type PluginDisposable = () => void | Promise<void>

export interface PluginEffectHost {
  /** Aborted when deactivation begins, before the module's `deactivate()`
   *  and before any effect disposer runs. */
  readonly signal: AbortSignal

  /** Run `execute` now and register its cleanup. */
  effect(
    execute: () => PluginDisposable | void | Promise<PluginDisposable | void>,
    label?: string,
  ): PluginDisposable
}
```

```ts
// Server half (PluginCtx) — create the timer INSIDE execute. If the effect is
// refused because teardown already started, the callback never runs and no
// interval exists to leak.
ctx.effect(() => {
  const timer = setInterval(poll, 1000)
  return () => clearInterval(timer)
}, 'poll')

// Client half (PluginClientHostApi)
window.addEventListener('resize', onResize, { signal: host.signal })
```

The optional `label` names the effect in the host's warning and failure logs.

## Semantics

| Situation | Behavior |
| --- | --- |
| `effect(() => () => clearInterval(t))` | Registered; cleanups run last-registered-first at teardown (LIFO). |
| `effect(async () => { const c = await open(); return () => c.close() })` | Teardown awaits the setup, then runs the cleanup. A rejected setup is logged and does not block other cleanups. |
| `execute` throws synchronously | The error propagates to the caller, nothing is registered, and activation failure rolls back every effect registered so far. |
| A cleanup throws | Logged with its label; every remaining cleanup is still attempted, then the scope's `dispose()` rejects with an `AggregateError` containing the failures. Host teardown catches and logs it (bounded), so deactivation still completes. |
| `effect()` after teardown started | The callback is **not executed**; the host logs one warning with the label and returns a no-op disposer. |
| The returned revert handle is called twice | Idempotent; the second call does nothing. |
| The revert handle is called before teardown | Runs that cleanup immediately and idempotently; teardown skips it. |
| `signal` | Aborted at teardown start, before the module `deactivate()` and before any cleanup. The scope is closed at that moment. |
| `deactivate()` or the returned activation hook calls `effect()` | Refused — the scope is already closed, so no resource is created during teardown. |

Late registration is refused rather than thrown: plugin async work often
lands after disable, and a throw would become an unhandled rejection while
executing the callback would create a resource (or recurse) during cleanup.
Refusing is the only behavior that cannot create a new problem; the warning
carries the effect's label.

## The closed gate for host registrations

The same gate covers every host-owned registration surface. Once teardown has
started, a late call never creates a registration:

| Surface | Late call |
| --- | --- |
| `ctx.effect` / `host.effect` | Callback is not executed; one warning; the returned disposer is a no-op. |
| `ctx.tools.register` | Refused with a warning; returns an inert lease (`active: false`, no-op `dispose()`); the tool server is not registered. |
| `ctx.commands.register` / `ctx.mentions.register` | Ignored with a warning; the handler is not registered. |
| `ctx.session.subscribe` | Refused with a warning; returns `{ ok: false, error: 'plugin is not active' }`; no subscriber is attached. |
| `ctx.transcripts.register` / `ctx.memory.register` | Ignored with a warning; returns a no-op disposer; nothing is registered. |
| `ctx.contributions.register` | Refused with a warning; returns a no-op disposer; the source is not registered. |
| `ctx.widgets.update` | Ignored with a warning; no widget event is emitted. |
| `ctx.panelState.publish` | Ignored with a warning; no panel-state frame is emitted. |
| `ctx.sessionBadges.set` / `clear` | Ignored with a warning; no badge state changes. |
| `host.registerPanel` / `host.registerPanelView` | Refused with a warning; returns a no-op disposer; no panel is registered. |

## Signal patterns

`signal` covers long-running work that is not naturally a cleanup function.
Bind it where the platform supports it:

```ts
// DOM (client half)
window.addEventListener('resize', onResize, { signal: host.signal })

// Node emitters (server half, Node 20+)
import { on } from 'node:events'
const iterator = on(emitter, 'event', { signal: ctx.signal })
```

Otherwise check `ctx.signal.aborted` between steps of a loop. The signal
aborts first, so listener- and signal-bound work stops before the module's
`deactivate()` hook and the effect cleanups run.

## Activation failure

If `activate()` throws — or the server-side activation times out — the host
rolls back the whole scope: the signal aborts and every effect registered so
far is disposed in LIFO order. A failed activation leaves no live resource
behind, and tool registrations are released by the same sweep.

## Version requirement

`effect` and `signal` ship with `@claude-react-web/plugin-api` **2.1**.
Declare the contract in the manifest:

```json
{ "engines": { "pluginApi": "^2.1.0" } }
```

The host validates `engines.pluginApi` against its own API version. A
manifest whose range the host does not satisfy is reported as `incompatible`
in Plugin Center and is never loaded; there is no silent fallback.

## Migration

The API is additive: nothing in the 2.0 surface changed, and a plugin that
declares a range the host satisfies keeps working. A plugin that must also
run on 2.0 hosts should declare the older range the 2.0 host accepts
(`^2.0.0`) and feature-detect:

```ts
if (typeof ctx.effect === 'function') {
  ctx.effect(() => {
    const timer = setInterval(poll, 1000)
    return () => clearInterval(timer)
  }, 'poll')
} else {
  // 2.0 host: no activation scope; create and clear the timer in deactivate().
}
```

`signal` is likewise 2.1-only (`typeof ctx.signal === 'object'` is the
probe). New plugins should declare `^2.1.0` and put every long-lived resource
through the scope.