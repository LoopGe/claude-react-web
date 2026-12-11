# Agent Note: Remove the sensitive-path opt-in setting

Status: implemented

## Problem

The global `allowSensitivePathEdits` toggle described itself as relaxing the sensitive-path guard in `acceptEdits` and `auto` modes. After the three-preset permission UI shipped (Ask / Auto / Bypass), `acceptEdits` is no longer user-selectable, and Auto's fast path in `permission-broker` deliberately keeps the sensitive-path guard on, leaving those paths to the AI classifier. The toggle therefore no longer affected any mode a user could pick: it survived only in the legacy `acceptEdits` branch and in the auto-memory root exemption. The Settings row still described two "auto-approve modes", one of which did not exist in the picker and one of which ignored the switch.

## Decision

Remove the setting end to end: the `ConfigFile` / `ServerConfig` field and default, the load merge, `WRITABLE_CONFIG_KEYS`, the `cli config get` projection, the `/config/full` response field, the reset key list, the Settings → Server permissions section and its copy, and the `allowSensitive` parameter threaded through `accept-edits-bash.ts`, `accept-edits-powershell.ts`, and `memory-permission.ts`.

Sensitive paths (`.git/`, `.claude/`, `.vscode/`, `.idea/`, shell/git config files) always prompt unless the session is in Bypass or the user approves the request. Legacy `acceptEdits` sessions keep working, but their sensitive-path guard is now unconditionally on, as is the auto-memory root exemption's guard.

## Alternatives considered

**Keep the setting and make it apply to Auto.** Auto's fast path intentionally routes sensitive paths to the classifier instead of auto-approving them; letting the toggle skip that would weaken Auto's review boundary and contradict the classifier prompt, which already treats config and credential modifications as unsafe.

**Keep the config key and remove only the UI row.** That leaves an invisible knob in `config.json` and `cli config` whose only remaining consumer is a legacy mode users cannot select — worse than deleting it.

## Consequences

- Users who had enabled the toggle (the default was off) lose the ability to auto-approve sensitive-path edits in legacy `acceptEdits` sessions and in the memory-root exemption. Default-config behavior is unchanged.
- Existing `config.json` files may keep the now-inert key. Load ignores unknown keys, so no migration or deletion pass is needed.
- The Settings modal's Server tab is now Limits-only; `CONFIG.md` and `config.example.json` no longer document the key.
