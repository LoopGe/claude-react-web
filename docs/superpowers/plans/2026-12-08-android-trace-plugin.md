# Android Trace Plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship an M1 Android Trace plugin whose service half exposes read-only Perfetto analysis tools to the agent through the host's in-process tool provider, whose client half renders a right-side trace panel, and whose host adds a client-safe session-scoped RPC route so the panel can read analysis data without abusing the host-rendered command-result contract.

**Architecture:** One personal App Plugin with a service half and a client half. The service owns a `TraceService` backed by a vendored Perfetto WASM engine; it registers a `contributes.toolServers` server (tools surface to the agent as `mcp__<server>__<tool>`) and a single `clientData` command used only by a new client-safe route (`POST /api/app-plugins/:pluginId/sessions/:sessionId/rpc`). The client panel calls that route through a new `host.sessionRpc()` API. The iframe spike embeds the official Perfetto UI (`mode=embedded`) and feeds it a user-picked trace with `file.stream()` + `postMessage`, with no server byte route.

**Tech Stack:** TypeScript (NodeNext for server/shared, Bundler for plugin client), Hono, Vitest, Node 20+, Perfetto Trace Processor WASM (vendored, Apache-2.0), official Perfetto UI embedding API.

**Starting point:** M0 validated `trace_processor` on a 57 MB Android sample (14.7 s, 786 processes) and exposed the tool-surface gaps: no curated Android frames/jank/GC tools, truncated main-thread names, missing data sources must be reported as unavailable. M0 does **not** validate AI answer quality; M1 evaluates only whether the agent can discover and invoke the plugin's tools.

## Locked decisions

- **WASM engine only.** The plugin ships a vendored Perfetto engine (`engine.js`, `wasm_bridge.js`, `trace_processor.wasm`) in `dist/`; no native shell, no `process.execute`.
- **Client-safe trace data route.** The host gains a plugin-scoped session RPC route. The trace plugin is the first consumer. The route returns parsed JSON data, not a host-rendered `PluginCommandResult`.
- **Personal plugin.** Source lives in a new `local-plugins/android-trace/` directory; it is not added to `plugins/`, `app-plugins-marketplace.json`, or `BUNDLED_PLUGIN_IDS`. Install locally through Plugin Center.
- **Iframe spike in M1.** The panel embeds `https://ui.perfetto.dev/#!/?mode=embedded` and posts a user-picked trace via the official PING/PONG + `postMessage` protocol.

## Global Constraints

- Personal plugin identity: use `dev.<owner>.android-trace` and a prefixed server id such as `<owner>-android-trace`. The plan uses `dev.example.android-trace` / `example-android-trace`; replace `example` with the owner namespace.
- No `process.execute`, no `network.fetch`, no `workspace.write`, no `sessions.send` in M1. Trace capture (adb) and Ask-AI are deferred.
- All M1 tools are read-only (`annotations: { readOnlyHint: true }`). The permission broker exempts read-only tools, so the agent can call them without per-call approval.
- Plugin client bundles are single-file ESM, ≤4 MB; assets are not code-split. The client panel uses plain DOM and does not bundle React.
- Plugin store limits: 32 MB per file, 64 MB total. The vendored WASM is ~11 MB; the service/client bundles must stay well below the total.
- Path containment: trace paths are session-cwd-relative or inside a configured trace directory; `realpath` must stay inside. Reject `..`, absolute escapes, and symlink escapes.
- SQL caps: 20,000-character query, 5,000 returned rows, 30 s timeout, output truncation; prefer aggregate queries. The TP database is in-memory; the guard is a footgun guard, not a security boundary.
- In-process plugins share the host's memory and event loop; permissions are consent UX, not a sandbox (trust model B).
- M1 validation checks tool discovery, invocation, result delivery, and fail-closed disable — **not** analysis correctness.
- Do not stage unrelated working-tree changes. Each task stages only the files it names.

## Review Focus

