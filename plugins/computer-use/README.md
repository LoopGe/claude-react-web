# Computer Use (Windows)

A bundled CRW App Plugin (manifest v2) that lets an assistant list Windows desktop windows, read UI Automation elements, capture window screenshots, and send foreground pointer/keyboard input. It requires Windows 10 version 2004 (build 19041) or later on x64 and an unlocked interactive desktop. The helper targets .NET Framework 4.8, which ships with Windows, so users install no runtime.

## Layout

- `crw-plugin.json` — manifest: `process.execute`, `storage`, and `ui.dialogs`, one tool server (`computer-use`), a `session.side` panel, a `permissions` settings page, global management commands, and screenshot limit settings.
- `dist/win-x64/CuaHelper.exe` — prebuilt helper inside the host-copied `dist/` tree; `node native/build.mjs` rebuilds it from `native/src/`.
- `src/service.ts` — plugin activation, config clamping, tool/command registration.
- `src/app-identity.ts` — AUMID/executable-path identity with matching attributes, weak process-name fallback.
- `src/app-permissions.ts` — per-application consent store, approval flow, leases, revocation, audit.
- `src/computer-use-service.ts` — helper client lifecycle, per-session active window/snapshot/capture/preview, window-to-application mapping, authorization gates, activity log.
- `src/tools.ts` — model-facing `cua_*` tools and text formatting.
- `src/rpc.ts` — client-safe session RPC (`status`, `sessionApps`, `revokeSession`) for the panel; `src/admin.ts` — global `permissions`, `revoke-always`, and `clear-denied` commands for the settings page; `src/client.ts` — panel and settings-page UI.
- `dist/service.mjs`, `dist/client.mjs` — prebuilt bundles (`node build.mjs`).
- Tests — `test/helper-client.test.ts`, `app-identity.test.ts`, `app-permissions.test.ts`, `query.test.ts`, `tools.test.ts`, `admin.test.ts`, `client.test.ts`, `manifest.test.ts`, `service-paths.test.ts`, `native-helper.test.ts`, opt-in `interactive.test.ts`.

## Model tools

Workflow: `cua_list_windows` → `cua_observe` and/or `cua_screenshot` on a window → act on the active window.

- `cua_list_windows` — visible top-level windows with ids, titles, apps, bounds, foreground/minimized/maximized flags, and elevation/integrity hints. Accepts an optional data `query` (`where`, `orderBy`, `limit`, `offset`) over whitelisted window fields.
- `cua_observe` — UI Automation snapshot of a window; makes it the active window and returns a snapshot id plus element ids (`e1`, `e2`, …). Password values are omitted. Bounds are window-local physical pixels; caps: default 500 nodes / depth 12, hard caps 2000 nodes / depth 32 / response size. Accepts `query` (element selector), `fields` and `detail` (`minimal`/`default`/`full`) so the helper filters and projects elements server-side while the full snapshot stays addressable by element id.
- `cua_screenshot` — captures the active window (or `window_id`) as a standard MCP image block plus a text summary. It also makes the window active and stores the latest capture; point coordinates for actions refer to this image. Default limits: 2000 px longest side and 4.5 MiB decoded, downscaled as needed with the scale reported; never exceeds the host's 5 MiB / 8000 px MCP image validation. Captures stay addressable by `capture_id` for 10 minutes (LRU: 5 per session) and are cleared when the active window changes.
- `cua_click` — element target (`element_id` from the latest observation) or point target (`x`, `y` in the latest screenshot, optional `capture_id` from an earlier capture of the active window), optional button, click count 1–3, modifiers.
- `cua_drag`, `cua_scroll` — drag between two element/point targets; scroll at an element/point or the window center (`dy > 0` scrolls down, `dx > 0` scrolls right, up to 50 notches per call).
- `cua_type`, `cua_key` — Unicode text (up to 8000 characters per call) or a key chord such as `ctrl+a`, `alt+f4`, `delete`, resolved against the current keyboard layout.
- `cua_invoke` — default UI Automation action for an element: invoke, toggle, select, or expand/collapse.
- `cua_set_value` — set a writable `ValuePattern` value; password fields and read-only controls are refused.
- `cua_activate` — bring a window to the foreground (restores if minimized) and make it active.
- `cua_launch` — start a fully qualified `.exe` path with optional arguments and working directory; returns the PID.

