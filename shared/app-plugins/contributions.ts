// App Plugin contribution points — the declarative surface a plugin adds to
// the host UI without running any code. Validating the manifest registers
// these; activating the subprocess only happens when a command is invoked.
//
// A contribution carries ONLY data: ids, titles, a host-icon id, a command
// id, a location, an order, and a `when` clause. Never functions, HTML, or
// React nodes. Everything dynamic comes back through the command result
// contract (command-result.ts) which the host renders.

import type { LocalizedText } from './localized-text.js'
import type { WhenLiteral } from './when.js'
import type { TranscriptRootId } from '../transcript-importers.js'
import type { PluginMentionSourceContribution } from './mention-sources.js'
import type { ContributionKind } from '../session-contributions/types.js'

/** Re-exported so manifest/UI code imports the contribution shape from the
 *  same module as every other contribution point. */
export type { PluginMentionSourceContribution }

// ── Locations ────────────────────────────────────────────────────────

export type PluginContextMenuLocation =
  | 'message.contextMenu'
  | 'message.selectionContextMenu'
  | 'message.codeBlockContextMenu'
  | 'session.contextMenu'
  | 'git.fileContextMenu'

export type PluginActionLocation = 'chat.header' | 'chat.composer' | 'sidebar.footer'

/** v1 has no iframe Views (deferred). The location union is kept for forward
 *  compatibility but no view contribution type is exported. */
export type PluginViewLocation = 'global.sidebar' | 'global.page' | 'chat.tab' | 'chat.overlay' | 'settings.plugin'

// ── Icon ─────────────────────────────────────────────────────────────
//
// Plugins reference host-provided icons by id (e.g. 'translate', 'copy') so
// the UI never loads arbitrary plugin image bytes into the trusted document.
// v1 ships a small fixed set; an unknown icon id falls back to a generic
// glyph. (Asset serving for plugin-supplied SVGs is a Phase 4 concern.)

export type PluginHostIconId = string

// ── Commands ─────────────────────────────────────────────────────────

export interface PluginCommandContribution {
  /** `<pluginId>.<name>` — must be prefixed by the plugin id. */
  id: string
  title: LocalizedText
  /** Short tooltip / aria description. */
  description?: LocalizedText
  /** Host icon id shown in palettes / menus. */
  icon?: PluginHostIconId
  /** Where this command is reachable. If omitted, the command is only
   *  reachable via the Command Palette (global). */
  category?: 'global' | 'session' | 'message' | 'message.selection' | 'git.file'
  /** Show in the Command Palette. Default true. */
  showInPalette?: boolean
  /** Opt-in for the client-safe session RPC route
   *  (`POST /api/app-plugins/:pluginId/sessions/:sessionId/rpc`): only
   *  commands carrying this flag may be invoked by that route, and the
   *  handler must return a JSON text result. Client-initiated results are
   *  data, never host-rendered command results. */
  clientData?: boolean
  when?: string
  order?: number
}

// ── Context menus ────────────────────────────────────────────────────

export interface PluginContextMenuContribution {
  /** `<pluginId>.<name>`. */
  id: string
  location: PluginContextMenuLocation
  commandId: string
  title: LocalizedText
  icon?: PluginHostIconId
  when?: string
  order?: number
}

// ── Header / composer / footer actions ───────────────────────────────

export interface PluginActionContribution {
  /** `<pluginId>.<name>`. */
  id: string
  location: PluginActionLocation
  commandId: string
  title: LocalizedText
  icon?: PluginHostIconId
  when?: string
  order?: number
}

// ── Declarative configuration ────────────────────────────────────────
//
// A restricted JSON-Schema subset the host renders into a settings form.
// Complex settings are deferred to (future) iframe Views — v1 renders only
// these primitive fields. See configuration.ts for the schema subset.

export interface PluginConfigurationProperty {
  /** `<pluginId>.<key>` — must be prefixed by the plugin id. */
  key: string
  type: 'string' | 'number' | 'boolean' | 'enum' | 'array'
  title: LocalizedText
  description?: LocalizedText
  default?: unknown
  /** For `enum`: the selectable values. */
  enum?: Array<string | number>
  /** For `array`: element type (string only in v1). */
  items?: 'string'
  /** For `string`/`array`: max length / max item count. */
  maxLength?: number
}

