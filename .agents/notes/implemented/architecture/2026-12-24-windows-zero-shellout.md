# Agent Note: Windows zero shell-out cleanup

Status: implemented

## Problem

After the native win32 addon, Rust POSIX/Windows PTY, native search kernel, ACL sandbox runner and system-stats helper landed, the host still initiated a handful of Windows management shell-outs:

- `server/shell-encoding.ts` ran synchronous `chcp.com` and `reg query ... OEMCP` on the first shell-output decode, blocking the event loop and spawning two console children.
- `server/daemon/register/windows.ts` used `reg add/query/delete` and wrote a `run-hidden.vbs` wrapper launched by `wscript.exe` -> `cmd /c` -> `node` at login.
- `server/win32-job.ts` fell back to a synchronous PowerShell `Get-Process.StartTime.ToFileTime()` query for `captureBirthTime` and `taskkill /PID <pid> /T /F` for `killTreeWin32` whenever the native addon/tree path was unavailable.
- `plugins/system-stats` had a Windows legacy fallback to `systeminformation` + PowerShell/WMI PDH (`src/pdh.ts`) whenever the native helper was missing or failed.

These are host-initiated queries/lifecycle operations, not user-requested shell commands. A regression guard (`server/windows-zero-shellout.test.ts`) now pins their removal.

## Decision

- **Code page (`shell-encoding`)**: `native/win32` exports `getConsoleOutputCodePage()` (`GetConsoleOutputCP`) and `getOemCodePage()` (`RegGetValueW` for `HKLM\SYSTEM\CurrentControlSet\Control\Nls\CodePage\OEMCP`). `detectWindowsCodePage` tries the console code page first, then OEM, then falls back to UTF-8 when the addon is absent/unreadable; `codepageToLabel`/`decodeShellBytes` are unchanged. No child process is spawned in any path.
- **Daemon autostart registry (`daemon/register/windows`)**: `native/win32` adds narrow HKCU Run helpers (`readHkcuRunValue`, `writeHkcuRunValue`, `deleteHkcuRunValue`) over `RegGetValueW` / `RegSetKeyValueW` / `RegDeleteKeyValueW` (UTF-16, `REG_SZ`). `WindowsRegister` delegates to an injectable registry adapter (default native addon), builds a properly quoted command line, and never invokes `reg.exe`.
- **Daemon hidden launcher**: a new Rust bin crate `native/daemon-launcher` (`crw-daemon-launcher.exe`, GUI subsystem so no console is allocated) spawns `node <daemon.mjs> --state-dir <dir>` directly with `CREATE_NO_WINDOW`, stdin closed, stdout/stderr appended to the daemon log, and `CRW_DAEMON_CHILD` removed; it exits immediately after spawn. `build-native.mjs` builds it for win32 and ships it under `native/prebuilds/win32-<arch>/` (asar unpacking already covers that tree). The Run value is `"<launcher>" --node ... --entry ... --state-dir ... --log ...`. `query`/`unregister` still recognize legacy `wscript.exe "...run-hidden.vbs"` values; `register` overwrites them and removes the old VBS, and `unregister` deletes the Run value and removes a legacy VBS file. `ops.test.ts` mocks the platform register so tests never touch the real HKCU Run key.
- **Process identity/tree kill (`win32-job`)**: `captureBirthTime` is now only `processIdentity(pid)` (null when the addon is missing). `killTreeWin32` keeps the spawn-time identity guard (`null`/unreadable/mismatch refuse before any kill), then calls `nativeWin32.terminateProcessTree(pid)`, implemented with a Toolhelp32 snapshot (`CreateToolhelp32Snapshot` + `Process32FirstW/NextW`), transitive descendant collection (cycle-safe, system PIDs skipped), deepest-first termination, then root termination via `OpenProcess(PROCESS_TERMINATE)` + `TerminateProcess`. The PowerShell and `taskkill` fallbacks are deleted; without the addon the tree kill refuses rather than launching a child. Job Objects remain the primary containment path; Toolhelp tree termination is the guarded fallback when job assignment is unavailable.
- **system-stats Windows backend**: the Windows legacy collector is gone. `pdh.ts`, `abort.ts` and their tests were deleted; `createLegacyCollector` is non-Windows only (no PDH probe); `createNativeCollector` never falls back to `systeminformation`/PowerShell/WMI. A missing helper selects `createEmptyCollector`; a failed helper sample disposes the client, returns an empty snapshot, logs a warning, and retries after a 30 s cooldown (`DEFAULT_RETRY_AFTER_MS`). `systeminformation` remains only for non-Windows hosts.
- **Regression guard/CI**: `server/windows-zero-shellout.test.ts` checks the zero-shell-out production modules have no `node:child_process`, no shell command literals, no VBS writer, and no PowerShell/PDH code paths; it also checks the launcher crate/build entry exist. CI runs the new Rust crate tests on Ubuntu/Windows, builds the launcher on Windows, and adds the shell-encoding, daemon-register/ops, app-paths and zero-shell-out guard tests to the Windows job; release prebuild tests include the launcher crate.

