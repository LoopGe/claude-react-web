# Agent Note: Rust Win32 process primitives (Job / identity / kernel lock)

Status: implemented

## Problem

`server/win32-job.ts` and `server/file-lease.ts` load the optional `koffi` FFI addon in the host process to call a handful of kernel32 entry points: `OpenProcess`/`GetProcessTimes` (process creation-time identity), kill-on-close Job Objects (`process-tree.ts` containment), and the cross-process lock backend (Windows named semaphore, POSIX `flock`). Hand-written Win32 struct layouts/ABI declarations on top of koffi, an optional platform-package install path, and native crashes in the host event loop are a maintenance and reliability cost, and koffi also forces desktop `asarUnpack` special cases and separate code paths in `build.mjs` / `desktop/build.mjs`.

## Decision

`native/win32/` is a Rust N-API addon (`win32.node` via napi-rs + `windows-sys` 0.60, `libc` on unix) built by `npm run build:native` alongside `native/search` and loaded by the optional `server/win32-native.ts` loader using the existing `native/prebuilds/<platform>-<arch>/` layout (also mapping `app.asar.unpacked` for packaged Electron). It exports:

- `processIdentity(pid)` ? same decimal 100ns FILETIME string as before (`OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` + `GetProcessTimes`); `null` for dead/denied pids. `captureBirthTime` is the native identity only and `killTreeWin32` uses the identity guard + `terminateProcessTree` (no PowerShell/taskkill fallback).
- `Win32Job` — kill-on-close Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, no breakaway), synchronous `assign(pid)` (`PROCESS_SET_QUOTA | PROCESS_TERMINATE`), `terminate()`, idempotent `close()`; Rust `Drop` closes a leftover handle as a safety net.
- `KernelLock` via `tryAcquireWin32Semaphore(name)` / `tryAcquirePosixFlock(lockPath)` — status `acquired` / `contended` / `unavailable` plus idempotent `release()`. The Windows semaphore name stays exactly `Local\claude-react-web-session-lock-v1-<sha256(lowercase lockPath)>` (name computed in TS so JS lowercase semantics are preserved); POSIX opens the gate file and calls `flock(LOCK_EX|LOCK_NB)`.
- `readAppPathValues(exeName)` (Windows `Win32_System_Registry`, added for the registry/system-info rewrite) ? `RegGetValueW` with `RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND` and wide strings on HKCU then HKLM `Software\Microsoft\Windows\CurrentVersion\App Paths\<exe>`, returning `{ hkcu, hklm }` raw default values (`%VAR%` intact) or nullish for absent/wrong-type/denied roots; non-Windows returns both absent. `server/app-paths.ts` uses this export as the sole reader (the PowerShell UTF-8 boundary was removed in the P4 cleanup).
- `extractFileIconPng(path)` ? associated executable icon as RGBA PNG bytes via `ExtractIconExW` (large icon, `SHGetFileInfoW` fallback), `GetIconInfo` + `GetDIBits` (32bpp BGRA, mask-derived alpha for legacy icons) and a zero-dependency stored-deflate PNG encoder (`src/png.rs`); all GDI/icon handles are RAII-owned and failures return null. `server/open-path-icons.ts` uses the export; a missing export resolves null (its PowerShell `System.Drawing` script fallback was removed in the P4 cleanup).

All synchronous contracts stay synchronous (exit hooks, `dispose()`, gate state machine). `server/win32-job.ts` and `server/file-lease.ts` delegate to the addon; when it is unavailable process identity/tree kills fail closed (null/refusal, no shell-out) and `file-lease.ts` degrades to the pidfile-only gate (koffi was removed from the dependency tree in the cleanup phase). Logging, gate tombstones/staleness reclamation, process-tree spawn/drain policy, and all error wording remain in TS. The Windows ACL sandbox runner moved to its own native executable in [Rust Windows ACL sandbox runner](2026-12-23-rust-windows-acl-sandbox-runner.md).

- `getConsoleOutputCodePage()` / `getOemCodePage()` ? active console output codepage (`GetConsoleOutputCP`) or the `HKLM\SYSTEM\CurrentControlSet\Control\Nls\CodePage\OEMCP` value via `RegGetValueW`; `null` when unavailable. `server/shell-encoding.ts` uses these instead of spawning `chcp.com` / `reg query`.
- `readHkcuRunValue(name)` / `writeHkcuRunValue(name, value)` / `deleteHkcuRunValue(name)` ? HKCU `Software\Microsoft\Windows\CurrentVersion\Run` REG_SZ read/write/delete (`RegGetValueW` / `RegSetKeyValueW` / `RegDeleteKeyValueW`); delete returns true when removed, false when absent, and non-absent errors throw with the Win32 code. Used by the Windows daemon autostart registration instead of `reg.exe`.
- `terminateProcessTree(pid)` ? Toolhelp32 snapshot (`CreateToolhelp32Snapshot` + `Process32FirstW/NextW`) builds the parent?child map and terminates descendants then the root (`OpenProcess(PROCESS_TERMINATE)` + `TerminateProcess`), returning true when at least one process was terminated; the TS guard (`processIdentity`) fences PID reuse before calling.

## Alternatives considered

- **Keep koffi and only move the ACL runner.** Smaller change, but leaves host FFI + koffi packaging in the tree; process identity/job/lock are small enough to move in one addon and the addon is needed anyway for the planned sandbox/PTY work.
- **Standalone Windows helper process for job/lock calls.** Extra process spawn per job/kill and IPC in synchronous exit-hook paths; in-process N-API is a better fit, while the security-sensitive ACL runner stays a separate executable by design.
- **Rewrite `ChildProcess` spawning with `CreateProcessW` (suspended create).** Would close the ms-scale spawn→assign race, but requires reimplementing Node stdio/stream/event semantics; deferred as optional hardening, Node `spawn` stays.
- **Use koffi's `@koromix` prebuild or another FFI crate for POSIX flock.** Native Rust addon covers both platforms with a single prebuild pattern and removes the hand-written ABI declarations.

## Consequences

- Native addon prebuilds are generated (gitignored `native/prebuilds/`); when absent, `win32-job.ts` fails closed (null identity/tree kill, no PowerShell/taskkill) and `file-lease.ts` degrades to the pidfile-only gate. `build-native.mjs` builds all native artifacts (`search`, `win32`, `pty`, sandbox runner, Windows daemon launcher).
- CI Windows job builds the prebuilds and daemon launcher before tests; real-process `win32-job.test.ts`, `server/shell-encoding.test.ts`, daemon register/ops tests and cross-process `lease*.test.ts` pass on the native path.
- `koffi`, its `@koromix` platform packages, and their `asarUnpack`/`external` entries are removed from package.json, build scripts and electron-builder (together with the legacy TS ACL runner and patch-package hook).
- Testing: `server/win32-job.test.ts`, `server/providers/native/session-log/lease.test.ts`, `lease.process.test.ts`, `server/windows-zero-shellout.test.ts`; manual `win32.node` load and launcher/Run/codepage helpers verified on Windows.
