# Agent Note: Read Claude CLI settings-file hooks in native sessions

Status: rejected — the CLI settings files are another provider's state; native keeps its own config surface

## Problem

Native sessions run hooks from three sources: the session's own config (the Settings Hooks tab,
carried as `Options.settings.hooks`), enabled plugins (`<plugin>/hooks/hooks.json`), and each
app-defined agent's `hooks` field. The Claude CLI reads one more source: its settings files —
user (`$CLAUDE_CONFIG_DIR/settings.json`), project (`<cwd>/.claude/settings.json`), local
(`<cwd>/.claude/settings.local.json`), and managed/policy (the OS-level `managed-settings.json`),
gated by `disableAllHooks` / `allowManagedHooksOnly`.

Native does not read any of them, so a project whose `.claude/settings.json` defines a
`PreToolUse` guard has that guard silently dead in a native session — the hook engine's
`kind: 'settings'` source slot exists but has no producer. Every parity audit rediscovers this as
"the settings hooks gap", which is why the rejection is recorded rather than left implicit.

## Proposal

Register a `settings` hook source that reads the four CLI settings files, merges them in the CLI's
precedence (managed pass first, then user → project → local, dedup favoring the higher-priority
copy), honors `disableAllHooks` / `allowManagedHooksOnly`, and adds a settings-file watcher so
`ConfigChange` / `FileChanged` gain a native trigger.

## Alternatives considered

- **Read the files anyway, for strict CLI parity.** Rejected: they are the Claude CLI provider's
  state, not this app's. Reading them would tie native sessions back to a config root
  (`CLAUDE_CONFIG_DIR` / `~/.claude`) that the native provider otherwise never touches, make hook
  behavior depend on a file the native UI neither shows nor edits, and give native sessions a second
  config surface whose precedence users cannot see. The native provider's contract is its own
  normalized config; importing another provider's files erodes exactly that boundary.
- **Read only the project file** (`.claude/settings.json`), on the theory that project config is
  shared team state. Rejected: half a source with no user/local/managed layers leaves precedence
  undefined, and still reads CLI-format files the native panel does not represent.
- **Migrate or mirror CLI hooks into the app's config** (rewrite the files or import them into
  `agent-definitions`-style storage). Rejected: a migration writes to user files, needs a conflict
  story with the CLI still reading them, and there is no UI where a migrated hook could be reviewed
  as the user's own setting.
- **Keep the session Hooks tab as the single native source** (current behavior). Accepted: it is
  editable in-app, validated by the same `validateSessionHooksConfig`, persisted with the session,
  and travels every respawn path. A user who wants a project hook on native configures it there or
  ships it in a plugin.

## Consequences

- Hooks in `.claude/settings.json` / `settings.local.json` / user settings / managed settings never
  run on native sessions; the Hooks panel says so on every native session instead of implying
  coverage.
- `disableAllHooks` and `allowManagedHooksOnly` have no native effect — there is no imported source
  for them to gate.
- `ConfigChange`, `FileChanged` and `CwdChanged` stay on the panel's no-trigger list: with no
  settings-file or file-tree watcher, native has nothing to fire them from. `SessionEnd`, `Setup`
  and `TeammateIdle` have no mechanism for unrelated reasons.
- Plugin hooks and app-agent hooks are NOT part of this rejection: both are wired (see the
  [hook engine](../../implemented/feature/2026-11-26-native-hook-engine.md) and
  [agent-definition hooks](../../implemented/feature/2026-11-29-native-agent-hooks.md) notes).
- If the CLI ever stops owning settings files, or the app grows a provider-neutral shared config
  format, this decision should be revisited as a new note rather than reversed in place.

## Related

- [Native hook engine](../../implemented/feature/2026-11-26-native-hook-engine.md) — the source list
  this note leaves at three.
- [Remaining hook events](../../implemented/feature/2026-11-29-native-hook-remaining-events.md) —
  why `ConfigChange` / `FileChanged` have no native trigger.
