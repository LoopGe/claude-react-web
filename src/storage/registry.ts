// Client-side web storage registry.
//
// Single inventory of every localStorage / sessionStorage key the browser
// client reads or writes: its area, whether it is a literal key or a prefix
// (per-session / per-tab records), its reset group, and whether it is a
// legacy key kept registered only so reset / cleanup still sees it.
//
// Why a registry: keys used to be declared at their owning module, which made
// the reset path (`useResetConfig.ts`) re-import a hand-written list from
// seven files and keep retired keys as inline literals. Key literals now live
// here (owners re-export their named constant so call sites and tests keep
// their old import path); reset groups are derived from the entries and a
// guard test keeps raw storage access confined to the allowlisted adapters
// in `src/storage/access.ts`.
//
// Existing key strings are intentionally NOT renamed: persisted user data
// and many tests address them directly. New keys should use the `crw.` prefix.

export type StorageArea = 'local' | 'session'
export type StorageResetGroup = 'appearance' | 'drafts'

export interface StorageKeyEntry {
  /** Literal key, or prefix (must end with ':' or '.') when kind is 'prefix'. */
  readonly key: string
  readonly area: StorageArea
  readonly kind: 'key' | 'prefix'
  /** Browser-reset bucket the entry is cleared with (`useResetConfig`). */
  readonly resetGroup?: StorageResetGroup
  /** No active reader/writer: kept registered so reset / sweeps still see it. */
  readonly legacy?: boolean
}

