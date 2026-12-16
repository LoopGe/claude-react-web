# Computer Use (Windows)

A personal CRW App Plugin (manifest v2) that lets an assistant list Windows desktop windows, read UI Automation elements, capture window screenshots, and send foreground pointer/keyboard input. It requires Windows 10 version 2004 (build 19041) or later on x64 and an unlocked interactive desktop. The helper targets .NET Framework 4.8, which ships with Windows, so users install no runtime.

## Layout

- `crw-plugin.json` — manifest: `process.execute`, one tool server (`example-computer-use`), a `session.side` panel, and screenshot limit settings.
- `dist/win-x64/CuaHelper.exe` — prebuilt helper inside the host-copied `dist/` tree; `node native/build.mjs` rebuilds it from `native/src/`.
- `src/service.ts` — plugin activation, config clamping, tool/command registration.
- `src/computer-use-service.ts` — helper client lifecycle, per-session active window/snapshot/capture/preview, activity log.
- `src/tools.ts` — model-facing `cua_*` tools and text formatting.
- `src/rpc.ts` — session RPC `status` for the panel; `src/client.ts` — panel UI.
- `dist/service.mjs`, `dist/client.mjs` — prebuilt bundles (`node build.mjs`).
- Tests — `test/helper-client.test.ts`, `tools.test.ts`, `client.test.ts`, `manifest.test.ts`, `native-helper.test.ts`, opt-in `interactive.test.ts`.

## Model tools

Workflow: `cua_list_windows` → `cua_observe` and/or `cua_screenshot` on a window → act on the active window.

- `cua_list_windows` — visible top-level windows with ids, titles, apps, bounds, foreground/minimized/maximized flags, and elevation/integrity hints.
- `cua_observe` — UI Automation snapshot of a window; makes it the active window and returns a snapshot id plus element ids (`e1`, `e2`, …). Password values are omitted. Bounds are window-local physical pixels; caps: default 500 nodes / depth 12, hard caps 2000 nodes / depth 32 / response size.
- `cua_screenshot` — captures the active window (or `window_id`) as a standard MCP image block plus a text summary. It also makes the window active and stores the latest capture; point coordinates for actions refer to this image. Default limits: 2000 px longest side and 4.5 MiB decoded, downscaled as needed with the scale reported; never exceeds the host's 5 MiB / 8000 px MCP image validation.
- `cua_click` — element target (`element_id` from the latest observation) or point target (`x`, `y` in the latest screenshot), optional button, click count 1–3, modifiers.
- `cua_drag`, `cua_scroll` — drag between two element/point targets; scroll at an element/point or the window center (`dy > 0` scrolls down, `dx > 0` scrolls right, up to 50 notches per call).
- `cua_type`, `cua_key` — Unicode text (up to 8000 characters per call) or a key chord such as `ctrl+a`, `alt+f4`, `delete`, resolved against the current keyboard layout.
- `cua_invoke` — default UI Automation action for an element: invoke, toggle, select, or expand/collapse.
- `cua_set_value` — set a writable `ValuePattern` value; password fields and read-only controls are refused.
- `cua_activate` — bring a window to the foreground (restores if minimized) and make it active.
- `cua_launch` — start a fully qualified `.exe` path with optional arguments and working directory; returns the PID.

Element ids belong to the latest `cua_observe` of the active window; switching windows clears the previous snapshot and capture. Actions requiring a missing observation fail with `OBSERVATION_REQUIRED` / `NO_ACTIVE_WINDOW`. Tool failures return `code: message` as an `isError` result and are recorded in the panel activity list without typing or value contents.

## Configuration

- `dev.example.computer-use.maxImageSide` — longest screenshot side in pixels, default 2000, clamped to 64–8000.
- `dev.example.computer-use.maxScreenshotBytes` — decoded screenshot byte budget, default 4718592, clamped to 65536–5242880.

## Panel

The `Computer Use` page in the session side panel polls the session RPC `status` operation every 3 seconds (cached state only; it never starts the helper or captures screenshots). It shows helper availability/version/capture backend, whether the interactive desktop was available at the last check (helper start or the last non-list tool call), the active window/snapshot/capture, the latest small JPEG preview, and the last 30 tool calls from that session.

## Native helper contract

