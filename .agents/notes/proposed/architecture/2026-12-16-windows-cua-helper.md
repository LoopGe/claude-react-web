# Agent Note: Windows CUA helper process

Status: proposed

## Problem

The Computer Use plugin needs native Windows desktop primitives that the Node host cannot provide: UI Automation snapshots, window capture, foreground input injection, and integrity/foreground checks. Running that code inside the host process would put blocking COM/UIA calls and native crashes on the same event loop that serves every session, and would still need a native build step inside the npm package.

The plugin service half therefore needs a separate, replaceable local helper with a narrow contract. The plugin keeps the model-facing tools, per-session state, and future app-authorization policy; the helper only executes deterministic desktop operations.

## Proposal

Ship `local-plugins/computer-use/` with a prebuilt Windows executable `bin/win-x64/CuaHelper.exe` (C# targeting .NET Framework 4.x, Windows 10 build 19041+, x64). The service half spawns one helper per plugin activation on the first tool call with `process.execute`; a single helper serves all sessions because desktop input is serial regardless.

The helper exposes framed JSON over stdio: a 4-byte little-endian length prefix followed by UTF-8 JSON, capped at 1 MiB per request and 16 MiB per response. Requests carry `{ id, method, params }`; responses carry `ok` plus `result` or `error { code, message }`; cancellation is a separate `{ kind: "cancel", id }` frame consumed by a reader thread while a single worker executes operations serially. Reads are retried once by the TypeScript client after a helper exit; mutating calls are never retried automatically.

### Observation model

- `listWindows` enumerates visible, non-cloaked, non-tool top-level windows and returns opaque `wN` window ids bound to HWND, PID, and process creation time, plus bounds (physical pixels via DWM extended frame bounds), title, class, process info, minimized/maximized/foreground flags, and integrity label.
- `observe` traverses the UIA control view with a `CacheRequest`, returns a snapshot-scoped element list with control type, name (password values omitted), automation id, bounds, enabled/focused state, and available patterns, and retains the `AutomationElement` references in an in-memory LRU. Actions resolve element ids against that snapshot and report `STALE_SNAPSHOT` when the element disappears.
- `screenshot` captures the window with Windows Graphics Capture where available and falls back to `PrintWindow(PW_RENDERFULLCONTENT)`, validates geometry before and after capture, and returns PNG plus capture metadata. Oversized images are downscaled to the configured side/byte budget and report the scale; a small preview may be returned for the panel. Captures and snapshots expire on helper restart and require fresh observation.
- Raw coordinates always belong to a referenced capture; element targets always belong to a referenced snapshot. The helper converts both to screen physical pixels and rejects actions after window geometry changes.

### Action model

`activateWindow`, `launchApp` (absolute executable path only), `click`, `drag`, `scroll`, `typeText`, `pressKey`, `invokeElement`, and `setValue` are the action surface. Input uses foreground `SendInput` after the helper activates and verifies the target window, because background posted window messages have an uneven compatibility matrix across Win32, WPF, Chromium, Electron, and UWP apps. Before input the helper checks the active interactive desktop and rejects windows whose integrity level is unknown or higher than the helper's (UIPI). Pressed keys and mouse buttons are released on every exit path; a helper that ignores cancellation past the grace period is killed and respawned on the next request.

### Lifecycle and build

The helper exits on stdin EOF, parent-process loss, or a `shutdown` request after replying. It is a `asInvoker`, Per-Monitor-V2 process with no network listener, no disk writes, and no clipboard reads. Its stderr carries short diagnostics only; the host keeps a bounded in-memory ring for the panel.

The prebuilt exe is compiled from `native/src/*.cs` by `native/build.mjs` using the Roslyn `csc.exe` from Visual Studio Build Tools or any explicit `CUA_CSC`, referencing only assemblies that ship with Windows plus the Windows SDK metadata for Graphics Capture. The binary is committed like the android-trace vendored engine so installing the plugin needs no .NET SDK.

## Alternatives considered

- **In-process native Node addon (N-API) or Node FFI.** Faster IPC, but couples a native crash and the host event loop, complicates rebuilds across Node/Electron ABIs, and still needs COM apartment management inside the host process.
- **C++ or Rust helper.** Smaller binary and no .NET Framework dependency, but UI Automation COM, WinRT Graphics Capture, and PNG encoding take more code and toolchain setup than the tight net48/C# surface.
- **PowerShell or a short-lived script per call.** No compiler needed, but process startup latency, weak UIA ergonomics, and no persistent snapshot/element cache make multi-step desktop work unreliable.
- **Background `PostMessage` input as the default.** Avoids stealing focus but fails or hangs across common modern UI stacks; the foreground `SendInput` path is honest about taking over the pointer and keyboard.
- **Graphics Capture only without a GDI fallback.** WGC covers occluded Chromium/Electron windows, but remote sessions or unsupported desktops would make capture fail entirely; `PrintWindow` is a best-effort fallback that reports `SCREENSHOT_FAILED` instead of returning a misleading black frame when both fail.

## Acceptance criteria

- `CuaHelper.exe --self-test` passes from a clean checkout via `node native/build.mjs`, and the TypeScript client handshake, queue, cancellation, timeout, crash-restart, and read-only retry behavior are covered by unit tests against a fake helper.
- The helper can list windows, return a bounded UIA snapshot with valid element ids, capture a visible window into a budget-compliant PNG, and perform each action on a fixture window on an interactive Windows desktop; higher-integrity, minimized, and non-interactive targets fail with specific error codes.
- The plugin service exposes model tools that always observe before acting, returns screenshots as standard MCP image blocks, and a `session.side` panel can show the current target, recent activity, and a small preview without extra desktop calls.
- No unreviewed commit lands: each milestone is reviewed and committed separately in its worktree.

## Risks

- Elevated windows, UAC prompts, the lock screen, and non-interactive sessions cannot be operated by an `asInvoker` helper; tools must surface that as an actionable error rather than trying to elevate.
- Graphics Capture availability varies in remote/headless sessions and on some drivers; the fallback cannot capture occluded windows and may see overlaid content.
- Foreground `SendInput` moves the real pointer and steals focus; users watching the desktop can be disrupted, and keyboard layout/IME-specific text entry has limits (Unicode injection bypasses IME composition).
- UIA providers can block indefinitely inside COM; the host kills and respawns the helper after a timeout, invalidating snapshots/captures and discarding held input state.
- Snapshot trees for large windows can be huge and slow; node/depth/byte caps keep token usage bounded but force the model to narrow its actions.
- The prebuilt binary is a checked-in artifact that must be rebuilt with the matching source; protocol version and `--probe` diagnostics are the compatibility guard.

## Related

Screenshots from this helper reach the model through the plugin tool image-block support recorded in [plugin tool image results](../../implemented/architecture/2026-12-16-plugin-tool-image-results.md).