# Agent Note: Desktop crash forensics — durable lifecycle trail and run breadcrumb

Status: implemented

## Problem

The Electron desktop host could die twice in one afternoon without leaving a trace anywhere: the log simply stopped, Windows recorded no Application Error event, no dump existed, and no record said whether the process crashed, quit, or was killed. Every silent-death path looked identical after the fact:

- `uncaughtException` / `unhandledRejection` → Electron's built-in handler shows a dialog and keeps running, and the CLI's durable death records (`server/fatal-report.ts`, see [server death records](2026-11-28-server-death-records.md)) were installed only by `server/cli.ts` — the desktop main process never installed them.
- `logLevel = "warn"` hid every lifecycle line (boot, quit, window-close decisions).
- No `crashReporter` → native crashes produced no minidump.
- No `render-process-gone` / `child-process-gone` / `unresponsive` listeners.
- Every `app.quit()` entry (tray, renderer ☰ `window-action quit`, `window-all-closed`, single-instance lock failure, updater) was unrecorded.
- An external `TerminateProcess` (Task Manager, `taskkill`, a closed job) cannot be observed by any user-space handler — the next run had no way to know the previous one did not exit cleanly.

## Decision

The desktop host gets four forensic layers, all local and always-on (independent of `logLevel` and the opt-in file logging):

1. **Durable death records.** `server/fatal-report.ts` is generalized: `installFatalReporting(stateDir, { scope })` is idempotent (a second call only re-points the directory/scope, handlers never stack), and `recordDurable(msg)` exports the synchronous append for lifecycle lines. `desktop/main.ts` installs it at module load with `scope: 'desktop'` against `defaultStateDir()` (before the single-instance check can exit) and re-points it at the boot-resolved state dir after `prepareDesktopStateDir`. Lines land in the same daily `logs/server-YYYY-MM-DD.log` as the logger and the CLI death records, tagged `[desktop]`. `uncaughtException` / `unhandledRejection` record then `process.exit(1)`; installing the listener also suppresses Electron's default error box (it defers to custom handlers when `listenerCount > 1`).
2. **Run breadcrumb.** `<stateDir>/desktop-runtime.json` (`DesktopRunBreadcrumb` in `desktop/crash-forensics.ts`) holds `{ pid, startedAt, lastSeenAt, version, electron, lastEvent }`, refreshed on lifecycle events and a 60 s unref'd heartbeat, marked `clean` by `finish(reason)` at the `quit` event and at the win32 window `session-end` (Electron does not emit quit events on Windows shutdown/log-off). On the next boot it reads the previous file and records `previous run did not exit cleanly: … lastSeenAt=… lastEvent=…` (death window = `[lastSeenAt, boot)`) or `previous run exited cleanly: … reason=…`, then overwrites it. This is the only layer that can surface an external kill — the leftover file is the evidence.
3. **Process-level signals.** `crashReporter.start({ uploadToServer: false })` runs at module load (before any renderer exists), so crashpad stores minidumps for main/renderer/GPU/utility crashes under `app.getPath('crashDumps')` (recorded in the boot line; pruned to the newest 20 at boot — `pruneCrashDumps` walks crashpad's `reports/`/`pending/`/`completed/` subdirectories and deletes each pruned dump's sibling `<id>.meta`). An app-level `web-contents-created` hook records `render-process-gone` (reason + exitCode), `unresponsive` / `responsive` for every window (main window, update dialog); `app.on('child-process-gone')` records non-`clean-exit` children (type, name, service, reason, exitCode, systemErrorCode); `powerMonitor` `suspend`/`resume` and the win32 `session-end` record sleep/wake and OS session end.
4. **Lifecycle / quit-path records.** Every exit path writes a `[desktop]` line first (`note()` appends the durable line and mirrors the event into the breadcrumb's `lastEvent`): single-instance lock busy, `second-instance`, window-close allowed vs hidden (hidden updates only the breadcrumb `lastEvent`), window `closed`, `window-all-closed`, `before-quit` state (`source`, `quitting`, `sessionEnding`, `skip`, `hasCtx`), the confirmation verdict (`quit-confirmation: allowed/denied/failed`), `finishQuit source=…`, `will-quit`, `before-quit-for-update`, `quit exitCode=… source=…`. Entry points stamp `quitSource` via `markQuitSource` — tray Quit, the renderer's `quit` window action (the `wireWindowControls(onQuit)` callback), the updater's `beforeQuitAndInstall`, `window-all-closed`, `single-instance`; a cancelled confirmation clears the pending source so the next attempt stamps its own. All of them still funnel through `before-quit`/`finishQuit`/`quit`, so a missed label degrades to `source=unknown`, never silence.

### Reading the trail

`grep "\[desktop\]" logs/server-<date>.log`:

- `uncaughtException` / `unhandledRejection` / non-zero `process exit code` → JS-level fault (stack follows).
- `render-process-gone` / `child-process-gone` → a child died (`oom`, `crashed`, `killed`, …).
- only `previous run did not exit cleanly` and no death line → external termination or native crash; check `crashDumps` for a matching `.dmp` (open with WinDbg/VS).
- `before-quit` / `finishQuit source=…` / `quit` → the app took a quit path; `source` names the trigger.
- a clean run's next boot shows `previous run exited cleanly … reason=…`.

## Alternatives considered

**Only raise `logLevel` to info.** Lost: the logger's file writes are async `WriteStream` writes that `process.exit()` drops, and `logLevel` is user-configurable (`warn` here) — crash records must not ride the filtered stream. The synchronous append is the property that survives.

**Crashpad / WER as the only evidence.** Lost: the two observed deaths produced no Windows Error Reporting event at all — the process ended without an OS-visible fault. A dump only covers native crashes; it cannot attribute a clean `app.quit()`, a child-process exit, a renderer crash, or an external kill.

**Report to a remote crash service.** Rejected: the app is local and offline-first; a privacy-sensitive desktop tool should not ship crash payloads over the network. `uploadToServer: false` keeps dumps local, and the durable record file is already where the user/agent looks for logs.

**Auto-reload the window on `render-process-gone`.** Not part of forensics: recovery changes behavior and deserves its own decision once a real renderer crash is recorded. This change only records.

**Spy on the process from a parent watchdog.** Rejected: a second process per desktop launch costs startup and lifecycle complexity for the same information a breadcrumb file already carries after the fact.

## Consequences

- The next silent desktop death diagnoses itself from the daily log and/or the leftover breadcrumb; "no trace" is no longer a possible outcome.
- Native crashes now leave crashpad minidumps that WER previously did not — a new local artifact under `CrashDumps` (bounded to 20 files by the boot prune).
- Installing the fatal handlers changes desktop `uncaughtException` behavior: the process exits with code 1 after recording instead of showing Electron's error dialog and continuing in a corrupted state.
- An external `TerminateProcess` still leaves no death line (no user-space handler can run); the breadcrumb narrows it to a time window and last lifecycle event, not a cause.
- `fatal-report.test.ts` pins the scoped, idempotent install and `recordDurable`; `desktop/crash-forensics.test.ts` pins the breadcrumb (fresh, unclean, clean, corrupt, heartbeat stop) and dump pruning. The Electron event wiring itself is typechecked and self-reviewed (a faithful test would spawn a packaged app).
- The desktop state dir is shared with the web host; `desktop-runtime.json` is desktop-only by name and never read by the web host.
