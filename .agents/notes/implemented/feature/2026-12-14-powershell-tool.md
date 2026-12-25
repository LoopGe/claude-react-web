# Agent Note: A Windows-only PowerShell tool next to Bash

Status: implemented

## Problem

The native provider's only shell tool is `Bash`, which on Windows resolves Git
Bash (`server/providers/native/tools/shell.ts`). Windows-native automation
(cmdlets, registry, services, Windows paths) therefore had to be expressed as
`bash -c 'powershell ...'` strings, and the S0 sandbox probe proved Git Bash
cannot run under the Windows ACL restricted token at all (Low integrity fails
at `NtCreateDirectoryObject`, without Low it fails at `CreateFileMapping`). The
D3-B sandbox route needs a shell that actually runs under that token: cmd,
Windows PowerShell 5.1, node and MinGW git all work.

## Decision

Register a `PowerShell` tool only on `process.platform === 'win32'`, alongside
Bash (Bash stays for Unix-style commands). The tool mirrors the Bash contract:

- one fresh `powershell.exe -NoLogo -NoProfile -NonInteractive -Command <command>`
  per call, command passed as one argv element (no cmd.exe quoting layer);
- `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` by default
  (the S0-verified shell), `CLAUDE_CODE_POWERSHELL_PATH` override (must exist),
  standard PowerShell 7 roots as fallback (the 5.1 path is the S0-verified sandbox shell; a host that falls back to pwsh 7 needs a sandbox-token re-check in S3);
- a DSH-style UTF-8 preamble on line 1: Windows PowerShell 5.1 writes
  redirected output in the OEM codepage (CP936/GBK on a Chinese host), which
  would mojibake both the tool result and the task-output pane;
- `[exit code: N]` marker, non-zero exit not `is_error`, bounded head+tail
  output, abort tree-kill, `run_in_background` through the existing shell task
  channel, `description` only for the permission prompt. A foreground
  `timeout_ms` expiry promotes the command to the background instead of
  killing it ([foreground timeout promotion](2026-12-25-foreground-timeout-promotion.md));
- same permission semantics as Bash: default/auto ask, acceptEdits uses the
  existing `isAutoApprovableEditPowerShell` whitelist, dontAsk denies, bypass
  allows.

Registration lives in the main session and structured-run tool lists; nested
Agent runs inherit it like other non-interactive tools.

## Alternatives considered

- **Make Bash use PowerShell on Windows.** Rejected: it breaks every
  Unix-style command the model and users already rely on, and hides the
  difference behind one name.
- **Sandbox Git Bash with the ACL token.** Rejected by S0: MSYS needs named
  shared-memory objects that a write-restricted token cannot create/open;
  toggling integrity does not help.
- **WSL as the Windows shell.** Rejected: different filesystem and path
  semantics; the tool's cwd is a Windows directory.
- **`-EncodedCommand`.** Rejected: base64 UTF-16 inflates the command line and
  makes the command opaque in diagnostics; `-Command` with one argv element is
  what DSH uses and survives quotes/newlines (verified).
- **No UTF-8 preamble, rely on the shell-codepage decoder.** Rejected for the
  task-output recorder, which decodes pipes as streaming UTF-8; the preamble
  keeps stdout/stderr UTF-8 for both tool results and the task pane.

## Consequences

Windows models now see two shell tools; the PowerShell guidance says to use it
for Windows-native commands and that Bash runs Git Bash. The 5.1 preamble is
echoed inside PowerShell error records (cosmetic; DSH shares it). Read-only
cmdlets still ask in default/auto and are denied in dontAsk (conservative, no
read-only PowerShell classifier yet). S2/S3 reuse `resolvePowerShellPath` as
the sandboxed execution shell.

Verification: 20 unit tests (resolver matrix, schema/validate, real execution,
Chinese output, exit codes, stderr, timeout, abort, truncation), a
SessionManager → broker → native-loop e2e, the full `native-session` (316),
`permission-broker` and `e2e-structured` suites, typecheck and eslint. A real
run also exercised `Write-Output '中文-ok'`, `exit 7`, stderr and timeout.