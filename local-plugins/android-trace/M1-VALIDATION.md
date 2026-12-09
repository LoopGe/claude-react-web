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
| 5 | Tool invocation + result delivery | PASS | Live agent turn on :3456 called `trace_open` → `trace_a05aa67301a3` (3.10 ms, 2 processes / 2 threads), `trace_summary`, `trace_data_sources` (all unavailable with reasons), and `trace_sql` → Alpha/Beta/Gamma, then summarized correctly. The same four tools also passed a direct real-MCP-client probe over `InMemoryTransport`. |
| 6 | No per-call approval (read-only exemption) | PASS | The live agent turn completed with no permission prompt; all four tools carry `readOnlyHint: true`; `toolServerRegistry.readOnlyToolFqns()` contains all four FQNs, which is exactly the set `server/permission-broker.ts` exempts. |
| 7 | Activity log records each call | PASS | Unit test asserts the four tool calls append in order with `ok: true`; panel renders the activity list |
| 8 | Path escape rejected | PASS | `trace_open({path:'../outside.json'})` → `isError`, "trace path must be relative to the session cwd…" |
| 9 | Disable removes tools fail-closed | PASS | After disable: tool server unregistered, `GET /sessions/:id/tools` empty, a stale MCP call returns `isError` "tool server 'example-android-trace' is disabled", RPC returns 409 `plugin-not-active` |
| 10 | Re-enable restores the tools | PASS | Tool server active again; session `{enabled: true, injected: true}`; RPC status 200 |
| 11 | Panel RPC ops over HTTP | PASS | `status` → no active; `open` → trace id + summary + data sources; `summary`, `dataSources`, `sql` (2 rows, truncated), `close` all `{ok:true}` |
| 12 | Real browser panel | PASS | Opened the session's side-panel Trace page (via `+` menu), typed `tiny.json`, Open → summary cards (unknown / 3.10 ms / 2 / 2), unavailable data-source badges, and the four tool calls in the activity list. The panel no longer duplicates a SQL input; SQL is the embedded official UI's `:` bar (or the agent's `trace_sql`). Screenshot: `local-plugins/android-trace/M1-panel.png`. |
| 13 | Iframe spike handshake + trace load | PASS | Clicked "Open Perfetto UI" → "Perfetto UI ready"; picked `tiny.json` → Perfetto log "Opening trace using built-in WASM engine"; the timeline rendered Process 1 / Thread 1 with slices. **Expand** gives the iframe the full side-panel height. |
| 14 | Iframe cleanup on unmount | PASS (unit) | The panel cleanup stops polling, removes the message listener, stops the handshake, and removes the iframe; handshake unit test pins stop-on-PONG/timeout. |
| 15 | Panel copy follows the host locale | PASS | The panel renders through the host's `pluginPanels` namespace with English fallbacks; on the zh UI the tab is 追踪, buttons 刷新/打开/选择 trace 文件, cards 平台/时长/进程/线程, badges 启动不可用 etc. |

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
- **Iframe width/height:** at the current side-panel width (~380 CSS px and
  60 vh) the timeline is usable for coarse inspection. **Expand** moves the
  iframe to the full side-panel height so Perfetto's own chrome and bottom
  panels fit; detailed analysis still belongs in a wider surface (M2 canvas
  viewer or a new tab).
- **One SQL entry point:** the panel's own PerfettoSQL box was removed after
  review (it duplicated the official UI's query bar); the embedded UI's `:`
  command bar is the panel's SQL path, and `trace_sql` remains the agent tool.
- **Project-native controls:** panel buttons use the app's `.btn` classes; the
  file picker is a styled paperclip button over a hidden native input, matching
  the composer's attach control. Copy goes through the host `pluginPanels`
  i18n namespace with English fallbacks (zh UI shows 刷新/打开/追踪/etc.).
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