Selectors are plain data: a whitelisted `field` with `eq`, `ne`, `in`, `contains`, `startsWith`, or case-insensitive `matches`, AND-combined in `where`; unknown fields/operators and invalid patterns are rejected with `INVALID_ARGUMENT` before any helper call or approval. Element ids belong to the latest `cua_observe` of the active window; switching windows clears the previous snapshot and all captures. Actions requiring a missing observation fail with `OBSERVATION_REQUIRED` / `NO_ACTIVE_WINDOW`. Tool failures return `code: message` as an `isError` result and are recorded in the panel activity list without typing or value contents.

## Application authorization

`cua_list_windows` is metadata only. The first observation, screenshot, activation, input, or launch of an application asks the user for approval through the host approval dialog (plugin API 2.5); the card shows the application name, executable path, and optional icon from the helper's `appIcon` method, with session, persistent, and deny choices.

- **Identity**: packaged/UWP windows with an AUMID use a SHA-256 digest of the case-insensitive AUMID; other windows use the canonical executable path (`realpath` + normalized lowercase), preserving existing path grants and `cua_launch` sharing. Identities carry matching attributes (`windows.aumid`, canonical `windows.executablePath`) and informational `windows.packageFamily`; connected records are matched and collapsed, while distinct packaged apps sharing `ApplicationFrameHost.exe` never inherit each other's consent (a frame-host window without an AUMID fails with `APP_IDENTITY_UNAVAILABLE` instead of falling back to the shared host). A process without a readable AUMID or executable path falls back to a weak process-name identity, which is never offered persistent "Always" choices. `cua_list_windows` reports `owner=<id>` for visible owned windows/dialogs; operate an owned dialog as its own window — when its own metadata cannot identify it (missing, or only a weak process-name fallback), it inherits the owner window's application identity.
- **Decisions**: "Allow for this session" records a session grant; "Always allow" records a global grant and a session grant (revoking the always grant later does not interrupt active sessions); "Deny" refuses only that request; "Always deny" records a persistent block, clears all grants for the application, and aborts in-flight work. Free text, cancellation, and malformed answers never grant.
- **Enforcement**: every helper dispatch runs under a lease checked against fresh shared permission state, including session expiry, before and after the call; revocation cancels the helper request and clears the affected session's active window, snapshot, and capture. Revocations observed from the other host on a fresh check abort matching work the same way, and a helper process respawn clears all cached session targets so recycled window ids cannot target a different application. Local argument validation runs before any approval prompt. Application identity is independent of the session tool-permission mode.
- **Persistence and audit**: the permission document (`permissions.v1`) lives in the plugin's shared `global` storage; session decisions are pruned after 30 days (max 200 per application) and the last 100 grant/deny/revoke decisions are kept in an audit ring. If storage is unavailable or a write fails, the plugin degrades to session-only decisions in memory without persistent allow/deny flags.
- **Errors**: `APP_ACCESS_DENIED`, `APP_ACCESS_REVOKED`, `APP_ACCESS_CANCELLED`, `APP_APPROVAL_UNAVAILABLE`, `APP_IDENTITY_UNAVAILABLE`. The tool descriptions instruct the model to stop rather than bypass a denial. Activity entries carry the active window's application name.

## Configuration

- `computer-use.claude-react-web.maxImageSide` — longest screenshot side in pixels, default 2000, clamped to 64–8000.
- `computer-use.claude-react-web.maxScreenshotBytes` — decoded screenshot byte budget, default 4718592, clamped to 65536–5242880.

## Panel

