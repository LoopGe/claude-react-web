# Android Trace (personal App Plugin)

Read-only Perfetto trace analysis for the agent plus a session side panel.

- **Service half** (`src/service.ts` → `dist/service.mjs`): registers the
  `example-android-trace` tool server. Tools surface to the agent as
  `mcp__example-android-trace__trace_open`, `__trace_summary`,
  `__trace_data_sources`, and `__trace_sql`.
- **Client half** (`src/client.ts` → `dist/client.mjs`): a Trace page in the
  session side panel (`session.side`), reading data through the typed
  `TraceRpc` contract (`host.rpc(TraceRpc, { sessionId })`).
- **Engine**: two adapters behind the same tool surface:
  - traces below 48 MiB use the vendored Perfetto Trace Processor **WASM**
    build (`vendor/perfetto/`, copied to `dist/trace_processor.wasm`);
  - larger traces (real Android traces are ~1 GB) use the vendored native
    `trace_processor_shell` (`vendor/perfetto/bin/`) as a warm local HTTP
    session, queried through its `query --remote` client. One native server per
    loaded trace; the registry keeps at most one native trace alive.
  - WASM limits measured on the real DENVER trace: the RPC protocol frames one
    message at 64 MiB (fixed by 32 MiB chunked parsing), and the 32-bit WASM
    heap aborts while parsing ~1 GB. The native handoff exists for that case.

## Build

```bash
node local-plugins/android-trace/build.mjs
```

Uses the repo's esbuild/TypeScript; the plugin has no install step. The host
loads only pre-built ESM (`crw-plugin.json` → `runtime.service` /
`runtime.client`). The native shell stays in `vendor/perfetto/bin/` (not
copied to `dist/`); the bundled service resolves it from there.

## Install

Plugin Center → install from local directory →
`local-plugins/android-trace`. The plugin is intentionally **not** in
`plugins/`, `app-plugins-marketplace.json`, or `BUNDLED_PLUGIN_IDS`.

## Scope

Read-only tools only (`readOnlyHint`). The native engine spawns a local
`trace_processor_shell` child process, so the manifest declares
`process.execute`; there is no network, no workspace write, and no adb capture.
Missing data sources are reported as `available: false`, never as silent zero
rows. Input traces are capped at 2 GiB.

The vendored WASM is `@lynx-js/trace-processor@0.0.1` (Perfetto WASM build):
`trace_processor.wasm` sha256
`c433e8daeed7ce3d176756fa5bf30eaa57eb037403eaeec4c2577dbc4b731375`,
Apache-2.0. The native shell is Perfetto v59.1 (`trace_processor_shell.exe`,
Windows x64) with its hash in `vendor/perfetto/VERSION`. The vendored
`engine.js` imports three immer configuration functions;
`vendor/perfetto/immer-shim.js` supplies no-ops (the engine uses no other
immer API), and both esbuild and vitest alias `immer` to it.

Non-Windows installs need their own `trace_processor_shell` binary under
`vendor/perfetto/bin/`; without it only small WASM traces work.