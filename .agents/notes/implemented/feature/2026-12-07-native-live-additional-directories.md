# Agent Note: editing a session's additional directories at runtime

Status: implemented

## Problem

"Multiple projects" in one session already exists as `additionalDirectories`
(SDK `--add-dir`): persisted in the session meta, honored by the native file
tools and the permission broker, and resolved by `@` mentions. It could only be
set at creation, so a running session could not add or drop a project.

## Decision

1. Keep the session model: one main project (`cwd`) plus extra roots. No
   per-project session context.
2. `ProviderSessionHandle.setAdditionalDirectories?(dirs)` is an optional
   capability, same shape as `setWorkingDirectory`. `NativeSession` makes its
   `additionalDirectories` field mutable; `mainExtraRoots` / `nestedExtraRoots`
   already read it per tool call.
3. `SessionManager.setAdditionalDirectories(id, value)` normalizes the list like
   the spawn-time intent (absolute, deduped, `~`, relative to cwd), then:
   dormant → patch the meta; live + capable + idle → switch in place and
   persist; live mid-turn or without the capability → 409.
4. API: `PATCH /sessions/:id { additionalDirectories: string[] | null }`.
   Empty list or null clears. Applied after `cwd` when both are sent.
5. Backend only. No UI yet.

## Alternatives considered

- Per-project sessions inside one tab: needs a new session model and per-root
  git, skills and memory. Much larger; none of opencode, deepseek-harness or
  KiroCrew does it.
- Respawn on change: loses in-memory session state for no gain, since the
  native roots are read lazily.

## Consequences

- The permission broker reads the manager's `session.additionalDirectories`, so
  it follows the edit at once; edits in an added root still ask like any
  out-of-cwd edit.
- The `# Environment` prompt block does not list the extra roots yet, so the
  model learns of them only through tool errors or the user. Follow-up.
- Git status, skills and memory (CLAUDE.md) still follow the main project only.
- Related: [live cwd switch](2026-12-07-native-live-cwd-switch.md).