The `Computer Use` page in the session side panel fetches `status`/`sessionApps` once through session RPC, then applies coalesced panel state from plugin API 2.9's panel-scoped stream (`ctx.panelState.publish` → `watchPanelState`). Stream snapshots carry `previewRef` only; preview bytes are fetched on demand through the `preview` RPC op when the capture changes. Older hosts without `watchPanelState` fall back to polling (3 s; 30 s reconcile while streaming) and a revision gap triggers a full `status` refresh. It shows helper availability/version/capture backend, a structured capability matrix (`helper`, `desktop`, `capture`, `uia`, `input`, `metadata`, `preview`, `clipboard` with ready/degraded/unavailable/unknown and last error), the active window/snapshot/capture, authorized apps with persistent/session badges and a Revoke action, preview rules (start/stop auto-refresh rules for the current window; rules require an existing app grant, are rate-limited/TTL-bounded, and stop on revocation or helper restart), the latest small JPEG preview, and the last 30 tool calls with their active application name. The panel never starts the helper or captures screenshots by itself; preview rules only capture windows whose app already has a live authorization.

## Settings page

Plugin Center → Computer Use → Permissions loads the shared permission state through the plugin's global commands (`permissions`, `revoke-always`, `clear-denied`) and offers:

- Always-allowed applications with a Revoke action (revoking does not interrupt active sessions).
- Always-denied applications with an Ask again action (clears the persistent denial without granting access).
- The recent decision audit ring, newest first, with application name, action, path, session id tooltip, and timestamp.
- A warning banner when storage is unavailable and decisions have degraded to memory-only state.

The host passes the shared `pluginPanels` translation service to settings-page mounts, so this surface follows the app locale. The page body is built with the host's public settings UI kit (`settings-stack`, `settings-group` / `settings-group-head` / `settings-row`, `plugin-settings-toolbar`, `plugin-settings-status` — see `docs/plugin-api/client-ui.md`), so it matches the rest of Plugin Center; the host renders the manifest page title and description.

## Native helper contract

The plugin service spawns one `CuaHelper.exe` per activation on first tool use with piped stdio. Requests and responses are length-prefixed JSON frames: 4-byte little-endian length then UTF-8 JSON, capped at 1 MiB per request and 16 MiB per response. One worker executes operations serially; a reader thread handles cancellation. The helper exits on stdin EOF, `shutdown`, or parent-process loss.

The helper `hello` reports capabilities (`interactiveDesktop`, `uia`, `capture`, `input`, `windowMetadata`, plus `captureBackends`, `uiaPatterns`, `inputForegroundOnly`, and `metadata` booleans) and `environment` (`sessionId`, `integrity`, `elevated`, `interactiveDesktop`). `observe` accepts optional `query`/`fields`/`detail`: it filters/orders/projects the serialized elements after retaining the full snapshot (element ids remain stable) and reports `matchedCount`. `listWindows` returns window ids bound to HWND/PID/process creation time, plus best-effort AUMID/package-family metadata and visible owner window ids (window property `System.AppUserModel.ID`, process AUMID/package fallback); `observe` snapshots retain UI Automation elements for live element checks. Screenshots use Windows Graphics Capture, falling back to a foreground screen capture or PrintWindow (with DPI-virtualization normalization). Actions validate the active interactive desktop (active input desktop, WTS session active and unlocked, foreground not LockApp/LogonUI), compare target integrity with the helper's (rejecting higher-integrity windows), require the exact target HWND to be foreground, re-check live element bounds inside the window, release injected keys/buttons on every path, and reject changed window bounds or display scale since the observation/capture. `appIcon` returns an optional PNG data URL (≤64 KiB) for the consent card (null when the executable has no readable icon). The helper is `asInvoker`, writes no files, opens no network listeners, and never reads the clipboard.

