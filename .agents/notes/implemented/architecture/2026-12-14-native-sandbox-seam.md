# Agent Note: The native process-sandbox seam (S2)

Status: implemented

## Problem

The native provider's shell tools spawned child processes directly (Bash,
PowerShell, Monitor); the planned process sandbox needs one host seam that
resolves a per-call policy, rewrites argv, and fails closed when the platform
backend cannot enforce it. S2 lands the seam before the Windows ACL runner
(S3), so the policy path, config, bypass mapping and tool contracts can be
tested without FFI.

## Decision

- **Types split.** `shared/sandbox.ts` owns the neutral vocabulary (mode,
  enforcement, status); `server/providers/native/sandbox-types.ts` owns the
  per-call execution object; `server/sandbox/` owns the host provider/service.
  The native core imports only native/shared types — `host-free.test.ts`
  stays green.
- **One port, one execution per call.** `NativeHostPorts.sandbox` exposes
  `mode()`, `executionFor({ sessionId, cwd, writableRoots })`, and
  `release(sessionId)`. `NativeSession.sandboxExecutionFor` resolves it per
  tool call from the live cwd and the same roots the tool receives, and
  returns undefined under `bypassPermissions` (the UI's unrestricted promise).
- **Only process-spawning tools resolve it.** `ToolDef.sandboxed: true`
  marks Bash / PowerShell / Monitor (platform-aware: the Windows ACL backend
  sandboxes PowerShell only); the loop passes `ToolContext.sandbox` only for
  those. Resolving a policy for Read/Agent would create per-session temp/grant
  state for tools that never launch anything.
- **Fail closed.** A configured `workspace-write` with no usable backend
  returns a `SANDBOX_UNAVAILABLE` tool error before spawn; the command never
  runs. The host adapter selects the platform backend (S3 Windows ACL, S6
  POSIX bwrap/Landlock/Seatbelt); when none is usable, every shell call fails
  closed.
- **Live policy.** The service reads `config.sandbox.mode` through a getter, so
  a config reload applies to the next call. Invalid modes are ignored with a
  warning, keeping the built-in default `workspace-write` (a typo cannot
  silently disable confinement).
- **Coverage everywhere a shell can run.** The main turn, nested Agent runs
  (`AgentToolDeps.sandbox`, narrower nested roots), and structured runs
  (per-run id + release in the finally) all receive the factory. Dream runs
  filter to Read/Write/Edit, so they have no shell to confine.
- **File tools are not in S2.** The userspace realpath fence (F1) remains a
  separate, always-on change.

## Alternatives considered

- **Resolve the policy for every tool call.** Rejected: S3 grants temp
  directories/SIDs; doing that for Read/Agent is wasted state and makes policy
  errors appear on tools that cannot use them.
- **Value-import `server/sandbox` in the native core.** Rejected by the
  host-free boundary; the port keeps host config and backend selection out.
- **A session-global policy stored at spawn.** Rejected: cwd can change between
  turns, additional directories can change, and a nested run must get narrower
  roots. The same live-resolution rule the memory/tool roots already use.
- **Put the seam in SessionManager.** Rejected: the manager is provider-agnostic
  and never sees tool execution; the native host adapter is the only place that
  can read `config.sandbox` without leaking it into the core.
- **Auto-fallback to raw spawn when no backend.** Rejected: the plan's
  fail-closed rule; a configured sandbox that cannot enforce must stop the
  command.

## Consequences

With the built-in default `workspace-write` (D1 flipped it on 2026-12-15),
shell tools are confined through the host-selected backend (Windows ACL, Linux
bwrap/Landlock, macOS Seatbelt); setting `sandbox: { "mode": "off" }` restores
raw execution, and a host with no usable backend returns
`SANDBOX_UNAVAILABLE` — intentionally, and covered by tests. The tool
contracts, bypass mapping, nested/structured wiring and release lifecycle are
unchanged.

Verification: `server/sandbox/service.test.ts` (5), Bash/PowerShell/Monitor
sandbox seams (2 each), native-session sandbox seam + bypass + fail-closed +
nested-roots (4), config mode/fallback (2), and the full
native-session/broker/structured/e2e-tools/e2e-background suites (504 + 143);
typecheck, eslint, host-free/neutrality, and the server build pass.