1. **Route authority:** the session RPC route must invoke only commands flagged `clientData: true`, must be bound to a real session with a cwd, and must not route its result through the host's toast/popover UI.
2. **Live injection:** plugin activation refreshes live sessions; `requiresCwd` gates sessions without a cwd; per-session toggle and disable must remove tools fail-closed.
3. **Read-only exemption:** every trace tool carries `readOnlyHint`; a mutating tool must never be added to the same server without a separate permission story.
4. **WASM adapter:** `parse()` must be followed by `notifyEof()` before querying; the wasm path must resolve from `dist/service.mjs`; engines must be disposed on eviction/deactivation.
5. **Panel RPC:** the panel uses `host.sessionRpc()`, never arbitrary session endpoints or direct `read-file`; request/response caps and error mapping are tested.
6. **Personal packaging:** the plugin is not catalogued, not bundled, and not shipped in `dist/plugins`; the install loop is local-directory only.

## Architecture

### Call chain

```text
AI tool call: mcp__example-android-trace__trace_open
  → ToolServerRegistry.build(sessionId, cwd)
  → handler(args, PluginToolContext)
  → TraceService.open(sessionId, cwd, path)
  → WasmTraceEngine: parse(bytes), notifyEof(), query()
  → ok({ trace_id, summary, data_sources })
```

```text
Panel mount(ctx: { sessionId, cwd })
  → host.sessionRpc(sessionId, "summary", {})
  → POST /api/app-plugins/<pluginId>/sessions/<sessionId>/rpc
  → AppPluginManager.executeCommand("<pluginId>.rpc", SessionCommandContext + op/params)
  → plugin rpc command → TraceService
  → notification text(JSON payload) → route parses → { ok: true, data }
```

The AI and the panel share the same `TraceService`; a trace opened by the agent is visible to the panel and vice versa.

### Host data bridge

- Add `clientData?: boolean` to `PluginCommandContribution` in both `shared/app-plugins/contributions.ts` and `packages/plugin-api/src/types.ts`.
- Route: `POST /api/app-plugins/:pluginId/sessions/:sessionId/rpc`, body `{ op: string, params?: unknown }`.
- The route resolves the plugin record, requires the plugin enabled and runtime active, requires a declared command with local id `rpc` and `clientData: true`, resolves the session through the app-plugin manager (live or dormant metadata with cwd), and invokes the command with a `SessionCommandContext`.
- The plugin command returns `{ type: 'notification', invocationId, level: 'info', content: { kind: 'text', text: JSON.stringify(payload) } }`; the route parses `content.text`, caps the response size, and returns `{ ok: true, data: payload }`. Invalid JSON or a non-text result is a 502.
- The route does not call `usePluginCommands`; client-initiated command results are not rendered by the host. This is the reason the bridge exists.
- Client host API adds `sessionRpc(sessionId: string, op: string, params?: unknown): Promise<unknown>`; it calls the route and throws typed errors on failure.

### Plugin service

- `TraceService` holds `Map<sessionId, { activeTraceId, traces: Map<traceId, LoadedTrace> }>`.
- `trace_open` returns `{ trace_id, path, summary, data_sources }` and sets the active trace for the session.
- Tools `trace_summary`, `trace_data_sources`, `trace_sql` accept `trace_id?: string`; omitted means the session's active trace.
- `data_sources` reports `{ startup, frames, binder, gc }` as `{ available: boolean, count: number, reason?: string }`; missing data is explicit, never zero-row silence.
- `trace_sql` returns `{ columns, rows, row_count, truncated, trace_id }`; aggregates are preferred.
- `ActivityLog` keeps the last 100 tool calls per session: `{ tool, argsSummary, durationMs, ok, resultSummary, traceId, ts }`; the panel reads it through `activity`.
- Engine adapter interface: `open(path) → TraceSummary`, `query(sql, { limit, timeoutMs }) → QueryResult`, `dispose()`.
- WASM adapter: `parse(Uint8Array)`, `await notifyEof()`, `query(sql)`, `dispose()`; one engine per loaded trace; LRU eviction (default 1 per session, 4 total); query timeout disposes the engine and marks the trace failed.

### Tool surface (M1)

- `trace_open({ path })` — path relative to session cwd; returns trace id, summary, data sources.
- `trace_summary({ trace_id? })` — platform, duration, process/thread counts, capabilities.
- `trace_data_sources({ trace_id? })` — startup/frames/binder/gc availability.
- `trace_sql({ sql, limit?, trace_id? })` — raw PerfettoSQL escape hatch with caps.
- M2 high-level tools: `trace_main_thread`, `trace_hot_slices`, `trace_startup`, `trace_jank`, `trace_binder`, `trace_gc`, `trace_capture`.