## Alternatives considered

- **Keep PowerShell/taskkill as rare fallbacks**: rejected for the zero-shell-out target; prebuilds are shipped for every supported platform, and without the addon the process identity guard fails closed instead of silently spawning external tools. The existing `win32-job` identity/job contracts are preserved.
- **Scheduled tasks instead of HKCU Run**: rejected earlier on Windows (creating scheduled tasks without elevation requires admin for the needed logon triggers); per-user HKCU Run remains the only non-elevated login autostart mechanism.
- **Keep WScript/VBS with only `reg.exe` removed**: still starts `wscript.exe` -> `cmd /c` -> `node` at every login and retains fragile nested quoting; the Rust launcher removes the shell chain entirely while keeping a hidden console and log redirection.
- **Use `reg.exe`/`chcp.com` behind an async wrapper**: still requires spawning external tools and console-code-page parsing; direct Win32 API calls are faster and deterministic.
- **Retain `systeminformation` as a Windows safety net**: would keep PowerShell/WMI spawns reachable on helper failure; empty metrics + bounded helper retry is the accepted degradation, with `systeminformation` retained for non-Windows.
- **Generic `killTree` via WMI/PowerShell**: avoids Toolhelp32 code but reintroduces the shell-out being removed; Toolhelp32 mirrors `taskkill /T` behavior with no child process.

## Consequences

- Internal Windows host paths no longer spawn `powershell.exe`, `cmd.exe`, `reg.exe`, `chcp.com`, `taskkill.exe` or `wscript.exe` for code-page detection/daemon autostart/process-tree fallback/system-stats.
- Intentional external process launchers remain by design: user Bash/PowerShell tools and hooks, terminal shells, git/npm, open-path app launch, and direct helper executable spawns (`CuaHelper`, system-stats helper, daemon launcher).
- Native addon/launcher availability matters more on Windows: missing prebuilds disable daemon launcher registration (loud error), refuse verified tree kills (no shell fallback), make shell encoding fall back to UTF-8, and disable system-stats metrics until helper restoration. CI Windows job builds all native artifacts and runs the real-process tests.
- Legacy daemon registrations upgrade in place: old VBS values are recognized on query/unregister and removed when replaced/unregistered; no VBS is created by new code.
- Tests: `cargo test` for `native/win32` (new codepage/Run/tree helpers), `native/daemon-launcher` (arg parsing; launcher integration test on Windows), `server/shell-encoding.test.ts` (native codepage precedence/fallback, real addon on win32), `server/daemon/register/windows.test.ts` (quoting/Run command, fake registry, legacy VBS migration, missing/failing write, real launcher integration), `server/win32-job.test.ts` (real child/grandchild tree kill and guards), `plugins/system-stats/src/hardware.test.ts` (native success, failure->empty/cooldown/retry, empty collector), plus `server/windows-zero-shellout.test.ts` guard.