Error codes surfaced by the helper and tools include `INVALID_ARGUMENT`, `UNSUPPORTED`, `NO_INTERACTIVE_DESKTOP`, `WINDOW_NOT_FOUND`, `WINDOW_CHANGED`, `WINDOW_MINIMIZED`, `OBSERVATION_REQUIRED`, `STALE_SNAPSHOT`, `ELEMENT_NOT_FOUND`, `ELEMENT_NOT_CLICKABLE`, `ELEMENT_NOT_INVOKABLE`, `PERMISSION_DENIED`, `ACTIVATION_FAILED`, `INPUT_BLOCKED`, `SCREENSHOT_FAILED`, `SCREENSHOT_TIMEOUT`, `UIA_FAILED`, `HELPER_HUNG`, `HELPER_EXITED`, `HELPER_SPAWN_FAILED`, `PROTOCOL_ERROR`, `HELPER_DISPOSED`, `CANCELLED`, `NO_ACTIVE_WINDOW`, `LAUNCH_FAILED`, `APP_ACCESS_DENIED`, `APP_ACCESS_REVOKED`, `APP_ACCESS_CANCELLED`, `APP_APPROVAL_UNAVAILABLE`, and `APP_IDENTITY_UNAVAILABLE`.

## Build and test

```powershell
node plugins/computer-use/native/build.mjs   # Roslyn csc.exe + Windows SDK Windows.winmd
node plugins/computer-use/build.mjs          # dist/service.mjs, dist/client.mjs
npx vitest run plugins/computer-use          # headless tests
$env:CUA_INTERACTIVE_TESTS = "1"; npx vitest run plugins/computer-use/test/interactive.test.ts
```

The native build needs a Roslyn `csc.exe` from Visual Studio Build Tools (or `CUA_CSC`) and `Windows.winmd` under `Windows Kits/10/UnionMetadata`. It compiles against .NET Framework assemblies already on Windows and produces the single committed executable. `--self-test`, `--version`, and `--probe` run diagnostics without launching the worker loop.

The opt-in interactive test creates a WinForms fixture window (`test/fixtures/fixture-window.ps1`), observes it, takes screenshots, and exercises clicking, typing, key chords, UIA invoke/set-value/toggle, drag, scroll, activation, and launching `cmd.exe /c exit 0`. It moves the real pointer and keyboard and therefore requires an unlocked desktop; on a locked or non-interactive session the helper reports `interactiveDesktop: false` and refuses desktop operations with `NO_INTERACTIVE_DESKTOP`.

## Known limits and deliberate gaps

- Grant management lives in the session panel (per-app session revoke) and the Plugin Center permissions page (persistent grants, ask-again, and the recent-decisions ring). Session and persistent grants live in the plugin's shared storage (`permissions.v1`), session records expire after 30 days, revoking an always grant leaves active sessions alone, and revocations made on another host are honored at the next operation. There is no separate audit export beyond the 100-entry ring.
- Consent is per application, not per window; identity prefers packaged/UWP AUMID and falls back to canonical executable path with attribute matching, so an application whose AUMID or executable path changes (or a copied executable) can ask again, while package-family metadata alone does not bridge apps. Launches share the application grant rather than having a separate launch-entry grant.
- Input already delivered to the desktop cannot be undone; revocation cancels pending helper requests and (for persistent denials / session revocations, including ones observed from the other host) aborts matching in-flight work and clears cached active state. A revocation made on the other host is noticed at the next fresh permission check.
- There is no PTC/code execution surface, floating preview overlay, or animation support.
- Elevated windows, UAC prompts, the lock screen, and disconnected/non-interactive sessions cannot be operated. Input requires the target window itself to be foreground; owned dialogs and popups must be selected as their own window.
- Available UIA actions are the built-in .NET patterns (Invoke, Toggle, SelectionItem, ExpandCollapse, Value); `LegacyIAccessiblePattern` is not present in .NET Framework's UIAutomationClient.
- Input is foreground `SendInput` only: the pointer moves and focus changes. Unicode typing bypasses IME composition, clipboard paste is not implemented, and background window-message input is not provided.
- Selectors and capture ids make repeated searches/targeting cheaper: element projections reduce the observe payload, and `capture_id` lets a point action target an earlier screenshot of the active window without re-capturing. Captures are in-memory LRU state (10 min TTL, 5 per session) and snapshots are in-memory LRU state scoped to one helper process; a helper restart invalidates ids and requires re-observation, and preview rules stop on helper restart or revocation.