export interface PluginConfigurationContribution {
  properties: PluginConfigurationProperty[]
}

// ── Status indicator override ────────────────────────────────────────
//
// A declarative UI override: the plugin provides an image (GIF/SVG/PNG)
// that the host renders INSTEAD OF the default "working..." indicator when
// the `when` clause holds. The image is served via
// GET /api/app-plugins/:id/assets/<asset>. No iframe, no subprocess —
// pure declarative replacement. This is the first substitutive (vs
// additive) contribution point.

export interface PluginStatusIndicatorContribution {
  /** `<pluginId>.<name>` — must be prefixed by the plugin id. */
  id: string
  /** Relative path to the image under the plugin dir (GIF/SVG/PNG/WEBP).
   *  Validated via validateRelativePath (no .. / absolute / symlink). */
  asset: string
  /** When clause, e.g. "session.working == true". */
  when?: string
  order?: number
}

// ── Widgets ────────────────────────────────────────────────────────────
//
// A data-driven live widget: the plugin pushes JSON payloads (via the
// `app.event` RPC notification) and the host renders them with a built-in
// renderer (`kind`). The plugin never ships DOM — this keeps the v1
// "declarative contributions" contract intact while enabling live data.

export type PluginWidgetLocation = 'global.bottomLeft'
export type PluginWidgetKind = 'stat-grid'

export interface PluginWidgetContribution {
  /** `<pluginId>.<name>` — must be prefixed by the plugin id. */
  id: string
  location: PluginWidgetLocation
  /** Host renderer key. v1 ships 'stat-grid'. */
  kind: PluginWidgetKind
  title?: LocalizedText
  when?: string
  order?: number
}

// ── v2: panels, header chips, settings pages, transcript importers ───
//
// These points need the v2 client runtime (`runtime.client`): the plugin
// ships prebuilt UI instead of returning command results. Following the
// manifest-v2 contract, ids here are PLUGIN-LOCAL (`git`), and the resolver
// qualifies them to `<pluginId>.<id>` so the host registry stays unique.

/** Where a panel renders.
 *  - `chat.overlay`: an overlay over the session's chat (the default).
 *  - `session.side`: a page of the session's side panel on wide viewports
 *    (`crw-resource://plugin/<pluginId>/<panelId>`, opened from the `+`
 *    menu); narrow viewports, which have no side panel, fall back to the
 *    overlay. Since plugin API 2.2.0. */
export type PluginPanelLocation = 'chat.overlay' | 'session.side'

/** A session panel (GitPanel-class). The host owns overlay mutual exclusion,
 *  side-panel placement and the shortcut registry; the plugin only
 *  contributes the surface it renders inside `runtime.client`. */
export interface PluginPanelContribution {
  /** Local id, e.g. `git` → registered as `<pluginId>.git`. */
  id: string
  title: LocalizedText
  icon?: PluginHostIconId
  /** Default `chat.overlay`. */
  location?: PluginPanelLocation
  when?: string
  order?: number
}

/** An always-visible header chip that opens one of the plugin's panels. */
export interface PluginHeaderChipContribution {
  /** Local id, e.g. `git` → registered as `<pluginId>.git`. */
  id: string
  title: LocalizedText
  /** Local id of a panel declared by THIS plugin. */
  panelId: string
  icon?: PluginHostIconId
  when?: string
  order?: number
}

/** A small glyph shown on sidebar session rows while the plugin marks that
 *  session (runtime state via `ctx.sessionBadges.set/clear`). */
export interface PluginSessionBadgeContribution {
  /** Local id, e.g. `feishu` → qualified as `<pluginId>.<id>`. */
  id: string
  /** Accessible label + hover tooltip (localized). */
  title: LocalizedText
  /** Optional relative asset path under the plugin dir, served by the plugin
   *  asset route (`/api/app-plugins/:id/assets/*`); omitted → dot fallback. */
  icon?: string
  /** Sort order among badges on one session row (lower first; default 1000). */
  order?: number
}

/** A resumable-source provider: the plugin lists external sessions and the
 *  core converts + validates + writes (the plugin never writes session logs). */
