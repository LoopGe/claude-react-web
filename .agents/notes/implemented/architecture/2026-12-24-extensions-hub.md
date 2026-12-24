# Agent Note: Extensions hub for global capability management

Status: implemented

## Problem

Global Settings had an Extensions group holding Skills and Agents while the main-column Plugin Center already owned app plugins, connectors, MCP servers and tool servers. The same class of workspace-wide capability was split across a modal preferences dialog and a full management page. Skills and the Agents preset editor also need the main-column space more than the modal does: Skills carries a tall library/import/update surface, and the Agents editor is a list-to-editor sub-view that had to hide the settings modal's Save footer while open.

## Decision

The main-column page (internally still `PluginCenterPage` / `src/components/PluginCenter/`) is presented as **Extensions** and is the single management surface for workspace capabilities:

- Sidebar entry and page title become `Extensions` / `扩展`; the page description covers plugins, connectors, MCP servers, skills and agents. Only the presentation label changes; existing routes, component names and `activePage: 'plugins'` state stay unchanged.
- Panes are ordered `Installed · Connectors · Discover · MCP servers · Skills · Agents · Tool servers`. Tool servers stays last as diagnostics.
- `SkillsPane` (`src/components/PluginCenter/SkillsPane.tsx`) owns the global skill library and the global skill-loading policy. Because the Extensions page has no unified Save footer, `skillLoadMode` and `enabledSkills` write immediately through `PUT /api/config` (empty allowlist encoded as `null` to delete the key), re-read `/config/full`, and call `onConfigChanged`. The add-skill card and preview modal move with it; `skillAdd.*` and `skills.*` live in the `pluginCenter` namespace.
- `AgentsPane` (`src/components/PluginCenter/AgentsPane.tsx`) reads `defaults.cwd` from `GET /api/config` and renders the existing `AgentDefinitionsTab`; the preset editor's own Save/Back remain. The `agents.*` UI keys move from `settingsPanel` into `pluginCenter`.
- Global Settings drops the `Extensions` group and both leaves. `SettingsTabName`/`tabRequest` for Global Settings are deleted; the agent picker's empty-state action now opens the Extensions page on the Agents pane through a nonce-stamped `paneRequest` prop from `App`.
- Session settings keep their session-scoped Skills page unchanged. The global Agents catalog remains consumed by the new-session picker and `Persona` chip through the same `/api/presets` API.

Cross-links: [Plugin Center main panel](2026-12-17-plugin-center-main-panel.md), [i18n settings migration addendum](2026-12-03-i18n-p2-settings.md).

## Alternatives considered

**Keep Skills or Agents in Global Settings.** Rejected: it preserves the split between two management surfaces for the same class of capability, and the Agents editor keeps needing footer-hiding modal special cases while Skills loses the room its library view needs.

**Create separate sidebar pages for Skills and Agents.** Rejected: the sidebar is the session list, not a global navigation rail; adding more top-level management entries pushes session chrome aside and duplicates the main-column page layout and lifecycle rules.

**Put Skills and Agents under the Settings Extensions group as links to the main page.** Rejected: two-step navigation with stale settings tab state for no benefit; once the leaves are gone the group has no remaining members.

**Rename the internal module and `activePage` value from plugins to extensions.** Rejected as unnecessary churn: the public label is the user-visible surface, while internal names are already referenced by tests, notes and plugin docs.

## Consequences

- Global Settings is now purely app preferences and system controls (`Profiles`, `Server`, `Appearance`; `Logs`, `About`, `Performance`, `Open on phone`), and its tab navigation has two groups instead of three.
- `App.tsx` has a new `pluginCenterPaneRequest` state; opening Extensions normally clears it so a pending Agents deep-link cannot leak into a later open. The page applies a fresh request during render and resets list scroll in an effect.
- `SkillsPane` no longer shares the settings modal's Save transaction; global skill-policy edits persist immediately and notify `onConfigChanged` so `globalPrefs` stays fresh.
- The `settings` and `settingsPanel` dictionaries no longer carry skill/agent UI keys; `pluginCenter` now carries `skills.*`, `skillAdd.*` and `agents.*`.
- Tests move: `GlobalSettingsModal.skills-*` become `PluginCenter/SkillsPane.*`; Global Settings group tests assert the retired Extensions group is absent; `PluginCenterPage` tests cover the new panes and the Agents pane deep-link.