const entries = {
  // ── Appearance & layout (local) ──────────────────────────────────────
  theme: { key: 'claude-react-web:theme', area: 'local', kind: 'key', resetGroup: 'appearance' },
  skin: { key: 'claude-react-web:skin', area: 'local', kind: 'key', resetGroup: 'appearance' },
  contrast: { key: 'claude-react-web:contrast', area: 'local', kind: 'key', resetGroup: 'appearance' },
  accentColor: { key: 'claude-react-web:accent-color', area: 'local', kind: 'key', resetGroup: 'appearance' },
  recentColors: { key: 'claude-react-web:recent-colors', area: 'local', kind: 'key', resetGroup: 'appearance' },
  sidebarWidth: { key: 'claude-react-web:sidebar-width', area: 'local', kind: 'key', resetGroup: 'appearance' },
  sidebarMinPx: { key: 'claude-react-web:sidebar-min-px', area: 'local', kind: 'key', resetGroup: 'appearance' },
  sidebarMaxPx: { key: 'claude-react-web:sidebar-max-px', area: 'local', kind: 'key', resetGroup: 'appearance' },
  // Retired multi-column layout keys: still cleared by "reset appearance".
  panelRatios: { key: 'claude-react-web:panel-col-ratios', area: 'local', kind: 'key', resetGroup: 'appearance', legacy: true },
  panelMinRatio: { key: 'claude-react-web:panel-min-ratio', area: 'local', kind: 'key', resetGroup: 'appearance', legacy: true },
  // Retired per-session accent key: still cleared by "reset appearance".
  sessionColors: { key: 'claude-react-web:session-colors', area: 'local', kind: 'key', resetGroup: 'appearance', legacy: true },
  // Not part of the appearance reset bucket today (kept behaviour-identical).
  transparency: { key: 'claude-react-web:transparency', area: 'local', kind: 'key' },
  background: { key: 'claude-react-web:background', area: 'local', kind: 'key' },
  sidebarCollapsed: { key: 'claude-react-web:sidebar-collapsed', area: 'local', kind: 'key' },
  sidePanelOpen: { key: 'crw.side-panel.open', area: 'local', kind: 'key' },
  sidePanelWidth: { key: 'crw.side-panel.width', area: 'local', kind: 'key' },

  // ── Preferences & local state (local) ────────────────────────────────
  updateNagDismissed: { key: 'claude-react-web:update-nag-dismissed-version', area: 'local', kind: 'key', resetGroup: 'appearance' },
  lastSeenTurn: { key: 'claude-react-web:last-seen-turn', area: 'local', kind: 'key', resetGroup: 'appearance' },
  teamLastReadSeq: { key: 'claude-react-web:team-last-read-seq', area: 'local', kind: 'key', resetGroup: 'appearance' },
  recentModels: { key: 'claude-react-web:recent-models', area: 'local', kind: 'key' },
  recentModelsCap: { key: 'claude-react-web:recent-models-cap', area: 'local', kind: 'key' },
  recentCwds: { key: 'claude-react-web:recent-cwds', area: 'local', kind: 'key' },
  recentCwdsCap: { key: 'claude-react-web:recent-cwds-cap', area: 'local', kind: 'key' },
  newSessionAutoCompactWindow: { key: 'claude-react-web:new-session-auto-compact-window', area: 'local', kind: 'key' },
  notificationsEnabled: { key: 'claude-react-web:notifications-enabled', area: 'local', kind: 'key' },
  notificationSoundEnabled: { key: 'claude-react-web:notification-sound-enabled', area: 'local', kind: 'key' },
  inputHistory: { key: 'claude-react-web:input-history', area: 'local', kind: 'key' },
  activeLocale: { key: 'crw.locale.active', area: 'local', kind: 'key' },

  // ── Per-session / per-tab records (local) ────────────────────────────
  resourcePane: { key: 'crw.resource-pane.v1.', area: 'local', kind: 'prefix' },
  browserTabs: { key: 'crw.browser-tabs.v1', area: 'local', kind: 'key' },
  terminalBinding: { key: 'crw.terminal.binding.', area: 'local', kind: 'prefix' },
  todo: { key: 'claude-react-web:todo:', area: 'local', kind: 'prefix' },
  monitor: { key: 'claude-react-web:monitor:', area: 'local', kind: 'prefix' },
  easterEggHi: { key: 'crw_easter_egg_hi', area: 'local', kind: 'key' },
  easterEggMuted: { key: 'crw_easter_egg_muted', area: 'local', kind: 'key' },

  // ── Composer drafts (session) ────────────────────────────────────────
  draft: { key: 'claude-react-web:draft:', area: 'session', kind: 'prefix', resetGroup: 'drafts' },
  draftBodies: { key: 'claude-react-web:draft-bodies:', area: 'session', kind: 'prefix', resetGroup: 'drafts' },
  draftQuotes: { key: 'claude-react-web:draft-quotes:', area: 'session', kind: 'prefix', resetGroup: 'drafts' },
  fileDrafts: { key: 'claude-react-web:file-drafts:', area: 'session', kind: 'prefix' },
  contextView: { key: 'crw.context-view.', area: 'session', kind: 'prefix' },

  // ── Dev / debug keys (never cleared by user reset) ───────────────────
  scrollDebug: { key: 'crw:debug:scroll', area: 'local', kind: 'key' },
  toolStatusDebug: { key: 'crw:debug:toolstatus', area: 'local', kind: 'key' },
  wsLog: { key: 'crw:ws-log', area: 'local', kind: 'key' },
  devTraceRecordOptions: { key: 'crw:dev-trace-record-options:v1', area: 'local', kind: 'key' },
  followDebounceMs: { key: 'claude-react-web:follow-debounce-ms', area: 'local', kind: 'key' },

  // ── Legacy / migration-only keys ─────────────────────────────────────
  composerSnippetsLegacy: { key: 'composer-snippets', area: 'local', kind: 'key', legacy: true },
  uiStateGroups: { key: 'claude-react-web:session-groups', area: 'local', kind: 'key', legacy: true },
  uiStateOrder: { key: 'claude-react-web:session-order', area: 'local', kind: 'key', legacy: true },
  uiStateCollapsed: { key: 'claude-react-web:collapsed-groups', area: 'local', kind: 'key', legacy: true },
  transcriptCacheLegacy: { key: 'claude-web-session:', area: 'local', kind: 'prefix', legacy: true },
} as const satisfies Record<string, StorageKeyEntry>

export type StorageEntryId = keyof typeof entries

export const STORAGE_ENTRIES: Readonly<Record<StorageEntryId, StorageKeyEntry>> = entries

/** Every entry in the registry (typed view for tests / inventory tools). */
export function allStorageEntries(): readonly StorageKeyEntry[] {
  return Object.values(entries)
}

/** Literal keys cleared by a browser reset group (localStorage). */
export function storageKeysForGroup(group: StorageResetGroup): string[] {
  return allStorageEntries()
    .filter((entry) => entry.area === 'local' && entry.kind === 'key' && entry.resetGroup === group)
    .map((entry) => entry.key)
}

