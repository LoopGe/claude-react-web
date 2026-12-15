# Agent Note: Process sandbox defaults to workspace-write (D1)

Status: implemented

## Problem

The process sandbox shipped in stages (S2 seam, S3 Windows ACL runner, S6 Linux
bwrap/Landlock and macOS Seatbelt) with `sandbox.mode` defaulting to `off`, so
the file-write boundary only existed for users who opted in. Once every desktop
platform had an enforcing backend and the manual/UI/rollback path were in
place, D1's staged-rollout gate called for flipping the built-in default.

## Decision

- Change the built-in `config.sandbox.mode` default from `off` to
  `workspace-write`. No execution path changes: `SandboxService`, the platform
  providers, and `ToolDef.sandboxed` already read the live config.
- Flip it **globally** across Windows, Linux and macOS now that S6 closed the
  POSIX gap — not as a platform split. A host with no usable backend (Windows
  runner missing, Linux without bwrap and without the Landlock launcher package,
  macOS without a working `sandbox-exec`, or an unsupported platform) keeps the
  S2 fail-closed rule: shell tools return `SANDBOX_UNAVAILABLE` and never fall
  back to raw execution.
- Keep the explicit opt-out: `sandbox: { "mode": "off" }` in `config.json` or
  Global Settings → Server → Process sandbox → Off restores the old behavior.
  Clearing the key (`updateConfigFile` with `null`) reverts to the new default.
- Invalid `sandbox.mode` values are ignored with a warning and keep the default
  `workspace-write`, so a typo cannot silently disable confinement (this
  reverses the pre-flip comment that fell back to `off`).
- Align the settings modal's initial/fallback sandbox state with the server
  default (`workspace-write`); `/config/full` still supplies the authoritative
  value.
- Keep unit fixtures hermetic: `makeNativePorts()` now injects an `off`
  `SandboxService` unless `deps.sandbox` is supplied. Production
  `createNativeHostPorts()` keeps the live-config default; sandbox/e2e tests
  inject a fake or real port explicitly.
- Record the user-visible change in `CHANGELOG.md` under `[Unreleased]`
  (`Added`: process sandbox across platforms; `Changed`: default on and how to
  turn it off).

## Alternatives considered

- **Platform split: default on for Windows, off for Linux/macOS.** Was the
  §4.1 escape hatch while POSIX had no backend; rejected after S6 because all
  three desktop platforms now have backends and a single documented default is
  simpler. Unsupported hosts still fail closed.
- **Fall back to `off` for an invalid `sandbox.mode` value.** Rejected: with
  `workspace-write` as the default, falling back to `off` on a typo would
  silently drop protection; keeping the default is fail-closed and matches how
  other config fields fall back to their defaults.
- **Auto-fallback to raw execution when the backend probe fails.** Rejected:
  the plan's D7 iron rule — a configured sandbox that cannot enforce must stop
  the command, never silently run unconfined.
- **Keep the default `off` until a soak release.** Deferred/waived by the user,
  who directed D1 after asking for the other-platform backends first; the
  rollback is a one-line default change.
- **Change the tool or provider code to enable confinement by default.**
  Rejected: the default lives in `config.sandbox.mode`; touching the runtime
  path would add risk without changing behavior.

## Consequences

Existing users whose `config.json` has no `sandbox` key now get
`workspace-write` automatically: Windows confines PowerShell (partial
enforcement; Bash/Monitor stay unrestricted, standing workspace ACE removable
with `claude-react-web sandbox cleanup <dir>`), Linux confines Bash/Monitor via
bwrap or Landlock (full/partial by kernel ABI; bwrap has an ephemeral `/tmp`)
and macOS via Seatbelt. On Linux a host with neither bwrap nor the optional
Landlock launcher package will fail closed on shell tools until the user
installs a backend or switches the mode to Off; the manual and the Settings
description explain the unavailable reason and opt-out. `SessionInfo.sandbox`
still carries the effective status for non-bypass sessions by default;
`bypassPermissions` still resolves no sandbox. Rollback is one default line
(`workspace-write` → `off`) and does not touch user configs or existing ACEs.

Verification: `server/config.test.ts` (default, explicit off, clear-reverts,
invalid-keeps-default), sandbox service/provider/posix suites, native-session
sandbox seam, Windows ACL e2e, host-adapter/e2e-tool suites, typecheck, lint,
agent-notes and build gates. Related:
[native sandbox seam](../architecture/2026-12-14-native-sandbox-seam.md),
[Windows ACL runner](../architecture/2026-12-14-windows-acl-runner.md),
[POSIX sandbox backends](../architecture/2026-12-15-posix-sandbox-backends.md).