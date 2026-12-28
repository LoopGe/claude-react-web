# Agent Note: Panel settings primitives and the session-settings write entry

Status: implemented

## Problem

The memory plugin's three per-session settings (auto-memory, directory,
background consolidation) were declared in `contributes.sessionSettings` and
rendered generically in Session Settings → General, while the same plugin owns
a `session.side` Memory page that only showed the read-only audit list. The
controls lived in a different surface from the state they configure, and
users looked for them in the Memory page.

Moving the rows into the Memory page was not a JSX move. The plugin API 2.10
panel tree kit had no settings controls (no switch, text input, reset link or
settings row/group), `PluginPanelViewContext` carried no session-settings
values, the client host API had no write path for session settings, and
`contributes.sessionSettings` had no way to say "my panel renders this, not
Settings → General". Adding a memory-specific escape hatch would have broken
the host-owns-UI / plugin-owns-policy split and left other plugins unable to
render their declared settings in their own panels.

## Decision

Plugin API **2.12.0** adds a generic, host-rendered settings surface for plugin
panels and lets a declared session-settings section opt out of General:

- **`host.ui` settings primitives** (panel-only, same renderer and
  `.settings-*` host vocabulary as Session Settings):
  `settingsGroup({ title, description?, children })`,
  `settingsRow({ title, hint?, stack?, children })`,
  `switch({ checked, label, onChange, disabled?, focusId? })`,
  `textField({ value, label, placeholder?, onCommit, disabled?, focusId? })`
  (commit on blur/Enter, cancel on Escape, host-synced draft via
  `useSyncedCommitDraft`), and `linkButton({ label, onClick, disabled?,
  focusId? })` (reset-link styling). The builders mirror the published SDK
  types in `src/app-plugins/panel-ui-builders.ts` (compile-time parity) and
  `packages/plugin-testkit`'s `createTestPanelUiKit`.
- **Live read context.** `PluginPanelViewContext` gains
  `sessionSettings` (effective: schema defaults + explicit overrides),
  `explicitSessionSettings` (explicit overrides only) and
  `sessionSettingsEditable` (`session.running && !session.terminated`). The
  host derives them in `PluginPanelViewMount` from
  `usePluginRegistry().get(pluginId).contributions.sessionSettings` and the
  session's `pluginSettings`, gates on `enabled && compatible`, and re-renders
  the retained view when the values change (the server's `session-update`
  broadcast updates the session). Suppressed contributions (a shadowed memory
  provider) arrive as `[]`, so the settings getters are absent and the panel
  hides its group. `registerPanel` DOM mounts keep their existing context.
- **Plugin-scoped write entry.** `PluginClientHostApi.updateSessionSettings(
  sessionId, patch)` POSTs the existing
  `/api/sessions/:id/plugin-settings/:pluginId` route with the calling
  plugin's own `pluginId`; `null` clears one key back to the schema default.
  Validation, the `opLock`, the active memory provider's `resolve` check,
  persistence and broadcast stay in `SessionManager.setPluginSessionSettings`.
  The host API throws an `Error` carrying the server message on rejection.
- **Manifest placement.** `contributes.sessionSettings[]` accepts
  `location?: 'settings' | 'panel'` (default `'settings'`). `panel` means the
  plugin's own panel renders the rows; `PluginSessionSettingsSections` omits
  it from General. Validation, defaults, `SessionCommandContext.sessionSettings`,
  migration and shadowed-provider suppression are unchanged — they still read
  every declared section.
- **Memory plugin.** `plugins/memory` declares `location: 'panel'`, requires
  `^2.12.0` and renders its settings group in the Memory side-panel page from
  its own manifest `contributes.sessionSettings` schema (labels, descriptions,
  placeholders, defaults and keys come from the bundled manifest JSON via the
  existing `localizedText` helper), using the new primitives, live context
  values and `host.updateSessionSettings`. It keeps a local busy flag, disables
  controls when `sessionSettingsEditable` is false, shows a reset link for
  explicit values, and toasts failures via `services.notify`. The audit list is
  unchanged. `plugins/memory/dist/client.mjs` is rebuilt and committed.
- **Version.** `PLUGIN_API_VERSION` / `HOST_PLUGIN_API_VERSION` are `2.12.0`
  (`packages/plugin-api` and `packages/plugin-testkit` versions match). A 2.12
  host still accepts older `^2.x` manifests; the memory plugin's `^2.12.0`
  range makes a pre-2.12 host report it incompatible instead of showing a
  half-working panel.