/** Key prefixes cleared by a browser reset group (sessionStorage). */
export function storagePrefixesForGroup(group: StorageResetGroup): string[] {
  return allStorageEntries()
    .filter((entry) => entry.area === 'session' && entry.kind === 'prefix' && entry.resetGroup === group)
    .map((entry) => entry.key)
}

// ── Key constants (the single source; owner modules re-export them) ─────

export const THEME_KEY = entries.theme.key
export const SKIN_KEY = entries.skin.key
export const CONTRAST_KEY = entries.contrast.key
export const TRANSPARENCY_KEY = entries.transparency.key
export const ACCENT_COLOR_KEY = entries.accentColor.key
export const RECENT_COLORS_KEY = entries.recentColors.key
export const BACKGROUND_KEY = entries.background.key
export const SIDEBAR_WIDTH_KEY = entries.sidebarWidth.key
export const SIDEBAR_COLLAPSED_KEY = entries.sidebarCollapsed.key
export const SIDEBAR_MIN_KEY = entries.sidebarMinPx.key
export const SIDEBAR_MAX_KEY = entries.sidebarMaxPx.key
export const PANEL_RATIOS_KEY = entries.panelRatios.key
export const PANEL_MIN_RATIO_KEY = entries.panelMinRatio.key
export const LAST_SEEN_TURN_KEY = entries.lastSeenTurn.key
export const TEAM_LAST_READ_SEQ_KEY = entries.teamLastReadSeq.key
export const SIDE_PANEL_OPEN_KEY = entries.sidePanelOpen.key
export const SIDE_PANEL_WIDTH_KEY = entries.sidePanelWidth.key
export const NAG_DISMISS_STORAGE_KEY = entries.updateNagDismissed.key
export const RECENT_MODELS_KEY = entries.recentModels.key
export const RECENT_MODELS_CAP_KEY = entries.recentModelsCap.key
export const RECENT_CWDS_KEY = entries.recentCwds.key
export const RECENT_CWDS_CAP_KEY = entries.recentCwdsCap.key
export const NEW_SESSION_AUTO_COMPACT_WINDOW_KEY = entries.newSessionAutoCompactWindow.key
export const NOTIFICATIONS_ENABLED_KEY = entries.notificationsEnabled.key
export const NOTIFICATION_SOUND_ENABLED_KEY = entries.notificationSoundEnabled.key
export const INPUT_HISTORY_KEY = entries.inputHistory.key
export const ACTIVE_LOCALE_KEY = entries.activeLocale.key
export const RESOURCE_PANE_KEY_PREFIX = entries.resourcePane.key
export const BROWSER_TABS_STORAGE_KEY = entries.browserTabs.key
export const TERMINAL_BINDING_KEY_PREFIX = entries.terminalBinding.key
export const TODO_STORAGE_PREFIX = entries.todo.key
export const MONITOR_STORAGE_PREFIX = entries.monitor.key
export const EASTER_EGG_HI_KEY = entries.easterEggHi.key
export const EASTER_EGG_MUTE_KEY = entries.easterEggMuted.key
export const DRAFT_KEY_PREFIX = entries.draft.key
export const DRAFT_BODIES_KEY_PREFIX = entries.draftBodies.key
export const DRAFT_QUOTES_KEY_PREFIX = entries.draftQuotes.key
export const FILE_DRAFT_KEY_PREFIX = entries.fileDrafts.key
export const CONTEXT_VIEW_STORAGE_PREFIX = entries.contextView.key
export const SCROLL_DEBUG_KEY = entries.scrollDebug.key
export const TOOL_STATUS_DEBUG_KEY = entries.toolStatusDebug.key
export const WS_LOG_KEY = entries.wsLog.key
export const DEV_TRACE_RECORD_OPTIONS_KEY = entries.devTraceRecordOptions.key
export const FOLLOW_DEBOUNCE_KEY = entries.followDebounceMs.key
export const LEGACY_COMPOSER_SNIPPETS_KEY = entries.composerSnippetsLegacy.key
export const LEGACY_UI_STATE_KEYS = {
  groups: entries.uiStateGroups.key,
  order: entries.uiStateOrder.key,
  collapsed: entries.uiStateCollapsed.key,
} as const
export const LEGACY_TRANSCRIPT_PREFIX = entries.transcriptCacheLegacy.key
