# Agent Note: Desktop close-to-background lifecycle

Status: implemented

## Problem

The desktop host kept the server context in the Electron main process, but closing the window destroyed it and `window-all-closed` quit the app. A running turn, background shell, or permission wait therefore died with the window. That contradicts the desktop expectation set by DSH, where closing the window only hides it and tasks continue; a hidden app also needs a way back and an explicit way to really quit. The user chose always-hide (no settings toggle) and an explicit Windows ☰ Quit entry.

## Decision

Closing the main window never quits unless a real quit is in progress or the OS is ending the session. The window is hidden, the renderer and its MessagePort stay alive, and the in-process `ServerContext` keeps pumping sessions and background tasks. The behavior is uniform on every platform; there is no close-behavior setting.

A single-instance lock owns the app. A second launch (Start menu, shortcut, `npm run desktop`) reveals the hidden window instead of starting a second host over the same state directory. `showPrimaryWindow()` is the one restore path used by the tray, macOS `activate`, `second-instance`, and desktop notification clicks (`crw:show-window`, sent from the renderer's notification `onclick`); it recreates the window only when it was really destroyed.

Windows keeps a tray icon for the whole run. A single click shows/focuses the window; its menu offers Open window and Quit. The Windows ☰ menu also gains File → Quit (a `window` action `quit` that calls `app.quit()`); Window → Close still hides. macOS ships no menu-bar icon (Dock/relaunch are the way back), and Linux relies on a second launch.

The first Windows close shows a one-time native explanation ("running tasks will continue; reopen from the tray or relaunch"). Confirm hides the window and writes `background-close-confirmed` under Electron userData; Cancel/Esc/dialog failure keeps the window visible and records nothing. Later closes are silent.

Every real quit entry (tray, ☰ File → Quit, macOS ⌘Q/app menu, Linux File → Quit, or closing during OS shutdown) runs one state machine in `before-quit`. `SessionManager.inspectQuit()` reports whether a quit would interrupt work; the prompt is shown only when it does. The inspection covers `pendingTurns`, `turnActive`, pending permissions, provider queue depth, an in-flight clear, an in-flight handoff summarize, and `backgroundWorkCount()` — the same background-work rule as quiesce eligibility (running shells/workflows/backgrounded subagents; foreground work is already covered by the turn checks, while ambient/skipTranscript records are CLI housekeeping). Dormant sessions are not counted. An inspection failure is treated as active work. A failed confirmation dialog allows the quit rather than trapping the user.

OS shutdown/restart/log-off skips the confirmation: Windows sets a flag on the window's definitive `session-end`; macOS/Linux use `powerMonitor`'s `shutdown`, cleared on the next focus/show because the shutdown can still be cancelled. The quit still prevents the default briefly to flush the server context (the same trade-off DSH makes), so a long store flush can delay the OS shutdown. Electron-updater's `quitAndInstall()` arms a one-shot bypass before calling into electron-updater, because an update restart already has the user's approval; a failed boot also arms it so a crash cannot stack a task prompt.

`finishQuit()` clears the context, disposes the tray/notice, closes realtime connections, hides the window through `hideMainWindow()` (so a fullscreen macOS window leaves fullscreen first), awaits `ServerContext.shutdown()`, then calls `app.quit()`. `app.quit()` replaced the old `app.exit(0)` so Electron's `will-quit`/`quit` events still fire and electron-updater's install-on-quit works. `quitting` plus `shutdownReady` prevent a second quit request from racing the store flushes.

## Alternatives considered

**A settings toggle (always hide vs quit on close).** Rejected by the user: always-hide is the wanted behavior and a toggle multiplies the state matrix (per-platform defaults, migration, UI copy) for no requested use case. DSH also has no such setting.

**Reuse `debugSessions()` for the quit inspection.** Rejected: it is the dev-only `appdebug` surface. The quit contract needs a stable host method, and `debugSessions()` also walks every stored session instead of the live map.

**Inspect only `pendingTurns > 0 || turnActive`.** Rejected during review: a background shell/subagent can outlive its parent turn, so this silently killed it without asking. The predicate also checks queued provider input, permission waits, clear, handoff, and `backgroundWorkCount()`.

**Keep `app.exit(0)` after shutdown.** Rejected: it suppresses `will-quit`/`quit`, which electron-updater's `autoInstallOnAppQuit` depends on. `app.quit()` behind the `shutdownReady` gate keeps the update path working.

**A macOS menu-bar icon.** Rejected: DSH does not ship one, the Dock icon is already the macOS restore affordance, and a second always-present icon adds localization and packaging surface.

**Move desktop notifications to a main-process Electron `Notification`.** Rejected: the renderer-side `window.focus()` in the notification click cannot show or restore a hidden/minimized `BrowserWindow`, but moving the whole notification pipeline into main would duplicate the notification state machine, tag coalescing, and session-selection flow that already live in `useNotifications` / `useSessionNotifications`. Routing the click through a preload `showWindow()` bridge to `showPrimaryWindow()` fixes the restore with far less surface; revisit only if Windows-native toast actions or timeout control are needed.

## Consequences

- A hidden app keeps its renderer and in-process host alive: memory/CPU stay allocated until a real quit, as intended by "tasks continue".
- Windows closes lose their taskbar button; the tray is the only in-window affordance. The first-close explanation is therefore mandatory.
- If the tray icon fails to load, the app still hides and the single-instance relaunch reveals it; the first-close copy mentions relaunching for that reason.
- Linux has no tray: after hiding, the only way back is launching the app again.
- The quit prompt counts loaded live sessions only. A dormant session cannot be running, but a persisted queued message in a dormant session is not considered.
- The first-close marker survives updates; retesting the explanation requires deleting `background-close-confirmed` under userData.
- `npm run desktop` against an already-running instance focuses the old build instead of starting the new one; quit the old instance first when verifying a rebuild.

## Testing

Unit tests cover the pure pieces: the quit predicate (`server/session-quit.test.ts`), the confirmation rule (`desktop/quit-confirmation.test.ts`), the first-close marker/dialog state machine (`desktop/background-notice.test.ts`), the Windows menu entry (`shared/desktop-menu.test.ts`), and the updater bypass ordering (`desktop/updater.test.ts`). The Electron lifecycle itself is verified manually on Windows: close hides and tasks continue, tray restores, Quit confirms only with work, idle Quit is silent, second launch focuses, ☰ Close hides, ☰ Quit exits, and an update restart does not stack a confirmation.

Reference: [DSH close-to-background research](../../../../docs/research/2026-12-14-dsh-desktop-close-to-background.md).