## Alternatives considered

**Hardcode the three rows in `plugins/memory/src/client.ts`.** Cheapest, but
duplicates the manifest schema (keys, types, defaults, localized titles and
descriptions) in the client bundle and can drift from the validated schema.
The panel instead imports its own manifest JSON at build time, so the schema
stays single-source.

**Add a host-rendered `ui.sessionSettingsSection` node instead of primitives +
write entry.** Would duplicate zero code, but the user asked for reusable
panel primitives and a write entry so any plugin panel can render settings;
a single high-level node would not cover custom layouts and would keep
settings UI out of the public panel kit. The primitive route composes the same
host components and CSS.

**Extend `sessionRpc` with a write op or expose a server-side settings writer
on `PluginCtx`.** A plugin-defined RPC write would need a host setter in the
plugin service context and a second path to validation. Reusing the existing
host REST route through a plugin-scoped client method keeps one validation
path (`validatePluginSessionSettingsPatch` + provider `resolve`) and one
persistence/broadcast flow.

**Put a private `hiddenInSettings` flag on memory's section.** `location` is a
generic placement hint on any `sessionSettings` contribution, matching the
existing `location` vocabulary on `contributes.panels`.

**Also add an enum `select` primitive.** No panel consumer exists today; the
memory settings are boolean/string. The gap is documented in
`docs/plugin-api/panel-ui.md`; the General renderer still supports enum.

**Extend the DOM `registerPanel` context with live settings.** DOM mounts
remount on dependency changes, so live settings getters belong to the tree
view context. DOM panels can still call `host.updateSessionSettings`; the
memory panel is a view.

## Verification

- `panel-ui.test.tsx` covers the five new node renderers (row layout/stack/
  inline hint link, switch, text-field commit/cancel/sync, link button).
- `PluginPanelHost.test.tsx` covers deriving `sessionSettings` /
  `explicitSessionSettings` / `sessionSettingsEditable` from the registry and
  `pluginSettings`, live re-render without recreating the view, and absence
  when the plugin is disabled.
- `plugin-api.test.ts` covers the `updateSessionSettings` URL, body and error
  parsing.
- `plugins/memory/src/client.test.ts` covers the manifest-driven settings
  group, patch writes for toggles/text/reset, disabled non-editable state,
  hiding without `sessionSettings`, and the error toast;
  `memory-panel.render.test.tsx` drives the real view through the host
  renderer and clicks the controls.
- `PluginSessionSettings.test.tsx` confirms `location: 'panel'` sections are
  omitted from General; `manifest-validator.test.ts` covers valid/invalid
  `location` and the 2.12 engine gate; `plugins/memory/src/manifest.test.ts`
  pins `^2.12.0` and `location: 'panel'`.

## Consequences

- The memory controls now live next to the Memory audit list and disappear
  with the plugin/shadowed provider exactly as the General rows did; the
  General tab keeps rendering other plugins' declared settings unchanged.
- Plugin panels can build settings-style UI with host components (design
  language, focus restore, accessible switch/text semantics, synced drafts)
  without owning DOM/CSS, and any future `sessionSettings` contributor can
  choose `location: 'panel'`.
- Settings writes from a panel go through the host REST route, so a panel
  write looks identical to a General-tab write (validation, provider resolve,
  broadcast, persistence); the plugin cannot write another plugin's settings
  through the host API, and the full-trust plugin model is unchanged.
- The client bundle of the memory plugin inlines its manifest JSON (small,
  build-time) and requires a 2.12 host; older hosts mark it incompatible.
- Enum settings still need a select primitive before a plugin can move an enum
  section into its panel; documented as a deliberate gap.

## Related

- [Auto-memory as a bundled App Plugin](2026-12-18-auto-memory-as-plugin.md)
  — introduced `contributes.sessionSettings` and moved the audit list to the
  plugin's `session.side` page; this decision moves the settings rows there
  too.
- [Host-rendered panel tree UI kit](2026-12-26-plugin-panel-ui-kit.md) —
  the 2.10 tree API these primitives extend.
- [Plugin panel state stream](2026-12-26-plugin-panel-state-stream.md) —
  sibling panel-scoped capability.
- [Client UI contract](../../../../docs/plugin-api/client-ui.md),
  [panel UI contract](../../../../docs/plugin-api/panel-ui.md),
  [manifest contract](../../../../docs/plugin-api/manifest.md) — published
  shapes and version notes.
