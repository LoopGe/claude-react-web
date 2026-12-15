# Agent Note: Read-only tools auto-approve under Always ask

Status: implemented

## Problem

The native permission broker only had a read-only fast path in `auto`
(`SAFE_AUTO_TOOLS`) and `dontAsk` (`READONLY_TOOL_NAMES`). The user-facing
`always ask` preset maps to the internal `default` mode, which fell straight
through to a pending permission request for every tool — including Read, Grep,
Glob, LS and NotebookRead. The built-in `read-only` agent preset also pinned
`permissionMode: default`, so when the model chose that preset as a subagent
type (it appears in `<available_agents>`), every read in that subagent prompted
even while the main session was in `bypassPermissions`.

DSH separates sandbox mode from approval policy: reads are never approval
gates, and `ask` only covers consumers that explicitly request approval
(sandbox escalation, hooks, auto-review). Our "always ask" mode should follow
the same read semantics.

## Decision

- In `PermissionBroker`, `default` (Always ask) auto-allows the conservative
  read-only tool set: `READONLY_TOOL_NAMES` (Read, AttachmentRead, Grep, Glob,
  LS, NotebookRead, Skill, StructuredOutput) plus the registry-declared
  `firstPartyReadOnlyTools()`. Other tools — writes, shell commands, network
  tools and unknown/MCP tools — still prompt.
- Do not trust a tool's `readOnlyHint` for this fast path: arbitrary MCP tools
  can self-declare annotations; they remain prompted. The native read tools
  already enforce their own session-root path fence
  (`resolveNativeReadTarget` / `resolveReadRoot`), so auto-approval does not
  widen readable roots.
- Remove `permissionMode: default` from the built-in `read-only` agent preset:
  it inherits the parent session/subagent mode, while its tool list already
  limits it to Read/Grep/Glob. This stops a selected `read-only` subagent from
  downgrading a bypass/auto parent to Always ask.
- Keep the legacy `dontAsk` / `auto` / `acceptEdits` behavior unchanged.

## Alternatives considered

- **Trust `readOnlyHint` from every tool under Always ask.** Rejected: MCP
  server annotations are untrusted input; an external server could mark a
  mutating or network call read-only. Only built-in names and the in-process
  first-party registry are allowlisted.
- **Only remove the `read-only` preset's `permissionMode` pin.** Rejected as
  insufficient: Always ask would still prompt for Read on the main thread and
  in every agent without an override, contrary to the manual and DSH semantics.
- **Hide the built-in `read-only` preset from `<available_agents>`.** Kept
  separate: it is a valid subagent template and, after inheriting the parent
  mode, no longer causes permission prompts; hiding it would remove a useful
  read-only delegation role.
- **Adopt DSH's full two-axis sandbox/approval redesign now.** Deferred: it is
  a larger UI/schema change; this fix aligns the read-only approval semantics
  without changing the three presets.

## Consequences

`always ask` now prompts for mutating or unproven operations (Write/Edit,
Bash/PowerShell/Monitor, network tools, MCP and unknown tools) but runs the
built-in read-only tools without a dialog. Exception: under Always ask with
the `workspace-write` process sandbox, confined shell calls and non-sensitive
in-workspace file mutations auto-allow, and out-of-fence file mutations have a
broker-approved one-shot escalation path (see Related). The `read-only` preset inherits
`bypassPermissions`/`auto`/`default` from its parent; under bypass it can still
only call its three read tools, so it gains no write capability. Legacy
`acceptEdits` stays closest to Auto and `dontAsk` still denies non-read tools
without prompting.

Verification: broker tests cover the default-mode read allowlist, first-party
read-only FQNs, and the remaining prompt paths (including a readOnlyHint-tagged
external tool); the preset-store test pins the read-only builtin's lack of a
permissionMode pin; the agent-profile e2e proves nested default auto-allows
Read while Bash still prompts despite a parent bypass session. Related:
[native sandbox seam](../architecture/2026-12-14-native-sandbox-seam.md),
[sandbox default on](2026-12-15-sandbox-default-workspace-write.md),
[ask-aware sandbox + one-shot escalation](../architecture/2026-12-15-ask-aware-sandbox-escalation.md).