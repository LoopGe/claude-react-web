# Agent Note: Typed plugin RPC contracts (defineRpc)

Status: implemented

## Problem

App Plugins had three client↔service data paths, each special-cased:

- `sessionRpc(sessionId, op, params)` (plugin API 2.3) posted to
  `POST /api/app-plugins/:pluginId/sessions/:sessionId/rpc`. The plugin had to
  declare the exact command `<pluginId>.rpc` with `clientData: true`, and the
  command had to return a notification whose text was JSON. The call was bound
  to one real session; there was no global (non-session) method, no schema
  validation, no typed errors, and no result contract beyond `unknown`.
- `ctx.panelState.publish` (2.9) and `ctx.panelMedia.publish` (2.11) were
  one-way latest-wins streams scoped to one declared panel + session. They
  could not carry arbitrary contract events.
- `host.executeCommand` invokes a command whose result is a host-rendered UI
  contract (notification/popover/dialog); using it for data fires UI side
  effects.

Consumers (`plugins/computer-use/src/client.ts`,
`plugins/memory/src/client.ts`, `local-plugins/android-trace/src/client.ts`)
hand-wrote `(op, params)` dispatch tables and cast `unknown` results. There
was no shared way to describe the data contract between a plugin's service
half and its client half, so inputs/outputs could drift silently and errors
were only `{ code, message }` strings.

OpenCode's V2 plugin API solves the same problem with `Rpc.define`
(`@opencode/plugin/rpc`): one declarative contract with methods, input/output
schemas, declared errors, and events; the server implements it; clients call a
typed client. This decision adapts that idea to this host's manifest/runtime
model rather than copying its transport or package layout.

## Decision

Plugin API **2.13.0** adds an opt-in typed RPC layer: contract helpers, server
registration, one generic HTTP route, a typed client on
`PluginClientHostApi`, and bounded contract events. No manifest field is
required.

### Contract shape

Contracts are plain data (`shared/app-plugins/rpc.ts`, mirrored in
`packages/plugin-api/src/rpc.ts` and exported as
`@claude-react-web/plugin-api/rpc`):

```ts
export const QuotaRpc = defineRpc({
  id: 'quota',
  methods: {
    snapshot: {
      scope: 'global', // default 'global'; 'session' requires a real session
      input: z.object({ force: z.boolean().optional() }),
      output: z.object({ percent: z.number() }),
    },
    refresh: {
      input: z.object({}),
      output: z.object({ ok: z.literal(true) }),
      errors: { rate_limited: z.object({ retryAfterMs: z.number() }) },
    },
  },
  events: {
    changed: { data: z.object({ percent: z.number() }) },
  },
})
```

- Schema canonical form is **Standard Schema v1** (`~standard.validate`; Zod 4
  implements it) or a `{ parse(value) }` parser. `rpcSchema(fn)` wraps a plain
  validating function for zero-dependency plugins. JSON Schema is not
  supported in this version (would add a host validator dependency).
- `scope: 'global'` (default) works without a session; `scope: 'session'`
  requires a real session with a cwd and receives `sessionId` + `session` in
  the call context.
- `errors` maps declared error types to optional data schemas.
- Optional per-method `timeoutMs` is clamped to 1..120 s (default 30 s).
- Contracts are plain objects so the same module bundles into both halves; the
  host registers the contract at activation instead of loading a separate
  manifest entry.

### Server registration (`ctx.rpc`)

`PluginCtx.rpc.register(contract, handlers)` (`server/app-plugins/runtime-v2/types.ts`)
is backed by a per-activation `PluginRpcRegistry`
(`server/app-plugins/runtime-v2/rpc-registry.ts`), created in `pool.ts` next to
commands/panel state:

- Duplicate contract ids, missing handlers, and handlers for undeclared
  methods throw at registration.
- Handlers receive `(input, call)` where `input` is parsed by the input schema
  and `call` carries `{ invocationId, pluginId, rpcId, method, sessionId?,
  session?, sessionSettings?, signal, error }`. Session-scoped calls carry the
  plugin's effective `contributes.sessionSettings` values (defaults + the
  session's overrides, `{}` when none are declared) via
  `AppPluginManager.getEffectiveSessionSettings`, so providers such as the
  memory plugin behave the same as they did under `sessionRpc`.
- `call.error(type, message, data?)` returns an `RpcHandlerError` (returned or
  thrown); the host validates `type` against the method's `errors` and `data`
  against its schema. Undeclared or invalid error data becomes a sanitized
  `500 rpc-handler-failed`.
- `call.signal` aborts on timeout, caller cancellation, deactivation, or
  registration disposal. The invocation races the handler against the abort
  signal so a handler ignoring `signal` still settles with `504 rpc-timeout`
  or `503 rpc-cancelled`.
- Registration is released on `dispose()`, deactivation, disable, reload, or
  uninstall; in-flight calls are aborted and return `409 plugin-not-active`.
