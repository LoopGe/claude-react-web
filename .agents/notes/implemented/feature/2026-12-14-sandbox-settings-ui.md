# Agent Note: Sandbox settings, SessionInfo status, shield and manual (S5)

Status: implemented

## Problem

The S2/S3 sandbox had no user-facing surface: `sandbox.mode` was file-only,
`SessionInfo` carried no status, the composer had no active indicator, the
model was never told writes outside the workspace are denied, and the manual's
§5.4 still described the removed old sandbox switches.

## Decision

- **Config write path**: `sandbox.mode` joins `WRITABLE_CONFIG_KEYS` as a
  dotted nested key (`NESTED_WRITABLE_PATHS → ['sandbox', 'mode']`), so
  PUT `/config` and `cli config set` stay flat while config.json keeps
  `sandbox: { mode }`. `GET /config/full` returns `sandbox: serverConfig.sandbox`.
- **Global Settings → Server → Process sandbox**: a two-option select
  (`off` / `workspace-write`) with text that states the platform backend
  summary (Windows PowerShell-only partial enforcement, Linux bwrap/Landlock,
  macOS Seatbelt, fail-closed when no backend is usable).
- **SessionInfo.sandbox**: `NativeSandboxPort.status()` → native core
  `getSandboxStatus()` → `ProviderSessionHandle.getSandboxStatus?()` → manager
  `info()`; `bypassPermissions` returns undefined so the UI never claims a
  sandbox that the session's mode turns off. `shared/session-info.ts` derives
  the client type from the same `SandboxStatus`.
- **Composer shield**: a quiet `chat-panel-sandbox-badge` glyph sits beside the
  permission chip when `session.sandbox` exists and the mode is not bypass; its
  hover tooltip carries backend/enforcement or the unavailable reason. It is an
  indicator, not a new surface (no design-language registry entry).
- **Model prompt**: each turn's system prompt gets a `# Sandbox` section while
  the sandbox is active (or configured-but-unavailable), naming the mode,
  backend/enforcement, the Windows PowerShell-only rule, and the "do not retry
  unconfined" instruction.
- **Manual**: §5.4 rewritten in both languages: two modes, Windows limits,
  cleanup command, ACE propagation cost, and what the sandbox does not cover.

## Alternatives considered

- **Per-session sandbox toggle.** Rejected for v1: the backend lifecycle is
  process-level and the S2/S3 tests assume one global mode; a per-session
  override can be added later on top of `SessionInfo.sandbox`.
- **A standalone `/api/sandbox/status` endpoint.** Rejected: the settings modal
  only needs the global mode from `/config/full`; per-session backend/enforcement
  already rides SessionInfo.
- **Show the shield unconditionally.** Rejected: under `bypassPermissions`
  the sandbox is off, so the badge would lie.
- **Keep the manual text.** Rejected: it documented removed switches; stale
  safety docs are worse than none.

## Consequences

Toggling the global mode persists immediately and applies to subsequent tool
calls (the service reads the live config). Already-open sessions do not get a
fresh SessionInfo broadcast on a config save, so their shield appears on the
next session update/reload — tracked as a known small gap, not a correctness
issue for the sandbox itself. 839-test regression, typecheck, eslint, web and
desktop builds, agent-note verification pass; the settings toggle and shield
were exercised against an isolated dev server in a real browser.