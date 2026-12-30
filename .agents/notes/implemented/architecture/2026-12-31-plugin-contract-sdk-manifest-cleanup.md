# Agent Note: Plugin contract SDK helpers, testkit RPC harness, and manifest consistency

Status: implemented

## Problem

The typed RPC contract work and the bundled-plugin build/typecheck
normalization left a few follow-up inconsistencies:

- **Three plugin RPC contracts duplicated the same schema-building helpers.**
  `plugins/computer-use/src/rpc-contract.ts`,
  `plugins/memory/src/rpc-contract.ts`, and
  `local-plugins/android-trace/src/rpc-contract.ts` each defined their own
  `params` / `noParams` / `output` / `optionalString` / `requiredString` /
  `optionalNumber` helpers, and each used an anonymous
  `rpcSchema<T>((value) => value as T)` for shallow outputs. The duplicated
  coercion logic was easy to drift and made new contracts look different for
  no reason.
- **RPC tests each hand-rolled their own harness.**
  `plugins/computer-use/test/rpc-helper.ts`, the `callRpc` helper in
  `plugins/memory/src/service.test.ts`, and the `call` helper in
  `local-plugins/android-trace/test/rpc.test.ts` all registered a fake
  `ctx.rpc.register`, validated input/output with `shared/app-plugins/rpc.ts`,
  built a fake `RpcCallContext`, and invoked a handler. Client tests in those
  plugins similarly hand-built a `host.rpc` proxy. `@claude-react-web/plugin-testkit`
  only had an RPC no-op/stub.
- **SDK types were still mirrored by hand.** `shared/app-plugins/rpc.ts` and
  `packages/plugin-api/src/rpc.ts` duplicated the contract/runtime types and
  helpers; `src/app-plugins/plugin-api.ts` and
  `packages/plugin-api/src/client.ts` duplicated `PluginClientHostApi`;
  `src/app-plugins/panel-registry.ts` mirrored `PluginPanelServices`. Adding
  `rpc` and `sessionSettings` required touching both sides with no compile-time
  guard against one side drifting.
- **Bundled manifests were only individually validated.**
  `plugins/*/crw-plugin.json` had different `engines.pluginApi` ranges
  (`^2.0.0`, `^2.3.0`, `^2.5.0`, `^2.13.0`) with no recorded policy, and
  `activationEvents` still allowed `onCommand:<id>` even though the v2 runtime
  only reads `onStartup` (`app-plugin-manager.ts` checks
  `activationEvents.includes('onStartup')`). `plugins/translator` declared
  `["onCommand:translator.claude-react-web.translate"]`, which was never
  consumed. There was no single test that validated every bundled manifest
  together.
- **Docs and comments still described the retired `sessionRpc` flow for
  migrated plugins**, and `shared/app-plugins/rpc-protocol.ts` kept a large
  retired v1 JSON-RPC Host API catalog even though only three symbols from it
  were still imported.

## Decision

Shipped a follow-up normalization in four parts, with plugin API **2.14.0**
(minor bump; `PLUGIN_API_VERSION` and `HOST_PLUGIN_API_VERSION` equal,
`plugin-testkit` bumped to 2.14.0 with peer range `^2.14.0`). No plugin runtime
behavior changed beyond dropping translator's dead activation declaration.

### 1. Shared RPC contract helpers and testkit harness

`shared/app-plugins/rpc.ts` and the published
`packages/plugin-api/src/rpc.ts` expose the same helpers:

- `rpcParams(read)` — rejects non-object/array input and calls `read` with a
  plain params record.
- `rpcEmptyInput()` — accepts `undefined`, `null`, or `{}` and yields
  `undefined`.
- `rpcPassthroughOutput<T>(validate?)` — named shallow output schema for
  payloads whose TypeScript type is authoritative; an optional validator
  enables a real structural check.
- `rpcOptionalString`, `rpcRequiredString`, `rpcOptionalNumber`,
  `rpcOptionalStringArray` — field readers for params records.