export interface PluginTranscriptImporterContribution {
  /** Local id, e.g. `claude-cli` → registered as `<pluginId>.claude-cli`. */
  id: string
  /** Row label in the resume picker, e.g. "Claude CLI". */
  title: LocalizedText
  description?: LocalizedText
  icon?: PluginHostIconId
  when?: string
  order?: number
  /** Diagnostic format identity, e.g. `claude-cli`. */
  format: string
  /** Host catalog roots this importer may walk. Never filesystem paths. */
  roots: TranscriptRootId[]
  /** Register this importer as a resume-adoption candidate. */
  adoptOnResume?: boolean
}

/** A source of instruction files for the native provider's system prompt
 *  (e.g. a CLAUDE.md chain). Server-only: the plugin registers a `read`
 *  handler through `ctx.memory.register`; the host merges and time-boxes. */
export interface PluginMemorySourceContribution {
  /** Local id, e.g. `claude-md` → registered as `<pluginId>.claude-md`. */
  id: string
  title: LocalizedText
  description?: LocalizedText
}

/** A plugin-provided READ-ONLY memory store root. The plugin resolves the
 *  directory for a session cwd; the memory provider's audit surface lists it
 *  (or the host's fallback audit) and the host never grants a write exemption
 *  inside it. */
export interface PluginMemoryStoreContribution {
  /** Local id, e.g. `claude` → registered as `<pluginId>.claude`. */
  id: string
  title: LocalizedText
  description?: LocalizedText
}

/** A plugin that owns the session auto-memory loop (store/index, prompt
 *  section, recall, consolidation). Singular per plugin; the handler registers
 *  through `ctx.memoryProvider` and the host picks ONE active provider by
 *  priority (lower wins, tie-break by plugin id). */
export interface PluginMemoryProviderContribution {
  /** Local id, e.g. `auto-memory` → registered as `<pluginId>.auto-memory`. */
  id: string
  title: LocalizedText
  description?: LocalizedText
  /** Lower wins when several enabled plugins register a provider. Default 1000. */
  priority?: number
}

export interface PluginSessionSettingsProperty {
  /** Plugin-local key inside the declaring plugin's session-settings map. */
  key: string
  type: 'boolean' | 'string' | 'enum'
  title: LocalizedText
  description?: LocalizedText
  placeholder?: LocalizedText
  default?: boolean | string
  /** Allowed values for type `enum` (non-empty unique strings). */
  enum?: string[]
}

/** A per-session settings section the host renders from a plugin declaration.
 *  Values persist per session under the plugin id. */
export interface PluginSessionSettingsContribution {
  /** Local id, e.g. `memory` → `<pluginId>.memory`. */
  id: string
  title: LocalizedText
  description?: LocalizedText
  /** Where the section is rendered. `settings` (default) = Session Settings →
   *  General; `panel` = the plugin's own panel renders it via `host.ui`
   *  settings primitives and Session Settings omits it. The schema still
   *  drives validation, defaults and `SessionCommandContext.sessionSettings`. */
  location?: 'settings' | 'panel'
  properties: PluginSessionSettingsProperty[]
}

/** A per-plugin configuration page rendered by the host inside the Plugin
 *  Center (code, not the declarative `configuration` form). */
export interface PluginSettingsPageContribution {
  /** Local id, e.g. `settings` → registered as `<pluginId>.settings`. */
  id: string
  title: LocalizedText
  description?: LocalizedText
  icon?: PluginHostIconId
  order?: number
}

/** An in-process MCP tool server contributed by a service plugin. `id` is a
 *  global MCP server name, not a UI local id: bundled plugins may keep a short
 *  name (git-tools) for FQN compatibility, third-party plugins must prefix it
 *  with their publisher/plugin scope. */
export interface PluginToolServerContribution {
  id: string
  title: LocalizedText
  description?: LocalizedText
  defaultEnabled: boolean
  requiresCwd: boolean
}

/** A family of session-contribution sources a service plugin may register
 *  through `ctx.contributions`. The manifest declares the kinds and trust-
 *  relevant priority once; every registered source id must be prefixed with
 *  `<pluginId>:<familyId>:`, and the host composes with the declared kinds
 *  (a source cannot widen them). */
export interface PluginContributionSourceContribution {
  /** Local id, e.g. `marketplace` → resolved as `<pluginId>.marketplace`. */
  id: string
  title: LocalizedText
  description?: LocalizedText
  /** Kinds sources under this family may emit. */
  kinds: ContributionKind[]
  /** Collision priority; lower wins. Defaults to 1000 (third-party). */
  priority?: number
}

