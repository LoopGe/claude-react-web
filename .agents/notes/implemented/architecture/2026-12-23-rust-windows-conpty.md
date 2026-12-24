# Agent Note: Rust Windows ConPTY backend

Status: implemented

## Problem

The embedded terminal (`server/terminal.ts`) depends on `node-pty` — an exact-pinned optional native dependency with an Electron `asarUnpack` requirement, a Windows ConPTY drain patch applied by `patch-package` (`patches/node-pty+1.2.0-beta.15.patch` + `scripts/postinstall.mjs` gate), and a host-loader quirk (Windows pid is 0 until the pseudoconsole is ready). The terminal logic itself (xterm headless screen, lazy persistence, seq/state machine, per-panel overlay) is intentionally JS and must keep the `screen == seq` invariant; only the PTY/process boundary needs to move.

## Decision

`native/pty/` is a Rust N-API addon (napi-rs 2 + `windows-sys` 0.60) built for win32 only and loaded by `server/pty-native.ts` using the same `native/prebuilds/<platform>-<arch>/` + `app.asar.unpacked` pattern as the other native artifacts. `server/terminal.ts`'s `loadPty()` prefers the native addon on Windows and keeps the existing `node-pty` implementation as a fallback when the addon is absent (non-Windows, missing prebuild, loader failure). `server/terminal-capability.ts` reports supported when the native addon loads, otherwise probes node-pty as before.

Native addon surface:

- `spawnPty(file, args, { cwd, env, cols, rows, name }, onData, onExit)` — creates a ConPTY (`CreatePseudoConsole`) with input/output pipes and spawns the shell via `CreateProcessW` with `STARTUPINFOEXW` + `PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE`, `EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT`; env is passed as sorted UTF-16 `KEY=VALUE` entries; command line uses CommandLineToArgvW quoting. A kill-on-close Job is assigned to the shell when possible.
- `PtySession` napi class: `pid` getter, `write(data)`, `resize(cols, rows)`, `kill()`.
- Background threads: wait thread stores the 32-bit exit code, then closes ConPTY + input so the output side drains; reader thread incrementally decodes UTF-8 (keeping split multibyte sequences intact), emits `onData` chunks through a napi threadsafe function in order, flushes, then emits `onExit(exitCode)` only after EOF. `kill()` terminates the Job (if assigned), closes ConPTY and the input end, so the same drain/exit path runs.
- napi threadsafe callbacks use napi-rs's CalleeHandled convention (`(error, value)`); the TS `PtyModule` facade unpacks values and preserves the existing `PtyHandle` interface (`onData`/`onExit` disposables, `write`, `resize`, `kill`, `pid`) so `TerminalSession` state machine, xterm screen serialization, persistence, and the restart divider logic are unchanged.

## Alternatives considered

- Keep node-pty on Windows and only move process/job/ACL code: leaves the exact-pinned native dep, patch-package hook, and Electron packaging special case in place; the PTY boundary is small enough to own.
- Put PTY behind a standalone helper process: extra IPC per terminal chunk plus relay buffering, and the screen==seq invariant depends on synchronous main-thread delivery; an in-process addon is the lower-risk fit.
- Reimplement xterm headless/serialize in Rust: would break browser/server screen parity and the invariant pinned by `terminal.test.ts`; kept as-is.
- Replace `node-pty` on POSIX in the same change: deferred; POSIX openpty/forkpty can follow behind the same `PtyModule` interface, after which node-pty itself can be removed. (The Windows patch-postinstall gate and patch-package dependency were removed in the cleanup phase even while node-pty remains as the POSIX/fallback optional dependency.)

## Consequences

- Windows terminals use the Rust ConPTY addon by default; `terminal.test.ts`, `terminal-restart.test.ts`, `terminal-capability.test.ts`, `session-manager.terminal.test.ts` and `frame-bridge.terminal.test.ts` pass with it (53 tests), including burst >1MB output/seq continuity, exit/restart persistence, kill and stale-generation fences. Hidden-preload fallback check keeps node-pty tests green on non-Windows/CI without the addon.
- Tests that spy on node-pty's `spawn` now wrap both backends (native `spawnPty` when present, node-pty otherwise) so the same cases exercise the native path on Windows.
- Known difference: shell pid is available immediately (no node-pty Windows pid=0 readiness lag); `terminal.ts` still captures birth time on first output, so kill fence behavior is unchanged. Kill termination mirrors Job terminate + ConPTY close and reports the resulting exit code.
- Packaging: `npm run build:native` builds `pty.node` on win32 only; release artifact upload ships all files under `native/prebuilds/<key>/`; Windows CI runs the terminal suites. `patches/node-pty+*.patch`, `scripts/postinstall.mjs`, `patch-package` and the postinstall script are removed; node-pty remains an optional POSIX/fallback dependency (its asarUnpack entry stays) until a POSIX Rust PTY backend lands. koffi and the legacy TS sandbox runner/patch-package cleanup are complete.

## Related

The POSIX implementation (Linux forkpty, macOS posix_spawn + helper) is recorded in [Rust POSIX PTY backend](2026-12-24-rust-posix-pty-backend.md).
