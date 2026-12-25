# Agent Note: Windows CUA helper process

Status: implemented

## Problem

The Computer Use plugin needs native Windows desktop primitives that the Node host cannot provide: UI Automation snapshots, window capture, foreground input injection, and integrity/foreground/session checks. Running that code inside the host process would put blocking COM/UIA calls and native crashes on the same event loop that serves every session, and would still need a native build step inside the npm package.

The plugin service half therefore needs a separate, replaceable local helper with a narrow contract. The plugin keeps the model-facing tools, per-session state, and application-authorization policy ([computer-use application authorization](../feature/2026-12-17-computer-use-app-authorization.md)); the helper only executes deterministic desktop operations and reports window/process metadata plus an optional icon.

## Decision

`plugins/computer-use/` ships a prebuilt Windows executable `dist/win-x64/CuaHelper.exe` (C# targeting .NET Framework 4.x, Windows 10 build 19041+, x64). It sits under `dist/` because the host artifact store copies only `crw-plugin.json`, `package.json`, `LICENSE*`/`README*`, `dist/**`, and `assets/**`. The plugin is listed in the built-in marketplace (`plugins/app-plugins-marketplace.json`) with id `computer-use.claude-react-web`, and the build's plugin copy drops `src/`, `test/`, and `native/`. The service half spawns one helper per plugin activation on the first tool call with `process.execute`; a single helper serves all sessions because desktop input is serial regardless. In the packaged desktop host the plugin module URL is inside `app.asar` (Electron's fs patch can read it, but `spawn` cannot execute a file inside the archive), so `helperExecutablePath()` maps the `app.asar` segment nearest the module to the sibling `app.asar.unpacked` mirror that electron-builder's `asarUnpack: dist/plugins/**` produces; if that unpacked helper is missing, the normal missing-helper diagnostic applies.

The helper exposes framed JSON over stdio: a 4-byte little-endian length prefix followed by UTF-8 JSON, capped at 1 MiB per request and 16 MiB per response. Requests carry `{ id, method, params }`; responses carry `ok` plus `result` or `error { code, message }`; cancellation is a separate `{ kind: "cancel", id }` frame consumed by a reader thread while one MTA worker executes operations serially. `hello` returns the existing capability strings/booleans plus `captureBackends` (`wgc`, `printWindow`), `uiaPatterns`, `inputForegroundOnly`, `metadata` booleans, and a top-level `environment` (`sessionId`, `integrity`, `elevated`, `interactiveDesktop`); the TS client parses all new fields optionally. The TypeScript client owns a FIFO queue, abort/timeout grace kills, and a read-only retry allowlist (`ping`, `listWindows`, `appIcon`, `observe`, `screenshot`); mutating calls are never retried automatically.

### Observation and capture

- `listWindows` enumerates visible, non-cloaked, non-tool top-level windows with opaque `wN` ids bound to HWND, PID, and process creation time, DWM extended-frame bounds, focus/window flags, and process integrity labels. Window metadata also reports `aumid`/`packageFamilyName` (window property `System.AppUserModel.ID`, then process APIs, with package family derived from the AUMID package prefix when needed) and `ownerWindowId` when a visible owner/root-owner window is in the same listing; failures omit metadata rather than failing the listing. Process metadata prefers the full executable path; when that is unreadable it falls back to the .NET process name so weak process-only identities can still resolve, and reports no name when both fail.
- `observe` traverses the UIA control view with a `CacheRequest`, returns a snapshot-scoped element list (control type, name, value, automation id, class name, bounds, enabled/focused/offscreen/password flags, patterns), omits password values, and retains `AutomationElement` references in an LRU snapshot store. Node count, depth, and estimated snapshot bytes are capped against the negotiated response limit; `truncated` is set only when another node would have been visited. Optional `query` (`where`/`orderBy`/`limit`/`offset`), `fields`, and `detail` (`minimal`/`default`/`full`) filter and project the serialized elements after the full snapshot is retained, so element ids remain valid; the response reports `matchedCount`.
- `listWindows` accepts the plugin service's selector service-side (helper protocol unchanged); `cua_list_windows` filters/sorts/limits the returned window metadata before formatting.
- `screenshot` uses Windows Graphics Capture (`D3D11CreateDevice` + WinRT interop) at physical DWM bounds. If WGC is unavailable or fails, a foreground window is captured from the screen at DWM bounds; background windows fall back to `PrintWindow(PW_RENDERFULLCONTENT)` with DPI-virtualization normalization. PNG output is downscaled to the configured side/byte budget (then JPEG if needed) and may include a small JPEG preview for the panel. Window bounds and DPI are checked before and after traversal/capture.
- `appIcon` extracts the associated icon of an executable path as a small PNG data URL (≤64 KiB) for the consent card, returning null when no icon is readable.
- Element targets are resolved from the retained live element (`BoundingRectangle` and `IsOffscreen`), checked against the target window rectangle, and rejected when stale or offscreen. Point targets belong to a referenced capture's pixel space and are floor-mapped into the captured window.

### Actions and safety

`activateWindow`, `launchApp`, `click`, `drag`, `scroll`, `typeText`, `pressKey`, `invokeElement`, and `setValue` are the action surface. Input uses foreground `SendInput` only after the helper activates and verifies the exact target HWND is foreground, because posted background window messages have an uneven compatibility matrix across Win32, WPF, Chromium, Electron, and UWP apps. Key chords resolve characters through `VkKeyScanW` with Unicode marshaling and propagate shift/control/alt state bits (including AltGr) into modifiers.

Before input, the helper requires an active interactive desktop: the input desktop matches the thread desktop, the WTS session is active and unlocked, and LockApp/LogonUI does not own the foreground. It rejects targets whose integrity level is unknown or higher than the helper's (UIPI). Pressed keys and mouse buttons use checked release calls on the normal path and best-effort release in `finally` on failure/cancellation; a helper that ignores cancellation past the grace period is killed and respawned on the next request. UIA actions use Invoke → Toggle → SelectionItem → ExpandCollapse (plus ValuePattern for `setValue`); `LegacyIAccessiblePattern` is unavailable in .NET Framework's UIAutomationClient. `launchApp` accepts only fully qualified drive or UNC paths to existing `.exe` files and quotes arguments without a shell.

### Plugin surface

The plugin registers twelve `cua_*` tools, a client-safe `rpc` command (`status`, `sessionApps`, `revokeSession`) for the `session.side` panel, global management commands (`permissions`, `revoke-always`, `clear-denied`) for the Plugin Center `permissions` settings page, the panel showing helper state, desktop availability, active window/snapshot/capture, session authorizations, the latest JPEG preview, and activity. Screenshots reach the model as standard MCP image blocks; see [plugin tool image results](2026-12-16-plugin-tool-image-results.md). Tool calls are gated by per-application consent in the plugin service half ([application authorization](../feature/2026-12-17-computer-use-app-authorization.md)). Configuration exposes screenshot side and byte limits. Panel and settings copy lives in the host `pluginPanels` dictionaries.

### Lifecycle and build

The helper exits on stdin EOF, parent-process loss, or `shutdown` after replying. It is `asInvoker`, Per-Monitor-V2, writes no files, opens no network listeners, and never reads the clipboard. The prebuilt exe is compiled by `native/build.mjs` using Roslyn `csc.exe` from Visual Studio Build Tools (or `CUA_CSC`) with Windows SDK `Windows.winmd` plus framework assemblies already on Windows; the committed binary is shipped with the plugin.

## Alternatives considered

- **In-process native Node addon (N-API) or Node FFI.** Faster IPC, but couples native crashes and blocking UIA calls to the host event loop and complicates rebuilds across Node/Electron ABIs.
- **C++ or Rust helper.** Smaller binary and no .NET Framework dependency, but UI Automation COM, WinRT Graphics Capture, and PNG encoding take more code and toolchain setup than the net48/C# surface.
- **PowerShell or a short-lived script per call.** No compiler needed, but process startup latency and no persistent snapshot/element cache make multi-step desktop work unreliable.
- **Background `PostMessage` input as the default.** Avoids stealing focus but fails or hangs across common modern UI stacks; foreground `SendInput` is explicit about taking over pointer and keyboard.
- **Graphics Capture only without fallbacks.** WGC covers occluded Chromium/Electron windows, but remote sessions or unsupported desktops would make capture fail entirely; foreground screen capture and normalized PrintWindow keep best-effort behavior without returning misleading black frames.
- **Host-side app authorization and PTC.** App consent lives in the plugin's service half over the host's generic approval dialog, not in the helper or the host core; the helper stays mechanical and reports identity metadata plus an optional icon. PTC is not implemented.

## Consequences

- Elevated windows, UAC prompts, the lock screen, and disconnected sessions cannot be operated; tools surface `PERMISSION_DENIED` or `NO_INTERACTIVE_DESKTOP` instead of elevating.
- Foreground input moves the real pointer and steals focus; Unicode injection bypasses IME composition, clipboard paste is absent, and background input is not implemented.
- The helper needs an unlocked interactive desktop for observe/screenshot/actions and reports `interactiveDesktop: false` while locked; read-only WGC capture technically works behind the lock screen but is refused as non-interactive.
- UIA providers can block inside COM; the host kills and respawns the helper after timeout, invalidating snapshots/captures.
- Snapshot trees for large windows can be large; node/depth/response-byte caps bound output and force narrower observations.
- The prebuilt executable is a checked-in artifact rebuilt from `native/src/`; protocol version and `--probe`/`--self-test` are the compatibility guard.

## Testing

Headless unit tests cover framing, queue/cancel/timeout/crash/retry behavior against a fake helper, tool/session mapping and formatting, the panel DOM, manifest validation, and the helper's `--self-test` (JSON/frame codecs, window ids, integrity, snapshot/capture LRU, image budgets, input struct layout, key chords, path validation). The opt-in interactive test (`CUA_INTERACTIVE_TESTS=1`) drives a WinForms fixture window for observation, screenshots, clicks, typing, keys, UIA actions, drag, scroll, activation, and launching; it requires an unlocked interactive desktop.

## Related

Screenshots from this helper reach the model through the plugin tool image-block support recorded in [plugin tool image results](2026-12-16-plugin-tool-image-results.md).