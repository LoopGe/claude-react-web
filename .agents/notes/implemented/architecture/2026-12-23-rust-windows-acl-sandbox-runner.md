# Agent Note: Rust Windows ACL sandbox runner

Status: implemented

## Problem

The Windows ACL sandbox runner (`server/sandbox/windows-acl/**`, about 110 KB of TypeScript) is spawned as a separate Node/Electron-as-Node process (`dist/sandbox-runner.mjs` or the hidden `__sandbox-run` CLI subcommand) and loads `koffi` to call the Win32 token/ACL/process APIs. That couples a security-sensitive confinement boundary to the host's native FFI addon, Node startup, and Electron-specific `ELECTRON_RUN_AS_NODE` handling; the host process also still needs koffi for its own fallback paths and for `sandbox cleanup`.

## Decision

`native/sandbox-runner/` builds a standalone Rust executable `crw-sandbox-runner.exe` using `windows-sys` directly. It ships in `native/prebuilds/win32-x64/` (built by `npm run build:native`; packaged by `files`/`asarUnpack` like the other native artifacts) and keeps the existing stable argv contract:

```
crw-sandbox-runner.exe --workspace <canonical> --temp <dir> --mode <read-only|workspace-write>
  [--write-sid <S-1-4-x-y> --temp-write-sid <S-1-4-x-y-1>] -- <command> [args...]
```

Ported behavior (same fail-closed guarantees, no unrestricted fallback):

- Argument validation, directory checks, temp-root-outside-workspace and SID-pair validation; runner-side failures print `windows-acl-run: <detail>` to stderr and exit 127.
- Deterministic workspace SID (`sha256(workspace)` → `S-1-4-x-y`) and domain-separated temp SID (`sha256("temp\0" + dir)` → `S-1-4-x-y-1`) with golden-vector tests — existing standing ACEs must stay addressable across upgrades.
- Restricted token construction (`CreateRestrictedToken` with `DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED`): restricting list `[logon SID, Everyone]` for read-only, plus write SIDs for workspace-write; Low integrity (`TokenIntegrityLevel`); token default DACL grant for new object creation.
- ACL grants/revokes per directory under the per-path `CreateFileW` + `LockFileEx` lock: capability allow ACE (`GRANT_MASK`), world `FILE_DELETE_CHILD` deny (container inheritance), Low mandatory label ACL; read-merge-write with exact-ACE idempotent skip; revoke clears the label only when no foreign grant remains; temp grant is revoked on dispose, workspace ACEs stay standing.
- `CreateProcessAsUserW` suspended spawn with inherited stdio, kill-on-close Job assigned before `ResumeThread`, full 32-bit exit code mirror, private `TMP`/`TEMP` rewrite, per-command `dsh-*` private temp creation/removal, and Ctrl+C ignore while cleaning up. `create_dir_all`/canonicalization use Rust std where appropriate.
- `crw-sandbox-runner.exe cleanup <dir>` revokes the standing workspace ACE and prints `{"dir","sid","cleaned"}`; `server/cli/sandbox.ts` invokes it when available.

`server/sandbox/windows-acl/provider.ts` resolves the native exe (env `CRW_SANDBOX_RUNNER` override, bundled prebuilds relative to source/bundled CLI/desktop, `app.asar.unpacked` sibling) and always builds `argv = [exe, ...runnerArgs]` with `env = process.env`; there is no Node/Electron-as-Node wrapper. `server/sandbox/windows-acl/native-runner.ts` shares path resolution between provider and cleanup. The legacy TypeScript runner, `runner-entry.ts`, FFI/ACL/token modules and `__sandbox-run` CLI entry are deleted; `cleanup` uses only the native exe JSON result.

## Alternatives considered

- Keep the TS runner and only move its FFI calls into the process-primitives addon: smaller port, but the runner would still need Node/Electron-as-Node startup and host package runtime coupling; a standalone exe is the right security boundary and removes the largest koffi consumer.
- One sidecar process for process/job/lock/PTY too: extra IPC in synchronous exit-hook paths; the addon (`native/win32`) is already in place for those.
- Use `windows` crate + COM wrappers: heavier than the raw `windows-sys` surface copied from the already-verified x64 ABI constants; no COM needed.
- Rewrite the legacy TS runner tests/paths immediately: deferred during the first runner commit so both paths shared the same argv/failure-signature contract while the Rust runner soaked; the follow-up cleanup phase removed the legacy path and its build entries.

## Consequences

- The native runner exe is the only Windows ACL runner; its `cleanup` subcommand is the only cleanup implementation. The legacy `dist/sandbox-runner.mjs` build artifact, TS runner/FFI sources and koffi dependency/asarUnpack entries are removed.
- Verified locally (Windows x64, PowerShell under the restricted token): inside write succeeds, outside write is denied, timeout kills the runner tree (e2e `kills the runner process tree`), `cleanup` removes the standing ACE. Existing `provider.test.ts`/`e2e-sandbox.test.ts` pass against the exe; new provider test pins direct argv; Rust unit tests cover SID golden vectors, command-line quoting and argv parsing. `windows-acl-run:` + exit 127 remains the failure signature; `enforcement: partial` and denial signatures unchanged.
- Release packaging now uploads every file under `native/prebuilds/<key>/` (search/win32 addons + runner exe) instead of only `search.node`; Windows CI builds the runner and runs its Rust tests plus provider/e2e sandbox tests.