- A per-rpc call budget (600/min, burst 60) returns `429 rpc-rate-limited`.

### HTTP route

`POST /api/app-plugins/:pluginId/rpc/:rpcId/:method` (`server/app-plugins/routes.ts`)
accepts `{ sessionId?, params? }` with `Content-Type: application/json` and
answers `{ ok: true, data }` or `{ ok: false, error: { type, message, data? } }`.
The manager method `AppPluginManager.executeRpc` resolves the plugin through
`usableRecord`, lazily activates its runtime, and invokes the registry.

- Request cap 64 KiB (`413 request-too-large`), response cap 2 MiB
  (`502 response-too-large`), output schema failure (`502 invalid-output`),
  malformed bodies (`400 invalid-request`), bad content type (`415`).
- Plugin state errors: `404 unknown-plugin` / `rpc-not-found` /
  `method-not-found` / `unknown-session`, `409 plugin-not-active`.
- Declared handler errors are `422` with their declared `type` + validated
  `data`; input schema failures are `400 invalid-params` with sanitized
  `error.data.issues`; undeclared throws are `500 rpc-handler-failed` with a
  generic message (details logged only).

### Client API (`host.rpc`)

`PluginClientHostApi.rpc(contract, { sessionId? })` returns a client object
with one typed async function per declared method and an `events.on(name,
listener)` subscription (`src/app-plugins/plugin-api.ts`,
`packages/plugin-api/src/client.ts`):

- Method names, inputs, outputs, and event data are inferred from the
  contract's Standard Schema types (`RpcClient<C>`); methods accepting
  `undefined` may omit the argument.
- Session-scoped methods require `options.sessionId` and send it; global
  methods never send it.
- Failures throw `RpcCallError` (`{ type, message, data?, status? }`); the SDK
  exports `isRpcCallError` and the `RpcCallError` interface, matching the
  existing `SessionRpcError` ergonomics.
- Request fetches are aborted when the activation scope tears down.

### Events

Events ship in the same change, bounded like panel state:

- `registration.events.emit(name, data, options?)` validates against the event
  schema synchronously (async-only schemas are rejected), requires a JSON
  object payload of at most 64 KiB, requires `sessionId` for session-scoped
  events, and rate-limits to 240/min (burst 24) per rpc. Undeclared events,
  invalid payloads, and missing sessionIds throw; budget drops warn and drop.
- `AppPluginEventBus` gains `kind: 'rpc-event'`; `server/frame-bridge.ts` maps
  it to the closed-union WS frame `app-plugin-rpc-event` (pluginId, rpcId,
  event, sessionId?, data). No history or replay cache.
- Delivery surfaces: `host.rpc(...).events.on(...)` (frame source passed from
  `PluginRegistryProvider` → `ClientPluginRuntimeLoader` → `createPluginHostApi`
  through `subscribeFrame`) and the optional
  `PluginPanelServices.watchRpcEvent(pluginId, rpcId, listener)` wired in
  `usePluginPanelServices`. Both return an unsubscribe function; listeners are
  also released by the activation scope. Client-side filtering matches plugin
  id, rpc id, event name, and (for session-scoped events) bound `sessionId`;
  global events with a `sessionId` are ignored.

### Compatibility, tests, docs

- `sessionRpc` and its route remain supported unchanged for third-party
  plugins but are marked deprecated in `docs/plugin-api/client-ui.md` and the
  SDK (`@deprecated`). All three in-tree consumers migrated in Phase 3:
  - `computer-use`: `ComputerUseRpc` (`src/rpc-contract.ts`) covers the full
    panel surface; `registerComputerUseRpc` replaces the `<id>.rpc` command and
    the manifest drops that command/clientData entry.
  - `memory`: `MemoryRpc` covers `audit` and `file`; the handler uses
    `call.sessionSettings` to keep per-session memory directory overrides.
  - `local-plugins/android-trace`: `TraceRpc` covers `status`, `list`, `open`,
    `summary`, `dataSources`, `sql`, `activity`, `close`; the `rpc` command
    contribution is gone.
  Each plugin now declares `"pluginApi": "^2.13.0"` and imports
  `@claude-react-web/plugin-api/rpc` (build/tsconfig/vitest aliases map the
  subpath to `packages/plugin-api/src/rpc.ts`). No manifest field is needed
  for `ctx.rpc` / `host.rpc`.
- `HOST_PLUGIN_API_VERSION` / `PLUGIN_API_VERSION` are `2.13.0`;
  `packages/plugin-api` and `packages/plugin-testkit` are `2.13.0`, and
  `packages/create-plugin` scaffolds `^2.13.0`. A 2.13 host still accepts
  older `^2.x` manifests.