All M1 tools are `readOnlyHint: true`. Tool descriptions state: call `trace_open` first; paths are session-cwd-relative; rows are capped; missing data sources must be reported as unavailable.

### Panel

- Contribution: `panels: [{ id: "trace", title: "Trace", icon: "layers", location: "session.side" }]`; `headerChips` opens it.
- Plain DOM: header, trace status, summary cards, data-source badges, SQL textarea + result table, activity list.
- All data through `host.sessionRpc(ctx.sessionId, op, params)`.
- Ops: `status`, `list`, `open`, `summary`, `dataSources`, `sql`, `activity`, `close`.
- Iframe spike: a button opens/embeds the official Perfetto UI; `<input type=file>` picks a trace; PING/PONG; `file.stream()` transferred to the iframe. Cleanup on panel unmount via `host.effect`/`ctx.signal`.

## Tasks

### Task 1: Host manifest `clientData` flag

**Files:**
- Modify: `shared/app-plugins/contributions.ts`
- Modify: `packages/plugin-api/src/types.ts`
- Modify: `shared/app-plugins/manifest-validator.test.ts`
- Modify: `docs/plugin-api/manifest.md`

**Interfaces:**
- `PluginCommandContribution.clientData?: boolean` — only commands with this flag may be invoked by the session RPC route; the handler must return a JSON text result.

- [ ] Add the optional flag and a short comment to both type definitions.
- [ ] Add a validator test: a command with `clientData: true` is accepted and preserved; a command without it is still accepted.
- [ ] Document the flag in the manifest doc (`commands` row and a short contract note).
- [ ] Run `npx vitest run shared/app-plugins/manifest-validator.test.ts`.

### Task 2: Client-safe session RPC route + host API

**Files:**
- Create: `shared/app-plugins/session-rpc.ts`
- Modify: `server/app-plugins/app-plugin-manager.ts` (add a session-context resolver)
- Modify: `server/app-plugins/routes.ts`
- Create: `server/app-plugins/session-rpc-route.test.ts`
- Modify: `src/app-plugins/plugin-api.ts`
- Modify: `src/app-plugins/plugin-api.test.ts`
- Modify: `docs/plugin-api/client-ui.md`

**Interfaces:**
- `SessionRpcRequest = { op: string; params?: unknown }`
- `SessionRpcSuccess = { ok: true; data: unknown }`
- `SessionRpcFailure = { ok: false; error: { code: string; message: string } }`
- `PluginClientHostApi.sessionRpc(sessionId: string, op: string, params?: unknown): Promise<unknown>`

- [ ] Add shared request/response types and a 64 KiB request cap.
- [ ] Add `AppPluginManager.getSessionContext(sessionId)` returning `{ provider, cwd, model? } | null`; require a non-empty cwd for the route.
- [ ] Implement `POST /api/app-plugins/:pluginId/sessions/:sessionId/rpc`:
  - 404 unknown plugin; 409 disabled/not active; 404 unknown session or no cwd;
  - 403 when the manifest has no `rpc` command with `clientData: true`;
  - build a `SessionCommandContext` and append `op`/`params`;
  - call `manager.executeCommand`; require `type: 'notification'` + `content.kind: 'text'`; `JSON.parse`; cap response at 2 MB;
  - return `{ ok: true, data }`; map command errors to 422; invalid payload to 502.
- [ ] Add `sessionRpc` to the client host API; it POSTs the route and returns `data`, throwing a typed error on failure.
- [ ] Tests: success, unknown plugin, disabled plugin, unknown session, missing cwd, command not `clientData`, invalid body, oversized body, invalid JSON result, oversized response, handler error; client API URL/body/error mapping.
- [ ] Document the route as client-safe in `docs/plugin-api/client-ui.md` (only `clientData` commands; session-scoped; returns JSON; not a host-rendered result).
- [ ] Run `npx vitest run server/app-plugins/session-rpc-route.test.ts src/app-plugins/plugin-api.test.ts`.

### Task 3: Personal plugin scaffold

**Files:**
- Create: `local-plugins/android-trace/crw-plugin.json`
- Create: `local-plugins/android-trace/package.json`
- Create: `local-plugins/android-trace/build.mjs`
- Create: `local-plugins/android-trace/tsconfig.json`
- Create: `local-plugins/android-trace/README.md`
- Create: `local-plugins/android-trace/src/service.ts`
- Create: `local-plugins/android-trace/src/client.ts`
- Modify: `vitest.config.ts` (include `local-plugins/**/*.test.ts`)