Both mirrors use `RpcSchema` with default `unknown` schema parameters (the
published SDK no longer spreads `any` through `RpcMethodDef` / `RpcEventDef`),
and the three plugin contracts import the shared helpers instead of local
copies.

`@claude-react-web/plugin-testkit` now exports:

- `createTestRpcHost({ pluginId? })` — captures `ctx.rpc.register`
  registrations, validates input/output/declared errors against the contract,
  builds the `RpcCallContext` (including `sessionSettings`), records emitted
  events, and exposes `invoke(rpcId, method, params?, options?)` plus
  `dispose()`. Declared handler errors surface as `TestRpcCallError`.
- `createTestRpcClientStub(handlers)` — a `host.rpc`-compatible function with
  a recorded `calls` log and per-method callbacks.
- `createTestClientHostApi` options for `executeCommand` and
  `updateSessionSettings` alongside the existing `rpc` stub.

`plugins/computer-use/test/rpc-helper.ts` is deleted; computer-use, memory,
and android-trace RPC/client tests use the testkit harness. The shared testkit
alias was added to `vitest.config.ts` and `local-plugins/android-trace/tsconfig.json`
so plugin tests resolve the package source.

### 2. SDK/type parity guards

Two compile-time type tests pin the mirrors:

- `server/app-plugins/rpc-sdk-parity.type-test.ts` (compiled by
  `tsconfig.type-test.json`) asserts equality/compatibility of the schema,
  handler, registration, and client vocabularies plus helper signatures
  between `shared/app-plugins/rpc.ts` and `packages/plugin-api/src/rpc.ts`.
- `src/app-plugins/client-sdk-parity.type-test.ts` (compiled by the root DOM
  tsconfig) asserts the key sets and shared signatures of
  `PluginClientHostApi`, `PluginPanelServices`, panel service payloads, and
  panel context; host-only wider variants (the Git snapshot listener, extra
  command-context fields) are asserted directionally so the host satisfies
  the published SDK contract.

Code generation from one source remains deferred until the mirrors diverge
past what these guards can hold.

### 3. Bundled manifest consistency

- **Version policy:** `engines.pluginApi` stays the **minimum API surface a
  plugin actually needs**; `plugins/manifest-consistency.test.ts` pins the
  expected range per bundled plugin (currently `^2.0.0`, `^2.3.0`, `^2.5.0`;
  computer-use/memory moved to `^2.14.0` for the new helpers) and fails when a
  plugin is added or its range changes without updating the table.
  `docs/plugin-api/manifest.md` records the policy.
- **Activation contract:** `onStartup` is the only supported v2
  `activationEvents` value. `schemas/app-plugin-v2.json` and the
  `PluginManifest` comment say so; `manifest-validator.ts` rejects non-array
  or non-string entries but treats legacy `onCommand:<id>` values as a
  warning (`unsupported activation event ignored: ...`) so older third-party
  manifests keep loading. `plugins/translator/crw-plugin.json` dropped its
  unused `onCommand` entry (commands already activate the runtime lazily).
- **One scan test:** `plugins/manifest-consistency.test.ts` loads every
  `plugins/*/crw-plugin.json`, requires clean validator output, checks the API
  range table, activation events, runtime `.mjs` entries exist in `dist/`,
  and contribution/configuration prefixes. `tsconfig.plugins.json` includes
  the scan file.

### 4. Docs and retired v1 protocol cleanup

- Updated stale `sessionRpc` descriptions/examples to typed RPC:
  `docs/plugin-api/panel-ui.md` (typed contract example),
  `docs/plugin-api/client-ui.md` (panel-state snapshot), `.agents/docs/plugins.md`
  (memory contract, and `RpcCallContext.sessionSettings`),
  `server/app-plugins/event-bus.ts` comment, `docs/plugin-api/testing.md`
  (testkit RPC harness), `docs/plugin-api/rpc.md` (2.14 helper schemas and
  testkit), `docs/plugin-api/README.md`, `docs/plugin-api/manifest.md`, and
  `docs/plugin-api/zero-dependency.md`. The deliberate `sessionRpc`
  deprecation section and legacy route/clientData API remain for the
  compatibility window.
