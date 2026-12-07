// Top-level layout: left sidebar (sessions), center pane with up to 3
// Chat panels side-by-side. Session Settings now renders as a per-panel
// overlay (inside ChatPanel) rather than a right drawer — see below.

import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { SessionList } from './components/SessionList'
import { SessionNavStrip, SessionNavTabGhost, SessionNavChipGhost } from './components/SessionNavStrip'
import { SessionContextMenu } from './components/session-list/SessionContextMenu'
import { buildGroupContextMenuItems, type GroupDeleteHandler, type GroupMenuDialogs } from './components/session-list/groupMenuItems'
import { ContextMenu } from './components/ContextMenu'
import type { SessionDeleteHandler, SessionDeleteOptions } from './components/session-delete-menu'
import { closeAllContextMenus } from './hooks/floating-surface-registry'
import { DialogHosts } from './components/DialogHosts'
import { HoverHint } from './components/HoverHint'
import { useDialogHosts } from './hooks/useDialogHosts'
import { sidebarMoveTarget } from './utils/sidebar-move'
import { PANEL_CACHE_EXTRA, evictFromCache, ghostableIds, mergeOpenIntoCache, renderedPanelIds, scrollerSnapshot, type PanelScrollSnapshot } from './utils/panel-cache'
import { SessionDeleteQueue } from './utils/session-delete-queue'
import { isSetupRequiredError, notifySetupRequired, SETUP_REQUIRED_EVENT } from './setup-required'
import { shouldRunBackgroundShortcut } from './utils/task-actions'
import { ChatPanel } from './components/ChatPanel'
import { PanelSlot } from './components/PanelSlot'
import { SessionCard } from './components/session-list/SessionCard'
import { api } from './hooks/useApi'
import { ImageViewerProvider } from './hooks/useImageViewer'
import { sessionTitleOrFallback } from './utils/session-title'
import {
  motionSuppressed,
  setAppMotionOff,
  useOsPrefersReducedMotion,
} from './utils/reduced-motion'
import { DndContext, pointerWithin, rectIntersection, useDroppable, type Collision, type CollisionDetection, type DragEndEvent, type DragMoveEvent, type DragOverEvent, type DragStartEvent, type UniqueIdentifier } from '@dnd-kit/core'
import { useAppDndSensors } from './dnd/sensors'
import type { ActiveDragInfo, DragPayload, PanelGhostSnapshot } from './dnd/payload'
import { collisionDataOf, collisionPayloadOf, dndData, dndExtraOf, dndPayloadOf } from './dnd/payload'
import { DragGhost } from './dnd/DragGhost'
import { DragOverlayPortal } from './dnd/DragOverlayPortal'
import { ActiveDragContext } from './dnd/active-drag'
import { useIsMobile } from './hooks/useIsMobile'
import { useSwipeToClose } from './hooks/useSwipeToClose'
import { useVisualViewportHeight } from './hooks/useVisualViewportHeight'
import { useKeyboardShortcuts, type Shortcut } from './hooks/useKeyboardShortcuts'
import { useHeldModifiers } from './hooks/useHeldModifiers'
import { useLocalStorage } from './hooks/useLocalStorage'
import { useComposerSnippets } from './hooks/useComposerSnippets'
import { nextPanelShowEpoch } from './components/panel-transition'
import { useSidebarResize } from './hooks/useSidebarResize'
import { useExitRetention, STRIP_EXIT_WINDOW_MS } from './hooks/useExitRetention'
import { useSessionNotifications } from './hooks/useSessionNotifications'
import { useClientDebug } from './hooks/useClientDebug'
import { useSessionUrl } from './hooks/useSessionUrl'
import { registerSW } from './sw-register'
import { useTheme } from './hooks/useTheme'
import { useBackground } from './hooks/useBackground'
import { useToast } from './hooks/useToast'
import { useWsHub } from './hooks/useWsHub'
import { useT } from './i18n/useT'
import { useLocalizedText } from './i18n/localizedText'
import { useResourcePaneStore } from './resources/context'
import { ResourcePreviewButton } from './resources/ResourcePreviewButton'
import { usePluginRegistry } from './app-plugins/usePluginRegistry'
import { usePluginCommands } from './app-plugins/usePluginCommands'
import { SidebarPluginFooter } from './app-plugins/SidebarPluginFooter'
import { buildWhenContext, whenHolds } from './app-plugins/when'
import type { PaletteItem } from './components/CommandPalette'
import type { WsServerFrame } from './ws-types'
import type { MessageSearchHit } from '../shared/search-results'
import { DEFAULT_NEW_SESSION_PERMISSION_MODE } from '../shared/permission-modes'
import { createMessageJumpTarget, type MessageJumpTarget } from '../shared/message-jump'
import type { NewSessionForm, McpServerConfigMeta, PermissionMode, SessionInfo, SessionGroup, SidebarSection } from './types'
import type { ClearSessionOptions } from './local-commands'
import { PERMISSION_MODE_CYCLE } from './types'
import { ACCENT_COLORS } from './theme'
import { AppearancePanel } from './components/AppearancePanel'
import { DevTraceButton } from './components/DevTraceButton'
import { ProfileSwitcher } from './components/ProfileSwitcher'
import { ErrorBoundary } from './components/ErrorBoundary'
import { BackgroundVideo } from './components/BackgroundVideo'
import { IconSettings, IconBell, IconBellOff, IconMenu, IconSidebar, IconFolderSearch, IconChevronDown, IconChevronRight, IconSearch } from './components/icons/ToolIcons'
import { useUpdateInfo } from './hooks/useUpdateInfo'
import { useUpdateNag, nagDismissValueFor, writeNagDismiss } from './hooks/useUpdateNag'
import type { UpdateDialogMode } from './components/UpdateDialog'
import { getHostCapabilities } from './host-capabilities'
import { DesktopAppMenu } from './components/DesktopAppMenu'
import { ReconnectToasts } from './components/ReconnectToasts'
import { DesktopTitlebarTabs } from './components/DesktopTitlebarTabs'
import { TITLEBAR_HEIGHT_PX } from '../shared/desktop-bridge'
import { useUiState } from './hooks/useUiState'
import { sessionStoreRegistry } from './session-store/registry'
import { deleteDraftImagesForRemovedSession } from './state/inputHistoryImages'
import { useAppOverlays, type PanelOverlayKind } from './app/useAppOverlays'
import { useAppScrollRestoration } from './app/useAppScrollRestoration'
import { scrollNavShortcuts } from './app/scroll-nav-shortcuts'
import { terminalToggleShortcut } from './app/terminal-shortcut'
import type { ScrollNavigator } from './components/MessageList'
import { useExitPresence } from './hooks/useExitPresence'
import { AnimatePresence } from 'motion/react'
import { createCallbackRegistry, type CallbackRegistry } from './utils/callbackRegistry'
import { shouldAutoResumeOnSelect } from './utils/select-resume'
import { openTargetForSession } from './utils/open-target'
import { groupActivationTarget, rememberActiveSession } from './utils/group-active'
import { SidePanel } from './side-panel/SidePanel'
import { SidePanelDockContext } from './side-panel/dock-context'
import { useSidePanelLayout } from './side-panel/useSidePanelLayout'
import { pageResource, type SidePanelPage } from '../shared/resource-address'

/** Panel overlays that become side-panel pages on wide viewports. Worktree
 *  (joins the Git page, P3) and terminal (the dock's lower pane, P4) stay
 *  overlays for now. */
const DOCKED_OVERLAY_PAGES: Partial<Record<PanelOverlayKind, SidePanelPage>> = {
  settings: 'settings',
  tasks: 'tasks',
  search: 'search',
}
import { navStripMounted } from './utils/nav-strip-mount'
import { navSurfaceEls } from './utils/nav-surfaces'

// How long the evicted session X fades out (WAAPI, opacity only) before the
// atomic X→Y swap commits. The replacement Y then fades in over X's empty
// slot, so the two fades together read as one in-place replacement. See
// swapSession.
const SWAP_EXIT_MS = 160

// Lazy-load heavy modal/overlay components that are only shown on demand.
// This keeps the initial bundle lean — the user pays the download cost
// only when they actually open the palette, settings, or help modal.
//
// SetupPage is also lazy: only first-time / unconfigured users hit it,
// and it pulls in ~1150 lines of UI that returning users never see.
const CommandPalette = lazy(() => import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette })))
const ResumeSessionDialog = lazy(() => import('./components/session-list/ResumeSessionDialog').then((m) => ({ default: m.ResumeSessionDialog })))
const ShortcutHelp = lazy(() => import('./components/ShortcutHelp').then((m) => ({ default: m.ShortcutHelp })))
const GlobalSettingsModal = lazy(() => import('./components/GlobalSettingsModal').then((m) => ({ default: m.GlobalSettingsModal })))
const PluginCenterPage = lazy(() => import('./components/PluginCenter/PluginCenterPage').then((m) => ({ default: m.PluginCenterPage })))
const UpdateDialog = lazy(() => import('./components/UpdateDialog').then((m) => ({ default: m.UpdateDialog })))
const SetupPage = lazy(() => import('./components/SetupPage').then((m) => ({ default: m.SetupPage })))
const SnippetsManagerDialog = lazy(() => import('./components/SnippetsManagerDialog').then((m) => ({ default: m.SnippetsManagerDialog })))
const PromptDialog = lazy(() => import('./components/PromptDialog').then((m) => ({ default: m.PromptDialog })))
const UploadsManagerDialog = lazy(() => import('./components/UploadsManagerDialog').then((m) => ({ default: m.UploadsManagerDialog })))
const StructuredPanel = lazy(() => import('./components/StructuredPanel').then((m) => ({ default: m.StructuredPanel })))

import {
  SIDEBAR_COLLAPSED_KEY,
  SIDEBAR_MIN_KEY,
  SIDEBAR_MAX_KEY,
  SIDEBAR_MIN_DEFAULT,
  SIDEBAR_MAX_DEFAULT,
  LAST_SEEN_TURN_KEY,
} from './constants/storageKeys'
import type { Defaults, ConfigResponse, GlobalPrefs, DisplayPresetPrefs } from './types/config'
import { DEFAULT_GLOBAL_PREFS, globalPrefsFromConfig, sameGlobalPrefs } from './types/config'
import { onProfilesChanged } from './utils/profiles-events'
import { fetchConfig, markConfigStale, patchConfigCache, peekConfig, subscribeModelOptions } from './state/modelOptionsStore'
import { ROW_GAP_PX } from '../shared/row-gap'
import { HANDOFF_POST_TIMEOUT_MS } from '../shared/compact-deadline'
import { TEXT_SPACING_CSS } from '../shared/text-spacing'
import { FONT_SIZE_SCALE } from '../shared/font-size'
import { applyAnimationSpeedToDocument } from './utils/motion-preference-dom'
import { setMaxUploadBytes, setMaxPastedImageBytes } from './hooks/config-store'
import { closeGroupPanelsState, groupsAfterSlotTakeover } from './utils/group-panels'
import { evictFromGroups, inheritGroupId, inheritSidebarOrderId, joinGroupOfSource, placeInGroupId } from './utils/session-slot'
import { resetCompletion, reconcileSnapshotPending, shouldClearResetPendingOnError, isDeliberateHandoffCancel } from './utils/reset-completion'
import { buildNewLikeThisForm, buildRestartSessionBody } from './utils/new-like-this'
import { notificationTooltip } from './utils/notifications'
import { computeUnread, bumpLastSeen, pruneLastSeen } from './utils/unread'
import { randomId } from './utils/uuid'
import { groupNameIssue } from './utils/group-name'
import { escapeAction } from './utils/escape-action'
import { prepareGroupFlip, prepareSessionMoveFlip } from './utils/flip'
import { clamp } from './utils/clamp'
import { createDisplayPrefSaver } from './utils/display-pref-save'

/** Shallow-compare two SessionInfo objects across every own property.
 *
 * The server broadcasts a `session-update` frame for *every* SDK message in
 * any session (metadata churn: lastTurnAt, pendingPermissionCount, working,
 * messageCount, …). Without this guard, each frame produces a brand-new
 * `sessions` array → `orderedSessions` memo rebuilds → `sidebarSections`
 * rebuilds → the memo'd `<SessionList>` receives a new `sessions` prop and
 * re-renders every `<SessionCard>`. With 3 panels streaming that's 3 full
 * sidebar re-renders per token burst, even when the metadata is byte-for-byte
 * identical to the previous broadcast (the server re-broadcasts the same
 * SessionInfo on many frames).
 *
 * Bailing here (returning the previous array) keeps `sessions` referentially
 * stable so the sidebar memo holds. The post-setSessions side-effects below
 * (lastSeenTurn bump, maybeNotify, dismissPermissionToast) still run on every
 * frame because they read `frame.session` directly, not the state array — so
 * notifications and unread flags are unaffected.
 *
 * Arrays (betas, effortLevels, recap.toolsUsed) are compared by reference.
 * The server constructs a fresh array only when the underlying value changes,
 * so a shared reference means the value is unchanged; when it does change the
 * new reference correctly triggers an update. */
function sessionMetaEqual(a: SessionInfo, b: SessionInfo): boolean {
  if (a === b) return true
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const k of aKeys) {
    if (a[k as keyof SessionInfo] !== b[k as keyof SessionInfo]) return false
  }
  return true
}

/** Shared no-op for the drag ghost's inert SessionCard — the handlers are
 *  required props, but the ghost never receives pointer events. Module-level
 *  so the card's React.memo keeps holding across ghost re-renders. */
function dndNoop(): void {}

/** Idempotent Set-remove updater for the reset-flows' state mirrors
 *  (clearingIds / handoffingIds in App). Returns the SAME Set when the id is
 *  absent so the setState call bails out without a re-render. */
function withoutId(prev: Set<string>, id: string): Set<string> {
  if (!prev.has(id)) return prev
  const next = new Set(prev)
  next.delete(id)
  return next
}

/** The main panel grid as a dnd-kit drop zone (dropping a sidebar card on
 *  empty grid space opens the session). Must render INSIDE the App-level
 *  <DndContext> — useDroppable called outside a DndContext is a no-op
 *  dispatch and never registers the droppable. Merges App's bodyRef (panel
 *  column resize / scroll snapshotting read the element directly). */
function MainGridDropZone({ bodyRef, className, style, panelCount, dropHintArmed, children }: {
  bodyRef: React.MutableRefObject<HTMLDivElement | null>
  className: string
  style?: React.CSSProperties
  panelCount: number
  /** True while a sidebar-card drag is airborne over an EMPTY grid — the
   *  zone then lights its drop ring + outcome pill on collision win. Gated to
   *  the empty grid: with panels open, main-body only wins collisions in the
   *  few-px gaps between them, where a full-area ring would strobe on every
   *  crossing (and a gap drop merely opens/focuses — the lightest outcome). */
  dropHintArmed: boolean
  children: React.ReactNode
}) {
  const t = useT('nav')
  const { setNodeRef, isOver } = useDroppable({ id: 'main-grid', data: dndData({ kind: 'main-grid' }) })
  // Stable merged ref — an inline arrow would detach/re-register the
  // droppable on every App render (and App re-renders on every WS frame).
  const mergedRef = useCallback((el: HTMLDivElement | null) => {
    bodyRef.current = el
    setNodeRef(el)
  }, [setNodeRef, bodyRef])
  const showHint = isOver && dropHintArmed
  return (
    <div
      ref={mergedRef}
      className={showHint ? `${className} drop-target` : className}
      data-panel-count={panelCount}
      style={style}
    >
      {showHint && <div className="dnd-drop-pill" aria-hidden>{t('shell.dropOpen')}</div>}
      {children}
    </div>
  )
}

/** Group context menu behind the header nav strip's group chips.
 *  Its own component (not inline JSX in App) so the ref-reading App handlers
 *  (move/delete group) arrive as opaque JSX props — passing them straight
 *  into a render-time buildGroupContextMenuItems call trips react-hooks/refs
 *  ("may read its value during render"); JSX props don't (same reason
 *  SessionList's identical menu is clean). */
function StripGroupMenu({ anchor, group, groups, maxGroupSize, onMove, onNewSession, onRename, onDelete, dialogs, onClose }: {
  anchor: { x: number; y: number }
  group: SessionGroup
  groups: SessionGroup[]
  maxGroupSize: number
  onMove: (groupId: string, direction: 'up' | 'down') => void
  onNewSession: (groupId: string) => void
  onRename: (groupId: string, name: string) => void
  onDelete: GroupDeleteHandler
  dialogs: GroupMenuDialogs
  onClose: () => void
}) {
  const t = useT('nav')
  const idx = groups.findIndex((grp) => grp.id === group.id)
  return (
    <ContextMenu
      x={anchor.x}
      y={anchor.y}
      onClose={onClose}
      items={buildGroupContextMenuItems({
        group,
        canMoveUp: idx > 0,
        canMoveDown: idx >= 0 && idx < groups.length - 1,
        maxGroupSize,
        onMove,
        onNewSession,
        onRename,
        onDelete,
        dialogs,
        t,
      })}
    />
  )
}

