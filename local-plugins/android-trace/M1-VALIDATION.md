# M1 validation — Android Trace plugin

Date: 2026-12-09. M1 evaluates tool discovery, invocation, result delivery,
fail-closed disable, the panel RPC bridge, and the iframe spike. It does
**not** evaluate AI answer quality.

## Environment

- Plugin: `local-plugins/android-trace` (built from source, dev-linked
  install), id `dev.example.android-trace`, server `example-android-trace`.
- Engine: vendored `@lynx-js/trace-processor@0.0.1` WASM.
- Trace fixture: `test/fixtures/tiny.json` (Chrome JSON, 3 slices:
  Alpha/Beta/Gamma, 3,100,000 ns). The 57 MB Android sample was not loaded in
  this run.
- Host code was validated on a throwaway instance (port 3457, temp state
  dir); the shared server on :3456 was not restarted.

## Results

| # | Check | Result | Evidence |
| --- | --- | --- | --- |
| 1 | Install + enable | PASS | `POST /api/app-plugins/install` → `{id, version 0.1.0}`; enable 200 |
| 2 | `GET /api/tool-servers` lists the active server and four tools | PASS | `example-android-trace`, `active: true`, `trace_open`/`trace_summary`/`trace_data_sources`/`trace_sql` |
| 3 | `GET /sessions/:id/tools` shows enabled + injected for a live session with cwd | PASS | `{enabled: true, injected: true, requiresCwd: true, hasCwd: true}` |
| 4 | Agent tool list contains `mcp__example-android-trace__trace_open` and the other three | PASS | Tool-server list + session injection above; the UI's built-in tool list shows "Android Trace / example-android-trace" |
| 5 | Tool invocation + result delivery | PASS (host path) | A real MCP client over `InMemoryTransport` against the host-built server called all four tools; `trace_open` returned `trace_34bc7f76fdeb`, summary `{platform: unknown, durationNs: 3100000, processes: 2, threads: 2}`, `trace_sql` returned Alpha/Beta/Gamma. A model-driven turn was NOT run (no API turn); the tools were invoked through the same in-process MCP server the session receives. |
| 6 | No per-call approval (read-only exemption) | PASS (wiring) | All four tools carry `readOnlyHint: true`; `toolServerRegistry.readOnlyToolFqns()` contains all four FQNs, which is exactly the set `server/permission-broker.ts` exempts. Not observed in a model turn. |
| 7 | Activity log records each call | PASS | Unit test asserts the four tool calls append in order with `ok: true`; panel renders the activity list |
| 8 | Path escape rejected | PASS | `trace_open({path:'../outside.json'})` → `isError`, "trace path must be relative to the session cwd…" |
| 9 | Disable removes tools fail-closed | PASS | After disable: tool server unregistered, `GET /sessions/:id/tools` empty, a stale MCP call returns `isError` "tool server 'example-android-trace' is disabled", RPC returns 409 `plugin-not-active` |
| 10 | Re-enable restores the tools | PASS | Tool server active again; session `{enabled: true, injected: true}`; RPC status 200 |
| 11 | Panel RPC ops over HTTP | PASS | `status` → no active; `open` → trace id + summary + data sources; `summary`, `dataSources`, `sql` (2 rows, truncated), `close` all `{ok:true}` |
| 12 | Real browser panel | PASS | Opened the session's side-panel Trace page (via `+` menu), typed `tiny.json`, Open → summary cards (unknown / 3.10 ms / 2 / 2), unavailable data-source badges, SQL table returned Alpha/Beta/Gamma. Screenshot: `.superpowers/sdd/2026-12-08-android-trace-plugin/m1-panel.png`. |
| 13 | Iframe spike handshake + trace load | PASS | Clicked "Open Perfetto UI" → "Perfetto UI ready"; picked `tiny.json` → Perfetto log "Opening trace using built-in WASM engine"; the timeline rendered Process 1 / Thread 1 with slices. |
| 14 | Iframe cleanup on unmount | PASS (unit) | The panel cleanup stops polling, removes the message listener, stops the handshake, and removes the iframe; handshake unit test pins stop-on-PONG/timeout. |

## Findings / deviations

- **Perfetto handshake protocol:** the actual UI uses the string `"PING"` /
  `"PONG"` (verified in `frontend_bundle.js`), not `{perfetto:{type:...}}`.
  The helper was corrected; the first browser attempt failed the handshake,
  the second passed.
- **Header chip not rendered by the host:** `ChatPanel.tsx` renders
  `PluginHeaderChipSlot` with `panelId="git"` only, so a non-Git plugin's
  `headerChips` contribution never appears. The panel is fully reachable
  from the side panel's `+` menu (validated). This is a host limitation, not
  a plugin failure; the manifest keeps the chip for when the host renders
  generic chips.
- **Iframe width:** at the current side-panel width (~380 CSS px) the
  timeline renders and is usable for coarse inspection, but Perfetto's own
  command bar overlays part of it. M2 should consider a canvas viewer or a
  wider placement (`chat.overlay`/new tab) for detailed analysis.
- **57 MB Android sample:** not run in this validation; the engine adapter
  was only exercised with the tiny JSON fixture. The M0 57 MB result
  (14.7 s, 786 processes) still stands.
- **Input size cap:** a trace file over 512 MiB is rejected before reading.
  This is a footgun guard for the host's memory, not a WASM limit.
- **RPC open envelope:** panel `open` runs inside the host's 30 s command
  envelope. The plugin's SQL timeout was lowered to 20 s so its typed timeout
  wins, but a trace whose parse alone takes over 30 s can still return
  `command-timeout` from the panel; the agent's `trace_open` tool has no such
  envelope. Not exercised with a large trace in this run.
- Perfetto's own console noise (`ERR_CONNECTION_REFUSED` on localhost:9001,
  a CORS probe to `perfetto-gae-internal.googleplex.com`) is non-fatal and
  comes from the remote UI, not the plugin.

## Not evaluated

- AI answer quality (explicitly out of M1 scope).
- adb trace capture and Ask-AI (deferred to M2).
- Sensitive-trace privacy with the remote Perfetto UI (documented risk).