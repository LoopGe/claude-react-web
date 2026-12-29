# Agent Note: Linux startup crash in the titlebar-theme sync

Status: implemented

## Problem

The first Ubuntu build of the desktop app died about a second after launch —
before the window's `ready-to-show` reveal, so nothing ever appeared ("the
installed deb won't open"). The fatal line was
`TypeError: Titlebar overlay is not enabled` thrown from the
`crw:titlebar-theme` IPC handler's `win.setTitleBarOverlay()` call. Three
facts combined:

- `buildWindow` passes `titleBarOverlay` only on win32; Linux keeps the
  native frame and macOS keeps its traffic lights.
- Electron implements `setTitleBarOverlay` on `@platform win32,linux` and
  THROWS when the window was not created with `titleBarOverlay` — it is not
  the off-Windows no-op the handler's comment assumed. macOS happens to
  no-op; Linux does not, which is why the defect was invisible on the
  platforms the app was developed and tested on.
- The first-paint bootstrap in `index.html` (added by
  [first-paint theme bootstrap](./2026-12-22-first-paint-theme-bootstrap.md))
  sends the theme from a head script before React mounts, guarded only by
  "the bridge exposes the function" — unlike `App.tsx`, which already gated
  its re-sync on `desktopPlatform === 'win32'`. The bootstrap was therefore
  the only sender that reached the handler on Linux.

The [desktop crash forensics](../architecture/2026-12-17-desktop-crash-forensics.md)
handlers then recorded the `uncaughtException` and `process.exit(1)` — the
deliberate record-then-exit semantics ([server death
records](../architecture/2026-11-28-server-death-records.md)) that turned a
stray IPC call into a silent startup death. The fatal-reporting design was
not at fault; the handler was.

## Decision

The overlay sync applies exactly where the window is built with an overlay
— win32 at the time of the fix, win32+linux since [Linux took the frameless
custom titlebar](../feature/2026-12-29-linux-custom-titlebar.md) — on BOTH
sides, and the main process enforces it no matter who sends:

- `desktop/window-controls.ts` returns before `setTitleBarOverlay` unless
  the platform is one `buildWindow` builds the overlay for (`win32`, later
  `win32 || linux`), mirroring the construction condition, and wraps the
  call in try/catch so future drift between the two conditions degrades to
  a warn log instead of taking the app down.
- `index.html`'s bootstrap sends only when `bridge.platform` is one of
  those platforms (the field the preload fills from `process.platform`),
  matching the `App.tsx` guard (`framelessChrome`).
- Tests pin both sides: `desktop/window-controls.test.ts` (darwin → no call
  and no throw; win32 and linux → applied with the payload; a throwing
  `setTitleBarOverlay` is swallowed) and `src/utils/theme-bootstrap.test.ts`
  (a `darwin` bridge gets no send while the theme still resolves; win32 and
  linux send).

## Alternatives considered

**Renderer-side guard only.** Leaves the main handler one future sender
away from the same crash; the main process is the side that knows whether
the window actually has an overlay, so it is the side that must refuse.

**Main-side guard only.** Fixes the crash but keeps a per-load IPC round
trip on every non-Windows desktop and leaves `index.html` disagreeing with
`App.tsx` about when the sync applies — two guards in the renderer were
cheaper than letting the inconsistency drift.

**Creating every window with `titleBarOverlay`.** Would make the call legal
everywhere but changes macOS frame semantics, and at the time it was
rejected because Linux had no custom chrome to hang an overlay on. Partially
superseded: Linux later took the frameless chrome and now DOES create its
windows with the overlay — see [Linux custom
titlebar](../feature/2026-12-29-linux-custom-titlebar.md); macOS still keeps
its traffic lights and remains the refusing platform.

**try/catch without the platform guard.** Keeps useless IPC on Linux/mac
and makes the catch block the only line of defence against an exception
whose cost is process death — the guard states the invariant; the catch
only backstops it.

**Relaxing the fatal reporting (log and continue instead of
`process.exit(1)`).** Rejected: record-then-exit is the shipped crash
contract, and continuing after an unhandled exception in the main process
would mask exactly this class of defect.

## Consequences

The Linux deb and AppImage launch; win32 behaviour is byte-identical (the
guard is a no-op where the overlay exists) and macOS never enters the call.
The platform condition now exists twice — window construction in
`desktop/main.ts` and the handler guard — kept honest by the try/catch and
the tests rather than by sharing a constant; when linux joined the overlay
(settled in the feature note above), both sites moved together. The web host
is unaffected: the bootstrap only sends when the preload bridge exists.

## Testing

`npx vitest run desktop/window-controls.test.ts src/utils/theme-bootstrap.test.ts`
covers the guard on both sides; the packaged binary was verified to start
and stay alive on Linux with no fatal log line.
