# Agent Note: Settings-file hooks opt-in bridge

Status: implemented

## Problem

The native hook engine deliberately does not read Claude CLI settings-file
hooks (`.claude/settings.json` user/project/local/managed) — they are another
provider's config surface. With the
[native-only provider removal](../../proposed/architecture/2026-11-30-native-only-provider-removal.md)
decided, users' existing settings-file hooks would silently stop working when
the claude provider is deleted. The Phase 0 verdict (2026-11-30, DSH
`hooks-claude-code` precedent) chose an **opt-in in-place compatibility
bridge** over full adoption, a migration tool, or documented loss.

## Decision

`config.claudeHooksPath` — an EXPLICIT path to a `.claude/settings.json` (its
`hooks` key) or a bare `hooks.json` map. Empty = unset = the file is never
read; there is no auto-discovery, no user/project/local merge, no
`settings.local.json` walk.

- **Host loader** `server/providers/native-settings-hooks.ts`
  (`loadSettingsFileHooks`, sync, never throws): reads the file ONCE (BOM
  stripped — the Windows-editor sibling-reader idiom), filters to `command`
  handlers on the events with a real native trigger, and validates through
  the shared `validateSessionHooksConfig` (one source of validation truth).
  `BRIDGE_HOOK_EVENTS` is DERIVED: `SUPPORTED_HOOK_EVENTS` minus
  `NATIVE_NO_TRIGGER_HOOK_EVENTS` — the no-trigger list lives in
  `shared/hooks.ts` as the single source the HooksPanel note reads too, so
  the bridge tracks the engine's growing trigger set instead of a stale
  hand-copied table (a pin asserts the derivation). Classification is by KEY
  VOCABULARY, never value shape: a bare hooks map is recognized by known
  event keys (a settings doc with a top-level array like
  `additionalDirectories` is not a hooks map; a settings document with no
  `hooks` key bridges nothing with one clear warning). The skip/refusal line
  is exact: only the KNOWN non-command types (`http`/`prompt`/`agent`) and
  supported-but-untriggered events are logged skips; an unknown event name,
  a missing/non-string/typo'd hook type, or any structural oddity rides
  through to the validator's WHOLESALE refusal — silently dropping an entry
  the user believes is active is the failure the contract exists to prevent.
  An originally empty `hooks: []` group passes through untouched (only
  filtering-emptied groups warn). **One invalid matcher regex refuses the
  WHOLE file** (the DSH contract — the engine's per-matcher degrade is not
  the bridge's semantics); an unreadable/invalid file refuses loudly and the
  session starts hookless — the session branches on the result's `error`
  explicitly, never on an accidentally-empty config.
- **Path semantics**: `claudeHooksPath` expands a leading `~` and normalizes
  at config coercion (the `--config`-path idiom) — the natural value
  `~/.claude/settings.json` works; relative paths resolve against the server
  process cwd.
- **Port seam**: `NativeSettingsHooksPort.load(path)` on `NativeHostPorts`
  (optional; absent = no bridge) plus `NativeConfigPort.claudeHooksPath`
  (live getter, the `smallFastModel` idiom). The host adapter wires the loader
  directly; the neutral core consumes only the snapshot.
- **Session wiring**: the constructor loads the snapshot at spawn and builds
  a `settings` `HookSource` between flag and plugin — the CLI precedence
  order the [hook engine](2026-11-26-native-hook-engine.md)'s multi-source
  collection seam was built for (its deferred "Project 2" slot, filled with
  the bounded bridge contract instead of full filesystem resolution). The
  snapshot is FROZEN: no live reload, unlike the flag/plugin sources'
  per-dispatch re-collection; a respawn re-reads. Subagent dispatches inherit
  the settings source through the base source list.
- **Surfaces**: the HooksPanel native-source note describes the bridge
  contract; CONFIG.md documents the field (`config set claudeHooksPath`
  works — it joins the editable-field list). The claude provider is
  untouched: the CLI keeps its own settings discovery, so there is no
  double-execution while both providers exist.

## Alternatives considered

- **Full CLI settings resolution (discovery + layered merge + live reload).**
  Rejected by the Phase 0 verdict: it adopts another provider's entire config
  surface (and its gates) to keep one file's hooks alive. The bounded bridge
  keeps the foreign file authoritative and the trust decision explicit.
- **One-shot migration into the app's hook config.** Rejected: a copy drifts
  from the source the user keeps editing; the bridge reads the live file at
  every spawn with zero copies.
- **Per-matcher degrade on an invalid regex (the engine's own semantics).**
  Rejected for the bridge: a foreign config is trusted wholesale or refused
  wholesale (DSH's contract) — silently running half a file the user believes
  is active is the worse failure.

## Consequences

Existing settings-file command hooks keep working on native through one
explicit config field. Knowing deviations, each surfaced rather than silent:

- **No live reload** — edits land on the next spawn/respawn, not the next
  event (the flag/plugin sources stay live). The HooksPanel note says so.
- **Command hooks only, native-trigger events only** — http/prompt/agent
  handlers and events without a native seam are skipped with logged warnings;
  the panel note states the contract.
- **One explicit path** — no `settings.local.json`, no managed-settings walk,
  no project/user layering. A user with layered configs points the bridge at
  the one file they want bridged.
- The whole-file refusal means one bad regex disables the file's hooks until
  fixed — loud (logged) and honest, never a partial surprise.

## Testing

- `server/providers/native-settings-hooks.test.ts` — the loader contract:
  settings-key and bare-map shapes, non-command/non-trigger skips with
  warnings, empty-group drop, whole-file refusal on an invalid regex /
  unreadable file / invalid JSON / validation error / missing hook type,
  empty document, BOM strip, the no-hooks-key warning, the post-layer-1
  events bridged, and the whitelist-derivation pin. `config.test.ts` pins
  the `~` expansion.
- `native-session.test.ts` "settings-file hooks bridge" — a settings command
  hook fires through `dispatchHook`; flag wins the identity dedupe over
  settings and settings over plugin; the snapshot is frozen across a file
  edit; a refused file starts the session hookless; an unset path builds no
  settings source.
- The host-adapter port-set pin carries `settingsHooks` (eleven ports) and
  its delegation; HooksPanel/SettingsPanel note tests stay green.

## Related

- [Native-only provider removal](../../proposed/architecture/2026-11-30-native-only-provider-removal.md)
  — Phase 3a of the plan; the DSH reference carries the contract's evidence.
- [Native hook engine](2026-11-26-native-hook-engine.md) — the multi-source
  seam this fills (flag → settings → plugin → agent).