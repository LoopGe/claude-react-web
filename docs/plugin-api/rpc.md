# Typed RPC contracts (`defineRpc`)

> Plugin API **2.13+** (helper schemas and testkit RPC harness added in 2.14).
> Additive: existing `sessionRpc` plugins keep working.
> See [client-ui.md](client-ui.md#session-rpc-client-safe-data) for the older
> session-only bridge this replaces.

A plugin's service half and client half usually need to exchange data. Instead
of a hand-written `op`/`params` switch and `unknown` casts, a plugin can define
one **contract** — methods with Standard Schema validators and optional events
— implement it on the server, and call it from its client bundle with inferred
types. The host validates every input, handler output, declared error payload,
and event payload against the contract.

No manifest field is needed. Register the contract at activation through
`ctx.rpc.register(contract, handlers)`; it is released automatically when the
plugin deactivates, reloads, or is disabled/uninstalled.

## Define a contract

```ts
// src/rpc.ts — bundle into both dist/service.mjs and dist/client.mjs
import { defineRpc } from '@claude-react-web/plugin-api/rpc'
import { z } from 'zod'

export const QuotaRpc = defineRpc({
  id: 'quota', // plugin-local: [A-Za-z0-9._-]{1,64}
  methods: {
    snapshot: {
      scope: 'global', // default 'global'; 'session' requires a real session
      input: z.object({ force: z.boolean().optional() }),
      output: z.object({
        tiers: z.array(z.object({ name: z.string(), utilization: z.number() })),
        updatedAt: z.number(),
      }),
    },
    refresh: {
      scope: 'global',
      input: z.object({}),
      output: z.object({ ok: z.literal(true) }),
      errors: {
        rate_limited: z.object({ retryAfterMs: z.number() }),
      },
    },
  },
  events: {
    changed: {
      scope: 'global', // default; 'session' requires a sessionId on emit
      data: z.object({ updatedAt: z.number() }),
    },
  },
})
```

Rules:

- `id` is plugin-local; the host qualifies internal registry keys with the
  plugin id, but callers only ever name their own plugin's contracts.
- **Schema format:** Standard Schema v1 (`~standard.validate`) — Zod 4,
  Valibot, and ArkType implement it. Zero-dependency plugins can use
  `rpcSchema((value) => parsedValue)` (it throws on invalid input) or write a
  tiny `~standard` object directly; a `{ parse(value) }` parser also works.
- Every declared method must have a handler when registering; a missing or
  unknown handler rejects activation with a clear error.
- `scope: 'session'` methods require a real session with a cwd and receive
  `sessionId` + `session` in the call context. `global` methods work without a
  session.
- `timeoutMs` per method is optional; clamped to 1..120 s (default 30 s).
- `errors` declares expected failures by type with a data schema. An
  undeclared error type is an internal failure (`500 rpc-handler-failed`).
- Contracts are plain objects. In TypeScript, import the same module in both
  halves so the bundler dedupes it; in zero-dependency JS, copy the plain
  object into both bundles and keep the schema validators in sync.

### Helper schemas (plugin API 2.14)

`@claude-react-web/plugin-api/rpc` (also re-exported from the main entry) ships
small helpers so contracts do not hand-roll the same validators:

- `rpcParams((params) => parsed)` — rejects non-object/array values and hands
  the reader a plain params record.
- `rpcEmptyInput()` — accepts `undefined`, `null`, or `{}` and yields
  `undefined`; use for zero-argument methods.
- `rpcPassthroughOutput<T>(validate?)` — named shallow output schema for
  payloads whose TypeScript type is authoritative; pass a validator when a
  runtime structural check is wanted.
- Field readers for `rpcParams`: `rpcOptionalString`, `rpcRequiredString`,
  `rpcOptionalNumber`, `rpcOptionalStringArray`. Each throws a clear message
  when the field has the wrong type.

```ts
import { defineRpc, rpcEmptyInput, rpcParams, rpcPassthroughOutput, rpcOptionalString, rpcRequiredString } from '@claude-react-web/plugin-api/rpc'

export const MemoryRpc = defineRpc({
  id: 'memory',
  methods: {
    audit: {
      scope: 'session',
      input: rpcEmptyInput(),
      output: rpcPassthroughOutput<AuditSnapshot>(),
    },
    file: {
      scope: 'session',
      input: rpcParams((o) => ({ source: rpcRequiredString(o, 'source'), name: rpcRequiredString(o, 'name') })),
      output: rpcPassthroughOutput<FileView | null>(),
    },
  },
})
```

Plugins that import these helpers should declare `"pluginApi": "^2.14.0"`.

## Implement on the server

```ts
// src/service.ts
import { definePlugin } from '@claude-react-web/plugin-api'
import { QuotaRpc } from './rpc.js'

export default definePlugin({
  async activate(ctx) {
    const registration = ctx.rpc.register(QuotaRpc, {
      snapshot: async (input, call) => {
        if (input.force) await refreshCache()
        return readSnapshot()
      },
      refresh: async (_input, call) => {
        if (isThrottled()) {
          return call.error('rate_limited', 'Try again later', { retryAfterMs: 5000 })
        }
        await refreshCache()
        return { ok: true as const }
      },
    })

    registration.events.emit('changed', { updatedAt: Date.now() })
  },
})
```

- `handler(input, call)` receives the **parsed** input and a call context:
  `{ invocationId, pluginId, rpcId, method, sessionId?, session?, sessionSettings?, signal, error }`.
  Session-scoped calls carry the plugin's effective `contributes.sessionSettings`
  values (defaults + the session's overrides; `{}` when none are declared).
- `call.error(type, message, data?)` returns a declared error handle; return
  or throw it. `type` must be declared in that method's `errors`; `data` (when
  provided) is validated against the declared schema.
- `call.signal` aborts on timeout, caller cancellation, plugin deactivation,
  or registration disposal. The host stops waiting even if a handler ignores
  the signal.
- `registration.dispose()` removes the contract early; `registration.events.emit`
  emits declared events. Everything is cleaned up on deactivation.
- Registering the same contract id twice throws. Registering after teardown is
  ignored (warn) or throws from the registry directly.

## Call from the client

```ts
// src/client.ts
import { isRpcCallError } from '@claude-react-web/plugin-api'
import { QuotaRpc } from './rpc.js'

export default {
  async activate(host) {
    const quota = host.rpc(QuotaRpc) // global methods need no sessionId
    const snap = await quota.snapshot({ force: false }) // inferred output type
    try {
      await quota.refresh({})
    } catch (err) {
      if (isRpcCallError(err) && err.type === 'rate_limited') {
        // err.data is unchecked here; narrow it against the declared schema
      }
    }

    const off = quota.events.on('changed', (event) => {
      // event.data is typed from the contract
      console.log(event.data.updatedAt)
    })
    host.effect(() => off, 'quota-events')
  },
}
```

- `host.rpc(contract, { sessionId? })` creates a client object with one
  function per declared method (`quota.snapshot(input)`), typed from the
  input/output schemas. Methods whose input accepts `undefined` may be called
  without an argument.
- Session-scoped methods require `options.sessionId`; the client throws a
  local `RpcCallError('unknown-session', ...)` without making a request when
  it is missing. Global methods never send `sessionId`.
- Failures throw `RpcCallError` with `{ type, message, data?, status? }`
  (`isRpcCallError(err)` or `err.name === 'RpcCallError'`). Declared handler
  errors use the declared `type` + validated `data` and HTTP `422`.
- `client.events.on(name, listener)` filters frames by plugin, rpc id, event
  name, and (for session-scoped events) the bound `sessionId`. It returns an
  unsubscribe function; subscriptions are also released when the activation
  scope disposes. Without a host frame source, `on` returns a no-op disposer.
- From a panel, the same typed helper is available as
  `services.watchRpcEvent(pluginId, rpcId, listener)` (untyped `data: unknown`,
  optional on older hosts), or simply capture `host.rpc(...)` from `activate`.

## HTTP route

```
POST /api/app-plugins/:pluginId/rpc/:rpcId/:method
Content-Type: application/json
body: { "sessionId"?: string, "params"?: unknown }

200 { "ok": true, "data": unknown }
4xx/5xx { "ok": false, "error": { "type": string, "message": string, "data"?: unknown } }
```

The JSON body is required even for methods with no input (send `{}`).
Limits and statuses:

| Status | `error.type` | When |
| --- | --- | --- |
| 400 | `invalid-request` | malformed JSON, non-object body, invalid `sessionId`, bad `Content-Type` (415) |
| 400 | `invalid-params` | input failed the method's input schema (`error.data.issues` lists sanitized issues) |
| 404 | `unknown-plugin` / `rpc-not-found` / `method-not-found` | unknown plugin, no registered contract, or no such method |
| 404 | `unknown-session` | session-scoped method without a real session + cwd |
| 409 | `plugin-not-active` | disabled/unusable plugin, failed activation, or deactivated mid-call |
| 413 | `request-too-large` | request body over 64 KiB |
| 415 | `invalid-request` | non-JSON Content-Type |
| 422 | *(declared error type)* | handler returned/threw a declared `call.error(...)` |
| 429 | `rpc-rate-limited` | per-rpc call budget (600/min, burst 60) exhausted |
| 500 | `rpc-handler-failed` | undeclared throw/error or invalid error data (message is sanitized; details are logged) |
| 502 | `invalid-output` / `response-too-large` | output failed the method's output schema, is not JSON-serializable, or exceeds 2 MiB |
| 503 | `rpc-cancelled` | caller aborted the request |
| 504 | `rpc-timeout` | handler exceeded its timeout |

## Events

Events are part of the contract and delivered over the existing app-plugin
WebSocket channel as one closed-union frame:

```ts
{ kind: 'app-plugin-rpc-event', pluginId, rpcId, event, sessionId?, data }
```

- `emit(name, data, options?)` validates `data` against the event schema
  (sync validators only), requires a JSON object payload, caps it at 64 KiB,
  and rate-limits to 240 events/min (burst 24) per rpc.
- Session-scoped events require `{ sessionId }` and only reach subscribers
  bound to that session; global events are delivered without `sessionId`.
- No history, no replay, no cross-plugin broadcast: a disconnected subscriber
  misses events. This mirrors the narrow panel-state stream contract — use a
  request/response method to fetch current state on mount, then events to know
  when to refetch.

## Compatibility and versioning

- Added in plugin API **2.13.0** (`packages/plugin-api` and host
  `HOST_PLUGIN_API_VERSION`). A plugin using `ctx.rpc` / `host.rpc` /
  `watchRpcEvent` should declare `"pluginApi": "^2.13.0"`.
- Plugin API **2.14.0** added the helper schemas above and the
  `plugin-testkit` RPC test host/client stub (`createTestRpcHost`,
  `createTestRpcClientStub`). A plugin that imports the 2.14 helpers should
  declare `"pluginApi": "^2.14.0"`.
- `sessionRpc` and `POST /api/app-plugins/:pluginId/sessions/:sessionId/rpc`
  remain supported and unchanged, but are deprecated; new plugins should use a
  typed contract. A host older than 2.13 lacks `host.rpc` / `ctx.rpc`, so
  feature-detect (`typeof host.rpc === 'function'`) if you need to support it.
- `@claude-react-web/plugin-api/rpc` exports the contract helpers and types
  (`defineRpc`, `rpcSchema`, `rpcParams`, `rpcEmptyInput`,
  `rpcPassthroughOutput`, field readers, `RpcHandlerError`, `isRpcCallError`,
  `RpcClient`, `RpcContract`, …); the main entry re-exports them too.