**Manifest sketch:**

```json
{
  "manifestVersion": 2,
  "id": "dev.example.android-trace",
  "name": "Android Trace",
  "version": "0.1.0",
  "engines": { "claudeReactWeb": "^0.8.0", "pluginApi": "^2.2.0", "node": ">=20" },
  "runtime": { "service": "dist/service.mjs", "client": "dist/client.mjs" },
  "activationEvents": ["onStartup"],
  "permissions": ["workspace.read"],
  "contributes": {
    "commands": [
      { "id": "dev.example.android-trace.rpc", "title": "Android Trace RPC", "showInPalette": false, "clientData": true }
    ],
    "toolServers": [
      { "id": "example-android-trace", "title": "Android Trace", "defaultEnabled": true, "requiresCwd": true }
    ],
    "panels": [
      { "id": "trace", "title": "Trace", "icon": "layers", "location": "session.side", "order": 50 }
    ],
    "headerChips": [
      { "id": "trace", "title": "Trace", "panelId": "trace", "when": "session.active == true" }
    ]
  }
}
```

- [ ] Create the scaffold; service exports `definePlugin({ activate, deactivate })`; client exports `activate(host)` and registers a placeholder panel.
- [ ] `build.mjs`: esbuild `src/service.ts` → `dist/service.mjs` (platform node), `src/client.ts` → `dist/client.mjs` (platform browser), copy `vendor/perfetto/trace_processor.wasm` → `dist/`.
- [ ] Add `local-plugins/**/*.test.ts` to the root Vitest include; keep the plugin out of `plugins/`, the marketplace catalog, and `build.mjs`'s `dist/plugins` copy.
- [ ] Build and install locally through Plugin Center; enable; `GET /api/tool-servers` should list the declared server once Task 5 registers it. Until then the server is declared but inactive.
- [ ] Run the plugin-local `npm run build` (or `node local-plugins/android-trace/build.mjs` from the repo root).

### Task 4: WASM engine adapter

**Files:**
- Create: `local-plugins/android-trace/vendor/perfetto/engine.js`
- Create: `local-plugins/android-trace/vendor/perfetto/wasm_bridge.js`
- Create: `local-plugins/android-trace/vendor/perfetto/trace_processor.wasm`
- Create: `local-plugins/android-trace/vendor/perfetto/LICENSE`
- Create: `local-plugins/android-trace/src/engine/types.ts`
- Create: `local-plugins/android-trace/src/engine/wasm.ts`
- Create: `local-plugins/android-trace/test/fixtures/tiny.json`
- Create: `local-plugins/android-trace/test/engine.test.ts`

**Interfaces:**
- `TraceEngine.open(path) → TraceSummary`
- `TraceEngine.query(sql, { limit, timeoutMs }) → QueryResult`
- `TraceEngine.dispose()`

- [ ] Vendor the engine files from a pinned Perfetto build or the `@lynx-js/trace-processor` package; keep the Apache-2.0 license/notice. Pin the version in `README.md`.
- [ ] `WasmTraceEngine`: load wasm bytes from `dist/trace_processor.wasm` (production) or `vendor/perfetto/trace_processor.wasm` (tests); instantiate `WasmBridge` + `EngineBase` subclass (the `MessageChannel` pattern from the package); `parse`, `notifyEof`, `query`, `dispose`.
- [ ] `query`: extract columns/rows, cap at 5,000, stringify BigInt, cap strings, apply a 30 s `Promise.race`; on timeout, dispose the engine and mark the trace failed.
- [ ] Test: load `tiny.json`, `parse`, `notifyEof`, query `slice`, assert 2 rows; dispose. Optionally load the 57 MB sample manually (not in CI).
- [ ] Run `npx vitest run local-plugins/android-trace/test/engine.test.ts`.

### Task 5: TraceService + tools

**Files:**
- Create: `local-plugins/android-trace/src/trace-service.ts`
- Create: `local-plugins/android-trace/src/tools.ts`
- Modify: `local-plugins/android-trace/src/service.ts`
- Create: `local-plugins/android-trace/test/trace-service.test.ts`
- Create: `local-plugins/android-trace/test/tools.test.ts`

