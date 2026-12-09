# Android Trace (personal App Plugin)

Read-only Perfetto trace analysis for the agent plus a session side panel.

- **Service half** (`src/service.ts` → `dist/service.mjs`): registers the
  `example-android-trace` tool server. Tools surface to the agent as
  `mcp__example-android-trace__trace_open`, `__trace_summary`,
  `__trace_data_sources`, and `__trace_sql`.
- **Client half** (`src/client.ts` → `dist/client.mjs`): a Trace page in the
  session side panel (`session.side`), reading data through
  `host.sessionRpc(sessionId, op, params)`.
- **Engine**: a vendored Perfetto Trace Processor WASM build under
  `vendor/perfetto/` (Apache-2.0), copied to `dist/trace_processor.wasm` by
  the build.

## Build

```bash
node local-plugins/android-trace/build.mjs
```

Uses the repo's esbuild/TypeScript; the plugin has no install step. The host
loads only pre-built ESM (`crw-plugin.json` → `runtime.service` /
`runtime.client`).

## Install

Plugin Center → install from local directory →
`local-plugins/android-trace`. The plugin is intentionally **not** in
`plugins/`, `app-plugins-marketplace.json`, or `BUNDLED_PLUGIN_IDS`.

## M1 scope

Read-only tools only (`readOnlyHint`). No `process.execute`, no network, no
workspace writes, no adb capture in M1. Missing data sources are reported as
`available: false`, never as silent zero rows.

The vendored engine is `@lynx-js/trace-processor@0.0.1` (its Perfetto WASM
build): `trace_processor.wasm` sha256
`c433e8daeed7ce3d176756fa5bf30eaa57eb037403eaeec4c2577dbc4b731375`,
Apache-2.0. Provenance and file hashes live in `vendor/perfetto/VERSION`.
The vendored `engine.js` imports three immer configuration functions;
`vendor/perfetto/immer-shim.js` supplies no-ops (the engine uses no other
immer API), and both esbuild and vitest alias `immer` to it.