/** Marks an App Plugin as a connector: a plugin that connects the host to one
 *  third-party service through a host-managed MCP server (OAuth) or a vendor
 *  CLI. Static metadata only — the account and its operations are registered
 *  at activation through `ctx.mcpServers` / `ctx.cliAccounts`, and the Plugin
 *  Center catalogs and renders this plugin from this declaration. */
export interface PluginConnectorContribution {
  kind: 'mcp' | 'cli'
  /** Optional display overrides; default to the manifest name/description. */
  title?: LocalizedText
  description?: LocalizedText
  /** Optional relative asset path under the plugin dir (same serving rules as
   *  status indicator assets). */
  icon?: string
}

// ── Aggregate ────────────────────────────────────────────────────────

export interface PluginContributions {
  commands?: PluginCommandContribution[]
  contextMenus?: PluginContextMenuContribution[]
  actions?: PluginActionContribution[]
  configuration?: PluginConfigurationContribution
  statusIndicators?: PluginStatusIndicatorContribution[]
  widgets?: PluginWidgetContribution[]
  /** Extra `@<prefix><id>` mention families the plugin resolves itself
   *  (phase 5.3). Declarative only: the prefix and title live here, the
   *  candidates/resolution cross the RPC boundary. */
  mentionSources?: PluginMentionSourceContribution[]
  panels?: PluginPanelContribution[]
  headerChips?: PluginHeaderChipContribution[]
  sessionBadges?: PluginSessionBadgeContribution[]
  transcriptImporters?: PluginTranscriptImporterContribution[]
  memorySources?: PluginMemorySourceContribution[]
  memoryStores?: PluginMemoryStoreContribution[]
  memoryProvider?: PluginMemoryProviderContribution
  sessionSettings?: PluginSessionSettingsContribution[]
  settingsPages?: PluginSettingsPageContribution[]
  toolServers?: PluginToolServerContribution[]
  contributionSources?: PluginContributionSourceContribution[]
  connector?: PluginConnectorContribution
}

/** A plugin's contributions after manifest validation, with `when` clauses
 *  pre-compiled. Unknown contribution locations / categories are dropped at
 *  validation time and reported as diagnostics, not stored. */
export interface ResolvedPluginContributions {
  commands: PluginCommandContribution[]
  contextMenus: PluginContextMenuContribution[]
  actions: PluginActionContribution[]
  configuration: PluginConfigurationContribution
  statusIndicators: PluginStatusIndicatorContribution[]
  widgets: PluginWidgetContribution[]
  mentionSources: PluginMentionSourceContribution[]
  /** v2 points, ids qualified to `<pluginId>.<local>`. */
  panels: PluginPanelContribution[]
  headerChips: PluginHeaderChipContribution[]
  sessionBadges: PluginSessionBadgeContribution[]
  transcriptImporters: PluginTranscriptImporterContribution[]
  memorySources: PluginMemorySourceContribution[]
  memoryStores: PluginMemoryStoreContribution[]
  /** Present only when the manifest declares `contributes.memoryProvider`;
   *  `id` is qualified to `<pluginId>.<local>`. */
  memoryProvider?: PluginMemoryProviderContribution
  sessionSettings: PluginSessionSettingsContribution[]
  settingsPages: PluginSettingsPageContribution[]
  toolServers: PluginToolServerContribution[]
  contributionSources: PluginContributionSourceContribution[]
  /** Present only when the manifest declares `contributes.connector`. */
  connector?: PluginConnectorContribution
  /** Contribution-level diagnostics (unknown location, duplicate id, etc.)
   *  that did not block registration. Surfaced in the management UI. */
  diagnostics: string[]
}

/** Context keys the host publishes for `when` evaluation, keyed by the
 *  location the contribution lives in. The host merges these into a single
 *  WhenContext before filtering. Re-exported here so adapters and the client
 *  agree on the key vocabulary. */
export type WhenContextKey =
  | 'plugin.enabled'
  | 'workspace.trusted'
  | 'session.active'
  | 'session.working'
  | 'session.provider'
  | 'message.hasSelection'
  | 'message.selectionLength'
  | 'message.contentType'
  | 'git.isRepo'
  | 'git.dirty'
  | 'theme'

export type WhenContextMap = Record<WhenContextKey, WhenLiteral | undefined>