The plugin service spawns one `CuaHelper.exe` per activation on first tool use with piped stdio. Requests and responses are length-prefixed JSON frames: 4-byte little-endian length then UTF-8 JSON, capped at 1 MiB per request and 16 MiB per response. One worker executes operations serially; a reader thread handles cancellation. The helper exits on stdin EOF, `shutdown`, or parent-process loss.

Observation returns window ids bound to HWND/PID/process creation time; snapshots retain UI Automation elements for live element checks. Screenshots use Windows Graphics Capture, falling back to a foreground screen capture or PrintWindow (with DPI-virtualization normalization). Actions validate the active interactive desktop (active input desktop, WTS session active and unlocked, foreground not LockApp/LogonUI), compare target integrity with the helper's (rejecting higher-integrity windows), require the exact target HWND to be foreground, re-check live element bounds inside the window, release injected keys/buttons on every path, and reject changed window bounds or display scale since the observation/capture. The helper is `asInvoker`, writes no files, opens no network listeners, and never reads the clipboard.

Error codes surfaced by the helper and tools include `INVALID_ARGUMENT`, `UNSUPPORTED`, `NO_INTERACTIVE_DESKTOP`, `WINDOW_NOT_FOUND`, `WINDOW_CHANGED`, `WINDOW_MINIMIZED`, `OBSERVATION_REQUIRED`, `STALE_SNAPSHOT`, `ELEMENT_NOT_FOUND`, `ELEMENT_NOT_CLICKABLE`, `ELEMENT_NOT_INVOKABLE`, `PERMISSION_DENIED`, `ACTIVATION_FAILED`, `INPUT_BLOCKED`, `SCREENSHOT_FAILED`, `SCREENSHOT_TIMEOUT`, `UIA_FAILED`, `HELPER_HUNG`, `HELPER_EXITED`, `HELPER_SPAWN_FAILED`, `PROTOCOL_ERROR`, `HELPER_DISPOSED`, `CANCELLED`, `NO_ACTIVE_WINDOW`, and `LAUNCH_FAILED`.

## Build and test

```powershell
node local-plugins/computer-use/native/build.mjs   # Roslyn csc.exe + Windows SDK Windows.winmd
node local-plugins/computer-use/build.mjs          # dist/service.mjs, dist/client.mjs
npx vitest run local-plugins/computer-use          # headless tests
$env:CUA_INTERACTIVE_TESTS = "1"; npx vitest run local-plugins/computer-use/test/interactive.test.ts
```

The native build needs a Roslyn `csc.exe` from Visual Studio Build Tools (or `CUA_CSC`) and `Windows.winmd` under `Windows Kits/10/UnionMetadata`. It compiles against .NET Framework assemblies already on Windows and produces the single committed executable. `--self-test`, `--version`, and `--probe` run diagnostics without launching the worker loop.

The opt-in interactive test creates a WinForms fixture window (`test/fixtures/fixture-window.ps1`), observes it, takes screenshots, and exercises clicking, typing, key chords, UIA invoke/set-value/toggle, drag, scroll, activation, and launching `cmd.exe /c exit 0`. It moves the real pointer and keyboard and therefore requires an unlocked desktop; on a locked or non-interactive session the helper reports `interactiveDesktop: false` and refuses desktop operations with `NO_INTERACTIVE_DESKTOP`.

## Known limits and deliberate gaps

- There is no per-application authorization UI; the helper performs mechanical safety checks only, and app-level consent remains a host capability gap.
- There is no PTC/code execution surface, floating preview overlay, or animation support.
- Elevated windows, UAC prompts, the lock screen, and disconnected/non-interactive sessions cannot be operated. Input requires the target window itself to be foreground; owned dialogs and popups must be selected as their own window.
- Available UIA actions are the built-in .NET patterns (Invoke, Toggle, SelectionItem, ExpandCollapse, Value); `LegacyIAccessiblePattern` is not present in .NET Framework's UIAutomationClient.
- Input is foreground `SendInput` only: the pointer moves and focus changes. Unicode typing bypasses IME composition, clipboard paste is not implemented, and background window-message input is not provided.
- Captures and snapshots are in-memory LRU state scoped to one helper process; a helper restart invalidates ids and requires re-observation.