export function App() {
  const [isConfigured, setIsConfigured] = useState<boolean | null>(null)
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  /** Replacement sessions announced by the server before their source-group
   * membership has been applied locally. They must not flash under Ungrouped
   * while the independent UI-state store catches up. */
  const [pendingGroupInheritance, setPendingGroupInheritance] = useState<Map<string, { sourceId: string; evicting: boolean; replaces?: boolean }>>(new Map())
  // False until the first sessions-snapshot frame arrives over WS. Drives a
  // sidebar skeleton so "No sessions yet" doesn't flash before the list loads.
  const [sessionsLoaded, setSessionsLoaded] = useState(false)
  /** Becomes true the moment the first sessions-snapshot frame is observed.
   *  Used inside the WS listener (which closes over state once on mount) to
   *  branch on "this is the first snapshot" without re-registering the
   *  listener every time `sessionsLoaded` flips. */
  const firstSnapshotSeenRef = useRef(false)
  /** Ids playing the local delete-exit animation while the server DELETE is
   *  in flight. The session is removed from the list once the delete lands. */
  const [deletingSessionIds, setDeletingSessionIds] = useState<Set<string>>(new Set())
  /** Synchronous re-entrancy gate for handleDelete (deletingSessionIds is
   *  state, so it can't gate the same-tick double-fire). Mirrors
   *  deletingSessionIds; entries are removed when the delete settles. */
  const deletingIdsRef = useRef<SessionDeleteQueue>(new SessionDeleteQueue())
  /** Ordered list of open session ids (oldest first). Length <= maxOpen. */
  const [openIds, setOpenIds] = useState<string[]>([])
  /** Side Chat drawer state. Only one Side Chat can be open at a time.
   *  Stores the full SessionInfo from the POST response so the drawer
   *  can mount immediately without waiting for the WS session-created
   *  frame to update the sessions array. `collapsed` tracks whether
   *  the drawer is hidden (session stays alive). */
  const [sideChat, setSideChat] = useState<{
    parentId: string
    session: SessionInfo
    collapsed: boolean
  } | null>(null)
  const sideChatRef = useRef(sideChat)
  // eslint-disable-next-line react-hooks/refs -- intentional render-time ref sync; async close/create callbacks read this ref so they don't capture a stale `sideChat` (useEffect would lag by one render)
  sideChatRef.current = sideChat
  /** Panels currently playing their exit animation. Each entry holds a
   *  snapshot of the SessionInfo at the moment the panel was removed so
   *  the closing ChatPanel can finish rendering + fading out. */
  const [closingPanels, setClosingPanels] = useState<{ id: string; session: SessionInfo; rect: DOMRect }[]>([])
  /** Keep-alive cache: session ids whose panels stay MOUNTED (hidden via
   *  PanelSlot's `hidden`) after leaving the open view, so a session switch
   *  preserves scroll position, follow state, the Virtuoso window and the WS
   *  subscription. LRU order, capped at maxOpen + PANEL_CACHE_EXTRA; synced
   *  render-phase when openIds changes (see the entering-diff block) and
   *  evicted explicitly on dismissal paths (closeSession / swapSession /
   *  teardownRemovedSession / closeGroupPanels). Declared here — before the
   *  swap/teardown/close callbacks that evict from it — because component
   *  order is also declaration order for everything below.
   *  readonly: mergeOpenIntoCache/evictFromCache return readonly arrays —
   *  the state must accept them without a spread-copy. */
  const [panelCache, setPanelCache] = useState<readonly string[]>([])
  const prevOpenIdsRef = useRef<string[]>([])
  /** Which of the open panels is currently focused (controls settings
   *  panel target + clears unread when selected). */
  const [focusedId, setFocusedId] = useState<string | null>(null)
  /** External composer-focus signals for the three main-grid slots. The
   *  mod+1/2/3 shortcuts bump slot i's counter so the target panel's
   *  <Composer> refocuses after switching (Composer refocuses whenever its
   *  `focusSignal` prop changes). Monotonic counters — only the value
   *  *changing* matters, never the value itself. */
  const [panelFocusSignals, setPanelFocusSignals] = useState<[number, number, number]>([0, 0, 0])
  /** Held key-hint modifiers. Ctrl/Cmd lights up the slot pills (mod+1/2/3).
   *  Re-renders only on actual modifier press/release. */
  const heldModifiers = useHeldModifiers()
  /** Mobile drawer (sidebar) open state. Desktop ignores this — the sidebar
   *  is always a static grid column there. */
  const [drawerOpen, setDrawerOpen] = useState(false)
  /** Per-session "last turn seen by the user" timestamp. A session is
   *  unread when `lastTurnAt > lastSeenTurn[id]` AND it isn't the
   *  currently-focused panel in a focused window. Opening, focusing, or
   *  receiving a turn while focused+visible bumps the seen timestamp.
   *  Persisted so a reload doesn't flag every previously-answered
   *  session as unread. */
  const [lastSeenTurn, setLastSeenTurn] = useLocalStorage<Record<string, number>>(
    LAST_SEEN_TURN_KEY,
    {},
  )
  const [defaults, setDefaults] = useState<Defaults>({})
  const [serverModels, setServerModels] = useState<string[]>([])
  /** Global UI-pref defaults (server-backed, config.json). Sessions without
   *  an explicit per-session override inherit these. Refreshed live whenever
   *  the global settings modal saves (handleGlobalSettingsSaved →
   *  refreshConfigResponse). `firstPartyTools` is the structured global
   *  default map (GET /config folds the legacy `appToolsGit` boolean into
   *  it at load, so the map is always authoritative). Defaults to undefined
   *  so the first-party UI falls back to live tool status until the first
   *  /config fetch lands. */
  const [globalPrefs, setGlobalPrefs] = useState<GlobalPrefs>(() => ({ ...DEFAULT_GLOBAL_PREFS }))

  // Apply the global transcript spacing to a CSS variable. Set on
  // documentElement, it overrides the `.chat`-scoped default, so message rows,
  // the folded tool-group body, and the floating bottom cards (todo/monitor)
  // all follow the chosen density preset live.
  useEffect(() => {
    document.documentElement.style.setProperty('--chat-row-gap', `${ROW_GAP_PX[globalPrefs.rowGap]}px`)
  }, [globalPrefs.rowGap])

  // Apply the global message text density to the intra-card CSS variables
  // (`--md-*` prose rhythm + `--msg-pad-*` card padding). Written against the
  // values cached in TEXT_SPACING_CSS for the chosen preset; every consumer
  // falls back to the `spacious` hardcoded values when a var is unset, so an
  // unconfigured app renders identically to before.
  useEffect(() => {
    const vars = TEXT_SPACING_CSS[globalPrefs.textSpacing]
    for (const [name, value] of Object.entries(vars)) {
      document.documentElement.style.setProperty(`--${name}`, value)
    }
  }, [globalPrefs.textSpacing])

  // Apply the global font size as the --fs-scale multiplier. Every --fs-* token
  // is calc(base * var(--fs-scale)), so scaling this one var resizes the whole
  // app's typography in lockstep. Standard = 1 (the shipped default = unchanged).
  useEffect(() => {
    document.documentElement.style.setProperty('--fs-scale', String(FONT_SIZE_SCALE[globalPrefs.fontSize]))
  }, [globalPrefs.fontSize])

  // Apply the global animation speed to the CSS tokens plus the Off marker
  // (`data-motion="off"`) the stylesheet uses for its hardcoded-animation
  // suppressors. The tokens are written as plain `NNNms` (not calc()) so BOTH
  // CSS transitions and the JS readers that parse the token numerically
  // (MessageList panel-unhide sweep, useRevealClass) observe the same value.
  //
  // Skipped under the OS reduced-motion preference: that opt-out already owns
  // the stylesheet through its media queries, and a 'slow' choice must never
  // lengthen motion for a vestibular user. The app-level Off preset still
  // writes (0.01ms can never lengthen motion) so the tokens stay correct if
  // the OS query clears mid-session.
  // Reactive: when the OS query clears while a paced preset is selected, the
  // effect must run again to replace whatever tokens were last written (and
  // drop a stale data-motion marker) — a one-shot probe would leave the app
  // stuck at the old durations.
  const osReducedMotion = useOsPrefersReducedMotion()
  useLayoutEffect(() => {
    if (osReducedMotion && globalPrefs.animationSpeed !== 'off') return
    applyAnimationSpeedToDocument(globalPrefs.animationSpeed)
  }, [globalPrefs.animationSpeed, osReducedMotion])

  /** Wide viewports open settings / tasks / search as side-panel pages
   *  (assigned below, once the pane store and dock state exist). */
  const routeOverlayToDockRef = useRef<(kind: PanelOverlayKind, sessionId: string) => boolean>(() => false)
  const {
    settingsOpenFor,
    settingsTabRequest,
    tasksPanelOpenFor,
    handleCloseTasksPanel,
    handleOpenTasksPanel,
    worktreeOpenFor,
    searchOpenFor,
    terminalOpenFor,
    handleOpenWorktree,
    handleCloseWorktree,
    handleOpenSearch,
    handleCloseSearch,
    handleOpenTerminal,
    handleCloseTerminal,
    helpOpen,
    setHelpOpen,
    helpCommands,
    handleCloseSettings,
    handleOpenSettings,
    openSettingsTab,
    showHelpWithCommands,
    toggleShortcutHelp,
  } = useAppOverlays({ routeToDock: (kind, sessionId) => routeOverlayToDockRef.current(kind, sessionId) })
  const [newSessionDialogOpen, setNewSessionDialogOpen] = useState(false)
  /** Group pre-targeted by the group context menu's "New session in this
   *  group…" row. Owned here (not in SessionList) because the nav-strip
   *  surface opens the same dialog; cleared whenever the dialog closes so a
   *  cancelled pick never leaks into the next open. null = no explicit pick
   *  (the dialog falls back to the active group). */
  const [newSessionInitialGroupId, setNewSessionInitialGroupId] = useState<string | null>(null)
  const [resumeDialogOpen, setResumeDialogOpen] = useState(false)
  const [structuredOpen, setStructuredOpen] = useState(false)
  // The last interrupt fired for a session, keyed by session id. Esc is
  // context-sensitive by turn state (working → interrupt, idle → resume
  // picker), so an impatient double-press while a turn runs would otherwise
  // land "interrupt + immediately open resume picker" — the timestamp
  // suppresses the trailing press (escapeAction's window). Keyed per
  // session so interrupting in one panel never suppresses an idle Esc in
  // another. Written by the Escape handler AND by Chat's interrupt path
  // (onInterruptFired) so the Composer button's interrupt arms the same
  // suppression window.
  const lastInterruptRef = useRef<{ sessionId: string; at: number } | null>(null)
  // When set, the resume picker was opened from a panel's `/resume` local
  // command: the chosen session should REPLACE this panel's slot rather than
  // open in a new panel. Null = the global (Mod+Shift+O) resume flow.
  const [resumeTargetPanelId, setResumeTargetPanelId] = useState<string | null>(null)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [historyPanelOpen, setHistoryPanelOpen] = useState(false)
  const [messageJumpTarget, setMessageJumpTarget] = useState<MessageJumpTarget | null>(null)
  const [globalSettingsOpen, setGlobalSettingsOpen] = useState(false)
  const [pluginCenterOpen, setPluginCenterOpen] = useState(false)
  const openPluginCenter = useCallback(() => setPluginCenterOpen(true), [])
  const [uploadsDialogOpen, setUploadsDialogOpen] = useState(false)
  // Operational errors and one-shot notifications go through the global
  // toast hub (mounted in main.tsx). Connection state (Reconnecting /
  // Reconnected) rides the same hub via <ReconnectToasts /> — sticky while
  // offline — so every user-facing notice has one outlet.
  const toast = useToast()
  const tNav = useT('nav')
  const tRuntime = useT('runtime')
  // Theme + accent. Lives in its own hook so App.tsx isn't on the hook for
  // the OS-theme subscription and the accent CSS-var sync.
  const {
    theme,
    setMode,
    skin,
    setSkin,
    accentColor,
    setAccentColor,
    transparency,
    setTransparency,
  } = useTheme()
  // Global background (default/glow skins). Depends on `skin` so a switch to a
  // background-locked skin suppresses the effect but keeps the stored choice
  // (see useBackground). An image rides the CSS background; a video comes back
  // as `activeVideoSrc` and is rendered as its own element below.
  const {
    setting: backgroundSetting,
    setSetting: setBackgroundSetting,
    activeVideoSrc: backgroundVideoSrc,
  } = useBackground(skin)
  /** Ids currently being resumed — briefly disables the item so a double-
   *  click doesn't fire two POSTs. */
  const [resuming, setResuming] = useState<Set<string>>(new Set())
  const resumingRef = useRef(resuming)
  /** User-chosen ordering for the sidebar. Items here always sort before
   *  anything not listed; unknown ids (e.g. sessions created after the
   *  order was saved) fall through to the default lastActivityAt sort. */
  const {
    groups,
    setGroups,
    sidebarOrder,
    setSidebarOrder,
    collapsedGroups,
    setCollapsedGroups,
    loading: uiStateLoading,
  } = useUiState()

  // Composer snippets — a SINGLE global instance shared by every panel
  // (previously each Chat panel owned its own copy). Backed by the server
  // (/api/snippets → disk) so they survive reloads and never disagree
  // between panels. The manager + save dialogs render once at this level.
  const snippets = useComposerSnippets()
  const [showSnippetsManager, setShowSnippetsManager] = useState(false)
  /** Set when the user picks "Save current input as snippet…  in a panel's
   *  composer. Holds the textarea snapshot so later edits don't mutate the
   *  captured content before the label is confirmed. */
  const [pendingSnippetSave, setPendingSnippetSave] = useState<{ content: string } | null>(null)
  // The App-root modal only renders for the global / empty-state flow
  // (resumeTargetPanelId === null). When a panel is targeted the picker
  // renders inside that panel's <Chat> as a column-scoped overlay instead,
  // so the global modal's presence is gated off here.
  const resumeDialogPresence = useExitPresence(resumeDialogOpen && resumeTargetPanelId === null)
  const globalSettingsPresence = useExitPresence(globalSettingsOpen)
  const pluginCenterPresence = useExitPresence(pluginCenterOpen)
  const uploadsDialogPresence = useExitPresence(uploadsDialogOpen)
  const snippetsManagerPresence = useExitPresence(showSnippetsManager)
  const helpPresence = useExitPresence(helpOpen)
  const snippetsRefresh = snippets.refresh
  const openSnippetsManager = useCallback(() => {
    // Pull the latest from the server each time the manager opens so a
    // stale tab re-syncs (matches the "refetch on open" sync model).
    void snippetsRefresh()
    setShowSnippetsManager(true)
  }, [snippetsRefresh])
  const saveCurrentAsSnippet = useCallback((content: string) => {
    setPendingSnippetSave({ content })
  }, [])
  // True at/below the mobile breakpoint (<=768px). Drives single-panel mode
  // and the drawer sidebar.
  const isMobile = useIsMobile()
  // Swipe the drawer left to dismiss it — only active as a mobile drawer.
  const drawerSwipe = useSwipeToClose({
    onClose: () => setDrawerOpen(false),
    enabled: isMobile && drawerOpen,
  })
  // Track the visible viewport height on mobile so the on-screen keyboard
  // can't push the composer off-screen (writes the --app-vh CSS var).
  useVisualViewportHeight(isMobile)
  // Single-session view: the main area shows ONE session at a time on every
  // viewport, and a group holds any number of sessions (it remembers which
  // member it last showed — `SessionGroup.activeSessionId`). Both values stay
  // named so the open/evict/capacity call sites keep one rule; the decision
  // record is .agents/notes/implemented/architecture/
  // 2026-12-07-single-session-group-with-side-panel.md.
  const maxGroupSize = Number.POSITIVE_INFINITY
  const maxOpen = 1
  // The side panel docks beside the chat on wide viewports; narrow ones keep
  // the resource modal (SidePanelDockContext tells ResourceModal which host
  // is live).
  const sidePanelDocked = !isMobile
  const sidePanel = useSidePanelLayout()
  // Docked, the terminal is the side panel's lower pane (global open state,
  // the SHOWN session's shell); otherwise the per-panel overlay union owns it.
  const effectiveTerminalOpenFor = sidePanelDocked
    ? (sidePanel.terminalOpen ? (openIds[0] ?? null) : null)
    : terminalOpenFor
  const { setTerminalOpen: setDockTerminalOpen, setOpen: setSidePanelOpen } = sidePanel
  const closeTerminal = useCallback(() => {
    if (sidePanelDocked) setDockTerminalOpen(false)
    else handleCloseTerminal()
  }, [sidePanelDocked, setDockTerminalOpen, handleCloseTerminal])
  const toggleDockTerminal = useCallback(() => {
    if (sidePanel.terminalOpen) {
      setDockTerminalOpen(false)
      return
    }
    setDockTerminalOpen(true)
    setSidePanelOpen(true)
  }, [sidePanel.terminalOpen, setDockTerminalOpen, setSidePanelOpen])

  // Configurable layout constraints — persisted in localStorage so
  // power users can tune sidebar limits.
  const [sidebarMinPxRaw] = useLocalStorage<number>(SIDEBAR_MIN_KEY, SIDEBAR_MIN_DEFAULT)
  const [sidebarMaxPxRaw] = useLocalStorage<number>(SIDEBAR_MAX_KEY, SIDEBAR_MAX_DEFAULT)
  const sidebarMinPx = clamp(Math.round(sidebarMinPxRaw), 100, 400)
  const sidebarMaxPx = clamp(Math.round(sidebarMaxPxRaw), sidebarMinPx + 100, 1200)

  /** Desktop sidebar hide/show. Persisted so a reload restores the state;
   *  expanding keeps the drag-resized width (see --sidebar-width below). */
  const [sidebarCollapsed, setSidebarCollapsed] = useLocalStorage<boolean>(SIDEBAR_COLLAPSED_KEY, false)

  // Groups are optional — sessions without a group appear in the
  // "Ungrouped" sidebar section. No default group is auto-created.

  const { sidebarWidth: effectiveSidebarWidth, sidebarResize, setSidebarWidth } = useSidebarResize({ minPx: sidebarMinPx, maxPx: sidebarMaxPx })

  // Resolved open ids — `openIds` filtered to ids that actually resolve to a
  // SessionInfo. The grid template + divider handlers must be built from THIS
  // set (what's actually rendered), not the raw `openIds`: an unknown id could
  // otherwise sit in `openIds` without a matching session and de-sync the grid
  // tracks from the rendered children (the single empty-state child would land
  // in the first of several columns, shifting it left).
  const resolvedOpenIds = useMemo(
    () => openIds.filter((id) => sessions.some((s) => s.id === id)),
    [openIds, sessions],
  )

  /** The main body holding the (single visible) chat panel — the FLIP,
   *  closing-ghost and scroll-snapshot code measure panels inside it. */
  const bodyRef = useRef<HTMLDivElement | null>(null)

  // Keyboard resize for the sidebar separator. ArrowLeft shrinks, ArrowRight
  // grows, by a 24px step clamped to [sidebarMinPx, sidebarMaxPx]. Mirrors the
  // mouse drag so keyboard-only users can rebalance the workspace (Interact C2).
  // Dismisses open menus first: like the sidebar toggle, the width change
  // shifts the strip (and sidebar) under every pinned anchor. The mouse drag
  // gets this for free — its initiating mousedown is an outside press.
  const KEYBOARD_RESIZE_STEP = 24
  const onSidebarResizerKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      let delta = 0
      if (e.key === 'ArrowLeft') delta = -KEYBOARD_RESIZE_STEP
      else if (e.key === 'ArrowRight') delta = KEYBOARD_RESIZE_STEP
      else return
      e.preventDefault()
      closeAllContextMenus()
      const next = clamp(effectiveSidebarWidth + delta, sidebarMinPx, sidebarMaxPx)
      setSidebarWidth(next)
    },
    [effectiveSidebarWidth, setSidebarWidth, sidebarMinPx, sidebarMaxPx],
  )

  // Update checker — gated on isConfigured so we don't probe before
  // the setup wizard finishes (the npm registry shouldn't see traffic
  // from a server that can't yet talk to Claude either way). Shared
  // between the toast nag and the About tab in GlobalSettingsModal so
  // "Check now" propagates instantly.
  const updateInfo = useUpdateInfo(isConfigured === true)

  // What's New dialog state — one global instance (App can host 3 chat
  // panels; the dialog must be app-level). Driven by useUpdateNag's toast.
  const [updateNagDialog, setUpdateNagDialog] = useState<UpdateDialogMode | null>(null)
  const openUpdateNagDialog = useCallback((mode: UpdateDialogMode) => {
    setUpdateNagDialog(mode)
  }, [])
  // The About tab's "what did this version bring" entry — same dialog, the
  // read-only `current` mode.
  const openCurrentReleaseNotes = useCallback(() => setUpdateNagDialog('current'), [])
  // useUpdateNag itself is called below, after hostCaps — the npm nag chain
  // is web-only (desktop updates its Electron bundle, not the npm package).

  /** Apply a /config body to App state. Single copy — the mount fetch,
   *  refreshConfigResponse and the store subscription all go through here. */
  const applyConfigResponse = useCallback((r: ConfigResponse) => {
    setIsConfigured(r.configured !== false)
    if (r.configured === false) return
    setDefaults(r.defaults)
    // `?? []`: an omitted models field must clear, not leave the previous
    // profile's list next to a wiped sibling.
    setServerModels(r.models ?? [])
    if (r.maxUploadBytes != null) setMaxUploadBytes(r.maxUploadBytes)
    if (r.maxPastedImageBytes != null) setMaxPastedImageBytes(r.maxPastedImageBytes)
    const nextPrefs = globalPrefsFromConfig(r)
    // Mirror the Off preset into the motion gate BEFORE the state update, so
    // render-phase reads in the same commit already see it.
    setAppMotionOff(nextPrefs.animationSpeed === 'off')
    // Keep object identity when nothing changed — every store notify runs
    // this, and a fresh literal would re-render App + all panels for nothing.
    setGlobalPrefs((prev) => (prev && sameGlobalPrefs(prev, nextPrefs) ? prev : nextPrefs))
  }, [])

  useEffect(() => {
    // Shared store: one /config generation for App AND useModelOptions
    // (ChatPanel ModelPicker / SettingsPanel). Subscribe so a fetch the
    // store performed on a consumer's behalf also updates App (otherwise
    // the New-session dialog would keep a stale serverModels while the
    // picker showed the fresh list).
    void fetchConfig()
      .then(applyConfigResponse)
      .catch((err) => {
        console.error('Initial /config fetch failed:', err)
        setIsConfigured(true)
      })
    return subscribeModelOptions(() => {
      const r = peekConfig()
      if (r) applyConfigResponse(r)
    })
  }, [applyConfigResponse])

  // Phase 3c: any catch site that meets the server's setup-required refusal
  // dispatches this one event; re-fetch config so the app gate renders the
  // established SetupPage when the key is gone (reads stay on disk).
  useEffect(() => {
    const onSetupRequired = () => {
      // Force past the warm cache (the setup-completion idiom): the key was
      // removed server-side, so the cached configured:true body is stale.
      markConfigStale()
      void fetchConfig({ force: true }).then(applyConfigResponse).catch(() => { /* a reload re-gates */ })
    }
    window.addEventListener(SETUP_REQUIRED_EVENT, onSetupRequired)
    return () => window.removeEventListener(SETUP_REQUIRED_EVENT, onSetupRequired)
  }, [applyConfigResponse])

  // Desktop notifications: refs declared first, then the hook wires
  // the working-flag edge detector + permission gate. See
  // useSessionNotifications for the visibility gate, the seed semantics,
  // and why the maybe* callbacks read the refs (not reactive deps).
  const openIdsRef = useRef(openIds)
  const focusedIdRef = useRef(focusedId)
  const sessionsRef = useRef(sessions)
  const resumeTargetPanelIdRef = useRef(resumeTargetPanelId)
  const maxOpenRef = useRef(maxOpen)
  const maxGroupSizeRef = useRef(maxGroupSize)
  const groupsRef = useRef(groups)
  const activeGroupIdRef = useRef<string | null>(null)
  const isMobileRef = useRef(isMobile)
  /** Forward ref to animatePanels (declared much later). closeSession /
   *  handleAddToGroup / handleReorderSidebar all need to FLIP-animate the
   *  surviving panels when openIds shrinks or grows, but animatePanels
   *  lives next to its sibling panel-grid machinery hundreds of lines
   *  down. Bridging through a ref keeps the related code grouped without
   *  causing TDZ violations. */
  const animatePanelsRef = useRef<((...ids: string[]) => void) | null>(null)
  const helpOpenRef = useRef(helpOpen)
  const handleSelectRef = useRef<(id: string, opts?: { auto?: boolean }) => void>(() => {})
  const showGroupSessionRef = useRef<(index: number) => void>(() => {})
  const sidePanelSetOpenRef = useRef<(next: (open: boolean) => boolean) => void>(() => {})
  const handleDeleteRef = useRef<(id: string) => void>(() => {})
  const jumpNonceRef = useRef(0)
  /** Ids mid-/clear. While a clear is in flight, the server broadcasts
   *  `session-removed` for X (it drops X from the store so X leaves the
   *  sidebar, transcript kept for resume). That `removed` frame can land
   *  BEFORE the /clear POST response that drives the X→Y panel swap — and
   *  the default `session-removed` handler closes the panel slot / evicts X
   *  from its group, which would pre-empt the swap. So while an id is in
   *  this set, the `session-removed` handler skips everything except
   *  dropping X from the sidebar list; `handleClear`'s swap owns the slot. */
  const clearingIdsRef = useRef<Set<string>>(new Set())
  // State mirror of clearingIdsRef so the panel can re-render to show the
  // clearing blur (view-only — does NOT gate the data swap). The WS guard
  // reads the ref; the UI reads the state. NOT an exact mirror of the ref's
  // key set: /clear, /handoff and /discard populate it; /restart arms only
  // the ref (it swaps X→Y without the blur; /compact is a CLI pass-through
  // and touches neither). Same state+ref-mirror pattern as openIds/openIdsRef.
  const [clearingIds, setClearingIds] = useState<Set<string>>(new Set())
  // Subset of clearingIds currently in a /handoff POST (same lifecycle: armed
  // in resetSession('handoff'), released in its finally alongside clearingIds).
  // Drives Chat's "Handing off…" pill + composer lockout — the summarize leg
  // can run up to ten minutes, so the wait needs its own visible state beyond
  // the shared blur. Cleared sessions never enter this set.
  const [handoffingIds, setHandoffingIds] = useState<Set<string>>(new Set())
  // Set by the guarded `session-removed` handler when the server has confirmed
  // X's removal during a /clear. Read by handleClear's catch to distinguish
  // "server processed the clear but the POST response was lost" (X is dead →
  // evict the stale slot) from "server never acted" (X is live → keep it).
  const clearingServerRemovedRef = useRef<Set<string>>(new Set())
  // In-flight /clear count per id (same-tab double-/clear). The `finally`
  // releases the guard + blur only when the count hits 0 — so a short-circuited
  // second call (server declined because the first is still in flight) doesn't
  // tear down state the first call still owns, AND a single-call short-circuit
  // (stuck server `clearing` flag / cross-tab) still cleans up instead of
  // leaving the panel blurred forever.
  const clearingInFlightRef = useRef<Map<string, number>>(new Map())
  // ids just swapped in by `swapSession` (X→Y). Read+cleared by the
  // exit-detection layout effect to suppress the closing-ghost ONLY for true
  // swaps — not for maxOpen eviction / single-panel switch / slot drag-replace,
  // which are also length-preserving 1-for-1 openIds changes but genuine
  // closes that should play the ghost.
  const justSwappedInRef = useRef<Set<string>>(new Set())
  // group id a session was evicted from, kept briefly so a late /clear
  // replacement (session-created(Y) after session-removed(X) already tore X
  // out of the group) can still land in the right group. Keyed by source id.
  const evictedFromGroupRef = useRef<Map<string, string>>(new Map())
  // Forward-declared ref for `teardownRemovedSession` (declared later, after
  // its deps). The WS `session-removed` handler (in an effect above) calls it
  // via this ref to avoid a use-before-declaration; synced at render time
  // where the callback is defined. Same pattern as `animatePanelsRef`.
  const teardownRemovedSessionRef = useRef<((id: string) => void) | null>(null)
  // Per-session interrupt callbacks registered by <Chat> components.
  // The ESC shortcut in the keyboard handler uses this to trigger the
  // same code-path as the Composer's interrupt button.
  //
  // Each registry returns a stale-guarded unregister so a <Chat> unmount
  // (panel close / session switch / delete) drops its entry. The previous
  // `useRef<Map>` only ever `.set()` and never `.delete()`, so closed
  // sessions leaked their callback closures — and the component scope each
  // captured — for the lifetime of the tab.
  const interruptFnsRef = useRef<CallbackRegistry<() => void>>(createCallbackRegistry())
  const registerInterrupt = useCallback((sessionId: string, fn: () => void) => {
    return interruptFnsRef.current.register(sessionId, fn)
  }, [])
  // Per-session recap-refresh callbacks registered by <Chat> components.
  // Enables the Alt+R shortcut to trigger a recap fetch for the focused session.
  const recapFnsRef = useRef<CallbackRegistry<() => void>>(createCallbackRegistry())
  const registerRecap = useCallback((sessionId: string, fn: () => void) => {
    return recapFnsRef.current.register(sessionId, fn)
  }, [])
  // Per-session background-tasks callbacks registered by <Chat> components.
  // Enables the Alt+B shortcut to background in-flight tasks for the focused
  // session.
  const backgroundFnsRef = useRef<CallbackRegistry<() => void>>(createCallbackRegistry())
  const registerBackground = useCallback((sessionId: string, fn: () => void) => {
    return backgroundFnsRef.current.register(sessionId, fn)
  }, [])
  // Per-session "turn active" getters registered by <Chat> components.
  // The escape handler consults this alongside session.working: right
  // after a send, the server snapshot hasn't flipped working=true yet
  // (~1 frame + network), and an Esc in that gap should interrupt the
  // just-started turn, not open the resume picker. Chat owns the
  // optimistic signal (pendingTurnSince — the same bridge that keeps the
  // WorkingBubble mounted across the gap).
  const turnActiveFnsRef = useRef<CallbackRegistry<() => boolean>>(createCallbackRegistry())
  const registerTurnActive = useCallback((sessionId: string, fn: () => boolean) => {
    return turnActiveFnsRef.current.register(sessionId, fn)
  }, [])
  // Per-session transcript navigators registered by <Chat> components.
  // Enables the Alt+↑ / Alt+↓ shortcuts to jump the focused panel's
  // transcript to the previous / next user message. The entries themselves
  // live in scroll-nav-shortcuts.ts (unit-tested against the real
  // dispatcher). Unlike the sibling registries above this one is created
  // via a lazy useState initializer rather than useRef: the shortcuts
  // factory consumes it DURING RENDER (the shortcuts array is built in a
  // useMemo), and react-hooks/refs forbids reading a ref there. The
  // initializer never re-runs and the state is never set, so the instance
  // is as stable as a ref for the app's lifetime.
  const [scrollNavRegistry] = useState(() => createCallbackRegistry<ScrollNavigator>())
  const registerScrollNav = useCallback((sessionId: string, nav: ScrollNavigator) => {
    return scrollNavRegistry.register(sessionId, nav)
  }, [scrollNavRegistry])
  // Stamp the post-interrupt suppression window (see lastInterruptRef).
  // Called by the Escape handler's interrupt path and by <Chat>'s own
  // interrupt funnel (the Composer button) via onInterruptFired, so every
  // interrupt — not just the keyboard one — arms the window.
  const handleInterruptFired = useCallback((sessionId: string) => {
    lastInterruptRef.current = { sessionId, at: Date.now() }
  }, [])
  // Per-session input-injection callbacks registered by <Chat> components.
  // Keep refs in sync with the latest state values. Assigned directly
  // in the render body (before return) so callbacks that capture these
  // refs always read the current values — no useEffect needed.
  /* eslint-disable react-hooks/refs -- intentional render-time ref sync; the alternative (useEffect) would lag by one render and break stale-closure callbacks downstream */
  openIdsRef.current = openIds
  focusedIdRef.current = focusedId
  sessionsRef.current = sessions
  resumeTargetPanelIdRef.current = resumeTargetPanelId
  groupsRef.current = groups
  resumingRef.current = resuming
  maxOpenRef.current = maxOpen
  maxGroupSizeRef.current = maxGroupSize
  isMobileRef.current = isMobile
  helpOpenRef.current = helpOpen

  // Close the in-panel history overlay when its host panel goes away (no
  // focused panel can render it). Without this, closing the focused panel
  // while the overlay is open would leave historyPanelOpen=true — invisible
  // (no panel mounts it) — and then pop over the next panel that gets focused.
  /* eslint-disable react-hooks/set-state-in-effect -- mirrors the focus-driven
     close pattern; only fires when focusedId transitions to null */
  useEffect(() => {
    if (focusedId == null) setHistoryPanelOpen(false)
  }, [focusedId])
  /* eslint-enable react-hooks/set-state-in-effect */
  /* eslint-enable react-hooks/refs */

  // DEBUG: expose a runtime group-state dump on window for console use.
  // Mounted once (empty deps); the function reads live refs at call time, so
  // it always reflects current state with zero ongoing cost — no subscriptions,
  // no polling, no extra renders. Gated on `import.meta.env.DEV` so vite
  // tree-shakes it out of the production bundle — available in `npm run dev`,
  // absent from the shipped `npx` binary. Call `window.__dumpGroupState()`
  // from DevTools.
  useEffect(() => {
    if (!import.meta.env.DEV) return
    type Dump = () => unknown
    const dump: Dump = () => {
      const groups = groupsRef.current
      const openIds = openIdsRef.current
      const active = activeGroupIdRef.current
      const sessions = sessionsRef.current
      const title = (id: string) => sessions.find((s) => s.id === id)?.title ?? '(untitled)'
      console.log('%c=== GROUP STATE (runtime) ===', 'font-weight:bold;color:#6cf')
      for (const g of groups) {
        console.group(`[${g.name}]  ${g.sessionIds.length} members  id=${g.id}`)
        g.sessionIds.forEach((id, i) => console.log(`${i}: ${id}  ->  ${title(id)}`))
        console.groupEnd()
      }
      const activeGroup = groups.find((g) => g.id === active)
      console.log(
        `activeGroupId: ${active ?? '(null)'}${activeGroup ? ` (${activeGroup.name})` : ''}`,
      )
      console.log(
        'openIds:',
        openIds.map((id) => `${id} -> ${title(id)}`),
      )
      const raw = {
        groups,
        openIds,
        activeGroupId: active,
        sessions: sessions.map((s) => ({ id: s.id, title: s.title })),
      }
      console.log('raw ->', raw)
      return raw
    }
    const w = window as unknown as { __dumpGroupState?: Dump }
    w.__dumpGroupState = dump
    return () => {
      delete w.__dumpGroupState
    }
  }, [])

  // When the panel capacity shrinks (e.g. desktop → mobile resize/rotation
  // drops maxOpen to 1), `openSession`'s eviction only gates NEW opens — it
  // never retroactively trims already-open panels. Without this, narrowing
  // the viewport would leave 3 panels crammed into one column. Trim down to
  // `maxOpen`, preserving the focused panel (or the most recent one).
  useEffect(() => {
    setOpenIds((prev) => {
      if (prev.length <= maxOpen) return prev
      // Keep the most recent `maxOpen` panels, but always retain the focused
      // one even if it's older than the cutoff.
      const focused = focusedIdRef.current
      const kept = prev.slice(prev.length - maxOpen)
      if (focused && prev.includes(focused) && !kept.includes(focused)) {
        kept[0] = focused
      }
      if (focused && !kept.includes(focused)) setFocusedId(kept[kept.length - 1])
      return kept
    })
    // Only react to capacity changes; openIds churn is handled by openSession.
    // (setOpenIds / setFocusedId / focusedIdRef are all stable.)
  }, [maxOpen])

  // Service Worker registration — enables action buttons on OS-level
  // desktop notifications (Allow / Deny for permission requests).
  const swRegRef = useRef<ServiceWorkerRegistration | null>(null)
  useEffect(() => {
    registerSW().then((reg) => { swRegRef.current = reg })
  }, [])

  // Native application-menu commands (desktop host only). The menu lives in
  // the main process; the preload exposes a subscription. The Windows ☰
  // routes through the same handler so both hosts share one dispatch.
  const handleDesktopMenuCommand = useCallback((command: string) => {
    if (command === 'crw:menu-new-session') setNewSessionDialogOpen(true)
    else if (command === 'crw:menu-open-settings') setGlobalSettingsOpen(true)
  }, [])
  /** Stable identity for the header's + affordances (memo'd consumers — a
   *  fresh inline arrow would re-render them on every unrelated App-state
   *  churn: drawer, palette, modifier hints, …). */
  const openNewSessionDialog = useCallback(() => setNewSessionDialogOpen(true), [])
  /** Both group-menu surfaces (sidebar header + nav-strip chip) open the one
   *  dialog pre-targeted at the right-clicked group. */
  const openNewSessionInGroup = useCallback((groupId: string) => {
    setNewSessionInitialGroupId(groupId)
    setNewSessionDialogOpen(true)
  }, [])
  const handleNewSessionDialogChange = useCallback((open: boolean) => {
    setNewSessionDialogOpen(open)
    if (!open) setNewSessionInitialGroupId(null)
  }, [])

  useEffect(() => {
    const onMenu = window.__CRW_DESKTOP__?.onMenu
    if (!onMenu) return
    return onMenu((command) => handleDesktopMenuCommand(command))
  }, [handleDesktopMenuCommand])

  // Host capabilities (stable for the life of the page). Drives the custom
  // titlebar class, the Windows ☰ menu, and the caption-overlay theme sync.
  const hostCaps = useMemo(() => getHostCapabilities(), [])

  // The npm-channel nag is web-only: on desktop the app bundle updates via
  // electron-updater, and an npm nag would offer an install path the app
  // does not run (POST /update is 400-gated there too). Single decision point.
  useUpdateNag(hostCaps.npxSelfUpdate ? updateInfo.info : null, openUpdateNagDialog)

  // Keep the Windows caption overlay colours in sync with the app theme.
  // The overlay is painted by the OS; without this it stays on the spawn-time
  // dark symbolColor after a switch to light mode. `theme === 'system'` does
  // not change when the OS flips, so we also watch prefers-color-scheme.
  useEffect(() => {
    if (!hostCaps.customTitlebar || hostCaps.desktopPlatform !== 'win32') return
    const bridge = window.__CRW_DESKTOP__
    if (!bridge?.setTitlebarTheme) return
    const apply = () => {
      const cs = getComputedStyle(document.documentElement)
      const fg = cs.getPropertyValue('--fg').trim() || '#e6e8eb'
      // Prefer the live CSS token so --app-header-height tweaks flow through;
      // TITLEBAR_HEIGHT_PX is only the pre-CSS / Electron spawn default.
      const h = Number.parseInt(cs.getPropertyValue('--titlebar-height'), 10)
      bridge.setTitlebarTheme!({
        // Transparent overlay: the header's own --bg-elev paints underneath.
        color: '#00000000',
        symbolColor: fg,
        height: Number.isFinite(h) && h > 0 ? h : TITLEBAR_HEIGHT_PX,
      })
    }
    apply()
    // OS appearance change while theme is 'system'.
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onOsTheme = () => apply()
    mq.addEventListener('change', onOsTheme)
    return () => {
      mq.removeEventListener('change', onOsTheme)
    }
    // theme/skin are the attributes useTheme flips; re-read tokens after they change.
  }, [hostCaps.customTitlebar, hostCaps.desktopPlatform, theme, skin])

  // Listen for SW notification action callbacks. When the user clicks
  // Allow/Deny on an OS notification, the SW calls the decide API
  // directly and then posts back so the UI can focus the session.
  useEffect(() => {
    const handler = (e: MessageEvent) => {
      if (e.data?.type === 'NOTIFICATION_ACTION' && e.data.sessionId) {
        handleSelectRef.current?.(e.data.sessionId)
      }
    }
    navigator.serviceWorker?.addEventListener('message', handler)
    return () => navigator.serviceWorker?.removeEventListener('message', handler)
  }, [])

  // Notification coordinator: working-flag edge detector + permission
  // gate, both gated on `document.hasFocus() && focusedId === sessionId`.
  // The hook owns notifyRef + prevWorkingRef internally; App keeps only
  // the bell-button-facing `notifications` slice and the three
  // session-event callbacks the WS hub effect calls into.
  const { notifications, maybeNotify, maybePermissionNotify, maybeCliNotify, seedWorkingState, pruneSession, dismissPermissionToast } =
    useSessionNotifications({ focusedIdRef, sessionsRef, handleSelectRef, swRegRef })

  // Dev-only appdebug client-debug answerer: runs DOM ops (query / computed
  // styles / screenshot / eval) requested by the host's mcp__appdebug__dom_*
  // tools and POSTs the answer. Cheap no-op unless a frame arrives.
  useClientDebug()

  // Single push-based subscription to the server's session list. All
  // events now ride on the shared WebSocket hub — one connection per
  // tab, fanned out by kind. This replaces the previous SSE channel
  // and incidentally eliminates the per-panel HTTP/1.1 connection
  // exhaustion we used to hit with three concurrent chats.
  const hub = useWsHub()
  // Resource-pane state at App level (provider lives in main.tsx, above App),
  // so a deleted session's persisted tab layout can be purged here.
  const resourcePaneStore = useResourcePaneStore()
  // eslint-disable-next-line react-hooks/refs -- intentional render-time ref sync: useAppOverlays' stable openers call through this ref
  routeOverlayToDockRef.current = (kind, sessionId) => {
    if (!sidePanelDocked) return false
    if (kind === 'terminal') {
      setDockTerminalOpen(true)
      setSidePanelOpen(true)
      return true
    }
    const page = DOCKED_OVERLAY_PAGES[kind]
    if (!page) return false
    resourcePaneStore.open(sessionId, pageResource(page))
    return true
  }

  useEffect(() => {
    const off = hub.addListener((frame: WsServerFrame) => {
      switch (frame.kind) {
        case 'sessions-snapshot': {
          // Capture `isFirstSnapshot` BEFORE we flip `sessionsLoaded`. The
          // first snapshot on tab-mount is the only authoritative "these are
          // every session that exists on the server" signal we'll get —
          // subsequent snapshots fire on reconnect mid-stream and may race
          // a session-created we haven't received yet. We use this single
          // gate to prune ghost ids from groups (sessions deleted in another
          // tab while this tab was offline never broadcast session-removed
          // to us). Pruning on later snapshots would risk dropping a still-
          // live member during a reconnect race.
          const isFirstSnapshot = !firstSnapshotSeenRef.current
          firstSnapshotSeenRef.current = true
          setSessions(frame.sessions)
          // A reconnect snapshot cannot guarantee a later removed(X). Preserve
          // replacement relationships so either outcome keeps Y in X's slot.
          setPendingGroupInheritance((prev) =>
            reconcileSnapshotPending(prev, new Set(frame.sessions.map((s) => s.id))),
          )
          setSessionsLoaded(true)
          // Reconcile open/focused against whatever the server reports.
          const ids = new Set(frame.sessions.map((s) => s.id))
          setOpenIds((prev) => {
            const next = prev.filter((id) => ids.has(id))
            return next.length === prev.length ? prev : next
          })
          setFocusedId((prev) => (prev && ids.has(prev) ? prev : null))
          // Prune lastSeenTurn entries whose sessions are gone — keeps
          // the persisted map from growing unbounded across restarts.
          setLastSeenTurn((prev) => pruneLastSeen(prev, ids))
          // Clean up orphaned Side Chat sessions. A Side Chat is abandoned when
          //   (a) its parent is gone from the snapshot — left behind by a
          //       crashed tab or a closed parent;     OR
          //   (b) the parent is present but the side chat has zero live
          //       subscribers AND is not the one this tab currently owns.
          //       This catches: page refresh while a drawer was open
          //       (sideChat state is in-memory only), and tabs that had a
          //       side chat open and then closed cleanly without the DELETE
          //       firing (e.g. tab close before animation completed).
          // The `subscribers === 0` gate prevents a second tab from killing
          // another tab's *active* side chat — when tab A still has the
          // drawer (or a collapsed-but-mounted ChatPanel) subscribed, the
          // server reports subscribers >= 1 in the snapshot and tab B
          // leaves it alone. Server-side idle GC eventually reaps anything
          // still abandoned beyond idleMs.
          const ownSideId = sideChatRef.current?.session.id ?? null
          for (const s of frame.sessions) {
            if (!s.parentId) continue
            if (s.id === ownSideId) continue
            const parentMissing = !ids.has(s.parentId)
            const abandoned = parentMissing || s.subscribers === 0
            if (!abandoned) continue
            void api.delete(`/sessions/${s.id}`).catch(() => {})
            sessionStoreRegistry.delete(s.id)
          }
          // NOTE: sidebarOrder is deliberately NOT pruned here. A single
          // snapshot is not an authoritative "these are the only sessions
          // that exist" list — a transient/incomplete snapshot (server
          // restart mid-persist, reconnect race, a session still inside the
          // persistence debounce window) would otherwise permanently strip
          // a still-live session from order and never re-add it. Pruning
          // sidebarOrder happens on the authoritative real-time
          // `session-removed` frame instead. Residual ids here are
          // harmless: sidebarSections / handleActivateGroup / activeGroupId
          // all filter sessionIds against the live `sessions` set, so an id
          // for a session that no longer exists never renders or opens.
          //
          // The first snapshot is special: it's the only one we can safely
          // treat as "complete". Reconnect snapshots may race a not-yet-
          // received session-created. We prune group.sessionIds on first
          // snapshot only — this clears ghosts left behind by another tab's
          // delete while we were offline, without risking eviction during a
          // mid-stream reconnect.
          if (isFirstSnapshot) {
            setGroups((prev) => {
              let changed = false
              const next = prev.map((g) => {
                const filtered = g.sessionIds.filter((id) => ids.has(id))
                if (filtered.length === g.sessionIds.length) return g
                changed = true
                return { ...g, sessionIds: filtered }
              })
              return changed ? next : prev
            })
          }
          break
        }
        case 'session-update': {
          setSessions((prev) => {
            const i = prev.findIndex((s) => s.id === frame.session.id)
            // An update for an id we don't know about is almost certainly
            // a race: a `created` event is on its way too. Ignore it and
            // let `created` do the insert — handling it here would create
            // two rows if `created` also arrives (it always does).
            if (i < 0) return prev
            // The server broadcasts a session-update for EVERY SDK message
            // in any session (metadata churn: lastTurnAt, working,
            // pendingPermissionCount, …). Most re-broadcasts carry
            // identical metadata. Replacing the array here unconditionally
            // would give `orderedSessions` a new identity → the entire
            // sidebar re-renders on every message in every open session
            // (3 panels streaming = 3 sidebar re-renders per token burst).
            // Bail when nothing the sidebar reads actually changed. The
            // side-effects below (lastSeenTurn bump, maybeNotify,
            // dismissPermissionToast) are driven by frame.session directly,
            // not by the state array, so they still run.
            if (sessionMetaEqual(prev[i], frame.session)) return prev
            const next = prev.slice()
            next[i] = frame.session
            return next
          })
          // If the update belongs to the currently-focused session AND
          // the window is focused, the user is actively watching it —
          // bump lastSeenTurn so a new turn doesn't render as unread
          // after the panel is closed, or in a non-focused open-panel
          // sibling. Mirrors maybeNotify's visibility gate so the two
          // behaviours stay consistent.
          if (
            frame.session.lastTurnAt &&
            focusedIdRef.current === frame.session.id &&
            typeof document !== 'undefined' &&
            document.hasFocus()
          ) {
            setLastSeenTurn((prev) =>
              bumpLastSeen(prev, frame.session.id, frame.session.lastTurnAt),
            )
          }
          // Falling-edge trigger for desktop notifications — see maybeNotify.
          maybeNotify(frame.session)
          // Auto-dismiss sticky permission/question toasts once all pending
          // permissions for this session have been resolved.
          if (frame.session.pendingPermissionCount === 0) {
            dismissPermissionToast(frame.session.id)
          }
          // Keep the side chat's SessionInfo in sync so the collapsed badge
          // reflects live working/messageCount changes.
          setSideChat((prev) => {
            if (!prev || prev.session.id !== frame.session.id) return prev
            return { ...prev, session: frame.session }
          })
          break
        }
        case 'session-created': {
          setSessions((prev) => {
            const i = prev.findIndex((s) => s.id === frame.session.id)
            if (i >= 0) {
              const next = prev.slice()
              next[i] = frame.session
              return next
            }
            return [frame.session, ...prev]
          })
          // A (re-)created session is not mid-delete-animation. Clear any
          // stale deletingSessionIds entry left by a prior delete of the same
          // id (e.g. a session deleted via /resume-replace, then re-resumed
          // from the picker). The updater is a no-op when the id isn't
          // present, so no state read is needed (keeps this WS handler free
          // of stale closures).
          const sid = frame.session.id
          setDeletingSessionIds((prev) => (prev.has(sid) ? new Set([...prev].filter((x) => x !== sid)) : prev))
          // Seed the edge-detector so a session that spawns already
          // working doesn't fire a notification on its first true→ false
          // transition when the user is still watching it.
          seedWorkingState(frame.session.id, frame.session.working)
          // `/clear`, restart, and fork all spawn a fresh session Y that
          // should land in an existing session X's group. The server tags
          // this frame with `joinGroupOf` = X. Append Y to X's group NOW,
          // in the same batch as `setSessions` above, so neither X nor Y
          // flashes under "Ungrouped" before the POST response runs.
          //
          // APPEND (not replace) is deliberate: X is still in `sessions`
          // until the POST-driven `swapSession` (clear/restart, same tab) or
          // `session-removed(X)` (cross-tab) evicts it. Replacing X→Y here
          // would evict X from its group while X is still in `sessions`,
          // flashing X under "Ungrouped". Appending keeps X grouped until
          // it's actually gone, so no flash. `swapSession`/`handleAddToGroup`
          // are idempotent over an already-appended Y (dedup).
          //
          // sidebarOrder is intentionally NOT touched here: swapSession
          // (clear/restart) replaces X→Y in order; for fork, Y is appended to
          // the order by orderedSessions' unknown-id fallback. Touching it
          // here would risk the same evict-X-while-present flash on order.
          const joinGroupOf = frame.joinGroupOf
          if (joinGroupOf && joinGroupOf !== sid) {
            // Keep the relationship even when groups are still hydrating. The
            // pending marker prevents Y from rendering as Ungrouped until the
            // source group becomes available (or the source is confirmed to be
            // ungrouped).
            setPendingGroupInheritance((prev) => {
              const next = new Map(prev)
              next.set(sid, {
                sourceId: joinGroupOf,
                evicting: frame.evictingSource === true,
                replaces: frame.replacesSource === true,
              })
              return next
            })
            // For /clear + restart (`evictingSource` true): X is being evicted by
            // the POST-driven swapSession (same tab) or session-removed
            // (cross-tab), and that path places Y EXACTLY in X's slot. We
            // deliberately do NOT append Y to the group here: appending would
            // flash Y at the group tail for the 80-140ms before the POST swap —
            // shoving the following cards down and then back, and reading as a
            // "Y first appears in the wrong place" teleport. The pending marker
            // above keeps Y hidden (not rendered as Ungrouped, not rendered at
            // the tail) until swapSession/teardown places it.
            //
            // For crash-recovery fork (`replacesSource` true): X is dead, Y is
            // its continuation. REPLACE X with Y in the group and sidebar order
            // so Y lands in X's exact slot — even when the group is full (X
            // leaves, so the group never exceeds maxGroupSize). X stays in the
            // sidebar as a dead artifact (ungrouped).
            //
            // For user fork (`evictingSource`/`replacesSource` absent) X stays,
            // so append now so the forked session lands in its source's group
            // immediately; the maxGroupSize cap stands and handleAddToGroup can
            // toast on overflow.
            if (frame.evictingSource === true) {
              // /clear + restart: swapSession/teardown places Y — nothing to do
              // here WHEN X IS STILL GROUPED (the common path; the pending
              // marker hides Y until the POST swap runs). But if session-removed
              // already tore X out of the group (cross-tab, or the WS raced the
              // POST), swapSession/teardown can no longer find X — place Y now
              // via the group id recorded at eviction so it is not stranded.
              // Resolve the marker BEFORE the updater (StrictMode double-invoke
              // would otherwise consume it on the first pass).
              const evictedGid = evictedFromGroupRef.current.get(joinGroupOf)
              if (evictedGid) evictedFromGroupRef.current.delete(joinGroupOf)
              setGroups((prev) => {
                if (prev.some((g) => g.sessionIds.includes(joinGroupOf))) return prev
                return evictedGid ? placeInGroupId(prev, evictedGid, sid) : prev
              })
            } else if (frame.replacesSource === true) {
              const evictedGid = evictedFromGroupRef.current.get(joinGroupOf)
              if (evictedGid) evictedFromGroupRef.current.delete(joinGroupOf)
              setGroups((prev) => {
                const swapped = inheritGroupId(prev, joinGroupOf, sid)
                if (swapped !== prev) return swapped
                return evictedGid ? placeInGroupId(prev, evictedGid, sid) : prev
              })
              setSidebarOrder((prev) => inheritSidebarOrderId(prev, joinGroupOf, sid))
            } else {
              setGroups((prev) =>
                joinGroupOfSource(prev, joinGroupOf, sid, {
                  evicting: false,
                  maxGroupSize: maxGroupSizeRef.current,
                }),
              )
            }
          }
          break
        }
        case 'session-removed': {
          // /clear broadcasts `removed` for X (server drops X from the store
          // so the transcript is detached; kept for resume). The `removed`
          // frame can land before handleClear's atomic X→Y swap (driven by
          // the POST response). While X is mid-clear, skip ALL teardown —
          // INCLUDING the `setSessions` removal — so X stays fully alive in
          // sessions/openIds/groups until handleClear's `swapSession` replaces
          // it atomically. This keeps the sidebar (group row) and panel grid
          // stable across the WS-vs-POST race (no shrink, no compaction).
          // Record that the server confirmed X's removal so handleClear's
          // error path can tell a dead X (server processed, response lost)
          // from a live one (server never acted).
          if (clearingIdsRef.current.has(frame.id)) {
            clearingServerRemovedRef.current.add(frame.id)
            break
          }
          // Full teardown (shared with handleClear's error path).
          teardownRemovedSessionRef.current?.(frame.id)
          break
        }
        case 'session-recap-update': {
          // Per-session recap transition. The same data also rides on
          // session-update (RecapManager broadcasts both), but this
          // dedicated frame is smaller and arrives in the same turn the
          // recap state actually changed — useful for the specific
          // recap UI that gates on session.recap.status. Patch just the
          // recap field so unrelated SessionInfo references stay
          // referentially stable.
          setSessions((prev) => {
            const i = prev.findIndex((s) => s.id === frame.sessionId)
            if (i < 0) return prev
            const cur = prev[i]
            // No-op when recap is referentially identical (guards the
            // "session-update arrived first with the same recap"
            // case — both frames re-render but the second is wasted).
            if (cur.recap === frame.recap) return prev
            const next = prev.slice()
            next[i] = { ...cur, recap: frame.recap }
            return next
          })
          break
        }
        case 'global-permission-request': {
          // Questions get dedicated wording in the notification ("is asking a
          // question" rather than "needs permission" / "Approve or deny").
          const r = frame.request
          const label =
            r.kind === 'question'
              ? tNav('shell.activity.question')
              : (('displayName' in r && r.displayName) ||
                  ('toolName' in r && r.toolName) ||
                  tNav('shell.activity.tool'))
          const toolInput = r.kind === 'permission' ? r.input as Record<string, unknown> : undefined
          maybePermissionNotify(frame.sessionId, label as string, r.kind, r.id, toolInput)
          break
        }
        case 'cli-notification': {
          // CLI notification frames (SDK system/notification mirrored onto
          // the global channel): "waiting for your input", idle nudges, …
          // Routed through the same presentation-gated trigger as permission
          // requests — toast when the user is elsewhere in the page, OS
          // notification when the window is unfocused, nothing when they're
          // watching the session.
          maybeCliNotify(frame.sessionId, frame.notification)
          break
        }
        default:
          // Other frame kinds (per-session replay/message/etc.) are
          // consumed by session-scoped listeners (SessionSynchronizer).
          // App-level code only cares about the global slice above.
          break
      }
    })
    return off
  }, [hub, maybeNotify, maybePermissionNotify, maybeCliNotify, seedWorkingState, pruneSession, dismissPermissionToast, setLastSeenTurn, setSidebarOrder, setGroups, tNav])

  // When the window regains focus, bump the currently-focused session's
  // lastSeenTurn to its latest lastTurnAt. Without this, a turn that
  // completed while the user was alt-tabbed away stays marked unread
  // even though the user is now staring right at it. Pairs with the
  // session-update hook that bumps seen while focused+visible.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onFocus = () => {
      const fid = focusedIdRef.current
      if (!fid) return
      const s = sessionsRef.current.find((x) => x.id === fid)
      setLastSeenTurn((prev) => bumpLastSeen(prev, fid, s?.lastTurnAt))
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [setLastSeenTurn])

  /** Push a session id onto the open list. Rules:
   *  - Already open → just focus it, no reshuffle.
   *  - Not open but >= maxOpen already — evict the oldest non-focused id.
   *  - Append to the end and focus it.
   *  Also bumps the session's lastSeenTurn so opening clears unread. */
  const openSession = useCallback(
    (id: string, lastTurnAt: number | undefined) => {
      setOpenIds((prev) => {
        if (prev.includes(id)) return prev
        if (prev.length < maxOpenRef.current) return [...prev, id]
        // Pick an eviction candidate: the oldest non-focused session.
        const curFocusedId = focusedIdRef.current
        const focusIdx = curFocusedId ? prev.indexOf(curFocusedId) : -1
        const evictIdx = prev.findIndex((_, i) => i !== focusIdx)
        const next = prev.slice()
        next.splice(evictIdx === -1 ? 0 : evictIdx, 1)
        next.push(id)
        return next
      })
      setFocusedId(id)
      setLastSeenTurn((prev) => ({ ...prev, [id]: lastTurnAt ?? Date.now() }))
    },
    [setLastSeenTurn],
  )

  /** Unified "open a session in the main grid". Group-centric rule: the grid is
   *  always one ungrouped session OR the members of one group (capped at
   *  maxOpen). Opening a session that isn't part of the current view SWITCHES
   *  the grid to that session's group / single panel instead of stacking it
   *  beside the current panels — the pre-unification `openSession` behaviour
   *  that let a foreign session mix into a group view. When the session is
   *  already open but its group is only partially shown (a mobile single-panel
   *  view that later resized to desktop), selecting it again expands the grid
   *  to the whole group rather than leaving the partial view.
   *
   *  Unlike handleSelect it does NOT auto-resume — callers that need a resume
   *  (Resume dialog) do it themselves first. `opts.groupId` forces the target
   *  group when the store hasn't adopted the membership yet (a fork inheriting
   *  its source group); pass `null` to force single-panel. `opts.extraLive`
   *  lists ids that are about to appear in `sessions` (freshly created forks /
   *  adopted resume targets) so the helper doesn't treat them as stale. */
  const openSessionInGrid = useCallback(
    (id: string, opts?: { groupId?: string | null; extraLive?: string[]; lastTurnAt?: number }) => {
      const currentOpen = openIdsRef.current
      const live = new Set(sessionsRef.current.map((s) => s.id))
      for (const extra of opts?.extraLive ?? []) live.add(extra)
      const target = openTargetForSession({
        id,
        groups: groupsRef.current,
        liveSessionIds: live,
        maxOpen: maxOpenRef.current,
        forceGroupId: opts?.groupId,
      })
      if (!target) return // stale / unknown id — never mint a ghost panel
      // Order-insensitive same-set test (mirrors handleSelect): a group whose
      // members are all already open — even if the sidebar was reordered — is
      // just refocused, not rewritten, and its siblings keep their unread dots.
      const sameSet =
        target.openIds.length === currentOpen.length &&
        target.openIds.every((x) => currentOpen.includes(x))
      const now = Date.now()
      setLastSeenTurn((prev) => {
        const next = { ...prev }
        next[id] = opts?.lastTurnAt ?? now
        if (!sameSet) {
          // Opening / expanding to a group's panels: mark its siblings seen so
          // newly-opened panels don't flash unread (mirrors handleSelect).
          for (const gid of target.openIds) {
            if (gid === id) continue
            const sib = sessionsRef.current.find((x) => x.id === gid)
            next[gid] = sib?.lastTurnAt ?? now
          }
        }
        return next
      })
      setFocusedId(id)
      if (!sameSet) setOpenIds(target.openIds)
    },
    [setLastSeenTurn],
  )

  /** Tear down the Side Chat hosted on `parentId` (if any): drop the drawer
   *  state, DELETE the ephemeral session, purge its transcript cache. Mirrors
   *  the block that used to live inline in `closeSession`; extracted so
   *  `handleClear`'s swap path can reuse it (it doesn't go through
   *  closeSession, and the guarded `session-removed(X)` skips the side-chat
   *  teardown at App.tsx:814-823 — so without this, /clear on a panel hosting
   *  a side chat leaked the ephemeral session). */
  const cleanupSideChat = useCallback((parentId: string) => {
    if (sideChatRef.current?.parentId === parentId) {
      const sideId = sideChatRef.current.session.id
      setSideChat(null)
      void api.delete(`/sessions/${sideId}`).catch(() => {})
      sessionStoreRegistry.delete(sideId)
    }
  }, [])

  /** Atomic local X→Y session swap. In one batched state update, replaces
   *  `oldId` with `newId`/`newSession` everywhere a session id is tracked:
   *  sessions (remove old, upsert new at old's position), openIds, focusedId,
   *  groups (sessionIds), sidebarOrder, lastSeenTurn. Used by /clear, restart
   *  and discard. Driven by the POST response (which carries Y), so `sessions`
   *  carries Y the instant openIds adopts it — no gap for the WS
   *  session-created/session-removed frames to race. Those frames are
   *  idempotent confirmations. Also marks newId in `justSwappedInRef` so the
   *  exit-detection effect suppresses the closing-ghost for the swap (true
   *  swaps only — evictions/replaces still animate). openIds and groups swap
   *  together, so activeGroupId stays consistent (no null-flicker).
   *
   * Before the commit, X fades out in place (WAAPI, opacity only) so the
   * eviction reads as a smooth in-place replacement: every surviving card's
   * position is unchanged (Y takes X's exact slot), so there is deliberately
   * no FLIP/slide — only X dims out and Y dims in over the same slot. The
   * fade is skipped for reduced-motion and when X's card isn't currently
   * rendered. Callers should `await` this so the clearing guard stays armed
   * through the fade. */
  const swapSession = useCallback(
    async (oldId: string, newId: string, newSession: SessionInfo) => {
      if (oldId === newId) return
      // Fade X out in place before the atomic swap unmounts it — otherwise X
      // pops out in the same frame Y appears, which reads as "remove then add".
      // Opacity only: no translateY (Y inherits X's slot, so there's no motion
      // for a slide to add — a positional nudge would read as jitter).
      // BOTH nav rows fade (sidebar card + header strip slot — navSurfaceEls):
      // the two surfaces show the same list at once, so the swap must not snap
      // one and fade the other.
      const xEls = navSurfaceEls(oldId)
      if (xEls.length > 0 && !motionSuppressed()) {
        try {
          const anims = xEls.map((el) =>
            el.animate(
              [
                { opacity: 1 },
                { opacity: 0 },
              ],
              { duration: SWAP_EXIT_MS, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' },
            ),
          )
          await anims[0].finished
        } catch {
          /* element removed mid-fade (e.g. cross-tab) — proceed with the swap */
        }
      }
      // Mark the swap so the exit-detection effect suppresses X's closing-ghost
      // (true swap → Y fades in via .entering). Callers pass an OPEN panel's id
      // (oldId ∈ openIds), so the swap always changes openIds and exit-detection
      // runs to consume this marker — no stale-entry risk.
      justSwappedInRef.current.add(newId)
      // Y's strip tab is a genuinely-new row, so it would mount-pop (fade+rise)
      // while its sidebar card fades in — two entrance animations for one
      // swap. Pre-seed the first-sight set so the swap fade below is Y's only
      // entrance on both surfaces.
      stripPoppedIdsRef.current.add(newId)
      // Commit the swap synchronously so Y's card is in the DOM before we look
      // it up for the fade-in below. In async contexts (this POST continuation)
      // React 19's scheduler would otherwise defer the commit to a
      // MessageChannel macrotask, leaving Y's card unmounted here.
      flushSync(() => {
        setPendingGroupInheritance((prev) => {
          if (!prev.has(newId)) return prev
          const next = new Map(prev)
          next.delete(newId)
          return next
        })
        setSessions((prev) => {
          const idx = prev.findIndex((s) => s.id === oldId)
          const withoutOld = idx === -1 ? prev : prev.filter((s) => s.id !== oldId)
          const existing = withoutOld.findIndex((s) => s.id === newId)
          if (existing >= 0) {
            // session-created(Y) already landed — refresh in place.
            const next = withoutOld.slice()
            next[existing] = newSession
            return next
          }
          // Insert Y at X's old position so it inherits X's sidebar slot.
          const next = withoutOld.slice()
          next.splice(idx === -1 ? withoutOld.length : idx, 0, newSession)
          return next
        })
        setOpenIds((prev) => prev.map((id) => (id === oldId ? newId : id)))
        // X is dead server-side (/clear, fork, discard) — its cached panel
        // would hold a stale store and subscription. Y joins the cache via
        // the openIds render-phase sync.
        setPanelCache((prev) => evictFromCache(prev, [oldId]))
        setFocusedId((prev) => (prev === oldId ? newId : prev))
        // Atomic X→Y: drop X and put Y in its slot in ONE update. If X is
        // already gone (session-removed teardown beat the POST response),
        // fall back to the group id recorded when X was evicted so Y still
        // lands in the right group instead of being stranded ungrouped.
        // The fallback must be resolved BEFORE the updater: React 18
        // StrictMode double-invokes updaters and keeps the second result, so
        // a ref read/delete inside the updater would find the marker already
        // consumed on the second pass and commit the stranded no-op.
        const evictedGid = evictedFromGroupRef.current.get(oldId)
        evictedFromGroupRef.current.delete(oldId)
        setGroups((prev) => {
          const swapped = evictFromGroups(prev, oldId, newId)
          if (swapped !== prev) return swapped
          return evictedGid ? placeInGroupId(prev, evictedGid, newId) : prev
        })
        setSidebarOrder((prev) => inheritSidebarOrderId(prev, oldId, newId))
        setLastSeenTurn((prev) => {
          const next = { ...prev }
          delete next[oldId]
          next[newId] = newSession.lastTurnAt ?? Date.now()
          return next
        })
      })
      // Fade the replacement in over X's now-empty slot — the in-place half of
      // the X-out/Y-in swap. batch1 no longer appends Y for evicting clears
      // (it stays pending/hidden), so Y mounts here for the first time;
      // `fill: 'backwards'` applies the transparent start keyframe in the same
      // frame the row mounts (before the browser paints), so there's no
      // opacity-1 flash. Both nav rows fade, matching the X fade-out above.
      if (!motionSuppressed()) {
        for (const yEl of navSurfaceEls(newId)) {
          yEl.animate(
            [{ opacity: 0 }, { opacity: 1 }],
            { duration: 160, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' },
          )
        }
      }
    },
    [setGroups, setLastSeenTurn, setSidebarOrder],
  )

  /** Full teardown for a session that's been removed server-side: drop it from
   *  sessions/openIds/focusedId/lastSeenTurn/sidebarOrder/groups, prune the
   *  notification edge-detector + callback registries, clear pending-delete
   *  state, and clean up a hosted side chat. Shared by the `session-removed`
   *  WS handler (cross-tab + local deletes) and `handleClear`'s error path
   *  (server processed the clear but the POST response was lost — X is dead
   *  and must be fully evicted, not just dropped from the panel). */
  const teardownRemovedSession = useCallback(
    (id: string) => {
      // A cross-tab clear can deliver session-removed(X) after the created(Y)
      // frame but before this tab has applied Y's inherited group. Place the
      // replacement into X's slot and drop X in ONE group update — the old
      // two-step (append Y, later filter X out) left a window where a frame
      // handler saw "X gone, Y not yet placed" and stranded Y ungrouped.
      const pendingReplacements = [...pendingGroupInheritance].filter(([, pending]) => pending.sourceId === id)
      const replacementIds = pendingReplacements.map(([newId]) => newId)
      const primaryReplacement = replacementIds[0]
      // Resolve X's host group BEFORE the updater (StrictMode double-invoke
      // would otherwise record it twice / see a stale view). Only record when
      // a replacement actually exists — an ordinary delete must not leave an
      // entry that a later re-created session of the same id could read.
      if (primaryReplacement) {
        const host = groups.find((g) => g.sessionIds.includes(id))
        if (host) {
          evictedFromGroupRef.current.set(id, host.id)
          // Expire the marker so an unconsumed entry can't linger (and can't
          // be read by a future session that reuses the id).
          window.setTimeout(() => evictedFromGroupRef.current.delete(id), 30_000)
        }
      }
      setGroups((prev) => {
        let next = evictFromGroups(prev, id, primaryReplacement)
        // Any extra replacements (two forks of X whose group hadn't hydrated)
        // join the same group so they aren't stranded ungrouped.
        for (const extra of replacementIds.slice(1)) {
          const host = next.find((g) => g.sessionIds.includes(primaryReplacement ?? '') || g.sessionIds.includes(extra))
          if (host) next = placeInGroupId(next, host.id, extra)
        }
        return next
      })
      setPendingGroupInheritance((prev) => {
        let changed = false
        const next = new Map(prev)
        for (const [newId, pending] of next) {
          if (newId === id || pending.sourceId === id) {
            next.delete(newId)
            changed = true
          }
        }
        return changed ? next : prev
      })
      setSessions((prev) => prev.filter((s) => s.id !== id))
      setOpenIds((prev) => prev.filter((x) => x !== id))
      // Session gone server-side — its cached panel must go with it.
      setPanelCache((prev) => evictFromCache(prev, [id]))
      setFocusedId((prev) => (prev === id ? null : prev))
      setLastSeenTurn((prev) => {
        if (!(id in prev)) return prev
        const next = { ...prev }
        delete next[id]
        return next
      })
      pruneSession(id)
      // The session is gone server-side (another tab's delete or /clear, a
      // server GC) — purge its persisted draft images so the IDB record
      // doesn't leak. Tombstoned: this tab's closing panel for X flushes its
      // draft at unmount, AFTER this delete was issued. The SAME-tab /clear
      // and /discard swaps skip this teardown (clearing guard) and purge at
      // their own swap sites instead.
      void deleteDraftImagesForRemovedSession(id)
      setDeletingSessionIds((prev) => (prev.has(id) ? new Set([...prev].filter((x) => x !== id)) : prev))
      interruptFnsRef.current.delete(id)
      recapFnsRef.current.delete(id)
      backgroundFnsRef.current.delete(id)
      turnActiveFnsRef.current.delete(id)
      scrollNavRegistry.delete(id)
      setSidebarOrder((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : prev))
      // Drop the removed session's resource-tab layout (persisted key + state).
      resourcePaneStore.removeSession(id)
      // Side chat: parent removed (cleanupSideChat) OR the side-chat session
      // itself was removed (inline — cleanupSideChat only covers the parent).
      cleanupSideChat(id)
      if (sideChatRef.current?.session.id === id) {
        const sideId = sideChatRef.current.session.id
        setSideChat(null)
        void api.delete(`/sessions/${sideId}`).catch(() => {})
        sessionStoreRegistry.delete(sideId)
      }
    },
    [cleanupSideChat, groups, pendingGroupInheritance, pruneSession, resourcePaneStore, setGroups, setLastSeenTurn, setSidebarOrder, scrollNavRegistry],
  )
  // eslint-disable-next-line react-hooks/refs -- intentional render-time ref sync (same pattern as animatePanelsRef): the WS session-removed handler (in an effect above) calls teardownRemovedSession via this ref.
  teardownRemovedSessionRef.current = teardownRemovedSession

  const closeSession = useCallback(
    (id: string) => {
      // If the closed panel hosts a Side Chat, clean up the ephemeral session.
      // The drawer's animation-driven close path also DELETEs, but we may
      // never reach it here (the drawer unmounts as soon as its parent panel
      // closes, skipping the animation). Fire-and-forget guarantees cleanup.
      cleanupSideChat(id)
      // Closing the view never changes group membership: in the
      // single-session view a group holds more sessions than are shown, so
      // "close" hides this one and leaves it in its group (performDelete
      // still removes a deleted session from its group).
      // Both state updates are derived from the fresh openIds snapshot
      // inside a single updater, avoiding the fragile cross-updater
      // side-effect pattern. The setFocusedId call is issued from
      // inside setOpenIds's updater so `next` is guaranteed to be the
      // post-filter result regardless of batching order.
      // Capture surviving panel positions before openIds shrinks so the
      // FLIP can smoothly grow them into the closed panel's space — the
      // closingPanels ghost handles the exiting panel's fade-out, but
      // without this the survivors snap to their new wider grid track.
      const prevOpen = openIdsRef.current
      const survivors = prevOpen.filter((x) => x !== id)
      if (survivors.length > 0 && survivors.length !== prevOpen.length) {
        animatePanelsRef.current?.(...survivors)
      }
      // Explicit dismissal: X-closing a panel also drops it from the
      // keep-alive cache — a hidden zombie would keep its session store
      // retained and its subscription pumping for a panel the user closed.
      setPanelCache((prev) => evictFromCache(prev, [id]))
      setOpenIds((prev) => {
        const next = prev.filter((x) => x !== id)
        // Schedule the focusedId update inside this updater where
        // `next` is in scope — safe because React runs functional
        // updaters synchronously within a single batch.
        setFocusedId((f) => (f === id ? (next[next.length - 1] ?? null) : f))
        return next
      })
    },
    [cleanupSideChat],
  )

  /** Deactivate a group: close every open panel that belongs to it WITHOUT
   *  touching group membership (the group and its members stay, so the
   *  sidebar header can re-activate it later). This is intentionally a
   *  separate path from `closeSession`, whose synced close==ungroup
   *  semantics would empty the group. The pure transition lives in
   *  `closeGroupPanelsState` so it is unit-testable without mounting App. */
  const closeGroupPanels = useCallback(
    (groupId: string) => {
      const group = groupsRef.current.find((g) => g.id === groupId)
      if (!group) return
      const prevOpen = openIdsRef.current
      const { openIds: nextOpen, focusedId: nextFocused } = closeGroupPanelsState({
        openIds: prevOpen,
        groupSessionIds: group.sessionIds,
        focusedId: focusedIdRef.current,
      })
      // Group deactivation is an explicit dismissal of every member panel
      // that was open — same keep-alive eviction semantics as closeSession.
      const closedIds = prevOpen.filter((id) => !nextOpen.includes(id))
      if (closedIds.length > 0) setPanelCache((prev) => evictFromCache(prev, closedIds))
      // FLIP any surviving (non-group) panels into the freed space, mirroring
      // closeSession. When the group was the whole open set this is a no-op.
      if (nextOpen.length !== prevOpen.length) {
        animatePanelsRef.current?.(...nextOpen)
      }
      setOpenIds(() => nextOpen)
      setFocusedId(() => nextFocused)
    },
    [],
  )

  /** Stable per-group "close all panels" handlers. Passing an inline arrow
   *  `() => closeGroupPanels(owningGroup.id)` in the panel render loop would
   *  mint a fresh function identity on every App render (every WS frame) and
   *  bust memo(ChatPanel) for every grouped panel. This map hands out a stable
   *  identity per group, rebuilding only when the group set itself changes. */
  const closeGroupPanelsHandlers = useMemo(() => {
    const map = new Map<string, () => void>()
    /* eslint-disable react-hooks/refs -- closeGroupPanels only reads refs when
       INVOKED (on click), not here during render; the arrow is a deferred
       closure, not a call, which the rule can't see through. */
    for (const g of groups) map.set(g.id, () => closeGroupPanels(g.id))
    /* eslint-enable react-hooks/refs */
    return map
    // closeGroupPanels is stable ([] deps); rebuild only when the group set
    // changes, not on every render.
  }, [groups, closeGroupPanels])

  /** When an already-open UNGROUPED session (pure-ungrouped view,
   *  activeGroupId=null) joins a group via drag or "Move to group", activate
   *  that group's view — mirror handleSelect (click a group member → sync the
   *  whole group into the grid; focus stays on the dragged session). Gates:
   *  - `prevOpen.includes(sessionId)`: only sessions ALREADY open, so
   *    create/fork (add-then-open) aren't affected — their new id hasn't
   *    reached openIdsRef yet when this runs synchronously.
   *  - no open panel is in any group: only activate from a PURE-ungrouped
   *    view. In a mixed view (some open panel already belongs to a group)
   *    activating would evict that grouped panel, which is surprising.
   *  Returns true when it activated. */
  const activateGroupViewIfOpenUngrouped = useCallback(
    (sessionId: string, groupNewIds: string[], prevGroups: SessionGroup[]): boolean => {
      if (activeGroupIdRef.current !== null) return false
      const prevOpen = openIdsRef.current
      if (!prevOpen.includes(sessionId)) return false
      const inAnyGroup = (id: string) => prevGroups.some((g) => g.sessionIds.includes(id))
      if (prevOpen.some((id) => inAnyGroup(id))) return false
      const live = new Set(sessionsRef.current.map((s) => s.id))
      const groupIds = groupNewIds.filter((id) => live.has(id))
      // Mobile/single-panel cap: if the group can't all fit, keep just the
      // dragged session rather than arbitrarily picking siblings.
      const desired = groupIds.length <= maxOpenRef.current ? groupIds : [sessionId]
      if (desired.length === prevOpen.length && desired.every((id, i) => id === prevOpen[i])) {
        return false
      }
      const survivors = prevOpen.filter((id) => desired.includes(id))
      if (survivors.length > 0) animatePanelsRef.current?.(...survivors)
      setOpenIds(desired)
      return true
    },
    [setOpenIds],
  )

  /** Move a session into a group (or out of all groups when groupId is
   *  empty). Capacity is enforced by the callers (the sidebar drag-over
   *  rejects drops onto a full group, the context menu hides full groups
   *  from "Move to group"), so we don't expect to land here against a
   *  full target. Treat that as a no-op + warning rather than silently
   *  evicting somebody — silent eviction lost work in the previous
   *  implementation when a stale view triggered the path. */
  /** Shared maxGroupSize rule — the only copy of the capacity check and its
   *  message (handleAddToGroup and the dnd-kit cross-container card→card
   *  drop both enforce it). */
  const groupCapacityError = useCallback(
    (group: SessionGroup, sessionId: string): string | null =>
      !group.sessionIds.includes(sessionId) && group.sessionIds.length >= maxGroupSize
        ? `Group "${group.name}" is full (${maxGroupSize} sessions). Remove one first.`
        : null,
    [maxGroupSize],
  )

  const handleAddToGroup = useCallback(
    (sessionId: string, groupId: string) => {
      // Compute the next groups synchronously from the ref so the openIds
      // sync below can read the result without waiting for setGroups's
      // async updater (setGroups wraps a setState whose updater runs on
      // React's schedule, not inline — a `let nextGroups` assigned inside
      // that updater would still be empty when we reach the sync code).
      const prevGroups = groupsRef.current
      let nextGroups: SessionGroup[]
      if (!groupId) {
        nextGroups = prevGroups.map((g) => ({
          ...g,
          sessionIds: g.sessionIds.filter((id) => id !== sessionId),
        }))
      } else {
        const target = prevGroups.find((g) => g.id === groupId)
        if (!target) return
        if (target.sessionIds.includes(sessionId)) return
        const capError = groupCapacityError(target, sessionId)
        if (capError) {
          toast.error(capError)
          return
        }
        nextGroups = prevGroups.map((g) => {
          const without = { ...g, sessionIds: g.sessionIds.filter((id) => id !== sessionId) }
          if (g.id !== groupId) return without
          return { ...without, sessionIds: [...without.sessionIds, sessionId] }
        })
      }
      setGroups(() => nextGroups)
      // Sync the open panel set when the active group's membership changes:
      // if the main view is currently showing exactly this group's sessions,
      // add the newly-joined session (or drop the one that just left) so the
      // view follows the group without requiring a manual re-activate.
      const active = activeGroupIdRef.current
      if (!active) {
        // No active group view. If the added session is already open and was
        // ungrouped (e.g. focus is on a single ungrouped panel and the user
        // dragged / moved it into a group), activate that group's view. No-op
        // for create/fork — see activateGroupViewIfOpenUngrouped.
        if (groupId) {
          const target = nextGroups.find((g) => g.id === groupId)
          if (target) activateGroupViewIfOpenUngrouped(sessionId, target.sessionIds, prevGroups)
        }
        return
      }
      const updated = nextGroups.find((g) => g.id === active)
      if (!updated) return
      const prevOpen = openIdsRef.current
      // isGroupView must be checked against the PRE-change group (prevGroups),
      // because prevOpen reflects what's open NOW — for a drag-OUT, prevOpen
      // still contains the session being removed, so checking against the
      // post-change `updated` would always fail and silently skip the sync.
      const prevActiveGroup = prevGroups.find((g) => g.id === active)
      const isGroupView =
        prevActiveGroup != null &&
        prevOpen.length > 0 &&
        prevOpen.every((id) => prevActiveGroup.sessionIds.includes(id))
      if (!isGroupView) return
      const desired = updated.sessionIds.slice(0, maxOpenRef.current)
      const ordered = prevOpen.filter((id) => desired.includes(id))
      for (const id of desired) if (!ordered.includes(id)) ordered.push(id)
      const final = ordered.filter((id) => desired.includes(id)).slice(0, maxOpenRef.current)
      if (final.length === prevOpen.length && final.every((id, i) => id === prevOpen[i])) return
      // FLIP-animate the surviving panels' position+width so they don't
      // teleport to their new grid-template-columns ratio when one panel
      // is added or removed (e.g. dragging a session into / out of the
      // active group). Capture must run before setOpenIds since
      // animatePanels reads current DOM positions synchronously and
      // schedules a rAF that fires after React commits the new layout.
      // Closing panels keep their own ghost-overlay exit animation
      // (`closingPanels`) and entering panels keep their `entering`
      // fade-in — this only smooths the survivors.
      const survivors = prevOpen.filter((id) => final.includes(id))
      if (survivors.length > 0) animatePanelsRef.current?.(...survivors)
      setOpenIds(final)
    },
    [setGroups, toast, setOpenIds, activateGroupViewIfOpenUngrouped, groupCapacityError],
  )

  /** The group whose sessions are currently open in the main grid.
   *  null when openIds is empty or no group fully owns the open set. */
  const activeGroupId = useMemo(() => {
    if (openIds.length === 0) return null
    return groups.find((g) => openIds.every((id) => g.sessionIds.includes(id)))?.id ?? null
  }, [openIds, groups])
  // eslint-disable-next-line react-hooks/refs -- intentional render-time ref sync (same pattern as openIdsRef etc.)
  activeGroupIdRef.current = activeGroupId

  // Remember which member each group last showed, so activating the group
  // (sidebar header, strip chip) returns to it instead of the first member.
  // The updater returns `prev` when nothing changes, which useUiState treats
  // as a no-op (no re-render, no server write).
  const shownSessionId = openIds.length === 1 ? openIds[0] : null
  useEffect(() => {
    if (!shownSessionId || !activeGroupId) return
    setGroups((prev) => rememberActiveSession(prev, activeGroupId, shownSessionId))
  }, [shownSessionId, activeGroupId, setGroups])

  /** Validate a group name. Returns `{ ok: true, name }` (trimmed) on
   *  success or `{ ok: false, error }` with a user-facing message on
   *  failure. Pure rules (empty / over-length) live in
   *  utils/group-name.ts; the case-insensitive duplicate scan stays here
   *  because it needs the live group list. `ignoreId` skips one group when
   *  checking duplicates so rename-to-same-name is a no-op, not an error. */
  const validateGroupName = useCallback(
    (raw: string, ignoreId?: string): { ok: true; name: string } | { ok: false; error: string } => {
      const issue = groupNameIssue(raw, tRuntime)
      if (issue) return { ok: false, error: issue }
      const name = raw.trim()
      const lower = name.toLowerCase()
      const dup = groups.some((g) => g.id !== ignoreId && g.name.trim().toLowerCase() === lower)
      if (dup) return { ok: false, error: tRuntime('group.duplicate', { name }) }
      return { ok: true, name }
    },
    [groups, tRuntime],
  )

  /** `initialSessionId` slots a session straight into the fresh group — the
   *  dialog's inline "Create group …" pick uses it so the new session joins
   *  by CREATION (one membership write) instead of a create-then-add pair
   *  that would need handleAddToGroup's stale groupsRef worked around. */
  const handleCreateGroup = useCallback(
    (name: string, initialSessionId?: string) => {
      const res = validateGroupName(name)
      if (!res.ok) {
        toast.error(res.error)
        return ''
      }
      const id = randomId()
      setGroups((prev) => [
        ...prev,
        { id, name: res.name, sessionIds: initialSessionId ? [initialSessionId] : [] },
      ])
      return id
    },
    [setGroups, validateGroupName, toast],
  )

  const handleAddToGroupRef = useRef(handleAddToGroup)
  const handleCreateGroupRef = useRef(handleCreateGroup)
  /* eslint-disable react-hooks/refs -- completion callbacks must use the latest group limit/name rules, not a stale render closure */
  handleAddToGroupRef.current = handleAddToGroup
  handleCreateGroupRef.current = handleCreateGroup
  /* eslint-enable react-hooks/refs */

  type CreateViewOrigin = { activeGroupId: string | null; focusedId: string | null }

  const handleCreate = useCallback(
    async (form: NewSessionForm, origin?: CreateViewOrigin) => {
      const viewOrigin = origin ?? {
        activeGroupId: activeGroupIdRef.current,
        focusedId: focusedIdRef.current,
      }
      // `groupId` / `newGroupName` are frontend-only fields — don't forward
      // them to the SDK.
      const { groupId, newGroupName, ...rest } = form
      try {
        const res = await api.post<{ session: SessionInfo }>('/sessions', rest)
        // Add Y to `sessions` locally so openSessions resolves it the instant
        // openIds adopts it below, even if the session-created WS frame lags.
        // The session-created handler refreshes it in place (idempotent — the
        // `some` guard prevents a duplicate if that frame already landed).
        setSessions((prev) => (prev.some((s) => s.id === res.session.id) ? prev : [res.session, ...prev]))
        const finish = (opened: boolean) => {
          setLastSeenTurn((prev) => ({ ...prev, [res.session.id]: res.session.lastTurnAt ?? Date.now() }))
          return opened
        }

        // Assign to group (optional — ungrouped sessions are allowed). A new
        // session only joins while the group has room; a full group makes
        // handleAddToGroup toast and refuse, leaving the session ungrouped.
        // The capacity guard reads the live ref (not the pre-await closure
        // snapshot) so a concurrent group fill is reflected here, matching
        // handleAddToGroup's own re-check.
        const targetGroup = groupId ? groupsRef.current.find((g) => g.id === groupId) : undefined
        if (groupId) handleAddToGroupRef.current(res.session.id, groupId)

        // Inline "Create group «name»" pick: mint the group through the latest
        // name validator, so a concurrent same-name group cannot slip in while
        // the session POST is pending. An invalid name leaves the session
        // ungrouped and keeps the existing toast behavior.
        const newGroupId = newGroupName
          ? handleCreateGroupRef.current(newGroupName, res.session.id) || undefined
          : undefined
        const joinsGroup = newGroupId
          ? true
          : targetGroup != null && targetGroup.sessionIds.length < maxGroupSizeRef.current

        // When viewing a group, only open the new session in the grid if it
        // actually joined that group. A refused add (full group) leaves it in
        // the sidebar so the group view is neither collapsed nor mixed with an
        // ungrouped panel. Otherwise it stays out of the grid too (different
        // group than the one being viewed).
        const effectiveGroupId = newGroupId ?? groupId ?? null
        // The POST may outlive the view it started in. Only open automatically
        // when the user is still in the SAME view (active group AND focused
        // session). A deliberate selection made while the request was pending
        // always wins over the completed create.
        const originRemovedLeavesEmptyView = viewOrigin.focusedId != null
          && !sessionsRef.current.some((s) => s.id === viewOrigin.focusedId)
          && focusedIdRef.current === null
          && openIdsRef.current.length === 0
        const viewChanged = !originRemovedLeavesEmptyView && (
          activeGroupIdRef.current !== viewOrigin.activeGroupId
          || focusedIdRef.current !== viewOrigin.focusedId
        )
        if (viewChanged) return finish(false)
        if (effectiveGroupId) {
          if (!joinsGroup || (viewOrigin.activeGroupId && effectiveGroupId !== viewOrigin.activeGroupId)) {
            return finish(false)
          }
          if (viewOrigin.activeGroupId) {
            // Same group — append to the existing group grid. openSession also
            // owns the seen-turn update, so finish() must not repeat it.
            openSession(res.session.id, res.session.lastTurnAt)
            return true
          }
          // An ordinary group-targeted create from an ungrouped view opens the
          // new session when that view has not changed.
          setFocusedId(res.session.id)
          setOpenIds([res.session.id])
          return finish(true)
        }
        if (viewOrigin.activeGroupId) {
          // An ungrouped create cannot join the active group (typically full),
          // so leave it in the sidebar instead of replacing the group grid.
          return finish(false)
        }
        setFocusedId(res.session.id)
        setOpenIds([res.session.id])
        return finish(true)
      } catch (e) {
        toast.error(tRuntime('app.createSessionFailed', { message: (e as Error).message }))
        return false
      }
    },
    [openSession, setLastSeenTurn, toast, tRuntime],
  )

  const defaultSessionCreating = useRef(false)
  /** Create immediately from the server's defaults, bypassing both the dialog
   *  and its recent-project prefill. Setup and the sidebar's default-session
   *  action share this path so their cwd/model/session-group behavior cannot drift. */
  const handleCreateDefaultSession = useCallback(async (opts?: { configSource?: 'force' | 'fresh' | 'server' }) => {
    if (defaultSessionCreating.current) return
    defaultSessionCreating.current = true
    try {
      // Capture the invocation view before any async read. Membership and the
      // decision to open must both belong to this view, even if the user
      // switches groups or focuses another session while requests are pending.
      const viewOrigin = {
        activeGroupId: activeGroupIdRef.current,
        focusedId: focusedIdRef.current,
      }
      const activeGroup = viewOrigin.activeGroupId
        ? groupsRef.current.find((g) => g.id === viewOrigin.activeGroupId)
        : undefined
      const groupId = activeGroup && activeGroup.sessionIds.length < maxGroupSizeRef.current
        ? activeGroup.id
        : undefined
      // Force a current config read rather than trusting a completed cache
      // entry from a previous profile. Setup can skip this second read because
      // its own refresh has just populated the same cache. The independent MCP
      // read starts at the same time; each keeps its own failure policy.
      const configSource = opts?.configSource ?? 'force'
      const defaultsPromise: Promise<{ cwd?: string; model?: string }> = configSource === 'server'
        ? Promise.resolve({})
        : configSource === 'fresh'
          ? Promise.resolve(peekConfig()?.defaults ?? {})
          : fetchConfig({ force: true }).then((r) => r.defaults).catch(() => ({}))
      const mcpPromise = api.get<{ servers: McpServerConfigMeta[] }>('/mcp-config').catch((err) => {
        // AppOptions.mcpConfigStore is optional: a 404 here means this host has
        // no global MCP selection to snapshot, not a failing server.
        if ((err as { status?: number }).status === 404) return { servers: [] }
        throw err
      })
      let effectiveDefaults: { cwd?: string; model?: string }
      let enabledMcpServers: string[]
      try {
        const [defaults, mcp] = await Promise.all([defaultsPromise, mcpPromise])
        effectiveDefaults = defaults
        // Every globally-enabled server is explicit at create, so resume cannot
        // widen the session to a different global set. A read failure must NOT
        // become an explicit empty selection that silently disables MCP.
        enabledMcpServers = mcp.servers.filter((s) => s.enabled !== false).map((s) => s.name)
      } catch (err) {
        toast.error(tRuntime('app.loadMcpFailed', { message: (err as Error).message }))
        return
      }
      // No `provider` field: native is the only provider, so the server's
      // effective default governs every create path (the dialog omits it too).
      const opened = await handleCreate({
        cwd: effectiveDefaults.cwd,
        model: effectiveDefaults.model,
        permissionMode: DEFAULT_NEW_SESSION_PERMISSION_MODE,
        enabledMcpServers,
        groupId,
      }, viewOrigin)
      // Close the drawer only after creation has actually opened a panel.
      // Read the viewport at completion too, since a resize can happen while
      // the create is pending.
      if (isMobileRef.current && opened) setDrawerOpen(false)
    } finally {
      defaultSessionCreating.current = false
    }
  }, [handleCreate, toast, tRuntime])

  const handleFork = useCallback(
    async (id: string, resumeSessionAt?: string) => {
      try {
        const res = await api.post<{ session: SessionInfo }>(`/sessions/${id}/fork`, {
          ...(resumeSessionAt ? { resumeSessionAt } : {}),
        })
        // Add Y to `sessions` locally so openSessions resolves it the instant
        // openIds adopts it below, even if the session-created WS frame lags
        // (session-created refreshes it in place — idempotent).
        setSessions((prev) => (prev.some((s) => s.id === res.session.id) ? prev : [res.session, ...prev]))
        // Inherit group from source session first so the fork's membership is
        // settled before we decide where (or whether) it opens. A fork only
        // joins the group while it has room — a full group (already at
        // maxGroupPanels) rejects the add, leaving the fork ungrouped.
        const sourceGroup = groups.find((g) => g.sessionIds.includes(id))
        const joinsGroup = sourceGroup != null && sourceGroup.sessionIds.length < maxGroupSizeRef.current
        if (joinsGroup) handleAddToGroup(res.session.id, sourceGroup.id)
        // Open the fork in the grid only when the source is already on screen
        // (a panel fork) AND showing it can't tear down the current view:
        //   - ungrouped source → the fork replaces the lone ungrouped panel;
        //   - grouped source with room → the fork joins the group view;
        //   - grouped source whose group is FULL → the fork can't join, so it is
        //     left in the sidebar instead of collapsing the whole group grid to a
        //     single ungrouped fork panel. A sidebar fork of an off-screen
        //     session likewise just lands in the sidebar.
        const sourceOpen = openIdsRef.current.includes(id)
        if (sourceOpen && (sourceGroup == null || joinsGroup)) {
          openSessionInGrid(res.session.id, {
            groupId: sourceGroup?.id ?? null,
            extraLive: [res.session.id],
            lastTurnAt: res.session.lastTurnAt,
          })
        }
      } catch (e) {
        toast.error(tRuntime('app.forkSessionFailed', { message: (e as Error).message }))
      }
    },
    [openSessionInGrid, groups, handleAddToGroup, toast, tRuntime],
  )

  /** Crash-recovery fork: fork a terminated session from its last completed
   *  turn (the composer choice-banner button). Distinct from handleFork:
   *  - forkFromLastSafe:true resolves the newest completed turn as the branch
   *    point, dropping a poisonous trailing crash turn.
   *  - replacesSource:true broadcasts the created frame with replacesSource so
   *    the client REPLACES the dead source's sidebar slot (Y lands in X's
   *    slot, X drops to Ungrouped) instead of the append-that-keeps-X of a
   *    manual fork.
   *  No handleAddToGroup here — the replacesSource frame drives group
   *  placement client-side. */
  const handleCrashFork = useCallback(
    async (id: string) => {
      try {
        const res = await api.post<{ session: SessionInfo }>(`/sessions/${id}/fork`, {
          forkFromLastSafe: true,
          replacesSource: true,
        })
        // Add Y to `sessions` locally so the panels resolve it the instant
        // openIds adopts it below, even if the session-created WS frame lags
        // (session-created refreshes it in place — idempotent).
        setSessions((prev) => (prev.some((s) => s.id === res.session.id) ? prev : [res.session, ...prev]))
        // Y replaces X in the open panel set + focus, mirroring the
        // replacesSource frame's X→Y inheritance for groups/sidebar order —
        // NOT openSession's eviction-append, which would leave the dead X open
        // beside Y and drop a sibling (a mixed grid). The crash-fork banner
        // only exists on X's own open panel, so X is always in openIds here.
        setOpenIds((prev) => prev.map((openId) => (openId === id ? res.session.id : openId)))
        setFocusedId((prev) => (prev === id ? res.session.id : prev))
        setLastSeenTurn((prev) => ({ ...prev, [res.session.id]: res.session.lastTurnAt ?? Date.now() }))
      } catch (e) {
        toast.error(tRuntime('app.forkSessionFailed', { message: (e as Error).message }))
      }
    },
    [setLastSeenTurn, toast, tRuntime],
  )

  /** Close the Side Chat drawer and delete the ephemeral session.
   *  Accepts an optional sessionId to target a specific session (used by
   *  the drawer's unmount cleanup). Falls back to the current sideChat ref. */
  const handleCloseSideChat = useCallback(async (sessionId?: string) => {
    const id = sessionId ?? sideChatRef.current?.session.id
    if (!id) return
    // Only clear sideChat state if it still points to this session.
    if (sideChatRef.current?.session.id === id) setSideChat(null)
    try { await api.delete(`/sessions/${id}`) } catch { /* */ }
    sessionStoreRegistry.delete(id)
  }, [])

  /** Toggle the Side Chat drawer between expanded and collapsed.
   *  Collapse hides the drawer but keeps the session alive on the server. */
  const handleToggleCollapseSideChat = useCallback(() => {
    setSideChat((prev) => {
      if (!prev) return null
      return { ...prev, collapsed: !prev.collapsed }
    })
  }, [])

  /** Create a Side Chat — ephemeral fork rendered as a drawer overlay. */
  const sideChatCreating = useRef(false)
  const handleSideChat = useCallback(
    async (id: string) => {
      if (sideChatCreating.current) return
      sideChatCreating.current = true
      try {
        // Close any existing Side Chat before creating a new one.
        // Set sideChat(null) FIRST so the old drawer's unmount cleanup
        // sees sideChatRef.current === null and skips the delete (we
        // handle it ourselves below).
        if (sideChatRef.current) {
          const oldId = sideChatRef.current.session.id
          setSideChat(null)
          try { await api.delete(`/sessions/${oldId}`) } catch { /* */ }
          sessionStoreRegistry.delete(oldId)
        }
        const res = await api.post<{ session: SessionInfo }>(`/sessions/${id}/side-chat`, {})
        setSideChat({ parentId: id, session: res.session, collapsed: false })
      } catch (e) {
        toast.error(tRuntime('app.createSideChatFailed', { message: (e as Error).message }))
      } finally {
        sideChatCreating.current = false
      }
    },
    [toast, tRuntime],
  )

  /** Create a brand-new empty session that reuses the source session's
   *  basic config (cwd, model, permissionMode) without carrying over any
   *  conversation history. Think "fork the settings, not the transcript". */
  const handleNewLikeThis = useCallback(
    async (id: string) => {
      const source = sessions.find((s) => s.id === id)
      if (!source) return
      const sourceGroup = groups.find((g) => g.sessionIds.includes(id))
      // Form building (context copy, first-party overrides, group inherit +
      // full-group drop) lives in buildNewLikeThisForm — see there.
      await handleCreate(buildNewLikeThisForm(source, sourceGroup, maxGroupSize))
    },
    [sessions, groups, handleCreate, maxGroupSize],
  )

  /** The irreversible part: actually hit the server (which kills the Query
   *  subprocess and erases persistence) and clean up local references.
   *  Used directly by Restart (create-then-delete) and by handleDelete once
   *  the user confirms the delete dialog. */
  const performDelete = useCallback(
    async (id: string, opts?: SessionDeleteOptions): Promise<boolean> => {
      try {
        await api.delete(`/sessions/${id}${opts?.deleteTranscript ? '?deleteTranscript=true' : ''}`)
        closeSession(id)
        // Purge the session's transcript cache from localStorage. Without
        // this, deleted sessions leave orphan `claude-web-session:*` keys
        // that accumulate forever and eat the ~5MB quota — eventually
        // starving small but critical keys (session-groups, sidebar-order)
        // whose writes then fail. Going through the registry destroys the
        // in-memory store first so the idle sweep can't re-persist it.
        sessionStoreRegistry.delete(id)
        // Same lifecycle for the session's persisted draft images (IDB —
        // which, unlike sessionStorage drafts, outlives the tab). The
        // removed-session variant tombstones the id so the closing panel's
        // unmount draft-flush can't resurrect the record.
        void deleteDraftImagesForRemovedSession(id)
        // Remove deleted session from any group it belongs to so the
        // group's session count stays accurate.
        setGroups((prev) =>
          prev.map((g) =>
            g.sessionIds.includes(id)
              ? { ...g, sessionIds: g.sessionIds.filter((sid) => sid !== id) }
              : g,
          ),
        )
        // Server pushes a `removed` event on the global SSE, which
        // re-prunes session state — no need to GET /sessions here.
        return true
      } catch (e) {
        toast.error(tRuntime('app.deleteSessionFailed', { message: (e as Error).message }))
        return false
      }
    },
    [closeSession, setGroups, toast, tRuntime],
  )

  /** Delete the session immediately. User-facing deletes confirm first via a
   *  ConfirmDialog at the call site (sidebar card / context menu / panel
   *  menu); resume-replace calls this directly without a confirm by design.
   *  There's no Undo grace window. A short local exit animation plays while
   *  the server DELETE is in flight; the card is removed once the
   *  `session-removed` broadcast lands. */
  const handleDelete = useCallback<SessionDeleteHandler>(
    (id, opts) => {
      // Per-id queue: duplicate ordinary deletes coalesce, while a permanent
      // confirmation behind an ordinary delete upgrades and runs next instead
      // of being silently dropped.
      setDeletingSessionIds((prev) => new Set(prev).add(id))
      deletingIdsRef.current.run(id, opts, performDelete, () => {
        if (deletingIdsRef.current.hasPending(id)) return
        // Only the queue's last operation controls the exit-animation flag;
        // an earlier ordinary failure must not clear a pending permanent one.
        setDeletingSessionIds((prev) => {
          if (!prev.has(id)) return prev
          const next = new Set(prev)
          next.delete(id)
          return next
        })
      })
    },
    [performDelete],
  )
  // Stable ref so resumeIntoPanel can call the latest handleDelete without
  // itself depending on it — keeps resumeIntoPanel's identity stable. Same
  // pattern as handleSelectRef.
  // eslint-disable-next-line react-hooks/refs -- intentional render-time ref sync
  handleDeleteRef.current = handleDelete

  /** Create a fresh session with the same config, then delete the old one.
   *  Create-first ensures the old session is preserved if creation fails. */
  const handleRestart = useCallback(
    async (id: string) => {
      const source = sessions.find((s) => s.id === id)
      if (!source) return
      let swapped = false
      // Guard the WS session-removed(X) teardown while the swap's exit fade is
      // in flight: without it, a cross-tab delete during the fade would tear X
      // down before swapSession slots Y, dropping the group position. Same
      // pattern as handleClear / handleDiscard.
      clearingIdsRef.current.add(id)
      try {
        // Create the replacement session (no groupId — swapSession moves the
        // group slot X→Y atomically, avoiding handleAddToGroup's overflow
        // eviction kicking a sibling out while the old session still occupies
        // its slot). `joinGroupOf: id` makes the server's `session-created(Y)`
        // broadcast carry `joinGroupOf: X`, so every tab appends Y to X's
        // group the instant Y appears — no "Ungrouped" flash before this POST
        // resolves and swapSession runs (swapSession then evicts X).
        const res = await api.post<{ session: SessionInfo }>(
          '/sessions',
          buildRestartSessionBody(source),
        )
        // Atomic X→Y swap (sessions/openIds/focusedId/groups/sidebarOrder/
        // lastSeenTurn). Y mounts fresh and plays .entering. swapSession also
        // inserts Y into `sessions`, so openSessions resolves it with no gap.
        // Awaited so the exit fade completes (and X stays guarded) before the
        // delete below broadcasts session-removed(X).
        await swapSession(id, res.session.id, res.session)
        swapped = true
        // Delete the old session server-side. performDelete→closeSession cleans
        // up side-chat/registry; its openIds/groups/sessions filters are
        // no-ops (swapSession already moved X→Y), and the WS session-removed(X)
        // teardown is likewise a no-op for the swapped state.
        await performDelete(id)
      } catch (e) {
        if (swapped) {
          // performDelete failed (e.g. network) AFTER swapSession already
          // removed X locally. X is still alive server-side — re-add it to the
          // sidebar so it isn't orphaned/invisible until a page reload. (If X
          // was cross-tab-deleted during the POST await, this re-adds a dead
          // session; clicking it 404s — reload recovers. The network-failure
          // case dominates, so re-adding is net-positive.)
          setSessions((prev) => (prev.some((s) => s.id === id) ? prev : [source, ...prev]))
        }
        // Clear any evicting replacement marker for X that swapSession never
        // consumed (POST failed after the session-created(Y) broadcast) — with
        // batch1 no longer appending Y, a stuck pending would hide Y forever.
        setPendingGroupInheritance((prev) => {
          let changed = false
          const next = new Map(prev)
          for (const [newId, pending] of next) {
            if (pending.evicting && pending.sourceId === id) {
              next.delete(newId)
              changed = true
            }
          }
          return changed ? next : prev
        })
        toast.error(tRuntime('app.restartSessionFailed', { message: (e as Error).message }))
      } finally {
        clearingIdsRef.current.delete(id)
        clearingServerRemovedRef.current.delete(id)
      }
    },
    [sessions, performDelete, toast, swapSession, tRuntime],
  )

  /** Activate a group: show the member it last showed (or its first live
   *  member) in the main area. */
  const handleActivateGroup = useCallback(
    (groupId: string) => {
      const group = groups.find((g) => g.id === groupId)
      if (!group) return
      const shown = groupActivationTarget(group, sessions.map((s) => s.id))
      const valid = shown ? [shown] : []
      if (valid.length === 0) return
      setOpenIds(valid)
      setFocusedId(valid[0])
      setLastSeenTurn((prev) => {
        const next = { ...prev }
        const now = Date.now()
        for (const id of valid) next[id] = now
        return next
      })
      // Resume dormant sessions in the background — but NOT ones the user
      // deliberately slept (slept:true). Those stay dormant until an explicit
      // click / drop / Resume-button wakes them. Terminated sessions are never
      // auto-resumed here either: a recoverable (canRetryResume) one opens to
      // the composer's Resume / Fork-from-last-completed choice banner.
      for (const id of valid) {
        const s = sessions.find((x) => x.id === id)
        // !s.slept: a deliberately-slept session isn't woken behind the
        // user's back. !s.terminated: a crashed session must not silently
        // re-run the poison turn — the user chooses via the banner.
        // shouldAutoResumeOnSelect(auto:true) also refuses spawn_failed,
        // so a doomed spawn is not re-armed by group activation (the other
        // door besides subscribe / handleSelect).
        if (s && shouldAutoResumeOnSelect(s, { auto: true }) && !resumingRef.current.has(id)) {
          const pm = sessionsRef.current.find((s) => s.id === resumeTargetPanelIdRef.current)?.permissionMode
          void api.post(`/sessions/${id}/resume`, {
            permissionMode: pm,
          }).catch((err) => {
            // Background auto-resume: no per-session toast spam — just signal
            // the gate once if the credential is gone.
            if (isSetupRequiredError((err as Error).message)) notifySetupRequired()
          })
        }
      }
    },
    [groups, sessions, setLastSeenTurn],
  )

  /** Resume a dormant session. Handles the resuming-set bookkeeping,
   *  the API call, and error display. `afterSuccess` runs after the
   *  sessions state is updated with the fresh session. */
  const resumeSession = useCallback(
    async (id: string, afterSuccess: (res: { session: SessionInfo }) => void, opts?: { allowAdopt?: boolean }) => {
      setResuming((prev) => new Set(prev).add(id))
      try {
        const pm = sessionsRef.current.find((s) => s.id === resumeTargetPanelIdRef.current)?.permissionMode
        const res = await api.post<{ session: SessionInfo }>(`/sessions/${id}/resume`, {
          permissionMode: pm,
          // Only picker-originated calls pass allowAdopt — automatic callers
          // (group activation, select/drop of known sessions) must not adopt.
          allowAdopt: opts?.allowAdopt === true,
        })
        setSessions((prev) => prev.map((p) => (p.id === id ? res.session : p)))
        afterSuccess(res)
      } catch (e) {
        const msg = (e as Error).message
        // Phase 3c setup-required: the session runs on native and the API
        // key is gone. Signal the app gate (SetupPage) — reads stay on disk;
        // configuring restores the session. Never a dead-session wall.
        if (isSetupRequiredError(msg)) {
          notifySetupRequired()
          toast.error(tRuntime('setup.apiKeyRequired'))
        } else if (!/transcript file is missing/i.test(msg)) {
          // The 410 "transcript file is missing" path also flips the
          // session to terminated server-side and broadcasts a session-
          // update; the panel's bottom-of-composer "session ended"
          // banner already explains that, so a global toast would just
          // duplicate the message. Silently swallow this one variant.
          // Add an "Open" action so the user can jump to the session
          // even though the resume failed (the panel still mounts as
          // a dormant card, useful for retry / delete).
          toast.error(tRuntime('app.resumeSessionFailed', { message: msg }), {
            actionLabel: tRuntime('action.open'),
            onClick: () => { void handleSelectRef.current(id) },
          })
        }
      } finally {
        setResuming((prev) => {
          const next = new Set(prev)
          next.delete(id)
          return next
        })
      }
    },
    [toast, tRuntime],
  )

  /** Put a live, idle session into dormant state (release the SDK subprocess
   *  + subscribers) without deleting it. Reversible via resumeSession / click.
   *  The button is only rendered for idle sessions, so a 409 ("working") is
   *  unexpected — handled as a revert + info toast. Optimistically flips the
   *  session to dormant so the UI transitions immediately; the server's
   *  subsequent session-update broadcast reconciles (idempotent). */
  const sleepSession = useCallback(
    async (id: string) => {
      const prev = sessionsRef.current.find((s) => s.id === id)
      setSessions((cur) => cur.map((s) => (s.id === id
        ? {
          ...s,
          running: false,
          phase: 'dormant',
          working: false,
          workingSince: undefined,
          pendingPermissionCount: 0,
          // Mark deliberately-slept so auto/background resume paths (group
          // sibling resume, programmatic group open) skip this session —
          // only an explicit click/drop/Resume-button should wake it.
          slept: true,
        }
        : s)))
      try {
        const res = await api.post<{ session: SessionInfo }>(`/sessions/${id}/sleep`, {})
        setSessions((cur) => cur.map((s) => (s.id === id ? res.session : s)))
      } catch (e) {
        // Revert to the pre-sleep state.
        if (prev) setSessions((cur) => cur.map((s) => (s.id === id ? prev : s)))
        const msg = (e as Error).message
        if (/working/i.test(msg)) toast.info(tRuntime('app.sleepBusy'))
        else toast.error(tRuntime('app.sleepSessionFailed', { message: msg }))
      }
    },
    [toast, tRuntime],
  )

  /** Select a session. Dormant (not running, not terminated) sessions are
   *  resumed first — the server spins up a fresh Query with
   *  `options.resume`, then the SSE replay fills in the transcript.
   *
   *  A group is a synced workspace: clicking any member opens the WHOLE
   *  group (up to maxOpen panels) and focuses the clicked one, so the open
   *  panel set always mirrors group membership. Ungrouped sessions open in
   *  single-panel mode (replace the current panels). On mobile (single
   *  panel) a group larger than maxOpen degrades to opening just the
   *  clicked session. */
  const handleSelect = useCallback(
    async (id: string, opts?: { auto?: boolean; allowAdopt?: boolean }) => {
      // `auto` marks an automatic open (URL-hash restore on page refresh /
      // deep link) as opposed to an explicit user click. Automatic restores
      // must not wake a session the user deliberately slept (slept:true) —
      // only an explicit click / drop / Resume button does. The panel layout
      // (group sync, focus, dormant empty-state) is identical either way.
      const auto = opts?.auto === true
      const s = sessionsRef.current.find((x) => x.id === id)
      if (!s) {
        // Unknown id (stale deep link, deleted session, …). Don't add it to
        // openIds: the invariant is openIds ⊆ sessions (see the openSessions
        // memo) — an unresolvable id would leave a ghost entry that widens the
        // grid while rendering no panel (empty-state shifted into the first
        // column) and persists the stale id in the URL hash via writeHash.
        return
      }

      const sessionGroup = groups.find((g) => g.sessionIds.includes(id))

      // Ungrouped session → single-panel mode (replace all open panels).
      if (!sessionGroup) {
        setLastSeenTurn((prev) => ({ ...prev, [id]: s.lastTurnAt ?? Date.now() }))
        // `s.canRetryResume`: a transiently-terminated session (crash /
        // query error) may still be recoverable — attempt the resume; the
        // server probes the transcript and 410s if it's genuinely gone.
        // Ungrouped opens never auto-wake a deliberately-slept session
        // (treated as auto regardless of how it was opened) — the panel
        // opens to the dormant empty-state with a Resume button instead.
        if (shouldAutoResumeOnSelect(s, { auto: true }) && !resumingRef.current.has(id)) {
          await resumeSession(id, () => {
            setOpenIds([id])
            setFocusedId(id)
          }, { allowAdopt: opts?.allowAdopt === true })
        } else {
          setOpenIds([id])
          setFocusedId(id)
        }
        return
      }

      // Grouped session — sync the whole group into the main grid and focus
      // the clicked member. The pure `openTargetForSession` is the single
      // "what should the grid show" rule shared with palette/resume/fork:
      // every live group member when they all fit, otherwise just the clicked
      // one (mobile single-panel). `sameSet` detects the already-synced case
      // so a plain refocus doesn't churn the panels or clobber siblings'
      // unread dots.
      const target = openTargetForSession({
        id,
        groups,
        liveSessionIds: sessionsRef.current.map((x) => x.id),
        maxOpen: maxOpenRef.current,
      })
      if (!target) return // id is live + grouped (checked above) — defensive.
      const groupIds = target.openIds
      const prevOpen = openIdsRef.current
      const sameSet =
        prevOpen.length === groupIds.length && groupIds.every((gid) => prevOpen.includes(gid))

      setLastSeenTurn((prev) => {
        const next = { ...prev }
        const now = Date.now()
        next[id] = s.lastTurnAt ?? now
        // When switching the grid to this group, mark every member seen so
        // newly-opened panels don't flash unread. When already synced, only
        // the clicked member is touched — siblings keep their unread state.
        if (!sameSet) {
          for (const gid of groupIds) {
            if (gid === id) continue
            const sib = sessionsRef.current.find((x) => x.id === gid)
            next[gid] = sib?.lastTurnAt ?? now
          }
        }
        return next
      })

      if (!sameSet) {
        setOpenIds(groupIds)
        // Resume dormant siblings fire-and-forget so they're live by the
        // time the user looks at them. The clicked member is resumed
        // (awaited) below — skipping it here avoids a double resume.
        // Skip siblings the user deliberately slept (slept:true): those stay
        // dormant until explicitly woken (their panel shows the dormant
        // empty-state with a Resume button). Skip terminated ones too — a
        // crashed sibling opens to its choice banner, never auto-resumes.
        for (const gid of groupIds) {
          if (gid === id) continue
          const sib = sessionsRef.current.find((x) => x.id === gid)
          if (sib && !sib.running && !sib.slept && !sib.terminated && !resumingRef.current.has(gid)) {
            void resumeSession(gid, () => {}).catch(() => {})
          }
        }
      }
      setFocusedId(id)

      // Resume the clicked session if dormant (resume FIRST so it's live
      // before the user interacts). Running sessions are already open in
      // the grid via setOpenIds above. Hard-terminal sessions are dead;
      // transiently-terminated ones (canRetryResume) still get a resume
      // attempt (the server 410s if the transcript is truly gone). An
      // `auto` open (page-refresh hash restore) must NOT wake a session the
      // user deliberately slept — only an explicit click / drop / Resume
      // button does (see shouldAutoResumeOnSelect).
      if (!shouldAutoResumeOnSelect(s, { auto })) return
      if (resumingRef.current.has(id)) return
      await resumeSession(id, () => {}, { allowAdopt: opts?.allowAdopt === true })
    },
    [resumeSession, groups, setLastSeenTurn],
  )
  // Keep a stable ref so notification onClick handlers can call the
  // full handleSelect logic (group switch, dormant resume, unread clear)
  // without the useCallback depending on handleSelect directly.
  // eslint-disable-next-line react-hooks/refs -- intentional render-time ref sync, same rationale as the block above
  handleSelectRef.current = handleSelect
  // Mod+1..3 (registered with the other shortcuts): the Nth live member of
  // the shown session's group, or the shown session itself when ungrouped.
  // eslint-disable-next-line react-hooks/refs -- intentional render-time ref sync (the shortcut list is built once)
  showGroupSessionRef.current = (index: number) => {
    const shown = openIdsRef.current[0]
    const gid = activeGroupIdRef.current
    const group = gid ? groupsRef.current.find((g) => g.id === gid) : undefined
    const live = new Set(sessionsRef.current.map((s) => s.id))
    const members = group ? group.sessionIds.filter((id) => live.has(id)) : shown ? [shown] : []
    const target = members[index - 1]
    if (!target) return
    if (target === shown) {
      setFocusedId(target)
      setPanelFocusSignals((s) => [s[0] + 1, s[1], s[2]] as [number, number, number])
      return
    }
    void handleSelectRef.current(target)
  }
  // eslint-disable-next-line react-hooks/refs -- intentional render-time ref sync
  sidePanelSetOpenRef.current = (next) => sidePanel.setOpen(next(sidePanel.open))

  // Manual search opens clear any previous palette target; the palette sets a
  // fresh target immediately after calling this.
  const openSearchPanel = useCallback(
    (id: string) => {
      setMessageJumpTarget(null)
      handleOpenSearch(id)
    },
    [handleOpenSearch],
  )

  const handleSelectMessage = useCallback(
    (hit: MessageSearchHit, query: string) => {
      openSearchPanel(hit.sessionId)
      const target = createMessageJumpTarget(hit, query, ++jumpNonceRef.current)
      setMessageJumpTarget(target)
      void handleSelect(hit.sessionId)
    },
    [handleSelect, openSearchPanel],
  )
  // Sidebar selection wrapper: on mobile, also close the drawer after picking
  // a session. Memoised so SessionList's `renderCard` useCallback (which lists
  // onSelect as a dependency) keeps a stable identity — an inline arrow here
  // would invalidate it on every App render and re-render the whole list.
  // `isMobile` only flips at the breakpoint, so on desktop this stays stable.
  const handleSelectFromSidebar = useCallback(
    (id: string) => {
      void handleSelect(id)
      if (isMobile) setDrawerOpen(false)
    },
    [handleSelect, isMobile],
  )

  /** When focus changes to an open panel, bump its seen-turn so the unread
   *  dot disappears. Focusing an already-read panel is a no-op. Uses
   *  `sessionsRef.current` so the callback's identity stays stable across
   *  every `session-update` WS frame — otherwise each <ChatPanel>'s
   *  `onFocus` prop churns and defeats memoisation. */
  const focusPanel = useCallback(
    (id: string) => {
      setFocusedId(id)
      const s = sessionsRef.current.find((x) => x.id === id)
      setLastSeenTurn((prev) => bumpLastSeen(prev, id, s?.lastTurnAt))
    },
    [setLastSeenTurn],
  )

  // Deep linking: sync URL hash ↔ open panels. Ref-backed callbacks so
  // the hook's effects never re-run on identity churn.
  const openSessionFromUrlRef = useRef((id: string) => { handleSelectRef.current(id, { auto: true }) })
  const focusPanelFromUrlRef = useRef((id: string) => { focusPanel(id) })
  /* eslint-disable react-hooks/refs -- intentional render-time ref read; useSessionUrl stores the value in its own ref on mount */
  useSessionUrl({
    sessionsLoaded,
    groupsLoaded: !uiStateLoading,
    openIds,
    focusedId,
    maxOpen,
    onOpenSession: openSessionFromUrlRef.current,
    onFocusPanel: focusPanelFromUrlRef.current,
  })
  /* eslint-enable react-hooks/refs */

  /** Derive unread flags from the session list + lastSeenTurn. A session
   *  is unread when `s.lastTurnAt > lastSeenTurn[id]` — regardless of
   *  whether the session is open. The session-update WS handler bumps
   *  `lastSeenTurn[focusedId]` whenever a new turn arrives on the focused
   *  panel in a focused window, so "user is actively watching" naturally
   *  clears the flag. Non-focused open panels (a 2-up/3-up layout) do
   *  show unread, which matches user expectations from chat apps. */
  const unread = useMemo(
    () => computeUnread(sessions, lastSeenTurn),
    [sessions, lastSeenTurn],
  )

  // Update the window title when unread count changes.
  useEffect(() => {
    const count = Object.values(unread).filter(Boolean).length
    document.title = count > 0 ? `(${count}) claude-react-web` : 'claude-react-web'
  }, [unread])

  /** Open sessions, rendered in the order they were opened. Membership follows
   *  `openIds` (the source of truth for open panels); `sessions` supplies the
   *  SessionInfo. Every handler that mints a new id (create/fork via local
   *  setSessions; clear/restart via swapSession) inserts it into `sessions` in
   *  the same batch openIds adopts it, so there's no gap for the WS
   *  session-created frame to race — no cache needed. A deleted-on-server
   *  session is removed from `openIds` by its `session-removed` frame and so
   *  disappears here. */
  const openSessions = useMemo(
    () => resolvedOpenIds.map((id) => sessions.find((s) => s.id === id)).filter((s): s is SessionInfo => !!s),
    [resolvedOpenIds, sessions],
  )
  const resolvedOpenIdSet = useMemo(() => new Set(resolvedOpenIds), [resolvedOpenIds])

  /** Titlebar session tabs: the live members of the shown session's group in
   *  group order, or the open view itself when it is ungrouped / empty. */
  const titlebarSessions = useMemo(() => {
    const group = activeGroupId ? groups.find((g) => g.id === activeGroupId) : undefined
    if (!group) return openSessions
    const byId = new Map(sessions.map((s) => [s.id, s]))
    return group.sessionIds.map((id) => byId.get(id)).filter((s): s is SessionInfo => !!s)
  }, [activeGroupId, groups, sessions, openSessions])

  /** Sessions whose PanelSlot must render: the open view first, then cached
   *  (hidden) ids. Open ids first keeps the visible panels' DOM order — and
   *  grid auto-placement — stable while the cache churns behind them.
   *  (panelCache itself is declared up with the other panel state — the
   *  swap/teardown/close callbacks that evict from it sit above this
   *  point.) */
  const renderedSessions = useMemo(
    () =>
      renderedPanelIds(resolvedOpenIds, panelCache)
        .map((id) => sessions.find((s) => s.id === id))
        .filter((s): s is SessionInfo => !!s),
    [resolvedOpenIds, panelCache, sessions],
  )

  const updateSession = useCallback((s: SessionInfo) => {
    setSessions((prev) => prev.map((p) => (p.id === s.id ? s : p)))
  }, [])

  // Stable wrappers for ChatPanel.memo — inline arrows would create a new
  // function identity on every App render and bust the shallow comparison.
  const handleResumePanel = useCallback(
    (id: string) => {
      void resumeSession(id, () => {})
    },
    [resumeSession],
  )
  const handleCloseHistory = useCallback(() => setHistoryPanelOpen(false), [])

  // ── Panel exit animation + entering DOM class ───────────────────────
  // Entering IDs are already computed during render (enteringSetRef).
  // This effect applies the `.entering` class to the real DOM and
  // detects exited panels for the closing-ghost overlay.
  const prevExitIdsRef = useRef<string[]>([])
  useLayoutEffect(() => {
    const bodyEl = bodyRef.current

    // Apply .entering class to newly-entering panels.
    for (const id of enteringSetRef.current) {
      const el = bodyEl?.querySelector<HTMLElement>(`[data-panel-id="${id}"]`)
      if (el) el.classList.add('entering')
    }

    // Exiting: panels in prev but not in next. Capture their DOM rects
    // BEFORE React removes them so we can overlay the closing ghost at
    // the exact same position. Uses a separate ref from the entering
    // detection because prevOpenIdsRef is updated during render.
    const prevIds = prevExitIdsRef.current
    const nextSet = new Set(openIds)
    prevExitIdsRef.current = openIds
    // Keep-alive: an id that left the view but stayed in the cache is
    // HIDDEN, not gone — no closing ghost (and its collapsed rect would
    // snapshot a 0×0 box anyway). Only ids that left BOTH ghost. The
    // closure reads this render's panelCache — evictions always co-occur
    // with an openIds change, which re-runs this effect, so it is never
    // stale where it matters.
    const gone = ghostableIds(
      prevIds.filter((id) => !nextSet.has(id)),
      panelCache,
    ).map((id) => ({ id }))
    // Swap-detection: suppress the closing-ghost ONLY for a true X→Y swap
    // (driven by `swapSession`, which marks the new id in `justSwappedInRef`).
    // A structural 1-for-1 check (gone==1 && added==1) would ALSO match
    // maxOpen eviction, single-panel session switch, and slot drag-replace —
    // all genuine closes that should play the ghost. Consume the marker BEFORE
    // the gone==0 early return: a swap whose oldId is NOT open (e.g. restart
    // from the sidebar) leaves openIds unchanged in contents (but new ref), so
    // gone==0 — the marker must still be cleared or it leaks and later
    // false-suppresses an unrelated close.
    const prevSet = new Set(prevIds)
    const added = openIds.filter((id) => !prevSet.has(id))
    const swappedIn = justSwappedInRef.current
    justSwappedInRef.current = new Set()
    if (gone.length === 0) return
    if (gone.length === 1 && added.length === 1 && swappedIn.has(added[0])) return
    const snapshots = gone
      .map(({ id }) => {
        const session = sessionsRef.current.find((s) => s.id === id)
        if (!session || !bodyEl) return null
        const panelEl = bodyEl.querySelector<HTMLElement>(`[data-panel-id="${id}"]`)
        if (!panelEl) return null
        const panelR = panelEl.getBoundingClientRect()
        const bodyR = bodyEl.getBoundingClientRect()
        return {
          id,
          session,
          rect: new DOMRect(panelR.left - bodyR.left, panelR.top - bodyR.top, panelR.width, panelR.height),
        }
      })
      .filter(Boolean) as { id: string; session: SessionInfo; rect: DOMRect }[]
    if (snapshots.length === 0) return
    setClosingPanels((prev) => [...prev, ...snapshots])
    // `panelCache` in the deps only re-runs this on cache churn with `gone`
    // empty (early return above) — the ghost decision itself always
    // co-occurs with an openIds change; listing it keeps exhaustive-deps
    // honest about the closure read.
  }, [openIds, panelCache, bodyRef])

  // ── Panel swap animation ─────────────────────────────────────────────
  // animatePanels is called AFTER a state update (swapPanels / handleReorderInGroup).
  // It captures old positions of the given panel IDs, waits for the
  // browser to paint the new grid layout, then FLIP-animates them all
  // simultaneously — A slides to B's spot and vice versa.
  //
  // The capture also records width so the FLIP includes a scaleX component:
  // moving a session in/out of the active group changes openIds.length,
  // which re-flows grid-template-columns and snaps the surviving panels
  // to new widths. Without the scale, survivors teleport to their new
  // size while only the position smoothly slides — the user sees an
  // instant width jump. Height is captured too for symmetry but in
  // practice all panels are full-height so scaleY stays at 1.
  const animatePanels = useCallback((...ids: string[]) => {
    if (motionSuppressed()) return
    const bodyEl = bodyRef.current
    if (!bodyEl) return
    const bodyR = bodyEl.getBoundingClientRect()
    // Capture OLD positions (the "First" of FLIP) keyed by id — NOT by DOM
    // element reference. Panels are now keyed by session id (`<PanelSlot
    // key={s.id}>`), so a swap/reorder moves the same DOM node rather than
    // remounting it; holding `el` across the rAF would still work. We
    // re-query by id in the rAF anyway as a defensive measure: it resolves
    // the live node regardless of how React reconciled the commit, and keeps
    // the animation correct if the subtree is ever remounted for another
    // reason (e.g. an ErrorBoundary reset).
    const snapshots: { id: string; x: number; y: number; w: number; h: number }[] = []
    for (const id of ids) {
      const el = bodyEl.querySelector<HTMLElement>(`[data-panel-id="${id}"]`)
      if (!el) continue
      const r = el.getBoundingClientRect()
      snapshots.push({ id, x: r.left - bodyR.left, y: r.top - bodyR.top, w: r.width, h: r.height })
    }
    if (snapshots.length === 0) return
    // Wait for the grid to repaint with the new order, then animate.
    requestAnimationFrame(() => {
      const opts: KeyframeAnimationOptions = { duration: 180, easing: 'cubic-bezier(.2,.8,.2,1)' }
      const bodyR2 = bodyEl.getBoundingClientRect()
      for (const { id, x, y, w, h } of snapshots) {
        const el = bodyEl.querySelector<HTMLElement>(`[data-panel-id="${id}"]`)
        if (!el) continue
        const r = el.getBoundingClientRect()
        const dx = x - (r.left - bodyR2.left)
        const dy = y - (r.top - bodyR2.top)
        const sx = r.width > 0 ? w / r.width : 1
        const sy = r.height > 0 ? h / r.height : 1
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) continue
        el.animate(
          [
            { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`, transformOrigin: 'top left' },
            { transform: 'translate(0, 0) scale(1, 1)', transformOrigin: 'top left' },
          ],
          opts,
        )
      }
    })
  }, [bodyRef])
  // Expose animatePanels through the ref declared near handleAddToGroup
  // so that earlier callbacks (defined before this useCallback runs) can
  // invoke it without a TDZ violation. Render-phase mutation of a ref is
  // safe — no React render-output depends on .current.
  // eslint-disable-next-line react-hooks/refs -- intentional render-time ref sync (same pattern as openIdsRef etc.)
  animatePanelsRef.current = animatePanels

  // Scroll-position memory for panel reorders AND the keep-alive cache.
  // Both reordering openIds and switching sessions move the keyed
  // <ChatPanel> DOM subtrees (React insertBefore), and Chromium DROPS a
  // moved scroller's scrollTop — measured: a hidden-then-reshown panel
  // comes back at 0 with zero JS scrollTop writes in between. The memory
  // holds each VISIBLE panel's scrollTop, snapshotted in the render phase
  // (BEFORE the DOM mutation — post-commit the offset is already gone) on
  // every openIds change, and survives the panel's hidden period; the
  // restore layout effect writes it back after commit, before paint.
  // Idempotent: if the offset survived (no DOM move), the write is a no-op.
  const panelScrollMemoryRef = useRef<Map<string, PanelScrollSnapshot> | null>(null)

  /** Merge every VISIBLE panel's scrollTop into the scroll memory. Used by
   *  the drag-reorder paths (right before their setOpenIds) — the
   *  render-phase snapshot below runs on every openIds change anyway, so
   *  these calls are redundant-but-harmless belt for non-openIds mutations. */
  const snapshotPanelScrolls = useCallback(() => {
    const bodyEl = bodyRef.current
    if (!bodyEl) return
    const mem = panelScrollMemoryRef.current ?? (panelScrollMemoryRef.current = new Map())
    for (const panel of bodyEl.querySelectorAll<HTMLElement>('[data-panel-id]')) {
      const id = panel.dataset.panelId
      if (!id) continue
      const scroller = panel.querySelector<HTMLElement>('.chat-messages-wrap:not([data-static-transcript]) .chat-virtuoso-scroller')
      // Visible scrollers only: a cached (display:none) panel's scroller is
      // collapsed — scrollTop READS 0 there (snapshotting a hidden panel
      // would clobber its remembered value).
      const snapshot = scroller != null ? scrollerSnapshot(scroller) : null
      if (snapshot != null) mem.set(id, snapshot)
    }
  }, [bodyRef])

  /** Per-mounted-panel show sequence. Fresh/LRU-remounted panels start at 1;
   *  only a cache hit entering the open view increments it. Pruned with the
   *  same cache membership as scroll memory, so an evicted id never inherits
   *  its previous epoch. */
  const panelShowEpochsRef = useRef<Map<string, number>>(new Map())
  const panelReassertEpochsRef = useRef<Map<string, number>>(new Map())

  useAppScrollRestoration({
    bodyRef,
    openIds,
    panelCache,
    panelScrollMemoryRef,
    panelShowEpochsRef,
    panelReassertEpochsRef,
  })

  const endPanelExit = useCallback((id: string) => {
    setClosingPanels((prev) => prev.filter((p) => p.id !== id))
  }, [])

  // Fallback for reduced-motion: onAnimationEnd never fires when CSS
  // sets animation:none, so closing-panel ghosts would leak forever.
  // Detect the preference and immediately clear any closing panels.
  useEffect(() => {
    if (closingPanels.length === 0) return
    if (motionSuppressed()) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- when the user prefers reduced motion, onAnimationEnd never fires (CSS sets animation:none), so closing-panel ghosts would leak forever; clearing them here is the documented escape hatch for that media-query case, not a cascading-render anti-pattern.
      setClosingPanels([])
    }
  }, [closingPanels.length])

  // ── Entering-panel detection (render phase) ──────────────────────────
  // We diff openIds during render (not in an effect) so the `.entering`
  // flag is available in the same render that first mounts the panel.
  // The useLayoutEffect below applies the class to the real DOM for the
  // first frame (before the browser paints). A state nudge in
  // handlePanelAnimEnd then forces a re-render so React's virtual DOM
  // reconciles and removes the class via its normal className commit.
  const enteringSetRef = useRef<Set<string>>(new Set())
  /** Keep-alive re-show flavor of entering (see the diff block below): the
   *  panel-enter replay — 320ms with a transparent hold masking Virtuoso's
   *  stale-position frames. Drained by the same handlePanelAnimEnd. */
  const replayEnterSetRef = useRef<Set<string>>(new Set())
  /* eslint-disable react-hooks/refs -- intentional: render-phase diff for entering-panel detection + keep-alive cache sync */
  if (prevOpenIdsRef.current !== openIds) {
    const prevSet = new Set(prevOpenIdsRef.current)
    // Entering covers BOTH fresh mounts and keep-alive re-shows, with a
    // different flavor each: a fresh mount pops in at once (180ms, no hold —
    // there is no stale Virtuoso position to mask), while a cache re-show
    // uses the replay flavor (320ms with a transparent hold) so the few
    // frames where Virtuoso repaints its stale internal scroll position stay
    // invisible. Reduced motion skips both sets entirely (no class, no
    // animation, no onAnimationEnd dependency). Both sets are drained by
    // handlePanelAnimEnd (CSS animationend), so an id whose animation is
    // interrupted mid-flight by another hide replays on its next show —
    // self-consistent for rapid switching.
    const cachedSet = new Set(panelCache)
    const motionEnabled = !motionSuppressed()
    for (const id of openIds) {
      if (!prevSet.has(id)) {
        panelShowEpochsRef.current.set(id, nextPanelShowEpoch(panelShowEpochsRef.current.get(id)))
        if (motionEnabled) {
          if (cachedSet.has(id)) replayEnterSetRef.current.add(id)
          else enteringSetRef.current.add(id)
        }
      }
    }
    prevOpenIdsRef.current = openIds
    // Fold the new view into the cache (LRU head = the view; ids leaving the
    // view keep their place behind it). Render-phase setState — the
    // React-documented adjust-state-on-change pattern, same escape hatch as
    // the diff above: the COMMITTED render must already see the updated
    // cache, or a panel leaving the view would unmount for one render
    // first. Idempotent by the ref guard; mergeOpenIntoCache returns the
    // same reference when nothing changed.
    const nextCache = mergeOpenIntoCache(panelCache, openIds, maxOpenRef.current + PANEL_CACHE_EXTRA)
    if (nextCache !== panelCache) setPanelCache(nextCache)
    // Scroll memory: snapshot every VISIBLE panel's scrollTop here in the
    // render phase — BEFORE React commits, because committing this change
    // reorders/moves/hides keyed PanelSlots and Chromium DROPS a moved
    // scroller's offset (measured: re-shown panel at 0 with zero JS writes).
    // The restore layout effect after commit writes the memory back; hidden
    // panels keep their remembered value across the hidden period.
    snapshotPanelScrolls()
    const mem = panelScrollMemoryRef.current
    const live = new Set<string>(nextCache)
    if (mem) {
      // Prune ids that left the cache (their panels unmount this commit).
      for (const id of mem.keys()) if (!live.has(id)) mem.delete(id)
    }
    for (const id of panelShowEpochsRef.current.keys()) {
      if (!live.has(id)) panelShowEpochsRef.current.delete(id)
    }
  }
  /* eslint-enable react-hooks/refs */
  // State nudge: incremented by handlePanelAnimEnd to force a re-render
  // after the animation completes, so React reconciles className.
  const [, setAnimEpoch] = useState(0)
  const handlePanelAnimEnd = useCallback((id: string) => {
    enteringSetRef.current.delete(id)
    replayEnterSetRef.current.delete(id)
    setAnimEpoch((n) => n + 1)
  }, [])

  // Global keyboard shortcuts.
  //
  // Choices here err on the side of "won't be hijacked by the browser":
  //   - Ctrl/Cmd+1/2/3 is usable because we preventDefault before the
  //     browser's own tab-switch binding fires (it works in both Chrome
  //     and Firefox for number keys specifically).
  //   - Alt+W / Alt+N are used instead of Ctrl+W / Ctrl+N: those two
  //     are hard-bound in many browsers as "close tab" / "open window"
  //     and preventDefault() can't reach them.
  //   - Esc closes whatever overlay is open, highest-priority last (so
  //     the dialog covers the drawer, etc.).

  // ── Header nav strip context menus ───────────────────────────────
  // On desktop hosts without a custom titlebar the header's SessionNavStrip
  // lists every session/group (sidebar collapsed or not — see
  // utils/nav-strip-mount). Right-clicks there forward raw events (the strip
  // stays presentational) into the menu state below, which mirrors the
  // sidebar's per-card / per-group menus: same SessionContextMenu component,
  // same group-menu builder, same App-level handlers. Right-click does NOT
  // select — same as the sidebar.
  // Declared BEFORE the shortcut list below: mod+b toggles the sidebar
  // through toggleSidebarCollapsed, which also drops any open strip menu
  // (the strip shifts as the sidebar column animates, so the pinned menu
  // anchor goes stale — cleared at the source instead of an effect, which
  // the compiler rejects for sync setState).
  const [stripMenu, setStripMenu] = useState<{ x: number; y: number; id: string } | null>(null)
  const [stripGroupMenu, setStripGroupMenu] = useState<{ x: number; y: number; id: string } | null>(null)
  /** Shared busy-wrapping confirm/prompt hosts — rendered by <DialogHosts>
   *  near the other app-level dialogs, and passed DOWN to SessionList so the
   *  sidebar's prompts/confirms (New group, group rename/delete, session
   *  context menu) render full-viewport instead of panel-scoped. */
  const stripDialogs = useDialogHosts()

  const handleStripSessionContextMenu = useCallback((e: React.MouseEvent, id: string) => {
    // Opening one strip menu closes the other: ContextMenu's outside-mousedown
    // ignores non-primary presses, so a right-click would otherwise stack a
    // second portal on top of the open one.
    setStripGroupMenu(null)
    setStripMenu({ x: e.clientX, y: e.clientY, id })
  }, [setStripMenu, setStripGroupMenu])
  const handleStripGroupContextMenu = useCallback((e: React.MouseEvent, id: string) => {
    setStripMenu(null)
    setStripGroupMenu({ x: e.clientX, y: e.clientY, id })
  }, [setStripGroupMenu, setStripMenu])

  // Toggling the sidebar shifts the strip horizontally (the header absorbs
  // or yields the freed grid-column width), so pinned menus would detach from
  // their anchors. Dismiss ALL open menus at the toggle source (both entries
  // — button + shortcut — route through here) instead of an effect, which the
  // compiler rejects for sync setState. The global dismiss is required, not
  // just the strip menus below: the strip's + create menu owns its state
  // inside CreateMenuButton and is unreachable from here (closeAllContextMenus
  // walks the ContextMenu registry instead).
  const toggleSidebarCollapsed = useCallback(() => {
    closeAllContextMenus()
    setStripMenu(null)
    setStripGroupMenu(null)
    setSidebarCollapsed((v) => !v)
  }, [setSidebarCollapsed, setStripMenu, setStripGroupMenu])

  /** The strip's mount condition (single source for the JSX below). The
   *  sidebar's collapsed state is deliberately NOT consulted — the strip is
   *  a permanent header surface (see utils/nav-strip-mount). */
  const stripMounted = navStripMounted({ isMobile, sidebarCollapsed, customTitlebar: hostCaps.customTitlebar })
  // The strip outlives its mount condition by one exit window so its
  // slide-out (slide-up-exit) can play before the unmount lands
  // (viewport flips across the isMobile boundary are the only runtime
  // unmount — the sidebar no longer mounts/unmounts it). useExitRetention
  // skips the hold under reduced motion.
  const stripExit = useExitRetention(stripMounted ? true : null, STRIP_EXIT_WINDOW_MS)
  // First-sight ids for the strip's mount pop — one set for the session's
  // lifetime so a remount (viewport flip to mobile and back) doesn't re-pop
  // every already-open tab.
  const stripPoppedIdsRef = useRef(new Set<string>())

  const focusedTaskControlSupported = sessions.find((session) => session.id === focusedId)?.taskControlSupported !== false
  // Three-state capability, same convention as taskControlSupported above:
  // unknown/undefined is treated as supported; only an explicit false disables
  // (hides the palette entry + toasts on keypress).
  const focusedTerminalSupported = sessions.find((session) => session.id === focusedId)?.terminalSupported !== false
  // Ctrl+` belongs to the panel beneath, not to a blocking dialog: while any
  // App-hosted true modal is open the terminal toggle is suppressed. Sibling
  // panel overlays (settings/git/tasks/worktree/search/terminal) are NOT
  // modals — opening the terminal replaces them via the overlay union, so
  // they never appear here. resumeDialogOpen covers both resume flows (the
  // global modal and the panel-targeted picker) — both are pickers.
  const terminalModalOpen =
    paletteOpen
    || newSessionDialogOpen
    || resumeDialogOpen
    || helpOpen
    || globalSettingsOpen
    || pluginCenterOpen
    || uploadsDialogOpen
    || structuredOpen
    || showSnippetsManager
    || updateNagDialog !== null
    || pendingSnippetSave !== null
    || stripDialogs.confirm !== null
    || stripDialogs.prompt !== null
  // Unsupported-host notice for the terminal toggle (design spec: the shortcut
  // no-ops WITH a toast). Stable handle — useToast memoises, safe in deps.
  const notifyTerminalUnsupported = useCallback(
    () => toast.info(tRuntime('app.terminalUnavailable')),
    [toast, tRuntime],
  )

  const shortcuts = useMemo(
    () => [
      // Alt+1..Alt+9 activate the Nth group. Generated dynamically so the
      // ShortcutHelp panel only lists real groups (0 groups → none). The
      // old sidebar pill badges that made these discoverable in place are
      // gone — this panel is the only mapping surface now.
      ...Array.from({ length: Math.min(groups.length, 9) }, (_, i): Shortcut => ({
        combo: `alt+${i + 1}`,
        allowInInput: true,
        handler: () => {
          const g = groupsRef.current[i]
          if (g) handleActivateGroup(g.id)
        },
        description: tNav('shortcut.activateGroup', { index: i + 1 }),
      })),
      // Alt+Shift+ArrowUp/Down move the active group within the sidebar
      // order — keyboard parallel to the pill context-menu items.
      // allowInInput matches the Alt+1..9 activate-group shortcuts above:
      // the composer usually holds focus, so an input-safe default would
      // make this dead in the common flow. Reordering the sidebar doesn't
      // touch the draft text, and the dispatcher's isComposing guard still
      // prevents firing mid-IME-composition.
      // handleMoveGroup is omitted from the deps array below (like
      // requestResumeForPanel): it's declared after this useMemo and is
      // stable (useCallback with stable deps).
        {
          combo: 'alt+shift+arrowup',
          allowInInput: true,
          handler: () => {
            const gid = activeGroupIdRef.current
            if (gid) handleMoveGroup(gid, 'up')
          },
          description: tNav('shortcut.moveGroupUp'),
        },
        {
          combo: 'alt+shift+arrowdown',
          allowInInput: true,
          handler: () => {
            const gid = activeGroupIdRef.current
            if (gid) handleMoveGroup(gid, 'down')
          },
          description: tNav('shortcut.moveGroupDown'),
        },
        // Mod+1..3: show the Nth session of the shown session's group (the
        // single-session view has one panel, so the old slot focus became
        // "switch within the group"). Already shown → focus its composer.
        // allowInInput: the point is to switch while typing; without it the
        // input-safe dispatcher swallows the combo and the browser's native
        // Ctrl+N tab-switch fires.
        {
          combo: 'mod+1',
          allowInInput: true,
          handler: () => showGroupSessionRef.current(1),
          description: tNav('shortcut.showGroupSession', { index: 1 }),
        },
        {
          combo: 'mod+2',
          allowInInput: true,
          handler: () => showGroupSessionRef.current(2),
          description: tNav('shortcut.showGroupSession', { index: 2 }),
        },
        {
          combo: 'mod+3',
          allowInInput: true,
          handler: () => showGroupSessionRef.current(3),
          description: tNav('shortcut.showGroupSession', { index: 3 }),
        },
        {
          combo: 'mod+alt+b',
          allowInInput: true,
          handler: () => sidePanelSetOpenRef.current((v) => !v),
          description: tNav('shortcut.toggleSidePanel'),
        },
        {
          combo: 'alt+w',
          handler: () => {
            if (focusedIdRef.current) closeSession(focusedIdRef.current)
          },
          description: tNav('shortcut.closePanel'),
        },
        // Alt+N is the web-safe New Session combo (browsers hard-bind Ctrl+N).
        // Windows desktop additionally registers mod+n below — skip alt+n
        // there so CommandPalette doesn't list two identical rows.
        ...(hostCaps.desktopPlatform === 'win32'
          ? []
          : [
              {
                combo: 'alt+n',
                handler: () => setNewSessionDialogOpen(true),
                description: tNav('shortcut.newSession'),
                palettePrimary: true,
              } satisfies Shortcut,
            ]),
        // Desktop Windows has no native menu (custom titlebar + ☰), so the
        // conventional app accelerators must be registered here. allowInInput
        // is required: the composer holds focus most of the time, and the
        // dispatcher's default input-safe skip would make these dead keys.
        // macOS/Linux keep the native menu's roles, so this block is win32-only.
        ...(hostCaps.desktopPlatform === 'win32'
          ? [
              {
                combo: 'mod+n',
                handler: () => setNewSessionDialogOpen(true),
                allowInInput: true,
                description: tNav('shortcut.newSession'),
                palettePrimary: true,
              } satisfies Shortcut,
              {
                combo: 'mod+,',
                handler: () => setGlobalSettingsOpen(true),
                allowInInput: true,
                description: tNav('shortcut.settings'),
              } satisfies Shortcut,
              {
                combo: 'mod+r',
                handler: () => window.__CRW_DESKTOP__?.viewAction?.('reload'),
                allowInInput: true,
                description: tNav('shortcut.reload'),
              } satisfies Shortcut,
              {
                combo: 'mod+shift+i',
                handler: () => window.__CRW_DESKTOP__?.viewAction?.('toggle-devtools'),
                allowInInput: true,
                description: tNav('shortcut.devtools'),
              } satisfies Shortcut,
              {
                combo: 'mod+=',
                handler: () => window.__CRW_DESKTOP__?.viewAction?.('zoom-in'),
                allowInInput: true,
                description: tNav('shortcut.zoomIn'),
              } satisfies Shortcut,
              {
                combo: 'f11',
                handler: () => window.__CRW_DESKTOP__?.viewAction?.('toggle-fullscreen'),
                allowInInput: true,
                description: tNav('shortcut.fullscreen'),
              } satisfies Shortcut,
              {
                combo: 'mod+-',
                handler: () => window.__CRW_DESKTOP__?.viewAction?.('zoom-out'),
                allowInInput: true,
                description: tNav('shortcut.zoomOut'),
              } satisfies Shortcut,
              {
                combo: 'mod+0',
                handler: () => window.__CRW_DESKTOP__?.viewAction?.('zoom-reset'),
                allowInInput: true,
                description: tNav('shortcut.resetZoom'),
              } satisfies Shortcut,
            ]
          : []),
        {
          combo: 'mod+shift+x',
          handler: () => setStructuredOpen(true),
          description: tNav('shortcut.structuredOutput'),
        },
        {
          // NOT mod+shift+r: that's the browser hard-reload combo on
          // Windows/Linux, and the dispatcher preventDefault()s every
          // bound combo — which would silently kill hard-reload. mod+shift+o
          // ("Open" a past session) has no browser default.
          //
          // Session-scoped: when a panel is focused this mirrors the `/resume`
          // local command — the picked session REPLACES the focused panel's
          // slot (and the list is scoped to that session's cwd), instead of
          // popping a global picker that opens into a new panel. No focused
          // panel → falls back to the global flow.
          combo: 'mod+shift+o',
          handler: () => {
            const fid = focusedIdRef.current
            // Close any open settings/worktree overlay on this panel first —
            // same mutual-exclusion as requestResumeForPanel (focus traps).
            handleCloseSettings()
            handleCloseWorktree()
            setResumeTargetPanelId(fid ?? null)
            setResumeDialogOpen(true)
          },
          description: tNav('shortcut.resumeIntoPanel'),
          palettePrimary: true,
        },
        {
          combo: 'mod+k',
          handler: () => setPaletteOpen((v) => !v),
          description: tNav('shortcut.commandPalette'),
        },
        {
          combo: 'mod+b',
          handler: toggleSidebarCollapsed,
          description: tNav('shortcut.toggleSidebar'),
        },
        {
          combo: 'mod+shift+h',
          handler: () => {
            // No-op when no panel is focused — the overlay is per-panel
            // (historyOpen={historyPanelOpen && focusedId===s.id}), so
            // opening it with no host would leave historyPanelOpen=true with
            // nothing visible, then pop over the next panel that gets
            // focused. mod+shift+o above guards the same way.
            if (!focusedIdRef.current) return
            setHistoryPanelOpen((v) => !v)
          },
          allowInInput: true,
          description: tNav('shortcut.inputHistory'),
        },
        {
          combo: 'mod+?',
          handler: () => toggleShortcutHelp(helpOpenRef.current),
          allowInInput: true,
          description: tNav('shortcut.keyboardShortcuts'),
          palettePrimary: true,
        },
        {
          combo: 'shift+tab',
          handler: () => {
            const fid = focusedIdRef.current
            if (!fid) return
            const s = sessionsRef.current.find((x) => x.id === fid)
            if (!s) return
            const cur = (s.permissionMode ?? 'default') as PermissionMode
            const idx = PERMISSION_MODE_CYCLE.indexOf(cur)
            const next = idx >= 0 ? PERMISSION_MODE_CYCLE[(idx + 1) % PERMISSION_MODE_CYCLE.length] : 'default'
            void api.post(`/sessions/${fid}/permission-mode`, { mode: next })
          },
          description: tNav('shortcut.cyclePermission'),
        },
        {
          combo: 'alt+r',
          handler: () => {
            if (focusedIdRef.current) recapFnsRef.current.get(focusedIdRef.current)?.()
          },
          allowInInput: true,
          description: tNav('shortcut.refreshRecap'),
        },
        ...(focusedTaskControlSupported ? [{
          // Background in-flight tasks for the focused session (Ctrl+B
          // semantics). This is the ONLY UI entry point: the Composer's
          // shared Send/Interrupt control used to morph into a third
          // Background state keyed on the streaming phase, which flickered
          // on every phase transition, so the morph was removed — Alt+B
          // (advertised in the Interrupt tooltip) covers it. NOT mod+b:
          // that toggles the sidebar. NOT ctrl+esc / shift+esc: OS /
          // browser-reserved.
          combo: 'alt+b',
          handler: () => {
            const fid = focusedIdRef.current
            if (!fid) return
            // Guard on turn activity (server working OR Chat's optimistic
            // signal): with nothing in flight the POST either 410s on a
            // terminated session (setLocalError renders a persistent red
            // banner) or just toasts noise on an idle one.
            const focused = sessionsRef.current.find((s) => s.id === fid)
            const turnActive = turnActiveFnsRef.current.get(fid)?.() ?? false
            if (!shouldRunBackgroundShortcut({
              supported: focused?.taskControlSupported !== false,
              working: focused?.working ?? false,
              turnActive,
            })) return
            backgroundFnsRef.current.get(fid)?.()
          },
          allowInInput: true,
          description: tNav('shortcut.backgroundTasks'),
        }] : []),
        // Jump the focused panel's transcript to the previous / next user
        // message. Built by the tested factory; both args are plain values
        // (react-hooks/refs — no ref reads during render): focusedId is
        // baked in and rebuilt on focus change via the useMemo deps below,
        // and the stable registry instance is read live inside the handlers.
        // Null-suppressed while the focused panel's side-chat drawer is
        // expanded: the drawer covers the parent transcript and its own
        // MessageList never registers a navigator, but clicking inside it
        // focuses the PARENT panel (ChatPanel's mousedown capture) — without
        // the suppression the shortcut would scroll the hidden transcript
        // behind the drawer. A collapsed drawer reveals the parent again.
        ...scrollNavShortcuts(
          scrollNavRegistry,
          sideChat != null && !sideChat.collapsed && sideChat.parentId === focusedId
            ? null
            : focusedId,
        ),
        // Ctrl+` toggles the focused panel's terminal overlay. Platform-fixed
        // ctrl (Cmd+` is macOS window cycling); allowInInput covers the xterm
        // textarea. Routing + true-modal suppression live in the tested
        // factory; the palette entry comes free from its description.
        terminalToggleShortcut({
          focusedId,
          supported: focusedTerminalSupported,
          terminalOpenFor: effectiveTerminalOpenFor,
          modalOpen: terminalModalOpen,
          onOpen: handleOpenTerminal,
          onClose: closeTerminal,
          onUnsupported: notifyTerminalUnsupported,
        }),
        {
          combo: 'escape',
          handler: () => {
            // Escape is context-sensitive by turn state:
            //   working → interrupt the focused panel's turn
            //   idle    → single clean press opens the resume picker
            // "Clean" is automatic — every overlay is registered in the
            // escape stack (window CAPTURE + stopPropagation), so this
            // bubble-phase handler only runs when the stack was empty.
            // The decision table (including the post-interrupt suppression
            // window that stops a double-tap's trailing press from popping
            // the picker) lives in escapeAction. The suppression timestamp
            // is keyed per session (an interrupt in one panel must not
            // swallow an idle Esc in another). Date.now() is called at
            // event-dispatch time, not during render — the handler is
            // defined in useMemo but invoked later by the keyboard
            // dispatcher.
            // eslint-disable-next-line react-hooks/purity
            const now = Date.now()
            const fid = focusedIdRef.current
            // No focused panel: nothing to interrupt, nothing to resume
            // into. (Also gives the interrupt branch its non-null fid.)
            if (!fid) return
            const focused = sessionsRef.current.find((s) => s.id === fid)
            // Turn activity includes Chat's optimistic bridge (pendingTurn):
            // right after a send, the server snapshot hasn't flipped
            // working=true yet, and an Esc in that gap should interrupt the
            // just-started turn, not open the resume picker.
            const working = !!focused?.working || !!turnActiveFnsRef.current.get(fid)?.()
            const last = lastInterruptRef.current
            const action = escapeAction({
              working,
              now,
              // Suppression only applies to the SAME session's trailing
              // press; a different session's idle Esc is unaffected.
              lastInterruptedAt: last && last.sessionId === fid ? last.at : 0,
            })

            if (action === 'interrupt') {
              // Use the registered interrupt callback (set by <Chat>).
              // The result message's "interrupted" (?) label is derived
              // from the SDK `terminal_reason`, not from this call-path.
              const fn = interruptFnsRef.current.get(fid)
              if (fn) {
                void fn()
              } else {
                // Fallback: Chat hasn't registered yet (e.g. still
                // mounting). Direct POST still interrupts the turn — with
                // cancelQueued, same "stop means stop everything" semantics
                // as the Chat funnel (queued turns are withdrawn too).
                void api.post(`/sessions/${fid}/interrupt`, { cancelQueued: true })
              }
              lastInterruptRef.current = { sessionId: fid, at: now }
              return
            }

            if (action === 'resume') requestResumeForPanel(fid)
          },
          allowInInput: true, // Esc inside textarea should still close modals / interrupt
          description: tNav('shortcut.escape'),
        },
      ],
      // handleMoveGroup (Alt+Shift+Arrow) and requestResumeForPanel (Esc-idle)
      // are intentionally omitted from the deps array: both are declared AFTER
      // this useMemo (line order), so referencing them in the array would throw
      // a TDZ ReferenceError on every render. Both are stable useCallbacks
      // (handleMoveGroup → [setGroups]; requestResumeForPanel →
      // [handleCloseSettings, handleCloseWorktree]), so the omission only
      // affects eslint's static analysis, not runtime behaviour.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [groups.length, handleActivateGroup, closeSession, toggleShortcutHelp, handleCloseSettings, handleCloseWorktree, toggleSidebarCollapsed, focusedId, focusedTaskControlSupported, scrollNavRegistry, sideChat, focusedTerminalSupported, effectiveTerminalOpenFor, terminalModalOpen, handleOpenTerminal, closeTerminal, notifyTerminalUnsupported, tNav],
    )
  useKeyboardShortcuts(shortcuts)

  /** Final sidebar order: sidebarOrder[] wins for ids it contains; anything
   *  not listed falls back to the server's lastActivityAt sort. Ids in the
   *  saved order but no longer present on the server are dropped. */
  const orderedSessions = useMemo(() => {
    // Side Chat sessions are ephemeral — they only exist in panels, never
    // in the sidebar.
    const visible = sessions.filter((s) => !s.parentId)
    const byId = new Map(visible.map((s) => [s.id, s]))
    const ordered: SessionInfo[] = []
    const seen = new Set<string>()
    for (const id of sidebarOrder) {
      const s = byId.get(id)
      if (s) {
        ordered.push(s)
        seen.add(id)
      }
    }
    for (const s of visible) if (!seen.has(s.id)) ordered.push(s)
    return ordered
  }, [sessions, sidebarOrder])

  // ── App Plugin command palette merge ───────────────────────────────
  // Global, palette-visible plugin commands are merged into the Command
  // Palette. A command's `when` is evaluated against the current context
  // (active session + theme); non-matching commands are hidden.
  const { plugins: appPlugins } = usePluginRegistry()
  const { execute: executePluginCommand } = usePluginCommands()
  const text = useLocalizedText()
  const pluginPaletteCommands: PaletteItem[] = useMemo(() => {
    const whenCtx = buildWhenContext({ sessionActive: orderedSessions.length > 0 })
    const items: PaletteItem[] = []
    for (const p of appPlugins) {
      if (!p.enabled || !p.compatible) continue
      for (const cmd of p.contributions.commands) {
        if (cmd.showInPalette === false) continue
        // Only global / no-category commands belong in the palette root.
        if (cmd.category && cmd.category !== 'global') continue
        if (!whenHolds(cmd.when, whenCtx)) continue
        items.push({
          id: `plugin:${p.id}:${cmd.id}`,
          section: 'Commands',
          label: text(cmd.title) ?? cmd.id,
          hint: text(p.name),
          action: () => {
            void executePluginCommand({
              pluginId: p.id,
              commandId: cmd.id,
              context: { source: 'global', commandId: cmd.id, invokedAt: Date.now() },
            })
          },
        })
      }
    }
    return items
  }, [appPlugins, orderedSessions.length, executePluginCommand, text])

  /** Retry group inheritance after UI state hydration or a later group change.
   * A clear/fork frame may beat the async groups load; keep the relationship
   * until it can be resolved instead of flashing the replacement under
   * Ungrouped. */
  useEffect(() => {
    if (pendingGroupInheritance.size === 0 || uiStateLoading) return
    const completed = [...pendingGroupInheritance].filter(([newId, pending]) =>
      pending.replaces
        // Crash-recovery fork: once Y is placed in a group, X is gone from it
        // (inheritGroupId replaced X with Y), so the two-ids-in-one-group test
        // below can't fire. Y in any group means the replacement landed.
        ? groups.some((g) => g.sessionIds.includes(newId))
        : groups.some((g) => g.sessionIds.includes(pending.sourceId) && g.sessionIds.includes(newId)),
    )
    if (completed.length > 0) {
      const timer = window.setTimeout(() => {
        setPendingGroupInheritance((prev) => {
          const next = new Map(prev)
          for (const [newId] of completed) next.delete(newId)
          return next.size === prev.size ? prev : next
        })
      }, 0)
      return () => window.clearTimeout(timer)
    }
    const updates = [...pendingGroupInheritance].flatMap(([newId, pending]) => {
      // Evicting replacements (clear/restart) are placed into X's exact slot by
      // swapSession — don't append them here, which would flash Y at the group
      // tail. Only fork (non-evicting) replacements retry.
      if (pending.evicting) return []
      const sourceGroup = groups.find((g) => g.sessionIds.includes(pending.sourceId))
      if (!sourceGroup) return []
      return [{ newId, pending }]
    })
    if (updates.length === 0) return
    const timer = window.setTimeout(() => {
      for (const { newId, pending } of updates) {
        if (pending.replaces) {
          // Crash-recovery fork: Y replaces X — put Y in X's group/order slot
          // once the source group hydrates (the direct replace in the
          // session-created handler no-ops when groups weren't loaded yet).
          setGroups((prev) => inheritGroupId(prev, pending.sourceId, newId))
          setSidebarOrder((prev) => inheritSidebarOrderId(prev, pending.sourceId, newId))
        } else {
          setGroups((prev) => joinGroupOfSource(prev, pending.sourceId, newId, {
            evicting: pending.evicting,
            maxGroupSize: maxGroupSizeRef.current,
          }))
        }
      }
    }, 0)
    return () => window.clearTimeout(timer)
  }, [groups, pendingGroupInheritance, setGroups, setSidebarOrder, uiStateLoading])

  // Once a hydrated, live source is known to be ungrouped, release its
  // replacement in render-derived state on the next event rather than
  // leaving it hidden indefinitely. The pending marker is otherwise cleared
  // by the successful group append or the swap/teardown paths above.
  //
  // Also release replacements whose SOURCE is gone from the sidebar entirely
  // (sourceId not in sessions) — the swap/teardown that should have consumed
  // the marker never ran (e.g. the WS dropped between the session-created and
  // session-removed broadcasts). With batch1 no longer appending evicting Ys,
  // a stuck marker would hide the replacement forever.
  useEffect(() => {
    if (uiStateLoading || pendingGroupInheritance.size === 0) return
    const shouldRelease = (newId: string, pending: { sourceId: string; evicting: boolean }) =>
      // Fork (non-evicting): release when the live source is ungrouped. Evicting
      // replacements (clear/restart) stay pending until swapSession places them —
      // releasing on an ungrouped source would flash Y under Ungrouped for the
      // 80-140ms before the POST swap.
      (!pending.evicting
        && sessions.some((s) => s.id === pending.sourceId)
        && !groups.some((g) => g.sessionIds.includes(pending.sourceId)))
      // Stale source: the source session is gone while the replacement exists.
      || (!sessions.some((s) => s.id === pending.sourceId) && sessions.some((s) => s.id === newId))
    const releasable = [...pendingGroupInheritance].some(([newId, pending]) => shouldRelease(newId, pending))
    if (!releasable) return
    const timer = window.setTimeout(() => {
      setPendingGroupInheritance((prev) => {
        const next = new Map(prev)
        for (const [newId, pending] of next) {
          if (shouldRelease(newId, pending)) next.delete(newId)
        }
        return next.size === prev.size ? prev : next
      })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [groups, pendingGroupInheritance, sessions, uiStateLoading])

  /** Grouped sidebar view: groups -> ungrouped. Sessions not in any group
   *  appear in the "Ungrouped" section at the bottom. */
  const sidebarSections = useMemo((): SidebarSection[] => {
    const byId = new Map(orderedSessions.map((s) => [s.id, s]))

    // 1. Group sections.
    const sections: SidebarSection[] = []
    const groupedIds = new Set<string>()
    for (const g of groups) {
      const groupSessions: SessionInfo[] = []
      for (const id of g.sessionIds) {
        const s = byId.get(id)
        if (s) {
          groupSessions.push(s)
          groupedIds.add(id)
        }
      }
      sections.push({ kind: 'group', group: g, sessions: groupSessions })
    }

    // 2. Ungrouped sessions (not in any group).
    const ungrouped: SessionInfo[] = []
    for (const s of orderedSessions) {
      if (!groupedIds.has(s.id) && !pendingGroupInheritance.has(s.id)) ungrouped.push(s)
    }
    if (ungrouped.length > 0) {
      sections.push({ kind: 'ungrouped', sessions: ungrouped })
    }

    return sections
  }, [orderedSessions, groups, pendingGroupInheritance])

  /** Reorder callback wired to the sidebar's DnD. Moves `draggedId` so it
   *  lands either before or after `targetId`. Dropping on itself is a
   *  no-op. The resulting order is saved so the page survives reloads. */
  const handleReorderSidebar = useCallback(
    (draggedId: string, targetId: string, position: 'before' | 'after') => {
      if (draggedId === targetId) return
      const currentIds = orderedSessions.map((s) => s.id)
      const without = currentIds.filter((id) => id !== draggedId)
      const targetIdx = without.indexOf(targetId)
      if (targetIdx < 0) return
      const insertAt = position === 'before' ? targetIdx : targetIdx + 1
      without.splice(insertAt, 0, draggedId)
      setSidebarOrder(() => without)
      // If the dragged session was in a group, remove it from that group's
      // membership — dropping onto an ungrouped (or different-group) target
      // moves it OUT of its current group. Without this the session stays in
      // the old group's sessionIds and the grouped view keeps rendering it
      // there, so the drop appears to "bounce back" (couldn't drag it out).
      // Compute next groups synchronously from the ref (setGroups's updater
      // runs on React's schedule, so a `let nextGroups` assigned inside it
      // would still be empty here — see handleAddToGroup).
      const prevGroups = groupsRef.current
      const owner = prevGroups.find((g) => g.sessionIds.includes(draggedId))
      if (owner) {
        const nextGroups = prevGroups.map((g) =>
          g.id === owner.id
            ? { ...g, sessionIds: g.sessionIds.filter((id) => id !== draggedId) }
            : g,
        )
        setGroups(() => nextGroups)
        // If the dragged session just left the active group, drop it from the
        // open panel set so the view follows (mirrors handleAddToGroup).
        const active = activeGroupIdRef.current
        if (active && active === owner.id) {
          // isGroupView must be checked against the PRE-removal group
          // (prevGroups), because prevOpen still contains draggedId —
          // checking against the post-removal `updated` would always fail
          // (draggedId ∈ prevOpen but ∉ updated), silently skipping the sync.
          const prevOpen = openIdsRef.current
          const prevGroup = owner
          const isGroupView = prevOpen.length > 0 && prevOpen.every((id) => prevGroup.sessionIds.includes(id))
          if (isGroupView) {
            const next = prevOpen.filter((id) => id !== draggedId)
            if (next.length !== prevOpen.length) {
              // Same FLIP as handleAddToGroup: animate the surviving
              // panels so they grow into the vacated grid track instead
              // of teleporting to the new width when openIds shrinks.
              if (next.length > 0) animatePanelsRef.current?.(...next)
              setOpenIds(next)
            }
          }
        }
      }
    },
    [orderedSessions, setSidebarOrder, setGroups, setOpenIds],
  )

  /** Reorder the `groups` array by moving `draggedId` before/after
   *  `targetId`. Array position IS the persisted order (ui-state PUT is a
   *  full replace), so no order field, sidebarOrder, or openIds changes are
   *  needed. Read `groupsRef` synchronously (setGroups's updater runs on
   *  React's schedule — same pattern as handleReorderSidebar) and return a
   *  NEW array so useUiState's no-op guard lets the debounced PUT fire.
   *  Wraps the mutation with the group FLIP so the pill row and section list
   *  slide to their new slots — every path (pill/header drop, context menu,
   *  keyboard) funnels through here, so wrapping once covers all of them. */
  const handleReorderGroups = useCallback(
    (draggedId: string, targetId: string, position: 'before' | 'after', opts?: { animate?: boolean }) => {
      if (draggedId === targetId) return
      const prev = groupsRef.current
      const dragged = prev.find((g) => g.id === draggedId)
      if (!dragged) return
      const without = prev.filter((g) => g.id !== draggedId)
      const targetIdx = without.findIndex((g) => g.id === targetId)
      if (targetIdx < 0) return
      const insertAt = position === 'before' ? targetIdx : targetIdx + 1
      const next = [...without.slice(0, insertAt), dragged, ...without.slice(insertAt)]
      // dnd-kit live drags skip the FLIP: the sortable transition already
      // animates the displacement, and a simultaneous old→new FLIP would
      // double-animate (the keyboard / context-menu paths still want it).
      const animateMove = opts?.animate === false ? null : prepareGroupFlip()
      setGroups(() => next)
      animateMove?.()
    },
    [setGroups],
  )

  /** Adjacent-swap fallback for the group pill context menu (Move up/down)
   *  and the Alt+Shift+ArrowUp/Down shortcuts. Boundary no-op; returns a new
   *  array for useUiState's no-op guard. FLIP-wrapped like handleReorderGroups
   *  so all group moves share the same slide animation. */
  const handleMoveGroup = useCallback(
    (groupId: string, direction: 'up' | 'down') => {
      const prev = groupsRef.current
      const idx = prev.findIndex((g) => g.id === groupId)
      if (idx < 0) return
      const nextIdx = direction === 'up' ? idx - 1 : idx + 1
      if (nextIdx < 0 || nextIdx >= prev.length) return
      const next = [...prev]
      ;[next[idx], next[nextIdx]] = [next[nextIdx], next[idx]]
      const animateMove = prepareGroupFlip()
      setGroups(() => next)
      animateMove()
    },
    [setGroups],
  )

  // --- Session group management ----------------------------------------------

  /** Delete a group. Its members fall back to the sidebar's "Ungrouped"
   *  section by default; the confirm dialog's opt-in checkbox
   *  (`alsoDeleteSessions`) instead sends each LIVE member through
   *  handleDelete — the same server DELETE + exit animation as a normal
   *  session delete. Only the group-only path offers Undo: once sessions are
   *  deleted there is nothing local to restore. */
  const handleDeleteGroup = useCallback<GroupDeleteHandler>(
    (groupId, opts) => {
      // Read the target group from groupsRef SYNCHRONOUSLY: setGroups's updater
      // runs on React's schedule (an async confirm callback isn't an event
      // handler, so there's no eager eager-state pass), and a snapshot captured
      // inside it would still be null on the very next line — which silently
      // skipped the Undo toast and the "also delete the sessions" branch.
      const group = groupsRef.current.find((g) => g.id === groupId)
      if (!group) return
      const collapsed = !!collapsedGroups[groupId]
      setGroups((prev) => prev.filter((x) => x.id !== groupId))
      setCollapsedGroups((prev) => {
        if (!(groupId in prev)) return prev
        const next = { ...prev }
        delete next[groupId]
        return next
      })
      if (opts?.alsoDeleteSessions) {
        // Only live members: sessionIds can still carry ids another tab
        // already deleted, and DELETING a dead id would just toast a 404.
        const live = new Set(sessionsRef.current.map((s) => s.id))
        const victims = group.sessionIds.filter((id) => live.has(id))
        for (const id of victims) handleDeleteRef.current(id)
        toast.success(
          victims.length > 0
            ? tRuntime.plural('app.groupDeleted', victims.length, {
                count: victims.length,
                name: group.name,
              })
            : tRuntime('app.groupDeletedOnly', { name: group.name }),
        )
        return
      }
      toast.success(tRuntime('app.groupDeletedOnly', { name: group.name }), {
        actionLabel: tRuntime('action.undo'),
        durationMs: 6000,
        onClick: () => {
          setGroups((prev) => {
            if (prev.some((g) => g.id === group.id)) return prev
            return [...prev, group]
          })
          if (collapsed) {
            setCollapsedGroups((prev) => ({ ...prev, [group.id]: true }))
          }
        },
      })
    },
    [setGroups, setCollapsedGroups, collapsedGroups, toast, tRuntime],
  )

  const handleRenameGroup = useCallback(
    (groupId: string, name: string) => {
      const res = validateGroupName(name, groupId)
      if (!res.ok) {
        toast.error(res.error)
        return
      }
      setGroups((prev) => prev.map((g) => (g.id === groupId ? { ...g, name: res.name } : g)))
    },
    [setGroups, validateGroupName, toast],
  )

  /** Drag-drop handler for a card landing on a card inside a group.
   *  The dragged session's position within `sessionIds` is set relative
   *  to the target. With exclusive membership, the session is only in
   *  one group, so this only reorders within that group. Panel order
   *  (`openIds`) is synced to match when overlapping sessions exist. */
  const handleReorderInGroup = useCallback(
    (draggedId: string, targetId: string, position: 'before' | 'after', groupId: string, opts?: { animate?: boolean }) => {
      if (draggedId === targetId) return
      // Compute next groups synchronously from the ref (setGroups's updater
      // runs on React's schedule — a `let newIds` assigned inside it would
      // still be empty when we reach the openIds sync below).
      const prevGroups = groupsRef.current
      const group = prevGroups.find((g) => g.id === groupId)
      if (!group) return
      const without = group.sessionIds.filter((id) => id !== draggedId)
      const targetIdx = without.indexOf(targetId)
      const insertAt = targetIdx < 0 ? without.length : position === 'before' ? targetIdx : targetIdx + 1
      without.splice(insertAt, 0, draggedId)
      const newIds = without
      const wasInOtherGroup = !group.sessionIds.includes(draggedId)
      const nextGroups = prevGroups.map((g) => {
        if (g.id === groupId) return { ...g, sessionIds: without }
        if (g.sessionIds.includes(draggedId)) {
          return { ...g, sessionIds: g.sessionIds.filter((id) => id !== draggedId) }
        }
        return g
      })
      setGroups(() => nextGroups)

      // Sync open panels. Two cases:
      // 1. Cross-group drop INTO the active group: the dragged session just
      //    joined the active group — add it to the open set (if there's room)
      //    so the view follows, mirroring handleAddToGroup.
      // 2. Same-group (or non-active-group) reorder: just re-order the open
      //    group sessions to match the new group order.
      const active = activeGroupIdRef.current
      const prevOpen = openIdsRef.current
      if (
        wasInOtherGroup &&
        activateGroupViewIfOpenUngrouped(draggedId, newIds, prevGroups)
      ) {
        // Ungrouped focused session dragged into this group → group view
        // activated. Skip the add/reorder branches below (they only apply
        // when a group is already active).
      } else if (wasInOtherGroup && active === groupId) {
        // Cross-group drop into the active group. Check isGroupView against
        // the PRE-change group (prevGroups), since prevOpen reflects the
        // state before the dragged session joined.
        const prevActiveGroup = prevGroups.find((g) => g.id === active)
        const isGroupView =
          prevActiveGroup != null &&
          prevOpen.length > 0 &&
          prevOpen.every((id) => prevActiveGroup.sessionIds.includes(id))
        if (isGroupView) {
          // Mirror the new group order: take the already-open members plus
          // the dragged session, in newIds (group) order, capped at maxOpen.
          // The active-group view mirrors group order (handleSelect), so the
          // dragged session's panel must land at its dropped position — NOT
          // appended at the end, which desynced panel order from the sidebar
          // order. If the group now exceeds maxOpen the trailing member falls
          // off; the dragged session is kept (the user just added it).
          const kept = new Set(prevOpen)
          kept.add(draggedId)
          const final = newIds.filter((id) => kept.has(id)).slice(0, maxOpenRef.current)
          if (!(final.length === prevOpen.length && final.every((id, i) => id === prevOpen[i]))) {
            snapshotPanelScrolls()
            setOpenIds(final)
          }
        }
      } else if (wasInOtherGroup) {
        // Cross-group drop into a NON-active group. If the dragged session
        // just LEFT the active group, drop it from the open panel set so the
        // view follows — mirrors handleReorderSidebar. Without this, dragging
        // a card from the active group into another group moves the sidebar
        // membership (G1 → G2) but leaves the stale panel open, and
        // activeGroupId silently goes null because openIds now spans two
        // groups. isGroupView is checked against the PRE-change source group
        // (still contains draggedId), since prevOpen still reflects it.
        const sourceGroup = prevGroups.find(
          (g) => g.id !== groupId && g.sessionIds.includes(draggedId),
        )
        if (sourceGroup && active === sourceGroup.id) {
          const isGroupView =
            prevOpen.length > 0 && prevOpen.every((id) => sourceGroup.sessionIds.includes(id))
          if (isGroupView) {
            const next = prevOpen.filter((id) => id !== draggedId)
            if (next.length !== prevOpen.length) {
              snapshotPanelScrolls()
              if (next.length > 0) animatePanels(...next)
              setOpenIds(next)
            }
          }
        }
      } else {
        // Plain reorder (same group, or a non-active group): re-order the
        // currently-open group sessions to match the new order, preserving
        // non-group sessions in place. Computed eagerly from the ref (not a
        // functional updater) so we only snapshot scroll when the open order
        // truly changes — a no-op setOpenIds would skip the restore effect and
        // leave a stale snapshot.
        const prev = openIdsRef.current
        const groupSet = new Set(newIds)
        const openGroup = prev.filter((id) => groupSet.has(id))
        if (openGroup.length >= 2) {
          const reordered = newIds.filter((id) => groupSet.has(id) && prev.includes(id))
          if (openGroup.join() !== reordered.join()) {
            let ri = 0
            const next = prev.map((id) => (groupSet.has(id) ? reordered[ri++] : id))
            snapshotPanelScrolls()
            setOpenIds(next)
          }
        }
      }
      // Animate all open group panels to their new grid positions. dnd-kit
      // live drags skip this: it's a forced-reflow FLIP per crossing, and the
      // panel order itself still updates (just without the tween).
      const openGroup = openIdsRef.current.filter((id) => newIds.includes(id))
      if (openGroup.length >= 2 && opts?.animate !== false) animatePanels(...openGroup)
    },
    [setGroups, setOpenIds, animatePanels, snapshotPanelScrolls, activateGroupViewIfOpenUngrouped],
  )

  const toggleGroupCollapse = useCallback(
    (groupId: string) => {
      setCollapsedGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }))
    },
    [setCollapsedGroups],
  )

  // ── Header nav strip menus: move/rename ──────────────────────────
  // (Menu/dialog STATE lives above the keyboard-shortcut list, which toggles
  // the sidebar through toggleSidebarCollapsed to clear the menus; this half
  // only holds the handlers that need the reorder/section definitions below.)

  /** Context-menu "Move up/down" for a strip tab: resolve the neighbour in
   *  the session's own section (pure helper, same semantics as the sidebar's
   *  keyboard reorder) and delegate to the same App handlers drag-and-drop
   *  uses. Direction→position mapping matches SessionList.handleMove.
   *  FLIP-wrapped like SessionList.handleMove (prepareSessionMoveFlip glides
   *  both nav surfaces — the strip's slots and the sidebar's cards show the
   *  same list at once). */
  const handleStripMove = useCallback(
    (id: string, direction: 'up' | 'down') => {
      const target = sidebarMoveTarget(sidebarSections, id, direction)
      if (!target) return
      const position = direction === 'up' ? 'before' : 'after'
      const animateMove = prepareSessionMoveFlip()
      if (target.groupId) handleReorderInGroup(id, target.targetId, position, target.groupId)
      else handleReorderSidebar(id, target.targetId, position)
      animateMove()
    },
    [sidebarSections, handleReorderInGroup, handleReorderSidebar],
  )

  /** Strip rename goes through a prompt (the strip has no inline editor —
   *  the sidebar card's inline editor is card-local); commits via the same
   *  PATCH. */
  const handleStripRename = useCallback((s: SessionInfo) => {
    stripDialogs.askPrompt({
      title: tNav('shell.renameTitle'),
      message: (
        <p>{tNav('shell.renameMessage', { name: sessionTitleOrFallback(s) })}</p>
      ),
      defaultValue: s.title ?? '',
      confirmLabel: tNav('shell.renameConfirm'),
      placeholder: tNav('shell.renamePlaceholder'),
      onConfirm: async (value) => {
        const title = value.trim()
        if (!title) return
        try {
          await api.patch<{ session: SessionInfo }>(`/sessions/${s.id}`, { title })
        } catch (err) {
          toast.error(tRuntime('app.renameSessionFailed', { message: (err as Error).message }))
        }
      },
    })
  }, [stripDialogs, toast, tRuntime, tNav])

  /** Drop a sidebar card onto a specific slot in the main grid. If the
   *  slot is occupied by another session, that session is evicted (panel
   *  closes, session stays alive) and the new one takes its place.
   *  When both sessions are already open, swaps their PANEL slots — but
   *  never the sidebar/group ORDER: a sidebar drop is a sidebar gesture
   *  whose panel is just an "open here" target (see the setGroups note). */
  const openAtSlot = useCallback(
    (id: string, targetId: string, lastTurnAt: number | undefined) => {
      // Eager read (not a functional updater), mirroring swapPanels: the
      // scroll snapshot + FLIP must only run when slots actually change, and
      // an identical panel swap must glide identically whichever gesture
      // caused it — a card drop used to teleport panels while the header
      // drag animated the same mutation.
      const prevOpen = openIdsRef.current
      const i = prevOpen.indexOf(id)
      const j = prevOpen.indexOf(targetId)
      let swapped = false
      let handedOff = false
      if (i >= 0 && j >= 0 && i !== j) {
        // Already open — swap slots with the target (a true swap, not a
        // splice-move).
        const next = prevOpen.slice()
        ;[next[i], next[j]] = [next[j], next[i]]
        snapshotPanelScrolls()
        setOpenIds(next)
        swapped = true
        handedOff = true
      } else if (i < 0 && j >= 0) {
        // Not open yet: replace whatever's in the target slot (the evicted
        // session stays alive in the sidebar). The incoming panel mounts with
        // its own entrance animation — nothing moves position, so no FLIP.
        const next = prevOpen.slice()
        next[j] = id
        setOpenIds(next)
        handedOff = true
      }
      // Group membership sync for the slot takeover — pure transition in
      // utils/group-panels.ts (unit-tested, including the same-group no-op
      // this bug rode in on): an ungrouped taker joins the target's group at
      // its position; a same-group or cross-group taker changes NOTHING —
      // group.sessionIds is the sidebar's render order and only sidebar
      // gestures may rewrite it. Gated on an ACTUAL handoff: when neither
      // branch ran (e.g. the target's panel closed while a /resume was in
      // flight), no slot changed hands and membership must not move either.
      if (handedOff) {
        setGroups((prev) => groupsAfterSlotTakeover({ groups: prev, id, targetId }))
      }
      setFocusedId(id)
      setLastSeenTurn((prev) => ({ ...prev, [id]: lastTurnAt ?? Date.now() }))
      if (swapped) animatePanels(id, targetId)
    },
    [setLastSeenTurn, setGroups, snapshotPanelScrolls, animatePanels],
  )

  const handleAcceptSidebarDrop = useCallback(async (sidebarId: string, targetSlotId: string) => {
    const existing = sessionsRef.current.find((x) => x.id === sidebarId)
    let live = existing
    // Dormant sessions are resumed on drop. Terminated ones (including
    // recoverable canRetryResume) are NOT — they open to the composer's
    // Resume / Fork-from-last-completed choice banner instead.
    // spawn_failed is likewise not re-armed here: the panel's Resume
    // button is the only retry (drop is not a "fix my cwd first" signal).
    if (existing && shouldAutoResumeOnSelect(existing, { auto: false })) {
      try {
        const res = await api.post<{ session: SessionInfo }>(
          `/sessions/${sidebarId}/resume`,
          {},
        )
        live = res.session
        updateSession(res.session)
      } catch (err) {
        const msg = (err as Error).message
        if (isSetupRequiredError(msg)) {
          notifySetupRequired()
          toast.error(tRuntime('setup.apiKeyRequired'))
        } else if (!/transcript file is missing/i.test(msg)) {
        // Same rationale as `resumeSession`: transcript-missing already
        // surfaces in the panel via the terminated banner.
          toast.error(tRuntime('app.resumeSessionFailed', { message: msg }), {
            actionLabel: tRuntime('action.open'),
            onClick: () => { void handleSelectRef.current(sidebarId) },
          })
        }
        return
      }
    }
    openAtSlot(sidebarId, targetSlotId, live?.lastTurnAt)
  }, [updateSession, openAtSlot, toast, tRuntime])

  // ── In-app drag orchestration (dnd-kit) ─────────────────────────────
  // One DndContext spans the sidebar and the main grid so a session card can
  // travel from either surface to the other. Kinds in play here:
  //   sidebar-card  — live-reorders within its container on drag-over;
  //                   cross-container / group-target drops resolve on end
  //   group-card    — live-reorders section headers (y axis)
  //   main-panel    — swap on drop (resolved by the panel droppable ids)
  //   main-grid     — drop a sidebar card on the empty grid to open it
  const dndSensors = useAppDndSensors()
  const [dndActive, setDndActive] = useState<DragPayload | null>(null)
  /** Broadcast for the drop-affordance leaves (ActiveDragContext): the
   *  payload plus whether the dragged session already owns a panel — the
   *  fact that decides the panel pill's wording (swap vs replace). Memoized
   *  so the context identity flips only at drag boundaries / panel-set
   *  changes, never on the collision hot path. */
  const activeDragInfo = useMemo<ActiveDragInfo | null>(
    () =>
      dndActive
        ? { payload: dndActive, isOpen: 'id' in dndActive && openIds.includes(dndActive.id) }
        : null,
    [dndActive, openIds],
  )
  /** Which surface the active drag started on (payload `origin` extra). The
   *  strip lifts compact tab/chip ghosts, a sidebar SECTION drag lifts a real
   *  header+cards preview, and the sidebar's cards keep their card ghosts.
   *  State, not a ref — renderDndGhost reads it during render. */
  const [dndOrigin, setDndOrigin] = useState<'strip' | 'sidebar-section' | undefined>(undefined)
  /** Frozen whole-panel clone for the panel-drag ghost, captured at drag
   *  activation (see handleDndStart) so the lifted ghost IS the session —
   *  header, messages and composer included. The clone node mounts as-is
   *  (no HTML round-trip); transient DOM state cloneNode can't carry rides
   *  alongside (scroll offsets, composer text) and is restored on mount by
   *  mountGhostDom. Cleared on end/cancel. */
  const [panelGhost, setPanelGhost] = useState<PanelGhostSnapshot | null>(null)
  /** Mount the frozen clone and restore its transient state. The clone node
   *  is appended as-is — no HTML round-trip, so the scroll-restore indices
   *  (captured against the live panel's `querySelectorAll('*')` order) line
   *  up with the clone tree by construction. Restored state: every scrolled
   *  descendant's offsets (the message-list scroller above all — Virtuoso
   *  positions its rendered window with transforms for the offset it was
   *  rendered at, so a clone without this reads as scrolled to the top: a
   *  blank strip with the items parked far below — plus panned code blocks)
   *  and the composer textareas' typed text (`value` is a property, not an
   *  attribute). Ref callback = runs at commit, before paint, so the first
   *  ghost frame is already aligned. Idempotent on re-fires (StrictMode's
   *  simulated remount re-fires refs; the guard only re-appends when the
   *  node isn't already in place). */
  const mountGhostDom = useCallback((el: HTMLDivElement | null) => {
    if (!el || !panelGhost) return
    if (el.firstElementChild !== panelGhost.clone) el.replaceChildren(panelGhost.clone)
    const els = panelGhost.clone.querySelectorAll('*')
    for (const [index, st, sl] of panelGhost.scrolls) {
      const target = els[index] as HTMLElement | undefined
      if (target) {
        target.scrollTop = st
        target.scrollLeft = sl
      }
    }
    const boxes = panelGhost.clone.querySelectorAll('textarea')
    panelGhost.composerText.forEach((value, i) => {
      const t = boxes[i]
      if (t) t.value = value
    })
  }, [panelGhost])
  /** Last live move applied this drag — dragOver refires constantly while
   *  hovering, so this is the spam guard (apply only on change). */
  const dndLastMoveRef = useRef<{ id: string; position: 'before' | 'after' } | null>(null)
  /** Pre-drag world (sidebar order / groups / open panels) for Esc-restore. */
  const dndSnapshotRef = useRef<{ ids: string[]; groups: SessionGroup[]; openIds: string[] } | null>(null)

  /** pointerWithin prefers the most specific droppable under the pointer —
   *  essential because `.main-body` (main-grid) CONTAINS the panel droppables
   *  and would otherwise win closestCenter on the grid's far edge. Falls back
   *  to closestCenter for gaps between sidebar cards. Ranking: same-kind
   *  collisions first (a group-card drag must keep hitting group sections
   *  even when the pointer crosses a session card nested inside them), then
   *  the smallest containing rect (a card beats its group body beats the
   *  main grid). */
  const appCollisionDetection: CollisionDetection = useCallback((args) => {
    const activeKind = dndPayloadOf(args.active.data.current)?.kind
    // Collision.data is dnd-kit's { droppableContainer, value } wrapper — the
    // droppable payload lives at data.droppableContainer.data.current. Reading
    // collision.data directly always yields null, which silently disabled the
    // axis filter and same-kind ranking below (group drags lost to whichever
    // session card sat under the pointer).
    const kindOf = (c: Collision) => collisionPayloadOf(c)?.kind
    const axisOf = (c: Collision) => dndExtraOf<'x' | 'y'>(collisionDataOf(c) ?? undefined, 'axis')
    /** Group-card drags only collide with axis-bearing group droppables
     *  (section nodes) — the group-body droppables share the kind
     *  and would otherwise shadow the section with a rect that has no
     *  before/after meaning. */
    const eligible = (c: Collision) => {
      // Early-out for the common drag kinds: their collisions all pass, and
      // this filter runs per collision per pointer move.
      if (activeKind !== 'group-card') return true
      return kindOf(c) !== 'group-card' || axisOf(c) != null
    }
    // pointerWithin first (exact containment), then rectIntersection as the
    // fallback: the ghost overlapping a droppable is a far tighter contract
    // than closestCenter, which would resolve ANY release point (dead space,
    // app chrome) to the geometrically nearest target and fire real moves the
    // user never aimed at. Empty pool → over = null → the drop is a no-op,
    // matching the old HTML5 behaviour for releases off any target.
    // main-panel drags skip the fallback entirely: their ghost is the WHOLE
    // panel (dnd-kit measures the clone section, so the collision rect is
    // near-viewport-sized), which would keep intersecting the panels below
    // even when the pointer is up on the app header or other non-droppable
    // chrome — a release there must stay a no-op, and a panel swap is always
    // aimed with the pointer over the target anyway.
    const within = pointerWithin(args).filter(eligible)
    const pool = within.length > 0
      ? within
      : activeKind === 'main-panel'
        ? []
        : rectIntersection(args).filter(eligible)
    if (pool.length === 0) return []
    if (pool.length === 1) return pool
    const sameKind = pool.filter((c) => kindOf(c) === activeKind)
    const areaOf = (id: UniqueIdentifier) => {
      const r = args.droppableRects.get(id)
      return r ? r.width * r.height : Number.POSITIVE_INFINITY
    }
    return (sameKind.length > 0 ? sameKind : pool).slice().sort((a, b) => areaOf(a.id) - areaOf(b.id))
  }, [])

  /** Ghost midpoint vs target rect midpoint — the shared before/after split
   *  for live moves and end-drops (dropPositionOf's successor). For group
   *  sections the split anchors to the section's header strip: the section
   *  node's rect spans header + body, so its own midpoint would sit deep in
   *  the body and make 'after' unreachable for expanded groups. */
  const positionFromOver = (
    e: DragOverEvent | DragEndEvent,
  ): 'before' | 'after' => {
    const ghost = e.active.rect.current.translated
    let overRect = e.over?.rect
    const horizontal = dndExtraOf<'x' | 'y'>(e.over?.data.current, 'axis') === 'x'
    if (!horizontal && e.over && dndPayloadOf(e.over.data.current)?.kind === 'group-card') {
      const header = document.querySelector<HTMLElement>(
        `[data-group-section-id="${String(e.over.id)}"] > .session-group-header`,
      )
      if (header) overRect = header.getBoundingClientRect()
    }
    if (!overRect || !ghost) return 'after'
    return horizontal
      ? (ghost.left + ghost.width / 2 < overRect.left + overRect.width / 2 ? 'before' : 'after')
      : (ghost.top + ghost.height / 2 < overRect.top + overRect.height / 2 ? 'before' : 'after')
  }

  const handleDndStart = useCallback((e: DragStartEvent) => {
    const payload = dndPayloadOf(e.active.data.current)
    if (!payload) return
    dndLastMoveRef.current = null
    setDndOrigin(dndExtraOf<'strip' | 'sidebar-section' | undefined>(e.active.data.current, 'origin'))
    // Live drags commit state on drag-over, so Esc must be able to undo:
    // snapshot the pre-drag world (sidebar order + group membership + open
    // panels) at pickup; handleDndCancel restores it.
    if (payload.kind === 'sidebar-card' || payload.kind === 'group-card') {
      dndSnapshotRef.current = {
        ids: orderedSessions.map((s) => s.id),
        groups: groupsRef.current.map((g) => ({ ...g, sessionIds: [...g.sessionIds] })),
        openIds: openIdsRef.current,
      }
    }
    if (payload.kind === 'main-panel') {
      // Snapshot the WHOLE panel for the drag ghost — a frozen clone of the
      // live section (header + message list + composer), so the lifted ghost
      // IS the session, content included. App can't re-render this faithfully
      // (the header chips and the message list live in ChatPanel's hooks), so
      // it clones the DOM instead. Reading here — at drag activation, keyed
      // off the ACTIVATED drag's id — keeps a stray second pointer from
      // poisoning the snapshot and keeps plain header clicks free.
      const panel = document.querySelector<HTMLElement>(`[data-panel-id="${payload.id}"]`)
      if (panel) {
        const clone = panel.cloneNode(true) as HTMLElement
        // De-identify: the ghost must never answer [data-panel-id] lookups
        // meant for the live panel (panel-slot queries, re-entry of this very
        // snapshot path). entering is a transient state, not at-rest look
        // (it would replay the panel entrance animation inside the ghost).
        // ids are stripped too: useId-generated ids
        // (FoldableBody, ToolGroupCard, MonitorBar, …) must not exist twice
        // in the document while the drag is airborne — the clone is inert +
        // aria-hidden, so the a11y wiring they serve is moot inside it.
        clone.removeAttribute('data-panel-id')
        clone.classList.add('chat-panel-ghost')
        clone.classList.remove('entering')
        clone.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'))
        // Pin the measured box: the clone would otherwise size to CONTENT —
        // the virtualized list reports its FULL scroll height.
        clone.style.width = `${panel.offsetWidth}px`
        clone.style.height = `${panel.offsetHeight}px`
        // Scroll positions are properties, not attributes — cloneNode drops
        // them, so every scrolled descendant (message-list scroller, panned
        // code blocks) rides alongside as an index into the clone tree and is
        // re-applied on mount. Deliberate limitation: canvas bitmaps and
        // video frames don't clone either and are left blank.
        const scrolls: Array<[number, number, number]> = []
        panel.querySelectorAll('*').forEach((el, i) => {
          if (el.scrollTop > 0 || el.scrollLeft > 0) scrolls.push([i, el.scrollTop, el.scrollLeft])
        })
        setPanelGhost({
          clone,
          scrolls,
          composerText: Array.from(panel.querySelectorAll('textarea'), (t) => t.value),
        })
      } else {
        setPanelGhost(null)
      }
    }
    setDndActive(payload)
  }, [orderedSessions, setDndOrigin])

  /** dragOver AND dragMove both land here: dnd-kit dispatches dragOver only
   *  when the over target id changes, so crossing a card's midline without
   *  leaving its rect would otherwise freeze the before/after split at
   *  pointer entry. dragMove fires every pointer move; the dndLastMoveRef
   *  guard keeps the shared body cheap. */
  const handleDndOver = useCallback((e: DragOverEvent | DragMoveEvent) => {
    const a = dndPayloadOf(e.active.data.current)
    const o = dndPayloadOf(e.over?.data.current)
    if (!a || !o || a.kind !== o.kind) return
    // main-grid is a zone, not an item — it has no id to compare.
    const activeId = 'id' in a ? a.id : undefined
    if (activeId === undefined || !('id' in o) || activeId === o.id) return
    if (a.kind === 'sidebar-card') {
      // Live displacement only within the same container (flat/ungrouped vs a
      // specific group). Cross-container moves wait for the drop so brushing
      // past a neighbouring group can't yank the card out.
      const activeGroup = dndExtraOf<string | undefined>(e.active.data.current, 'containerGroupId')
      const overGroup = dndExtraOf<string | undefined>(e.over?.data.current, 'containerGroupId')
      if (activeGroup !== overGroup) return
      const position = positionFromOver(e)
      const last = dndLastMoveRef.current
      if (last && last.id === o.id && last.position === position) return
      dndLastMoveRef.current = { id: o.id, position }
      if (activeGroup) handleReorderInGroup(a.id, o.id, position, activeGroup, { animate: false })
      else handleReorderSidebar(a.id, o.id, position)
    } else if (a.kind === 'group-card') {
      const position = positionFromOver(e)
      const last = dndLastMoveRef.current
      if (last && last.id === o.id && last.position === position) return
      dndLastMoveRef.current = { id: o.id, position }
      handleReorderGroups(a.id, o.id, position, { animate: false })
    }
  }, [handleReorderInGroup, handleReorderSidebar, handleReorderGroups])

  const handleDndEnd = useCallback((e: DragEndEvent) => {
    setDndActive(null)
    setDndOrigin(undefined)
    // The ghost snapshot outlives this render only inside AnimationManager's
    // CLONE (the drop animation replays the last overlay subtree), so wiping
    // the state here can't cut the spring-back short.
    setPanelGhost(null)
    dndLastMoveRef.current = null
    const a = dndPayloadOf(e.active.data.current)
    const o = dndPayloadOf(e.over?.data.current)
    if (!a || !o) return
    if (a.kind === 'sidebar-card' && o.kind === 'group-card') {
      // Card dropped on a group header (sortable node) or group body
      // droppable → move into that group. FLIP so both nav surfaces slide to
      // the new slots (the strip's row and the sidebar's cards).
      const animateMove = prepareSessionMoveFlip()
      handleAddToGroup(a.id, o.id)
      animateMove()
      return
    }
    if (a.kind === 'sidebar-card' && o.kind === 'sidebar-card') {
      // Cross-container card→card drop: same-container moves were already
      // applied live on drag-over.
      const activeGroup = dndExtraOf<string | undefined>(e.active.data.current, 'containerGroupId')
      const overGroup = dndExtraOf<string | undefined>(e.over?.data.current, 'containerGroupId')
      if (activeGroup === overGroup) return
      if (overGroup) {
        // Capacity guard — handleReorderInGroup splices without checking, so
        // dropping onto a card of a FULL group would exceed maxGroupSize and
        // bypass handleAddToGroup's rule. Same shared check, same toast.
        const target = groupsRef.current.find((g) => g.id === overGroup)
        const capError = target ? groupCapacityError(target, a.id) : null
        if (capError) {
          toast.error(capError)
          return
        }
        const animateMove = prepareSessionMoveFlip()
        handleReorderInGroup(a.id, o.id, positionFromOver(e), overGroup)
        animateMove()
      } else {
        const animateMove = prepareSessionMoveFlip()
        handleReorderSidebar(a.id, o.id, positionFromOver(e))
        animateMove()
      }
      return
    }
    if (a.kind === 'sidebar-card' && o.kind === 'main-grid') {
      void handleSelect(a.id)
      return
    }
    if (a.kind === 'sidebar-card' && o.kind === 'main-panel') {
      void handleAcceptSidebarDrop(a.id, o.id)
      return
    }
    // main-panel onto main-panel: nothing to do — only one panel is shown,
    // so a header drag can only land on itself (the multi-panel slot swap
    // was removed with the single-session view).
    // group-card end: the live path already reordered.
  }, [handleAddToGroup, handleReorderInGroup, handleReorderSidebar, handleSelect, handleAcceptSidebarDrop, groupsRef, groupCapacityError, toast, setDndOrigin])

  const handleDndCancel = useCallback(() => {
    // Live drags commit state on drag-over, so a cancel (Esc) restores the
    // pre-drag snapshot — mirroring useProfileListDnd's cancel semantics so
    // both surfaces agree on what Esc means.
    const snap = dndSnapshotRef.current
    if (snap) {
      setSidebarOrder(() => snap.ids)
      setGroups(() => snap.groups)
      setOpenIds(snap.openIds)
      dndSnapshotRef.current = null
    }
    setDndActive(null)
    setDndOrigin(undefined)
    setPanelGhost(null)
    dndLastMoveRef.current = null
  }, [setSidebarOrder, setGroups, setOpenIds, setDndOrigin])

  /** Floating ghost for the active drag, rendered inside the portaled
   *  DragOverlay. The sidebar-card branch re-renders the REAL widget
   *  (SessionCard) so the ghost is pixel-identical to
   *  the source at rest — a hand-rolled approximation drifts out of sync
   *  with the real markup and reads as a different element mid-drag. The
   *  main-panel branch is the deliberate exception: it renders a frozen DOM
   *  CLONE of the panel (see handleDndStart) because the panel's markup is
   *  driven by ChatPanel-local runtime state App cannot re-render. */
  const renderDndGhost = () => {
    if (!dndActive) return null
    /** The at-rest card rendering shared by the single-card ghost and the
     *  group-section ghost (both lift REAL cards). Handlers are required
     *  props but inert here (.dnd-ghost is pointer-events: none); isDragging
     *  stays false — the dimmed hole is the in-list source's job, the ghost
     *  shows the at-rest card. runFirst/runLast replicate the list's
     *  `.session-item-shell` corner rounding per run position. */
    const ghostCard = (s: SessionInfo, runFirst: boolean, runLast: boolean) => {
      const slotIdx = openIds.indexOf(s.id)
      return (
        <div
          key={s.id}
          className={`session-item-shell${runFirst ? ' list-first' : ''}${runLast ? ' list-last' : ''}${focusedId === s.id ? ' focused' : ''}`}
        >
          <SessionCard
            session={s}
            slotIdx={slotIdx}
            isOpen={slotIdx >= 0}
            isFocused={focusedId === s.id}
            isResuming={resuming.has(s.id)}
            hasUnread={!!unread[s.id]}
            focusKey={focusedId}
            isDragging={false}
            isDeleting={false}
            isRenaming={false}
            onSelect={dndNoop}
            onContextMenu={dndNoop}
            renameDraft=""
            onRenameDraftChange={dndNoop}
            onCommitRename={dndNoop}
            onCancelRename={dndNoop}
            onStartRename={dndNoop}
          />
        </div>
      )
    }
    if (dndActive.kind === 'sidebar-card') {
      const s = orderedSessions.find((x) => x.id === dndActive.id)
      if (!s) return null
      // Strip-originated drags lift the compact tab, not the sidebar card —
      // the user grabbed a header tab, so its ghost geometry (live sidebar
      // card width) would not match what was picked up.
      if (dndOrigin === 'strip') {
        return (
          <DragGhost>
            <SessionNavTabGhost session={s} unread={!!unread[s.id]} />
          </DragGhost>
        )
      }
      return (
        // Ghost width tracks the live sidebar (resizable) minus the
        // session-list's horizontal padding (--space-2-5 each side), so the
        // floating card is as wide as the card it stands in for.
        <DragGhost
          className="dnd-ghost-session"
          style={{ width: `calc(${effectiveSidebarWidth}px - 2 * var(--space-2-5))` }}
        >
          {ghostCard(s, true, true)}
        </DragGhost>
      )
    }
    if (dndActive.kind === 'group-card') {
      const g = groups.find((x) => x.id === dndActive.id)
      if (!g) return null
      if (dndOrigin === 'strip') {
        return (
          <DragGhost>
            <SessionNavChipGhost name={g.name} />
          </DragGhost>
        )
      }
      if (dndOrigin === 'sidebar-section') {
        // A SECTION drag lifts the section itself: the real header row plus
        // its real cards (unless collapsed — then only the header is visible
        // at rest, so that's all the ghost shows). Members come from
        // sidebarSections — the same derivation SessionList renders.
        // Known limits, accepted for a fleeting overlay: the sidebar's search
        // filter lives inside SessionList, so under an active filter the
        // ghost shows the group's full membership while the at-rest header
        // shows the filtered count; and transient collapsed-only badges
        // (unread / pending) are not mirrored — mirroring them would
        // duplicate SessionList's aggregation logic.
        const sec = sidebarSections.find(
          (x) => x.kind === 'group' && x.group.id === g.id,
        )
        const members = sec?.kind === 'group' ? sec.sessions : []
        const collapsed = !!collapsedGroups[g.id]
        const cards = collapsed ? [] : members
        // SessionList.isGroupActive: the group's sessions occupy the panels.
        const memberSet = new Set(members.map((s) => s.id))
        const active = openIds.length > 0 && openIds.every((id) => memberSet.has(id))
        return (
          // Tall-surface ghost treatment (see .dnd-ghost-section in dnd.css):
          // no velocity tilt, no per-frame drop-shadow/scale.
          <DragGhost tilt={false} className="dnd-ghost-session dnd-ghost-section" style={{ width: `calc(${effectiveSidebarWidth}px - 2 * var(--space-2-5))` }}>
            <div className={`session-section${active ? ' group-active' : ''}`}>
              <div className={`session-group-header list-first${collapsed || cards.length === 0 ? ' list-last' : ''}`}>
                <span className="group-collapse-arrow" aria-hidden>
                  {collapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
                </span>
                <span className="group-header-name">{g.name}</span>
                <span className="group-header-count">{members.length}</span>
              </div>
              {cards.length > 0 && (
                // The header owns the run's top edge (list-first) — the first
                // card must NOT take list-first rounding, matching the at-rest
                // body (SessionList renders every body card isFirst=false).
                <div className="group-sessions">
                  {cards.map((s, i) => ghostCard(s, false, i === cards.length - 1))}
                </div>
              )}
            </div>
          </DragGhost>
        )
      }
    }
    if (dndActive.kind === 'main-panel') {
      if (!panelGhost) return null
      return (
        // The lifted WHOLE panel — a frozen clone of the real section
        // (messages included), window-drag semantics: rigid, no lift scale,
        // no velocity tilt (see .dnd-ghost-panel / DragGhost tilt).
        <DragGhost tilt={false} className="dnd-ghost-panel">
          {/* The clone node is appended imperatively by mountGhostDom — this
              div stays childless from React's perspective. The clone is our
              own React-rendered markup, and the DragGhost root is inert +
              pointer-events:none, so nothing inside it is interactive. */}
          <div ref={mountGhostDom} />
        </DragGhost>
      )
    }
    return null
  }

  // Resume a picked session INTO a specific panel slot (the `/resume` local
  // command flow). Mirrors handleAcceptSidebarDrop's dormant handling, but
  // also covers unknown CLI-created sessions (not in `sessions`): those fall
  // through to resumeSession, which adopts them server-side before swapping.
  //
  // "Replaces the current one" is literal: the picked session takes the old
  // session's panel slot AND — when the picked session is ungrouped — its
  // group membership (openAtSlot's groupsAfterSlotTakeover), and the old
  // session is deleted — silently, by design (picking in the resume dialog is
  // the confirmation; unlike the sidebar/panel deletes there's no
  // ConfirmDialog on this path) — so it doesn't linger in the sidebar.
  // Without the delete, the replaced session would just drop to the sidebar
  // (still alive, still in the way), which is "removed" not "replaced".
  const resumeIntoPanel = useCallback(
    (pickedId: string, targetPanelId: string) => {
      const known = sessionsRef.current.find((s) => s.id === pickedId)
      const finish = (lastTurnAt: number | undefined) => {
        openAtSlot(pickedId, targetPanelId, lastTurnAt)
        // Delete the replaced session — but only when it's actually a
        // different session. Picking the same session that already owns the
        // panel is a no-op swap (openAtSlot bails on i===j), so deleting
        // targetPanelId here would nuke the session the user just resumed.
        if (pickedId !== targetPanelId) handleDeleteRef.current(targetPanelId)
      }
      if (known?.running) {
        finish(known.lastTurnAt)
      } else {
        void resumeSession(pickedId, (res) => finish(res.session.lastTurnAt), { allowAdopt: true })
      }
    },
    [resumeSession, openAtSlot],
  )

  // Opened from a panel's `/resume` or Ctrl+Shift+O with a focused panel:
  // remember which slot to replace, then pop the picker. The picker renders
  // as an in-panel overlay (variant="panel") inside that panel's <Chat>, and
  // onResume calls handlePanelResume → resumeIntoPanel to swap the slot.
  const requestResumeForPanel = useCallback((panelSessionId: string) => {
    // Joins the settings/worktree mutual-exclusion group: each overlay has
    // its own focus trap, and two mounted at once would fight over focus.
    handleCloseSettings()
    handleCloseWorktree()
    setResumeTargetPanelId(panelSessionId)
    setResumeDialogOpen(true)
  }, [handleCloseSettings, handleCloseWorktree])

  // Close the resume picker (shared by both variants). Clears both the open
  // flag and the panel target so neither the App-root modal nor any in-panel
  // overlay lingers in a stale state.
  const closeResume = useCallback(() => {
    setResumeDialogOpen(false)
    setResumeTargetPanelId(null)
  }, [])

  // Resume picked from an in-panel overlay: swap the hosting panel's slot.
  // The Chat hosting the overlay unmounts on the slot swap (its key changes),
  // so we don't rely on the exit animation here — the swap itself replaces
  // the tree. State is cleared so a subsequent open starts clean.
  const handlePanelResume = useCallback(
    (pickedId: string, panelSessionId: string) => {
      closeResume()
      resumeIntoPanel(pickedId, panelSessionId)
    },
    [closeResume, resumeIntoPanel],
  )

  /** `/clear` or `/handoff` a panel: POST to the server (which atomically
   *  spawns a fresh session Y and detaches X — for handoff Y is seeded with
   *  the aux-LLM hand-off summary, so the POST can take minutes while the aux
   *  call summarizes), then swap X→Y locally in ONE batched `swapSession`
   *  transaction (sessions/openIds/groups/sidebarOrder/lastSeenTurn).
   *  swapSession first fades X out (WAAPI, ~160ms) so the replacement reads
   *  as an in-place X-out/Y-in; data commits right after the fade. The WS
   *  session-created(Y) / session-removed(X) frames are idempotent
   *  confirmations (the clearingIdsRef guard keeps X fully alive until the
   *  swap). Ordinary clear keeps X's transcript recoverable via the resume
   *  picker; clear-permanent deletes it through the same server lifecycle.
   *  The panel blurs (view-only, via `clearingIds`) during the POST —
   *  for BOTH kinds: handoff's summarize leg can run up to ten minutes, and
   *  an unmarked wait reads as a frozen panel. `handoffingIds` mirrors the same
   *  lifecycle for the "Handing off…" pill + composer lockout in Chat.
   *  Y mounts fresh and plays `.entering`. */

  const resetSession = useCallback(
    async (id: string, kind: 'clear' | 'handoff', opts?: ClearSessionOptions) => {
      // Guard: the server broadcasts session-removed(X) during the reset; the
      // guarded handler skips ALL teardown (incl. setSessions) so X stays
      // fully alive until swapSession replaces it — no sidebar churn, no
      // panel compaction across the WS-vs-POST race.
      clearingIdsRef.current.add(id)
      // The blur is the "reset in progress" affordance — mirror into state
      // for both kinds (unlike the pre-native-compact flow, which skipped it
      // for handoff and left the wait silent). (/discard is a separate flow
      // and does the same.)
      setClearingIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id)))
      if (kind === 'handoff') {
        setHandoffingIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id)))
      }
      clearingInFlightRef.current.set(id, (clearingInFlightRef.current.get(id) ?? 0) + 1)
      try {
        // POST only — no 180 ms veil gate. Data swaps the instant Y is known.
        const res = await api.post<{ session: SessionInfo }>(
          `/sessions/${id}/${kind}`,
          opts?.deleteTranscript === true ? { deleteTranscript: true } : {},
          // Process-exit waits and filesystem deletion can exceed the default
          // HTTP timeout; a premature client error would orphan the late swap.
          // Handoff: HANDOFF_POST_TIMEOUT_MS is the server's summarize
          // deadline plus headroom for the clear/spawn tail, so the server's
          // result/error wins the race while a wedged tail still surfaces
          // instead of locking the panel forever.
          opts?.deleteTranscript === true
            ? { timeoutMs: 0 }
            : kind === 'handoff' ? { timeoutMs: HANDOFF_POST_TIMEOUT_MS } : undefined,
        )
        const newId = res.session.id
        // The panel may have been closed while the POST was in flight — a
        // window the /handoff summarize leg widens from ~100ms (/clear) to
        // minutes. See resetCompletion for the three-way split (swap /
        // teardown / noop); the two non-swap outcomes used to be conflated.
        const completion = resetCompletion({
          oldId: id,
          newId,
          panelOpen: openIdsRef.current.includes(id),
        })
        if (completion === 'swap') {
          // X hosted a Side Chat? Tear it down (the guarded session-removed
          // skips this; without it the ephemeral session would leak).
          cleanupSideChat(id)
          // Atomic X→Y in one batch. Y mounts fresh and plays .entering
          // (not suppressed — the wipe + empty-panel-fade-in is the clear).
          await swapSession(id, newId, res.session)
          // X is gone — prune its notification edge-detector entry (the
          // guarded session-removed skipped pruneSession; swapSession
          // doesn't touch it; <Chat> unmount has no backstop for it), and
          // its persisted draft images (same reason — the guarded
          // session-removed skipped the teardown that usually deletes them).
          pruneSession(id)
          void deleteDraftImagesForRemovedSession(id)
        } else if (completion === 'teardown') {
          // Panel closed mid-wait: no slot to swap into. The comment used to
          // claim "X was removed, Y exists in the sidebar" here — false: the
          // clearingIds guard swallowed session-removed(X), so X is still a
          // clickable ghost in `sessions`, and Y is parked behind an evicting
          // pending marker only swapSession consumes (hidden). Place Y and
          // tear X down.
          //
          // 1. Y may not be in `sessions` yet — the HTTP response can beat the
          //    WS session-created(Y) frame. Upsert it so the sidebar never
          //    shows neither session.
          setSessions((prev) => (prev.some((s) => s.id === newId) ? prev : [...prev, res.session]))
          // 2. Y takes X's exact group + sidebar-order slot (swapSession's
          //    placement half, same two calls). teardownRemovedSession's own
          //    joinGroupOfSource would tail-append Y — the sidebar would jump
          //    depending only on whether the panel happened to stay open.
          setGroups((prev) => inheritGroupId(prev, id, newId))
          setSidebarOrder((prev) => inheritSidebarOrderId(prev, id, newId))
          // 3. Shared teardown via the ref — the pendingGroupInheritance map
          //    (a teardownRemovedSession dep) may have changed while the POST
          //    was in flight, so the closure captured at resetSession creation
          //    is stale (same reason the WS session-removed handler uses the
          //    ref). Clears Y's pending marker and evicts X's registries.
          teardownRemovedSessionRef.current?.(id)
        }
        // completion === 'noop': server short-circuited (newId === id —
        // another clear is in flight, or the server's `clearing` flag is
        // stuck). X is still the live session; the finally cleans up the
        // guard only if this is the last in-flight call.
      } catch (e) {
        if (clearingServerRemovedRef.current.has(id)) {
          // Server processed the clear (session-removed(X) arrived) but the
          // POST response carrying Y was lost. X is dead — full teardown
          // (groups/sidebarOrder/lastSeenTurn/registries/side-chat, not just
          // the panel slot). Y (created server-side) is in the sidebar.
          teardownRemovedSession(id)
        } else {
          // server never acted (network error before processing) — X is still
          // live; leave the panel as-is. The evicting replacement marker for Y
          // was never consumed (batch1 no longer appends Y), so clear it —
          // otherwise Y stays hidden forever. A concurrent permanent-clear 409
          // is the exception: the other in-flight clear still owns that marker.
          if (shouldClearResetPendingOnError({
            deleteTranscript: opts?.deleteTranscript,
            status: (e as { status?: number }).status,
          })) {
            setPendingGroupInheritance((prev) => {
              let changed = false
              const next = new Map(prev)
              for (const [newId, pending] of next) {
                if (pending.evicting && pending.sourceId === id) {
                  next.delete(newId)
                  changed = true
                }
              }
              return changed ? next : prev
            })
          }
        }
        // A deliberate cancel (the veil's Cancel button) rejects the POST with
        // the server's 409 abort reason — the panel returning to normal IS the
        // feedback. Keyed on the error identity, so a genuine failure racing
        // the cancel POST still surfaces its toast.
        if (!isDeliberateHandoffCancel(kind, e)) {
          toast.error(
            tRuntime(kind === 'handoff' ? 'app.handoffSessionFailed' : 'app.clearSessionFailed', {
              message: (e as Error).message,
            }),
          )
        }
      } finally {
        // Release the guard + blur only when this is the last in-flight clear
        // for id. A short-circuited second call (same-tab double-/clear) leaves
        // the first call's guard/blur in place; a single-call short-circuit
        // (stuck flag / cross-tab) cleans up instead of blurring forever.
        const remaining = (clearingInFlightRef.current.get(id) ?? 1) - 1
        if (remaining <= 0) {
          clearingInFlightRef.current.delete(id)
          clearingIdsRef.current.delete(id)
          clearingServerRemovedRef.current.delete(id)
          setClearingIds((prev) => withoutId(prev, id))
          setHandoffingIds((prev) => withoutId(prev, id))
        } else {
          clearingInFlightRef.current.set(id, remaining)
        }
      }
    },
    [toast, cleanupSideChat, swapSession, teardownRemovedSession, pruneSession, setGroups, setSidebarOrder, tRuntime],
  )

  const handleClear = useCallback((id: string, opts?: ClearSessionOptions) => resetSession(id, 'clear', opts), [resetSession])
  const handleHandoff = useCallback((id: string) => resetSession(id, 'handoff'), [resetSession])

  /** Cancel an in-flight /handoff summarisation (the veil's Cancel button).
   *  Resolves true when the server aborted the summarize window — the handoff
   *  POST then rejects with the 409 'handoff cancelled' abort reason, which
   *  resetSession's catch recognizes and skips the error toast for. Resolves
   *  false outside the window (the handoff POST settles on its own) or when
   *  the cancel request itself fails; the veil re-enables its button so the
   *  user can retry. */
  const cancelHandoff = useCallback(async (id: string): Promise<boolean> => {
    try {
      const res = await api.post<{ ok: boolean; cancelled: boolean }>(`/sessions/${id}/handoff/cancel`, {})
      return res.cancelled
    } catch {
      return false
    }
  }, [])

  /** Discard every message after a given assistant message (right-click
   *  "discard from here"). The server forks from the anchor (inclusive) and
   *  detaches X (removeFromStore) — same X→Y swap shape as /clear, so we
   *  reuse the clearingIds guard to suppress the session-removed(X) teardown
   *  until swapSession replaces X. `deleteOriginal` also unlinks X's
   *  transcript server-side (irreversible) — no extra client action. */
  const handleDiscard = useCallback(
    async (id: string, fromAssistantUuid: string, deleteOriginal: boolean) => {
      clearingIdsRef.current.add(id)
      setClearingIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id)))
      try {
        const res = await api.post<{ session: SessionInfo }>(
          `/sessions/${id}/discard`,
          { fromAssistantUuid, deleteOriginal },
        )
        const newId = res.session.id
        if (newId !== id) {
          cleanupSideChat(id)
          await swapSession(id, newId, res.session)
          // X is gone (replaced by Y) — same draft-image purge as /clear's
          // swap: the guarded session-removed skipped the teardown.
          pruneSession(id)
          void deleteDraftImagesForRemovedSession(id)
        }
      } catch (e) {
        if (clearingServerRemovedRef.current.has(id)) {
          teardownRemovedSession(id)
        } else {
          // server never acted — X is still live. Clear the unconsumed evicting
          // replacement marker (batch1 no longer appends Y) so Y isn't hidden
          // forever.
          setPendingGroupInheritance((prev) => {
            let changed = false
            const next = new Map(prev)
            for (const [newId, pending] of next) {
              if (pending.evicting && pending.sourceId === id) {
                next.delete(newId)
                changed = true
              }
            }
            return changed ? next : prev
          })
        }
        toast.error(tRuntime('app.discardFailed', { message: (e as Error).message }))
        // Re-throw so the caller's confirm dialog (Chat.discardConfirm)
        // can catch it and reopen (busy=false) for retry. On success the
        // Chat unmounts via the id swap, so the resolution is a no-op.
        throw e
      } finally {
        clearingIdsRef.current.delete(id)
        clearingServerRemovedRef.current.delete(id)
        setClearingIds((prev) => {
          if (!prev.has(id)) return prev
          const next = new Set(prev)
          next.delete(id)
          return next
        })
      }
    },
    [toast, cleanupSideChat, swapSession, teardownRemovedSession, pruneSession, tRuntime],
  )

  const refreshConfigResponse = useCallback(async () => {
    // mark first: a settings save must not join a still-in-flight pre-save
    // /config (force alone would). Then force so this generation replaces
    // the old one for App AND every useModelOptions consumer.
    markConfigStale()
    const r = await fetchConfig({ force: true })
    applyConfigResponse(r)
  }, [applyConfigResponse])

  // Profile mutations change modelList on the active profile. Refresh the
  // App-level /config snapshot so `serverModels` stays the same generation
  // (previously only useModelOptions refetched, so the New session dialog's
  // model list and the picker's could disagree).
  useEffect(
    () =>
      onProfilesChanged(() => {
        // Surface failures — a silent void would leave serverModels stale
        // after a profile mutation with no signal (same policy as
        // handleGlobalSettingsSaved below).
        refreshConfigResponse().catch((err) => {
          console.error('Post-profile-change /config refresh failed:', err)
        })
      }),
    [refreshConfigResponse],
  )

  const handleConfigured = useCallback(
    async ({ openNewSession }: { openNewSession: boolean }) => {
      // Best-effort refresh — populates the defaults used by immediate
      // default-session creation. We DELIBERATELY swallow refresh errors and
      // flip isConfigured anyway, because:
      //
      //   1. /config/setup already succeeded (otherwise SetupPage would
      //      have caught its own POST failure and never called us).
      //      Trapping the user on SetupPage makes the next retry click
      //      re-POST /config/setup, overwriting the just-written file.
      //
      //   2. Empty defaults are recoverable — the create route applies its
      //      server-side cwd/model defaults. A "stuck on setup forever"
      //      page is not.
      //
      // SetupPage's finalize catch therefore only fires for /config/setup
      // failures, which are legitimate retries. Session creation has its own
      // toast in handleCreate and likewise must not re-open Setup.
      let refreshed = false
      try {
        await refreshConfigResponse()
        refreshed = true
      } catch (err) {
        console.error('Post-setup /config refresh failed:', err)
      }
      setIsConfigured(true)
      if (openNewSession) await handleCreateDefaultSession({ configSource: refreshed ? 'fresh' : 'server' })
    },
    [refreshConfigResponse, handleCreateDefaultSession],
  )

  const handleGlobalSettingsSaved = useCallback(() => {
    // Surface refresh failures so saved global settings don't silently
    // leave the App with stale `defaults` / `serverModels`. The modal
    // closes on its own success path; we can't bubble back into it, so
    // we log. Better than `void`-discarding the rejection — at least the
    // failure is visible in the console.
    refreshConfigResponse().catch((err) => {
      console.error('Post-save /config refresh failed:', err)
    })
    // Also re-probe the registry: the user may have just edited the
    // updateCheckRegistry field in the About tab, and the cached
    // snapshot would still reflect the previous URL (or `disabled`)
    // until the cache TTL expires. A force refresh here makes "save"
    // feel responsive — the banner / About tab reflect the new URL
    // before the modal is fully closed.
    updateInfo.refresh()
  }, [refreshConfigResponse, updateInfo])

  /** The header Theme popover's Display presets are server config (unlike the
   *  popover's localStorage theme controls) and that popover has no Save
   *  button, so each click applies optimistically here — the CSS-var effects
   *  above pick it up immediately — and enqueues a one-key PUT. PUT /config
   *  merges partials, so no other config field is touched.
   *
   *  The saver serializes clicks (their order must survive to config.json)
   *  and patches the shared /config cache on success so a later model-options
   *  notify cannot re-apply the pre-save body. On failure it re-reads the
   *  server truth rather than keeping a rejected value. */
  const applyDisplayPrefPatch = useCallback((patch: Partial<DisplayPresetPrefs>) => {
    // Same-commit sync for the motion gate; see the config subscription.
    if (patch.animationSpeed !== undefined) {
      setAppMotionOff(patch.animationSpeed === 'off')
    }
    setGlobalPrefs((prev) => {
      const next = { ...prev, ...patch }
      // Preserve identity when the patch is already reflected (e.g. a
      // re-apply after a failed write's reconcile) so panels don't re-render.
      return sameGlobalPrefs(prev, next) ? prev : next
    })
  }, [])

  // A stable instance: React may discard/recreate useMemo caches, which would
  // drop the saver's queued writes and its order guarantee. useState's lazy
  // initializer runs exactly once (its callbacks are all stable).
  const [saveDisplayPref] = useState(() =>
    createDisplayPrefSaver<Partial<DisplayPresetPrefs>>({
      put: (path, body) => api.put(path, body),
      onSaved: (patch) => {
        // A reconcile for an earlier failure (or another config save) may
        // have reverted the optimistic value; re-apply the value that
        // actually landed so the UI and config.json cannot diverge. The
        // saver already drops keys superseded by a queued click.
        applyDisplayPrefPatch(patch)
        patchConfigCache(patch)
      },
      onError: (err) => toast.error(tRuntime('app.saveDisplayPreferenceFailed', { message: err.message })),
      onSavedError: (err) => {
        console.error('Display-pref save success hook failed:', err)
      },
      refresh: async () => {
        try {
          await refreshConfigResponse()
        } catch (err) {
          // Server unreachable: fall back to the last known-good body when
          // one exists, so an unsaved value does not masquerade as persisted.
          // Before the first successful /config load there is nothing to
          // revert to; the error toast is the only signal.
          const cached = peekConfig()
          if (cached) applyConfigResponse(cached)
          throw err
        }
      },
      onRefreshError: (err) => {
        console.error('Post-display-pref /config refresh failed:', err)
      },
    }),
  )

  const handleDisplayPrefChange = useCallback(
    (patch: Partial<DisplayPresetPrefs>) => {
      applyDisplayPrefPatch(patch)
      void saveDisplayPref(patch)
    },
    [applyDisplayPrefPatch, saveDisplayPref],
  )

  if (isConfigured === null) {
    return (
      <div className="app-loading">
        <div className="app-loading-card" role="status" aria-live="polite">
          <span className="brand-dot app-loading-dot" aria-hidden />
          <div className="app-loading-copy">
            <p className="app-loading-title">Claude Web</p>
            <p className="app-loading-subtitle">{tNav('shell.loadingWorkspace')}</p>
          </div>
          <div className="app-loading-spinner" aria-hidden />
        </div>
      </div>
    )
  }
  if (!isConfigured) {
    return (
      <Suspense
        fallback={
          <div className="app-loading">
            <div className="app-loading-card" role="status" aria-live="polite">
              <span className="brand-dot app-loading-dot" aria-hidden />
              <div className="app-loading-copy">
                <p className="app-loading-title">Claude Web</p>
                <p className="app-loading-subtitle">{tNav('shell.preparingSetup')}</p>
              </div>
              <div className="app-loading-spinner" aria-hidden />
            </div>
          </div>
        }
      >
        <SetupPage onConfigured={handleConfigured} />
      </Suspense>
    )
  }

  return (
    <ErrorBoundary>
    <ImageViewerProvider>
    <DndContext
      sensors={dndSensors}
      collisionDetection={appCollisionDetection}
      onDragStart={handleDndStart}
      onDragMove={handleDndOver}
      onDragOver={handleDndOver}
      onDragEnd={handleDndEnd}
      onDragCancel={handleDndCancel}
    >
    {/* Broadcast of the in-flight drag payload for the drop-affordance leaves
        (ChatPanel's ring + hint pill). Flips exactly twice per drag, so the
        heavy consumers re-render at the boundaries only — never on the
        collision hot path (see dnd/active-drag.ts). */}
    <ActiveDragContext.Provider value={activeDragInfo}>
    {/* Which resource host is live (dock vs modal) — read by every
        ResourceModal and by dialogs that open previews. */}
    <SidePanelDockContext.Provider value={sidePanelDocked}>
    <div
      className={[
        'app',
        isMobile && drawerOpen ? 'drawer-open' : '',
        sidebarCollapsed ? 'sidebar-collapsed' : '',
        hostCaps.customTitlebar
          ? hostCaps.desktopPlatform === 'win32'
            ? 'titlebar-win'
            : 'titlebar-mac'
          : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{ ['--sidebar-width' as string]: `${effectiveSidebarWidth}px` }}
    >
      {/* Behind the whole grid (z-index: -1) and inert to the pointer. Keyed by
          src so switching wallpapers remounts the element rather than reusing
          one mid-decode. */}
      {backgroundVideoSrc && <BackgroundVideo key={backgroundVideoSrc} src={backgroundVideoSrc} />}
      {/* Skip link for keyboard users — first focusable element on the
          page. Hidden visually until it receives focus, at which point
          it slides into view. Sends focus to the chat panels region so
          a Tab-only user doesn't have to walk through the entire
          sidebar to reach the conversation. */}
      <a className="skip-link" href="#main">{tNav('shell.skipToChat')}</a>
      {/* Desktop-only: a persisted `sidebarCollapsed` must not inert the mobile
          drawer (the user may collapse on desktop, then resize to mobile). */}
      <aside
        className="sidebar"
        aria-label={tNav('shell.sessionsAria')}
        inert={!isMobile && sidebarCollapsed}
        aria-hidden={!isMobile && sidebarCollapsed}
        {...drawerSwipe}
      >
        <div className="brand">
          <span className="brand-dot" /> claude-react-web
          {/* The palette's mouse entry point: a right-aligned magnifier on
              the sidebar header row (Ctrl+K opens the same surface). */}
          <HoverHint label={tNav('brand.search')} side="bottom" align="end">
            <button
              type="button"
              className="icon-btn brand-search"
              aria-label={tNav('brand.search')}
              onClick={() => setPaletteOpen(true)}
            >
              <IconSearch size={16} />
            </button>
          </HoverHint>
        </div>
        <SessionList
          sessions={orderedSessions}
          sessionsLoaded={sessionsLoaded}
          openIds={openIds}
          focusedId={focusedId}
          defaults={defaults}
          serverModels={serverModels}
          resumingIds={resuming}
          unread={unread}
          deletingIds={deletingSessionIds}
          onSelect={handleSelectFromSidebar}
          onCreate={handleCreate}
          onOpenPluginCenter={openPluginCenter}
          onNewDefaultSession={handleCreateDefaultSession}
          firstPartyTools={globalPrefs.firstPartyTools}
          onDelete={handleDelete}
          onSleep={sleepSession}
          onClosePanel={closeSession}
          onFork={handleFork}
          onNewLikeThis={handleNewLikeThis}
          onRestart={handleRestart}
          onReorder={handleReorderSidebar}
          onDropIntoGroup={handleAddToGroup}
          onReorderInGroup={handleReorderInGroup}
          onReorderGroups={handleReorderGroups}
          onMoveGroup={handleMoveGroup}
          newSessionDialogOpen={newSessionDialogOpen}
          onNewSessionDialogChange={handleNewSessionDialogChange}
          newSessionInitialGroupId={newSessionInitialGroupId ?? undefined}
          onNewSessionInGroup={openNewSessionInGroup}
          groups={groups}
          sidebarSections={sidebarSections}
          collapsedGroups={collapsedGroups}
          onActivateGroup={handleActivateGroup}
          onCreateGroup={handleCreateGroup}
          onDeleteGroup={handleDeleteGroup}
          onRenameGroup={handleRenameGroup}
          onAddToGroup={handleAddToGroup}
          onToggleGroupCollapse={toggleGroupCollapse}
          activeGroupId={activeGroupId}
          maxGroupSize={maxGroupSize}
          isMobile={isMobile}
          askConfirm={stripDialogs.askConfirm}
          askPrompt={stripDialogs.askPrompt}
        />
        <SidebarPluginFooter />
        <div
          className={`sidebar-resizer ${sidebarResize.dragging ? 'dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label={tNav('shell.resizeSidebarAria')}
          onMouseDown={sidebarResize.startDrag}
          onKeyDown={onSidebarResizerKeyDown}
          // Double-click resets to default.
          onDoubleClick={() => setSidebarWidth(280)}
          title={tNav('shell.resizeSidebarTitle')}
          tabIndex={0}
        />
      </aside>

      {/* Mobile drawer backdrop. Only rendered when the drawer is open on a
          narrow viewport; clicking it closes the drawer. Hidden entirely on
          desktop (the sidebar is a static grid column there). */}
      {isMobile && drawerOpen && (
        <div
          className="drawer-backdrop"
          onClick={() => setDrawerOpen(false)}
          aria-hidden
        />
      )}

      {/* tabIndex={-1} makes the landmark a programmatic focus target so
          activating the skip-link (`href="#main"`) actually moves focus
          here. Without it, the browser scrolls into view but focus stays
          at the link, and the next Tab walks back through the sidebar ?           defeating the whole point of the skip-link. */}
      <main className="main" id="main" tabIndex={-1} aria-label={tNav('shell.chatPanelsAria')}>
        {/* Visually-hidden page heading so the landmark has a top-level
            <h1> for screen-reader orientation. Without it the first heading
            a SR user meets inside <main> is a per-panel header or the
            empty-state <h2> — there's no "you are in the chat area" h1.
            The aria-label on <main> names the region; this names the page. */}
        <h1 className="sr-only">{tNav('shell.chatHeading')}</h1>
        <header className="main-header">
          {/* Windows custom titlebar: ☰ app menu replaces the native File/Edit
              bar. macOS keeps the native menu (no ☰). */}
          {hostCaps.customTitlebar && hostCaps.desktopPlatform === 'win32' && (
            <DesktopAppMenu onCommand={handleDesktopMenuCommand} />
          )}
          {/* Hamburger toggles the drawer sidebar. Rendered only on mobile;
              CSS pushes it to the left edge (margin-right: auto) so the rest
              of the toolbar stays flush-right. */}
          {isMobile && (
            <button
              className="btn btn-icon drawer-toggle"
              onClick={() => setDrawerOpen((v) => !v)}
              aria-label={tNav('shell.openSessionsAria')}
              aria-expanded={drawerOpen}
            >
              <IconMenu size={18} />
            </button>
          )}
          {/* Desktop sidebar hide/show toggle. Rendered only on desktop — on mobile
              the sidebar is a drawer controlled by the hamburger (drawer-toggle). */}
          {!isMobile && (
            <HoverHint
              label={sidebarCollapsed
                  ? tNav('shell.showSidebar')
                  : tNav('shell.hideSidebar')}
              side="bottom"
              align="start"
            >
              <button
                className="btn btn-icon"
                onClick={toggleSidebarCollapsed}
                aria-pressed={!sidebarCollapsed}
                aria-label={
                  sidebarCollapsed
                    ? tNav('shell.showSidebar')
                    : tNav('shell.hideSidebar')
                }
              >
                <IconSidebar size={16} />
              </button>
            </HoverHint>
          )}
          <ProfileSwitcher onManageProfiles={() => setGlobalSettingsOpen(true)} />
          {/* Full-session nav strip (hosts without a custom titlebar:
              browser, Linux desktop): every session stays reachable from the
              header — sidebar collapsed or expanded — as groups-as-chips +
              sessions-as-tabs in sidebar order. Clicking routes through the
              same handler as a sidebar card click. Win/darwin Electron
              titlebars keep their own always-visible open-panel tabs instead
              (no double strip). */}
          {stripExit.shown !== null && (
            <SessionNavStrip
              exiting={stripExit.exiting}
              poppedIdsRef={stripPoppedIdsRef}
              sections={sidebarSections}
              focusedId={focusedId}
              activeGroupId={activeGroupId}
              unread={unread}
              onSelect={handleSelectFromSidebar}
              onActivateGroup={handleActivateGroup}
              onNewSession={openNewSessionDialog}
              onNewDefaultSession={handleCreateDefaultSession}
              onCreateGroup={handleCreateGroup}
              askPrompt={stripDialogs.askPrompt}
              onSessionContextMenu={handleStripSessionContextMenu}
              onGroupContextMenu={handleStripGroupContextMenu}
              resumingIds={resuming}
              deletingIds={deletingSessionIds}
            />
          )}
          {/* Strip context menus (state only fills while the strip is mounted;
              the ContextMenu components portal to <body>). Gated on the strip's
              mount condition — they belong to that surface and must not
              outlive it (e.g. a viewport flip across the isMobile boundary). */}
          {stripMounted && stripMenu && (() => {
            const session = orderedSessions.find((s) => s.id === stripMenu.id)
            if (!session) return null
            return (
              <SessionContextMenu
                anchor={stripMenu}
                session={session}
                isOpen={openIds.includes(stripMenu.id)}
                onClose={() => setStripMenu(null)}
                onRename={handleStripRename}
                onClosePanel={closeSession}
                onDelete={handleDelete}
                onSleep={sleepSession}
                onMove={handleStripMove}
                canMoveUp={sidebarMoveTarget(sidebarSections, stripMenu.id, 'up') !== null}
                canMoveDown={sidebarMoveTarget(sidebarSections, stripMenu.id, 'down') !== null}
                onFork={handleFork}
                onNewLikeThis={handleNewLikeThis}
                onRestart={handleRestart}
                groups={groups}
                onAddToGroup={(sessionId, groupId) => {
                  // FLIP like the drag and Move up/down paths — the same
                  // mutation through one surface must not snap in one menu
                  // and slide in another. Both nav surfaces glide (the
                  // sidebar's cards show the same list at once).
                  const animateMove = prepareSessionMoveFlip()
                  handleAddToGroup(sessionId, groupId)
                  animateMove()
                }}
                maxGroupSize={maxGroupSize}
                onShowSuccess={toast.success}
                onAskConfirm={stripDialogs.askConfirm}
              />
            )
          })()}
          {stripMounted && stripGroupMenu && (() => {
            const g = groups.find((grp) => grp.id === stripGroupMenu.id)
            if (!g) return null
            return (
              <StripGroupMenu
                anchor={stripGroupMenu}
                group={g}
                groups={groups}
                maxGroupSize={maxGroupSize}
                onMove={handleMoveGroup}
                onNewSession={openNewSessionInGroup}
                onRename={handleRenameGroup}
                onDelete={handleDeleteGroup}
                dialogs={stripDialogs}
                onClose={() => setStripGroupMenu(null)}
              />
            )
          })()}
          {/* Session tabs in the custom titlebar (desktop win/darwin): the
              members of the shown session's group (just the shown session
              when it is ungrouped) — click switches, × closes the view, +
              opens the create menu (New session… / New Session (Default) /
              New group…). Sits AFTER the left chrome cluster (☰ / sidebar /
              profile) so the drag spacer below cannot shove those buttons to
              the right. */}
          {hostCaps.customTitlebar && (
            <DesktopTitlebarTabs
              sessions={titlebarSessions}
              focusedId={focusedId}
              onSelect={(id) => void handleSelect(id)}
              onClose={closeSession}
              closableIds={resolvedOpenIdSet}
              onNewSession={openNewSessionDialog}
              onNewDefaultSession={handleCreateDefaultSession}
              onCreateGroup={handleCreateGroup}
              askPrompt={stripDialogs.askPrompt}
              maxOpen={maxGroupSize}
              resumingIds={resuming}
            />
          )}
          {/* Drag island between the left chrome cluster and the right-hand
              toolbar. flex:1 absorbs leftover width — it must stay HERE, not
              between ☰ and the sidebar toggle, or the toggle/profile/toolbar
              get pushed flush-right when the sidebar collapses. */}
          {hostCaps.customTitlebar && <div className="titlebar-drag-spacer" aria-hidden />}
          {/* role="group" rather than "toolbar": ARIA's toolbar pattern
              expects arrow-key roving between items, which we don't
              implement (Tab walks the cluster like ordinary buttons).
              Group preserves the labelled-region semantics so a screen
              reader still announces "App actions" without making a
              keyboard promise we don't keep. */}
          <div className="main-toolbar" role="group" aria-label={tNav('shell.appActionsAria')}>
            {import.meta.env.DEV && <DevTraceButton />}
            <HoverHint
              label={notificationTooltip(notifications.permission, notifications.enabled, tRuntime)}
              side="bottom"
              align="end"
            >
              <button
                className={`btn btn-icon ${notifications.enabled ? 'active' : ''}`}
                onClick={() => void notifications.toggle()}
                disabled={notifications.permission === 'unsupported'}
                aria-label={tNav('shell.notificationsAria')}
              >
                <span className={`notification-icon ${notifications.enabled ? 'enabled' : 'disabled'}`}>
                  <IconBell size={16} className="slot-morph notification-icon-bell" />
                  <IconBellOff size={16} className="slot-morph notification-icon-bell-off" />
                </span>
              </button>
            </HoverHint>
            <AppearancePanel
              skin={skin}
              mode={theme}
              accentColor={accentColor}
              onSkin={setSkin}
              onMode={setMode}
              onAccent={(v) => setAccentColor(v ?? ACCENT_COLORS[0].accent)}
              background={backgroundSetting}
              onBackgroundChange={setBackgroundSetting}
              transparency={transparency}
              onTransparency={setTransparency}
              displayPrefs={globalPrefs}
              onDisplayPrefChange={handleDisplayPrefChange}
              className="btn btn-icon"
            />
            <HoverHint label={tNav('shell.uploadedFiles')} side="bottom" align="end">
              <button
                className="btn btn-icon"
                onClick={() => setUploadsDialogOpen(true)}
                aria-label={tNav('shell.uploadedFiles')}
              >
                <IconFolderSearch size={16} />
              </button>
            </HoverHint>
            {/* Focused panel's resource preview (badge = open tabs). Always
                rendered for a focused panel; with no tabs the click is a
                no-op. Falls back to the first open panel when focus was
                dropped (e.g. the focused session was deleted). */}
            {/* Narrow viewports only: on wide ones the side panel hosts the
                previews and its rail carries the toggle. */}
            {!sidePanelDocked && <ResourcePreviewButton sessionId={focusedId ?? openIds[0] ?? null} />}
            <HoverHint label={tNav('shell.globalSettings')} side="bottom" align="end">
              <button
                className="btn btn-icon"
                onClick={() => setGlobalSettingsOpen(true)}
                aria-label={tNav('shell.globalSettings')}
              >
                <IconSettings size={16} />
              </button>
            </HoverHint>
          </div>
        </header>

        {/* Connection status (Reconnecting / Reconnected) is a toast on the
            global hub — see ReconnectToasts / useReconnectToasts. Mounted as
            a null-rendering bridge so toast-list churn doesn't re-render App. */}
        <ReconnectToasts />

        {/* Workspace row: the shown session's chat, then (wide viewports)
            the activity rail + side panel. The header above spans all of
            them — the session tabs select what both columns show. */}
        <div className="main-workspace">
        <MainGridDropZone
          bodyRef={bodyRef}
          className="main-body"
          panelCount={openSessions.length || 1}
          dropHintArmed={dndActive?.kind === 'sidebar-card' && openSessions.length === 0}
        >
          {openSessions.length === 0 && (
            <div className="empty-state app-empty-state">
              <h2>
                {sessions.length > 0
                  ? tNav('shell.noSessionOpen')
                  : tNav('shell.startNewSession')}
              </h2>
              <p>
                {sessions.length > 0
                  ? tNav('shell.emptyPick')
                  : tNav('shell.emptyStart')}
              </p>
              <div className="app-empty-state-actions">
                <button
                  className="btn btn-primary empty-state-cta"
                  onClick={() => setNewSessionDialogOpen(true)}
                >
                  {tNav('shell.newSession')}
                </button>
                <button className="btn empty-state-cta" onClick={() => setPaletteOpen(true)}>
                  {tNav('shell.commandPalette')}
                </button>
              </div>
              <p className="empty-state-hint">
                {tNav('shell.tipPrefix')} <kbd>Ctrl</kbd>+<kbd>K</kbd>{' '}
                {tNav('shell.tipSuffix')}
              </p>
            </div>
          )}
          {/* The visible panel plus the keep-alive cache: cached
              (display:none) slots are skipped by grid auto-placement, so the
              single visible panel always owns the one grid track. */}
          {/* eslint-disable-next-line react-hooks/refs -- intentional: entering flag read during render */}
          {renderedSessions.map((s) => {
            // Visible index drives the slot pill number and the composer
            // focus signal; cached panels render hidden.
            const openIdx = resolvedOpenIds.indexOf(s.id)
            const visible = openIdx >= 0
            const entering = enteringSetRef.current.has(s.id)
            const enteringReplay = replayEnterSetRef.current.has(s.id)
            const owningGroup = groups.find((g) => g.sessionIds.includes(s.id))
            const clearing = clearingIds.has(s.id)
            return (
                // Per-panel ErrorBoundary: if one panel's render throws
                // (e.g. a malformed assistant message), the cached panels
                // and the sidebar keep working. children identity changes on
                // prop updates, so a recovered render auto-clears.
                <PanelSlot key={s.id} hidden={!visible}>
                  <ErrorBoundary key={s.id}>
                    <ChatPanel
                      session={s}
                      focused={s.id === focusedId}
                      globalPrefs={globalPrefs}
                      clearing={clearing}
                      hasUnread={!!unread[s.id]}
                      slot={visible ? openIdx + 1 : 0}
                      panelVisible={visible}
                      showEpoch={panelShowEpochsRef.current.get(s.id)}
                      composerFocusSignal={visible ? panelFocusSignals[openIdx] : undefined}
                      showSlotHints={heldModifiers.ctrlOrMeta}
                      entering={entering}
                      enteringReplay={enteringReplay}
                      onAnimEnd={entering || enteringReplay ? handlePanelAnimEnd : undefined}
                      onFocus={focusPanel}
                      onClose={closeSession}
                      onResume={handleResumePanel}
                      onForkFromLastCompleted={handleCrashFork}
                      onForkFromAnchor={handleFork}
                      groupLabel={owningGroup?.name}
                      onCloseGroupPanels={
                        owningGroup ? closeGroupPanelsHandlers.get(owningGroup.id) : undefined
                      }
                      onDelete={handleDelete}
                      onSessionUpdate={updateSession}
                      settingsOpen={settingsOpenFor === s.id}
                      messageJumpTarget={messageJumpTarget?.sessionId === s.id ? messageJumpTarget : null}
                      onOpenSettings={handleOpenSettings}
                      onCloseSettings={handleCloseSettings}
                      tasksPanelOpen={tasksPanelOpenFor === s.id}
                      onOpenTasksPanel={handleOpenTasksPanel}
                      onCloseTasksPanel={handleCloseTasksPanel}
                      worktreeOpen={worktreeOpenFor === s.id}
                      onOpenWorktree={handleOpenWorktree}
                      onCloseWorktree={handleCloseWorktree}
                      searchOpen={searchOpenFor === s.id}
                      onOpenSearch={openSearchPanel}
                      onCloseSearch={handleCloseSearch}
                      terminalOpen={effectiveTerminalOpenFor === s.id}
                      onOpenTerminal={handleOpenTerminal}
                      onCloseTerminal={closeTerminal}
                      onRegisterInterrupt={registerInterrupt}
                      onRegisterRecap={registerRecap}
                      onRegisterBackground={registerBackground}
                      onRegisterTurnActive={registerTurnActive}
                      onRegisterScrollNav={registerScrollNav}
                      onInterruptFired={handleInterruptFired}
                      onRequestResumeForPanel={requestResumeForPanel}
                      resumeOpen={resumeDialogOpen && resumeTargetPanelId === s.id}
                      onResumeIntoPanel={handlePanelResume}
                      onCloseResume={closeResume}
                      historyOpen={historyPanelOpen && focusedId === s.id}
                      onCloseHistory={handleCloseHistory}
                      onClearSession={handleClear}
                      onHandoffSession={handleHandoff}
                      handoffing={handoffingIds.has(s.id)}
                      onCancelHandoff={cancelHandoff}
                      onDiscard={handleDiscard}
                      onOpenSettingsTab={openSettingsTab}
                      onShowHelp={showHelpWithCommands}
                      sideChatSession={sideChat?.parentId === s.id ? sideChat.session : undefined}
                      sideChatCollapsed={sideChat?.parentId === s.id ? sideChat.collapsed : undefined}
                      onToggleCollapseSideChat={
                        sideChat?.parentId === s.id ? handleToggleCollapseSideChat : undefined
                      }
                      onCloseSideChat={sideChat?.parentId === s.id ? handleCloseSideChat : undefined}
                      onSideChat={handleSideChat}
                      settingsTabRequest={
                        // Outer sessionId filter stays intentionally: downstream props ignore the extra field via structural subtyping, but nulling here scopes the request to its own panel.
                        settingsTabRequest?.sessionId === s.id
                          ? settingsTabRequest
                          : null
                      }
                      isResuming={resuming.has(s.id)}
                      snippets={snippets}
                      onOpenSnippetsManager={openSnippetsManager}
                      onSaveCurrentAsSnippet={saveCurrentAsSnippet}
                      skin={skin}
                    />
                  </ErrorBoundary>
                </PanelSlot>
              )
          }).concat(
            // Closing panels: lightweight ghost that fades out at the
            // panel's last known position. onAnimationEnd removes it.
            closingPanels.map((cp) => (
              <div
                key={`closing-${cp.id}`}
                className="chat-panel-slot exiting"
                style={{ top: cp.rect.y, left: cp.rect.x, width: cp.rect.width, height: cp.rect.height }}
                onAnimationEnd={() => endPanelExit(cp.id)}
              >
                <section
                  className="chat-panel"
                >
                  <div className="chat-panel-header">
                    <span className="chat-panel-title">
                      {sessionTitleOrFallback(cp.session)}
                    </span>
                  </div>
                </section>
              </div>
            ))
          )}
        </MainGridDropZone>
        {sidePanelDocked && (
          <SidePanel
            session={openSessions[0] ?? null}
            open={sidePanel.open}
            onOpenChange={sidePanel.setOpen}
            width={sidePanel.width}
            resizing={sidePanel.dragging}
            onResizeStart={sidePanel.startResize}
            onResizeKeyDown={sidePanel.onResizeKeyDown}
            onResizeReset={sidePanel.resetWidth}
            terminalOpen={sidePanel.terminalOpen}
            terminalHeight={sidePanel.terminalHeight}
            terminalResizing={sidePanel.terminalResizing}
            onTerminalResizeStart={sidePanel.startTerminalResize}
            onToggleTerminal={toggleDockTerminal}
          />
        )}
        </div>
      </main>

      <Suspense fallback={null}>
        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          shortcuts={shortcuts}
          sessions={sessions}
          pluginCommands={pluginPaletteCommands}
          onSelectMessage={handleSelectMessage}
          onSelectSession={(id) => {
            const s = sessions.find((s) => s.id === id)
            // Group-aware open: focuses when already open, otherwise switches
            // the grid to the session's group / single panel — never stacks a
            // foreign session next to the current view (unified group-panels
            // semantics).
            openSessionInGrid(id, { lastTurnAt: s?.lastTurnAt })
            setPaletteOpen(false)
          }}
        />
      </Suspense>

      {resumeDialogPresence.shouldRender && (
        <Suspense fallback={null}>
          {/* Global / empty-state resume picker. Only renders when no panel
              is targeted (resumeTargetPanelId === null) — the panel-targeted
              case renders as an in-panel overlay inside <Chat> instead. */}
          <ResumeSessionDialog
            variant="modal"
            open={resumeDialogOpen}
            defaultCwd={defaults.cwd}
            onResume={(id) => {
              closeResume()
              if (openIds.includes(id)) {
                setFocusedId(id)
                return
              }
              const known = sessions.find((s) => s.id === id)
              if (known && !known.running && (!known.terminated || known.canRetryResume)) {
                // Tracked dormant (or transiently-terminated) session — reuse
                // the sidebar flow. Terminated ones now open to the composer's
                // Resume / Fork-from-last-completed choice banner (handleSelect
                // never auto-resumes a terminated session).
                void handleSelect(id, { allowAdopt: true })
              } else if (known?.running) {
                openSessionInGrid(id, { lastTurnAt: known.lastTurnAt })
              } else {
                // Unknown (CLI-created) or not-yet-tracked session: resume
                // directly. The server adopts it into the store, then we
                // open the panel. resumeSession surfaces any error toast.
                void resumeSession(id, (res) => {
                  // resumeSession's own setSessions is a `.map(...)`, a no-op
                  // for an id that isn't tracked yet — so the session may still
                  // be absent when the switch below runs. Add it locally so the
                  // switched-to panel renders immediately instead of blanking
                  // the grid until the session-created WS frame lands
                  // (session-created refreshes it in place — idempotent).
                  setSessions((prev) =>
                    prev.some((s) => s.id === res.session.id) ? prev : [res.session, ...prev],
                  )
                  openSessionInGrid(res.session.id, {
                    lastTurnAt: res.session.lastTurnAt,
                    extraLive: [res.session.id],
                  })
                }, { allowAdopt: true })
              }
            }}
            onCancel={closeResume}
          />
        </Suspense>
      )}

      {helpPresence.shouldRender && (
        <Suspense fallback={null}>
          <ShortcutHelp
            open={helpOpen}
            onClose={() => setHelpOpen(false)}
            shortcuts={shortcuts}
            commands={helpCommands}
          />
        </Suspense>
      )}

      {globalSettingsPresence.shouldRender && (
        <Suspense fallback={null}>
          <GlobalSettingsModal
            open={globalSettingsOpen}
            onClose={() => setGlobalSettingsOpen(false)}
            onSaved={handleGlobalSettingsSaved}
            updateInfo={updateInfo.info}
            updateRefreshing={updateInfo.refreshing}
            updateError={updateInfo.error}
            onRefreshUpdate={updateInfo.refresh}
            updating={updateInfo.updating}
            onUpdate={updateInfo.update}
            versions={updateInfo.versions}
            versionsLoading={updateInfo.versionsLoading}
            versionsError={updateInfo.versionsError}
            onFetchVersions={updateInfo.fetchVersions}
            onOpenCurrentReleaseNotes={openCurrentReleaseNotes}
          />
        </Suspense>
      )}

      {pluginCenterPresence.shouldRender && (
        <Suspense fallback={null}>
          <PluginCenterPage
            open={pluginCenterOpen}
            onClose={() => setPluginCenterOpen(false)}
            // Surface failures — a silent void would leave globalPrefs (read by
            // the new-session dialog) stale after a tool-server default change
            // (same policy as handleGlobalSettingsSaved / onProfilesChanged).
            onConfigChanged={() => {
              refreshConfigResponse().catch((err) => {
                console.error('Post-tool-server-default /config refresh failed:', err)
              })
            }}
          />
        </Suspense>
      )}

      {updateNagDialog && updateInfo.info && (
        <Suspense fallback={null}>
          <UpdateDialog
            // The dialog's SUBJECT is the version range it shows, and it has
            // two ways to be re-pointed while open: a mode flip, or the probed
            // `updateInfo.info.latest` moving under it when a probe lands. request-snapshot's contract is
            // that such a caller must REMOUNT, because its `data` is "the last
            // data that ARRIVED, regardless of key" and `snapshotFailed` keeps
            // the previous key's data rather than clearing it. Without the
            // remount, a FAILED refetch would leave the previous range's notes
            // on screen under the new title — the dialog surfaces `error` only
            // through its empty branch, which a non-empty list suppresses.
            // Reachable: the nag toast is sticky and paints above every overlay,
            // so its action can be clicked while this dialog is open.
            key={`${updateNagDialog}:${updateInfo.info?.current ?? ''}:${updateInfo.info?.latest ?? ''}`}
            open
            mode={updateNagDialog}
            info={updateInfo.info}
            updating={updateInfo.updating}
            onUpdate={updateInfo.update}
            onClose={() => {
              // Closing = "remind me later": writes nothing. The persistent
              // per-version dismissal is the explicit Skip action below.
              setUpdateNagDialog(null)
            }}
            onSkip={() => {
              // Only nag modes own a dismissal key; nagDismissValueFor returns
              // null for the read-only `current` viewer (which renders no Skip).
              const info = updateInfo.info
              const seen = info ? nagDismissValueFor(updateNagDialog, info) : null
              if (seen) writeNagDismiss(seen)
              setUpdateNagDialog(null)
            }}
          />
        </Suspense>
      )}

{uploadsDialogPresence.shouldRender && (
        <Suspense fallback={null}>
          <UploadsManagerDialog
            open={uploadsDialogOpen}
            onClose={() => setUploadsDialogOpen(false)}
            /* Same panel the header's resource-preview eye (beside this
               dialog's opener) manages: the row eye opens upload tabs there. */
            resourceSessionId={focusedId ?? openIds[0] ?? null}
          />
        </Suspense>
      )}

      {structuredOpen && (
        <Suspense fallback={null}>
          <StructuredPanel open onClose={() => setStructuredOpen(false)} />
        </Suspense>
      )}

      {/* Composer snippet dialogs — rendered ONCE at app level (a single
          global instance shared by every panel). Use .perm-overlay which
          covers the viewport and centers the card. */}
      <AnimatePresence>
        {pendingSnippetSave && (
          <Suspense fallback={null}>
            <PromptDialog
              key="snippet-save"
              title={tNav('shell.saveSnippetTitle')}
              message={
                <>
                  <p>{tNav('shell.saveSnippetMessage')}</p>
                  <pre className="snippet-save-preview">{pendingSnippetSave.content}</pre>
                </>
              }
              defaultValue=""
              confirmLabel={tNav('shell.saveSnippetConfirm')}
              placeholder={tNav('shell.snippetLabel')}
              onConfirm={(label) => {
                snippets.add(label, pendingSnippetSave.content)
                setPendingSnippetSave(null)
              }}
              onCancel={() => setPendingSnippetSave(null)}
            />
          </Suspense>
        )}
      </AnimatePresence>

      {/* Header strip menu dialogs (delete/restart confirm,
          session & group rename prompt). Shared busy-wrapping hosts. */}
      <DialogHosts hosts={stripDialogs} />

      {snippetsManagerPresence.shouldRender && (
        <Suspense fallback={null}>
          <SnippetsManagerDialog
            open={showSnippetsManager}
            api={snippets}
            onClose={() => setShowSnippetsManager(false)}
          />
        </Suspense>
      )}
    </div>
    <DragOverlayPortal>{renderDndGhost()}</DragOverlayPortal>
    </SidePanelDockContext.Provider>
    </ActiveDragContext.Provider>
    </DndContext>
    </ImageViewerProvider>
    </ErrorBoundary>
  )
}