- Retired the dead v1 JSON-RPC catalog: `MentionsCandidatesParams` /
  `MentionsResolveParams` moved to `shared/app-plugins/mention-sources.ts`;
  `SessionActivity` moved to `shared/session-info.ts` and is re-exported from
  `server/session-types.ts`; `shared/app-plugins/rpc-protocol.ts` is deleted.

## Alternatives considered

- **Put every helper only in `shared/app-plugins/rpc.ts` and import it from
  plugins.** Bundled plugins could resolve host internals through aliases, but
  external/zero-dependency plugins cannot import `shared/`; the published SDK
  subpath must remain self-contained. Mirroring with the compile-time parity
  guard is the compatible choice. Rejected.
- **Generate `packages/plugin-api` from `shared/app-plugins` now.** A real
  codegen pipeline would eliminate duplication, but adds a build step and
  generated-file workflow for types that are currently stable; the type-test
  guard catches drift at lower cost. Deferred.
- **Keep `RpcSchema<any, any>` in the SDK to match the old mirror.** The
  wildcard was unnecessary (all plugin, package, and host typechecks pass with
  `unknown`), and unifying both sides on `unknown` removes lint suppressions
  from the linted host copy while preserving identical inferred types.
  Rejected.
- **Move plugin tests to a shared utility inside `plugins/`.** Would reduce
  duplication among the in-tree plugins but not help external plugin authors;
  `plugin-testkit` is the published authoring surface. Rejected in favor of
  testkit.
- **Bump all bundled plugins to `^2.14.0`.** Makes the manifests look uniform
  but raises the minimum host for plugins that use only older APIs, breaking
  the separate `plugins/` marketplace repo on older hosts. Keep minimum ranges
  with an explicit policy table. Rejected.
- **Implement lazy command activation for `activationEvents: onCommand`.**
  A behavior feature with lifecycle/activation test surface, not a
  normalization; commands already activate the runtime lazily through the
  command service. Remove the unsupported declaration instead. Deferred as a
  separate feature if ever wanted.
- **Delete `sessionRpc`/`clientData` in this batch.** External plugins still
  have a deprecation window and the legacy route is documented; remove it in
  a separate breaking API decision after the window. Rejected for now.

## Consequences

- New plugins and tests can declare contracts with the shared schema helpers
  and exercise handlers/clients with the testkit harness instead of copying
  validation and mock host scaffolding.
- Any future RPC or client-host API addition that changes only one mirror now
  fails `npm run typecheck` through the two parity type tests (or the helper
  signature assertions), and bundled manifest drift is caught by
  `plugins/manifest-consistency.test.ts`.
- The SDK surface grew additively in 2.14.0; plugins importing the new helpers
  declare `^2.14.0`, while older plugins keep their lower minimum ranges and
  legacy `onCommand` activation entries keep loading with a warning.
- `shared/app-plugins/rpc.ts` and `packages/plugin-api/src/rpc.ts` still carry
  duplicate helper implementations; behavior is covered by both
  `shared/app-plugins/rpc.test.ts` and `packages/plugin-api/test/sdk.test.ts`,
  and drift in signatures is pinned by the parity type test.
- `sessionRpc`/`clientData` and the legacy route remain until a separate
  deprecation-window removal; `shared/app-plugins/rpc-protocol.ts` is gone and
  its remaining types live with their owning modules.
- Verification for this change: `npm run typecheck` (all projects, including
  the new type tests), `npm run lint`, `npm run verify:plugin-dist`,
  `npm run verify:agent-notes`, the affected plugin/server/shared/packages
  tests, and `npm run build:plugins` after the contract source changes.