**Interfaces:**
- `TraceService.open(sessionId, cwd, path)`
- `TraceService.summary(sessionId, traceId?)`
- `TraceService.dataSources(sessionId, traceId?)`
- `TraceService.sql(sessionId, { sql, limit?, traceId? })`
- `TraceService.activity(sessionId)`

- [ ] `TraceService` registry keyed by session; trace ids are opaque (`trace_<hash>`); active trace per session; LRU 1 per session, 4 total.
- [ ] Path resolution: resolve against cwd, `realpath`, containment check; reject symlink escapes and outside-cwd paths. Add an optional `traceDir` config only if needed; M1 uses cwd.
- [ ] `dataSources`: query `android_startups`, `actual_frame_timeline_slice`/`frame_slice`, `android_binder_txns`, heap/GC tables; return `available` + `count`.
- [ ] Tools: `trace_open`, `trace_summary`, `trace_data_sources`, `trace_sql`; zod schemas via `ctx.tools.z`; all `readOnlyHint`; results `ok(...)`; missing data -> `available: false`.
- [ ] Register the tool server in `activate`: `ctx.tools.register("example-android-trace", defineToolServer({ tools }))`; `ctx.effect(() => () => service.dispose())`.
- [ ] Activity log: record tool name, args summary (SQL truncated), duration, ok/error, result summary.
- [ ] Tests: unknown session/trace; path escape; open tiny fixture; summary; data sources 0; SQL cap; activity entry; dispose.
- [ ] Run `npx vitest run local-plugins/android-trace/test/trace-service.test.ts local-plugins/android-trace/test/tools.test.ts`.

### Task 6: RPC command + panel

**Files:**
- Create: `local-plugins/android-trace/src/rpc.ts`
- Modify: `local-plugins/android-trace/src/service.ts`
- Modify: `local-plugins/android-trace/src/client.ts`
- Create: `local-plugins/android-trace/test/rpc.test.ts`
- Create: `local-plugins/android-trace/test/client.test.ts`

**RPC ops:** `status`, `list`, `open`, `summary`, `dataSources`, `sql`, `activity`, `close`.

- [ ] Register `ctx.commands.register("rpc", handler)`; handler validates `context.source === "session"`, reads `op`/`params` extras, dispatches to `TraceService`, returns a notification result with JSON text.
- [ ] Panel mount: plain DOM; `host.sessionRpc(ctx.sessionId, ...)`; summary cards; data-source badges; SQL textarea/table; activity list; refresh; errors via `ctx.services?.notify`.
- [ ] Use `host.effect`/`ctx.signal` for timers/listeners; no bare `setInterval`.
- [ ] Tests: RPC op dispatch, unknown op, session mismatch, error result; panel renders with a fake host API and happy-dom pragma.
- [ ] Build; install; open the side panel; verify status/summary/SQL/activity through the route.

### Task 7: Iframe spike

**Files:**
- Modify: `local-plugins/android-trace/src/client.ts`
- Optionally create: `local-plugins/android-trace/test/iframe-spike.manual.md`

- [ ] Add an iframe area to the panel with `src="https://ui.perfetto.dev/#!/?mode=embedded"`; PING/PONG handshake (ping every ~100 ms until `PONG`).
- [ ] Add a file input; on pick, `iframe.contentWindow.postMessage({ perfetto: { stream: file.stream(), title: file.name } }, "*", [stream])`.
- [ ] Clean up the ping interval and message listener on panel unmount via `host.effect`/`ctx.signal`.
- [ ] Label the spike: remote page requires network; the trace bytes live in the `ui.perfetto.dev` page context (not uploaded by the plugin); the app's `X-Frame-Options: DENY` does not block child iframes.
- [ ] Manual check with the M0 sample trace at side-panel widths 320/480/720; note whether the timeline is usable or whether M2 should move it to `chat.overlay`/a new tab.
- [ ] Do not add a browser test that depends on the remote site.

### Task 8: M1 integration validation

**Files:**
- Create: `local-plugins/android-trace/M1-VALIDATION.md`