- `packages/plugin-testkit` records `ctx.rpc.register` calls under
  `registeredRpcs`; `createTestClientHostApi` accepts an `rpc` override and
  otherwise returns a stub client whose methods reject as not stubbed and
  whose event subscriptions are no-ops.
- Public docs: new `docs/plugin-api/rpc.md`; README/manifest/client-ui updates.
- Tests cover contract validation (`shared/app-plugins/rpc.test.ts`),
  registry registration/invocation/errors/timeout/cancellation/budgets/events
  (`server/app-plugins/runtime-v2/rpc-registry.test.ts`), the HTTP route and
  event-bus forwarding (`server/app-plugins/rpc-route.test.ts`,
  `event-bus.test.ts`), client calls/errors/event filtering
  (`src/app-plugins/plugin-api.test.ts`,
  `src/app-plugins/usePluginPanelServices.test.tsx`), SDK helpers
  (`packages/plugin-api/test/sdk.test.ts`), and the testkit
  (`packages/plugin-testkit/test/testkit.test.ts`). The existing
  `session-rpc-route.test.ts` still passes unchanged. Migrated plugin suites
  cover the contract paths: `plugins/computer-use/test/{client,tools,stream,manifest}.test.ts`,
  `plugins/memory/src/{client,service,manifest}.test.ts`, and
  `local-plugins/android-trace/test/{client,rpc}.test.ts`; each plugin's
  `dist` bundle was rebuilt with `node build.mjs`.

## Alternatives considered

- **Just add TypeScript generics to `sessionRpc`.** Keeps the session-only
  binding, the JSON-in-notification-text command quirk, no runtime
  validation, no typed errors, no global methods, and no events; every new
  data feature would keep extending a narrow bridge. Rejected.
- **Reuse the `executeCommand` route with a `clientData` flag for everything.**
  Its result is a host-rendered UI contract and the client must wrap data in
  notification text; rejected.
- **Add a generic `app-plugin-event` WebSocket bus.** Previously rejected for
  panel-scoped state; events stay opt-in in a registered contract, schema-
  validated, size-capped, rate-limited, and scoped, with no history or replay.
  Rejected as a generic bus; narrow contract events accepted instead.
- **Load a contract from a manifest `runtime.rpc` entry (OpenCode's `./rpc`
  export).** A separate module loader and install-time file scan are
  unnecessary because contracts are plain data; the host validates the
  contract the service registers and the client bundles the shape it calls.
- **Use JSON Schema as the only schema format.** Would add a host validator
  dependency and a second schema dialect while the repo already standardizes
  on Zod 4 / Standard Schema. Deferred as an additive option.
- **Make plugin-to-plugin RPC part of this change.** Needs a new `rpc.call`
  permission, allowlists, and identity spoofing rules. Deferred; the registry
  key already includes `pluginId`, so internal lookup supports it later.
- **Defer events to a later release.** Events were implemented alongside
  request/response because the bounded channel reused existing app-plugin WS
  and event-bus infrastructure; shipping one contract shape avoided a second
  API migration.

## Consequences

- Panels and client halves can describe one typed contract and get schema-
  validated input/output, typed declared errors, typed events, and 2.13-only
  feature detection without touching the manifest.
- The host gained one generic plugin-scoped route and one narrow WS frame
  kind, plus a per-activation registry that must be disposed with the runtime;
  plugin handlers remain in-process trusted code, so timeouts/austerity limits
  bound cooperative behavior but are not a security sandbox.
- Runtime schema validity still depends on plugin-provided validators: a
  plugin can register a trivial `~standard` validator. The contract is a
  correctness/ergonomics contract between a plugin and its own client, not a
  trust boundary against the plugin itself.
- In-flight handler work after an abort is not force-cancelled (JavaScript has
  no preemption); the caller settles immediately, and handlers are expected to
  honor `call.signal`.
- The legacy `sessionRpc` route and SDK method remain for external plugins
  during their deprecation window; the in-tree consumers no longer depend on
  it. Removing it later is a separate breaking change.
- Each migrated plugin owns a small browser-safe contract file that duplicates
  coarse output validators (`rpcSchema<T>(value => value as T)`) while input
  schemas validate required fields; deep output validation is intentionally
  shallow for large `PanelStatus`/trace payloads, with the TypeScript contract
  and handler bodies keeping the shapes aligned.

## Related

- [Client-safe session RPC for App Plugins](./2026-12-09-client-safe-session-rpc.md) — the narrow bridge this generalizes (deprecated).
- [Panel-scoped plugin state stream](./2026-12-26-plugin-panel-state-stream.md) — the bounded-stream precedent for contract events.
- [Host-rendered panel UI kit](./2026-12-26-plugin-panel-ui-kit.md) and [panel settings primitives](./2026-12-27-panel-settings-primitives.md) — client surfaces that consume `host.rpc` / events.
- [Typed plugin RPC contracts](../../../../docs/plugin-api/rpc.md) — public authoring guide.
