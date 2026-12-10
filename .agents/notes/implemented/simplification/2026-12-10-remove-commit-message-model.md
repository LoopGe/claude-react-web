# Agent Note: Remove the Git commit-message model override

Status: implemented

## Problem

`commitMessageModel` was a per-profile setting for the Git panel's AI
commit-message generator: empty meant "use the session's own model", and a
model id forced a different one. In practice the default was the only choice
users made, but the knob still carried a config key, a Settings → Profiles
dropdown, a setup-wizard field, profile wire fields, POST/PUT plumbing,
web-import copying, a reset branch, and tests.

## Decision

Delete the feature end-to-end. The Git panel's generator always resolves the
session's own model, exactly like the plugin `ai.request` auxiliary call: the
target still carries the SESSION profile's endpoint and token, so a session
pinned to another profile keeps authenticating against that profile.

What is gone: `commitMessageModel` on `ProviderProfile` / `ServerConfig` /
`ConfigFile` and the legacy top-level migration fields, the `GET /profiles`
and `GET /config/full` wire fields, `POST /config/setup`, `POST`/`PUT
/profiles`, `config get`, the web-import credentials copy, the Settings →
Profiles and setup-wizard dropdowns, and the English/Chinese dictionary keys.

Existing `config.json` files keep the inert key (drop-on-read, no destructive
migration); the app-settings reset deletes it. `LEGACY_PROFILE_KEYS` no longer
treats a top-level `commitMessageModel` as a migration trigger.

## Alternatives considered

- **Keep the dropdown and only remove the wizard field**: leaves the knob and
  its API surface alive for a choice nobody makes; the settings page would
  remain the one place a dead model pin could be introduced.
- **Keep the config field for hand-edited configs**: a config-only setting
  still needs tests, import handling, and documentation, and its presence
  implies the behavior is supported.

## Consequences

- Users who had pinned a commit-message model now get messages from the
  session's own model. That is the documented default and stays overridable
  per session with the existing model picker.
- The auxiliary-model override path is now just `recapModel` plus the global
  `autoClassifierModel`; one fewer per-profile field flows through config,
  routes, and import/reset.
- Partially supersedes [Remove model groups](2026-11-25-remove-model-groups.md),
  which kept `commitMessageModel` as part of the surviving aux override path.