- [ ] Build and install the plugin from `local-plugins/android-trace`; enable it.
- [ ] `GET /api/tool-servers` shows `example-android-trace`, `active: true`, and the four M1 tools.
- [ ] `GET /sessions/:id/tools` shows the server enabled/injected for a live session with a cwd; plugin activation refreshes live sessions.
- [ ] The agent tool list contains `mcp__example-android-trace__trace_open` (and the other three); call `trace_open` with a trace copied into the session cwd; then `trace_summary`/`trace_data_sources`/`trace_sql`; record the tool results.
- [ ] Confirm no per-call approval prompt (read-only exemption) and that the activity log records each call.
- [ ] Disable the plugin: tools disappear from the session; a stale call returns `isError` (lease fail-closed); re-enable restores them.
- [ ] Open the side panel: `sessionRpc` status/summary/SQL/activity works; the panel sees the trace the agent opened.
- [ ] Iframe spike: pick the sample trace; Perfetto UI loads and shows the timeline; record width/network notes.
- [ ] Record pass/fail per item in `M1-VALIDATION.md`; do not evaluate AI answer quality.

## Acceptance criteria

- `GET /api/tool-servers` lists the active plugin server with all four tools; `GET /sessions/:id/tools` shows it injected into a live session with cwd.
- The agent can call `mcp__example-android-trace__trace_open` and get a JSON result; the other three tools work; no per-call approval prompt.
- Disabling/uninstalling the plugin removes the tools and stale calls fail closed.
- The panel reads summary/data sources/SQL/activity through the client-safe session RPC route; it does not use `executeCommand` JSON hacks or arbitrary session endpoints.
- The iframe spike loads the official Perfetto UI with a user-picked trace and cleans up on panel unmount.
- Host changes are covered by unit tests; plugin service/engine/tools/rpc have unit tests; `npm run typecheck`, the touched `vitest` suites, and `npm run lint` pass.

## Risks

- **New host data route:** the route expands the plugin client's server reach. Mitigate with `clientData` opt-in, session scoping, size caps, and tests; document that plugins remain trusted local code.
- **JSON-in-command-result convention:** the route unwraps text JSON from a `PluginCommandResult`. If the host later starts rendering client-initiated results, or changes the result contract, migrate to a typed `data` result or a dedicated plugin data API. Record this as a contract quirk.
- **WASM engine size/memory:** 11 MB wasm; large traces may exceed WASM memory or block the event loop. Mitigate with LRU, row caps, aggregate queries, timeouts, and a native-shell adapter later.
- **Engine provenance:** vendored engine version/license must be pinned and attributed; `parse` requires `notifyEof`, and the row iterator has typed-cell quirks.
- **Iframe privacy/network:** `ui.perfetto.dev` is a third-party page; the trace stays in the browser page context but the page is remote code. For sensitive traces, self-host the Perfetto UI or use a local viewer in M2.
- **Side-panel width:** 280–720 px is tight for a full timeline; the spike may prove the iframe belongs in `chat.overlay` or a new tab.
- **Personal packaging:** the plugin must stay out of the bundled marketplace and npm package; the source lives under `local-plugins/` and is installed from a local directory.
- **SQL abuse:** the agent can write expensive queries; caps and timeouts are advisory, not a sandbox. Keep aggregate guidance in tool descriptions.

## Alternatives considered

- **JSON-in-command-result panel RPC instead of a host route.** Less host work, but abuses a host-rendered result contract and has no official client-safe status. Rejected in favor of the explicit session RPC route.
- **Trace-specific host route with a host-owned trace service.** Cleaner path name, but the engine lives in the plugin; the host would duplicate trace state or need a plugin bridge anyway. Rejected; the plugin-scoped session RPC route is the bridge without hardcoding the plugin id.
- **Native `trace_processor_shell` instead of WASM.** Better for very large traces, but adds binary distribution/child-process/permission work. Deferred as an optional adapter.
- **First-party bundled plugin.** Simpler FQNs and marketplace distribution, but the plugin is personal. Rejected; use a reverse-DNS id and a prefixed server id.
- **Custom canvas timeline instead of the Perfetto iframe.** Fully local and width-controllable, but far more work for M1. Rejected for the spike; the iframe can be replaced by a canvas viewer in M2.
- **External `perfetto-mcp` as the tool provider.** Does not exercise the plugin tool registration/injection path and cannot share the panel's `TraceService`. Rejected; M0 only used it as an engine/tool reference.
