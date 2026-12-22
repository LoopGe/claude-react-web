/** One column in the 3-up chat grid. Wraps <Chat> with a header bar that
 *  carries the close button, focus click-target, and a dormant/terminated
 *  placeholder when the session's Query isn't live. */

import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { PluginContributionSlot } from '../app-plugins/PluginContributionSlot'
import { Chat } from './Chat'
import { SessionBody, errorCardState } from './SessionErrorCard'
import { DirectoryPicker } from './DirectoryPicker'
import { useRecentCwds } from '../hooks/useRecentItems'
import type { ScrollNavigator } from './MessageList'
import { SideChatDrawer } from './SideChatDrawer'
import { ContextMenu } from './ContextMenu'
import { TeamTitleBreadcrumb } from './TeamTitleBreadcrumb'
import type { SessionDeleteHandler } from './session-delete-menu'
import { DialogHosts } from './DialogHosts'
import { HoverHint } from './HoverHint'
import { SessionStatsPills } from './SessionStatsPills'
import { api } from '../hooks/useApi'
import { useToast } from '../hooks/useToast'
import { useT } from '../i18n/useT'
import { sessionStoreRegistry } from '../session-store/registry'
import { titleRegenerationInput } from '../session-store/normalize'
import { useDraggable, useDroppable } from '@dnd-kit/core'
import { dndData, panelDropKind, pointerOnlyListeners } from '../dnd/payload'
import { useActiveDrag } from '../dnd/active-drag'
import { useGitStatus } from '../hooks/useGitStatus'
import { PluginHeaderChipSlot } from '../app-plugins/PluginHeaderChipSlot'
import { SidePanelDockContext } from '../side-panel/dock-context'
import { ResourcePaneContext, useOptionalOpenResource } from '../resources/context'
import { closeSidePage, usePageSlot } from '../side-panel/page-slots'
import { SidePanelToggle } from '../side-panel/SidePanelToggle'
import type { GitSegment } from '../side-panel/GitPage'
import { createPortal } from 'react-dom'
import { pageResource, pluginPageResource } from '../../shared/resource-address'
import { useIsSidePanelLocation } from '../side-panel/plugin-pages'
import { useSessionSynchronizer } from '../session-sync/useSessionSynchronizer'
import { usePermissionChannel } from '../hooks/usePermissionChannel'
import { useIsMobile } from '../hooks/useIsMobile'
import { useDiagnostics } from '../hooks/useDiagnostics'
import { useDelayedFlag } from '../hooks/useDelayedFlag'
import { useDialogHosts } from '../hooks/useDialogHosts'
import { shortenModel } from '../utils/session-status'
import { sessionTitleOrFallback } from '../utils/session-title'
import { cx } from '../utils/cx'
import { useModelOptions } from '../hooks/useModelOptions'
import { AnimatePresence } from 'motion/react'
import { ModelPicker } from './ModelPicker'
import { AgentPicker } from './AgentPicker'
import { resolveModelCapabilities } from '../../shared/model-capability'
import { cycleEffortLevel, isEffortCycleShortcut } from '../utils/effort-cycle'
import { getEscapeStackCount } from '../hooks/floating-surface-registry'
import { basenameOf } from '../utils/paths'
import { ProjectPopover } from './ProjectPopover'
import { IconCheck, IconFolder, IconLoader, IconGauge, IconBrain, IconLayers, IconEyeOff, IconMask, IconGitBranch, IconGitFork, IconRefresh } from './icons/ToolIcons'
import { useAgentDefinitions } from '../hooks/useAgentDefinitions'
import { PermissionModeIcon, permissionModeLabel } from './permission-mode-display'
import {
  PERMISSION_PRESETS,
  canonicalModeForPreset,
  presetForMode,
  type PermissionPresetId,
} from '../../shared/permission-modes'
import type { EffortLevel, PermissionMode, SessionInfo, SlashCommand, ThinkingDisplay, ThinkingSetting } from '../types'
import type { Skin } from '../utils/theme'
import type { ClearSessionOptions, SettingsTabName } from '../local-commands'
import type { MessageJumpTarget } from '../../shared/message-jump'
import type { GlobalPrefs } from '../types/config'
import { resolveSessionPrefs } from '../types/config'
import type { ComposerSnippetsApi } from '../hooks/useComposerSnippets'

/** How long a model switch may be in flight before the chip swaps its glyph
 *  for a spinner. Ordinary switches measured on this gateway (state-dir logs,
 *  2026-10-19) run 6 ms–1.2 s, so ~1 s keeps the spinner off the bulk of them
 *  while still appearing well inside the window it exists for: a failed probe
 *  (the CLI's ~5 s deadline) and its server-side retry (~6–11 s). The switch
 *  is disabled for its whole flight regardless — this only gates the glyph, so
 *  a sub-second switch shows nothing beyond the chip's disabled styling. */
const MODEL_SWITCH_INDICATOR_DELAY_MS = 1000

/** Optimistic-update helper: POST to `apiPath`, update session on success,
 *  rollback + show error toast on failure. Returns the round-trip promise so
 *  callers can track in-flight state (the model chip's spinner); it never
 *  rejects — the failure path is the toast + rollback above. */
function commitWithRollback(
  session: SessionInfo,
  apiPath: string,
  payload: Record<string, unknown>,
  before: Partial<SessionInfo>,
  errorMsg: string,
  onSessionUpdate: (s: SessionInfo) => void,
  showError: (msg: string) => void,
) {
  return api
    .post<{ session: SessionInfo }>(apiPath, payload)
    .then((r) => onSessionUpdate(r.session))
    .catch(() => {
      showError(errorMsg)
      onSessionUpdate({ ...session, ...before } as SessionInfo)
    })
}

export interface ChatPanelProps {
  session: SessionInfo
  focused: boolean
  /** Global UI-pref defaults (server-backed). Sessions without an explicit
   *  per-session override inherit these. Forwarded to <Chat> (effective-value
   *  resolution) and <SettingsPanel> (override UI hints). */
  globalPrefs: GlobalPrefs
  /** True when a turn has completed on this session since the user last
   *  looked at it. Rendered as a small dot next to the title on
   *  non-focused open panels — so in a 2-up/3-up layout the user notices
   *  a reply landed on a sibling they aren't currently watching. Ignored
   *  when `focused` is true (the user is already looking). */
  hasUnread?: boolean
  /** True when this panel just mounted and should play its enter animation. */
  entering?: boolean
  /** Keep-alive re-show flavor of entering (320ms with a transparent hold
   *  masking Virtuoso's stale-position frames vs the fresh mount's 180ms). */
  enteringReplay?: boolean
  /** True while App is playing the /clear fade-in on this slot. Threaded
   *  through to <Chat> so TodoChecklist / MessageList / MonitorBar get their
   *  content-blur classes for the duration of the fade-in. */
  clearing?: boolean
  /** Called when the enter animation ends so the parent can clear the flag. */
  onAnimEnd?: (id: string) => void
  /** False while this panel is in the keep-alive cache — forwarded to
   *  <Chat> → <MessageList> for the row-entrance replay on re-show. */
  panelVisible?: boolean
  /** App-owned show sequence for this mounted panel. Forwarded unchanged to
   *  the entrance and scroll controllers; visible reorder never increments it. */
  showEpoch?: number
  /** External composer-focus signal from App — bumped by the mod+1/2/3
   *  slot shortcuts. Forwarded to <Chat> → <Composer> so switching panels
   *  also refocuses the target panel's composer. */
  composerFocusSignal?: number
  onFocus: (sessionId: string) => void
  onClose: (sessionId: string) => void
  /** Resume a dormant session directly from the panel's dormant empty-state
   *  (the "Resume" button). Mirrors the sidebar's click-to-resume path. */
  onResume?: (sessionId: string) => void
  /** Fork a terminated session from its last completed turn (the composer's
   *  choice-banner "Fork from last completed turn" button). */
  onForkFromLastCompleted?: (sessionId: string) => void
  /** Turn-tail fork: fork from a specific assistant anchor, keeping the source. */
  onForkFromAnchor?: (sessionId: string, assistantUuid: string) => void
  /** Name of the session's owning group, or undefined when ungrouped.
   *  Drives the panel context-menu's close-item label: "Remove from
   *  <group>" for grouped sessions (closing a group member removes it
   *  from the group), plain "Close panel" for ungrouped ones. */
  groupLabel?: string
  /** Deactivate this session's group: close every open panel in the group
   *  while preserving membership. Shown in the panel context menu as
   *  "Close all panels in <group>" (only for grouped sessions). Undefined
   *  when the session is ungrouped. */
  onCloseGroupPanels?: () => void
  /** Delete the session entirely (App.handleDelete). Offered as a
   *  "Delete session" item in the panel context menu, mirroring the
   *  sidebar's Delete. */
  onDelete?: SessionDeleteHandler
  onSessionUpdate: (s: SessionInfo) => void
  /** Switch the visible panel to another team session (the header breadcrumb
   *  menu; Team sessions only). App passes handleSelectFromSidebar. */
  onSelectSession?: (sessionId: string) => void
  /** Panel-swap and sidebar-card-accept drops are resolved by the App-level
   *  DndContext's onDragEnd (the panel here only provides the draggable
   *  header handle and the droppable surface). */
  /** Open the resume picker scope to this panel — the chosen session
   *  replaces this panel's slot. Triggered by the `/resume` local command. */
  onRequestResumeForPanel: (panelSessionId: string) => void
  /** When true, the resume picker renders as an in-panel overlay on top of
   *  this chat panel (column-scoped, mirroring the Settings/Git overlays).
   *  The chosen session replaces THIS panel's slot. Null-target / global
   *  resume still uses the App-root modal, not this prop. */
  resumeOpen?: boolean
  /** Resume the picked session INTO the panel whose id is `panelSessionId`.
   *  Passed the hosting panel's id so <Chat> doesn't need to know it. */
  onResumeIntoPanel?: (pickedId: string, panelSessionId: string) => void
  /** Close the in-panel resume overlay (Esc / backdrop click). */
  onCloseResume?: () => void
  /** When true, render the input-history browser as an in-panel overlay
   *  (Mod+Shift+H), scoped to this panel. App gates this on the focused
   *  panel so only one panel shows it at a time. */
  historyOpen?: boolean
  /** Close the in-panel input-history overlay (Esc / backdrop / select). */
  onCloseHistory?: () => void
  /** `/clear` this panel — the server detaches the pre-clear conversation
   *  and returns a fresh session; App swaps the panel id. Triggered by the
   *  `/clear` local command. */
  onClearSession: (panelSessionId: string, opts?: ClearSessionOptions) => void
  /** `/handoff` this panel — the server summarizes the conversation and
   *  returns a fresh seeded continuation session; App swaps the panel id.
   *  Triggered by the `/handoff` local command. */
  onHandoffSession: (panelSessionId: string) => void
  /** True while this panel's /handoff POST is in flight (App-owned state).
   *  Drives Chat's "Handing off…" pill + composer lockout. */
  handoffing?: boolean
  /** Cancel this panel's in-flight /handoff summarisation (the veil's Cancel
   *  button). Resolves true when the server aborted the summarize window;
   *  App recognizes the resulting 409 abort reason and skips its error toast. */
  onCancelHandoff: (panelSessionId: string) => Promise<boolean>
  /** Discard every message after a given assistant message (right-click
   *  "discard from here"). Server forks from the anchor and swaps the
   *  panel id; `deleteOriginal` also unlinks the source transcript. */
  onDiscard?: (sessionId: string, fromAssistantUuid: string, deleteOriginal: boolean) => Promise<void> | void
  /** Open this panel's settings overlay on a specific tab. Triggered by the
   *  `/mcp` local command. */
  onOpenSettingsTab: (panelSessionId: string, tab: SettingsTabName) => void
  /** Open Global Settings on the Agents tab. The agent picker's empty state
   *  uses this to turn "no custom agents" into a direct way to create one. */
  onOpenAgentSettings?: () => void
  /** Open the in-app help dialog with the given slash commands. Triggered by
   *  the `/help` local command. */
  onShowHelp: (commands: SlashCommand[]) => void
  /** Side Chat session. Undefined when no Side Chat is active for this
   *  panel. Passed regardless of collapsed state so the stream hook
   *  stays alive. */
  sideChatSession?: SessionInfo
  /** True when the Side Chat drawer is hidden but the session is alive. */
  sideChatCollapsed?: boolean
  /** Toggle between expanded drawer and collapsed badge. */
  onToggleCollapseSideChat?: () => void
  /** Close the Side Chat and delete the ephemeral session. */
  onCloseSideChat?: () => void
  /** Create a Side Chat from this session. */
  onSideChat?: (sessionId: string) => void
  /** Nonce-stamped request to switch the settings tab (forwarded to <Chat> →
   *  SettingsPanel). Null when no request targets this panel. */
  settingsTabRequest?: { tab: SettingsTabName; nonce: number } | null
  messageJumpTarget?: MessageJumpTarget | null
  /** When true, render the Settings overlay on top of this panel. */
  settingsOpen?: boolean
  onOpenSettings: (sessionId: string) => void
  onCloseSettings: () => void
  /** When true, render the Tasks overlay on top of this panel. Mutually
   *  exclusive with `settingsOpen` (parent App enforces). */
  tasksPanelOpen?: boolean
  onOpenTasksPanel: (sessionId: string) => void
  onCloseTasksPanel: () => void
  /** When true, render the Search overlay on top of this panel. Mutually
   *  exclusive with the other panel overlays (parent App enforces). */
  searchOpen?: boolean
  onOpenSearch: (sessionId: string) => void
  onCloseSearch: () => void
  /** When true, reveal the terminal overlay on top of this panel. Mutually
   *  exclusive with the other panel overlays (parent App enforces). The
   *  overlay body is keep-alive (Chat mounts it once after first open). */
  terminalOpen?: boolean
  onOpenTerminal: (sessionId: string) => void
  onCloseTerminal: () => void
  /** When true, render the Worktree-changes overlay on top of this panel.
   *  Mutually exclusive with `settingsOpen` / `tasksPanelOpen` (parent App
   *  enforces via the same shared dispatch). */
  worktreeOpen?: boolean
  /** Opens the Worktree-changes overlay. The composer shelf's branch readout
   *  calls it while the agent is isolated in an EnterWorktree worktree and the
   *  dock cannot host the Git page's Worktree segment (narrow viewports). */
  onOpenWorktree: (sessionId: string) => void
  onCloseWorktree: () => void
  /** Forwarded to <Chat> so it can register its interrupt callback with
   *  the parent App. Enables ESC shortcut to trigger the same code-path
   *  as the Composer's interrupt button. */
  onRegisterInterrupt?: (sessionId: string, fn: () => void) => () => void
  /** Forwarded to <Chat> so it can register its recap-refresh callback. */
  onRegisterRecap?: (sessionId: string, fn: () => void) => () => void
  /** Forwarded to <Chat> so it can register its background-tasks callback.
   *  Enables the Alt+B shortcut in App. */
  onRegisterBackground?: (sessionId: string, fn: () => void) => () => void
  /** Forwarded to <Chat> so it can register its optimistic turn-active
   *  getter. App's escape handler consults it so an Esc right after a
   *  send (before the server flips working=true) interrupts the turn
   *  instead of opening the resume picker. */
  onRegisterTurnActive?: (sessionId: string, fn: () => boolean) => () => void
  /** Forwarded to <Chat> so it can register its transcript navigator.
   *  Enables the Alt+↑ / Alt+↓ prev/next user-message shortcuts in App. */
  onRegisterScrollNav?: (sessionId: string, nav: ScrollNavigator) => () => void
  /** Forwarded to <Chat>. Chat calls it whenever it fires an interrupt
   *  (its own funnel covers the Composer button), so App can arm the
   *  post-interrupt Esc suppression window for every interrupt path —
   *  not just the keyboard one. */
  onInterruptFired?: (sessionId: string) => void
  /** True while the session is being resumed from dormancy. */
  isResuming?: boolean
  /** Global composer-snippets api (single shared instance owned by App).
   *  Forwarded to the inner <Composer> via <Chat>. */
  snippets: ComposerSnippetsApi
  /** Open the global snippets manager dialog (owned by App). */
  onOpenSnippetsManager: () => void
  /** Capture composer text and ask App to prompt for a snippet label. */
  onSaveCurrentAsSnippet: (content: string) => void
  /** Active skin, forwarded to <Chat> → <TodoChecklist> so its markers can
   *  switch to square checkboxes under the High-Contrast skin. */
  skin?: Skin
}

export const ChatPanel = memo(function ChatPanel({
  session,
  focused,
  globalPrefs,
  hasUnread,
  entering,
  enteringReplay,
  onAnimEnd,
  composerFocusSignal,
  onFocus,
  panelVisible,
  showEpoch,
  onClose,
  onResume,
  onForkFromLastCompleted, onForkFromAnchor,
  groupLabel,
  onCloseGroupPanels,
  onDelete,
  onSessionUpdate,
  onSelectSession,
  onRequestResumeForPanel,
  resumeOpen,
  onResumeIntoPanel,
  onCloseResume,
  historyOpen,
  onCloseHistory,
  onClearSession,
  onHandoffSession,
  handoffing,
  onCancelHandoff,
  onDiscard,
  onOpenSettingsTab,
  onOpenAgentSettings,
  onShowHelp,
  sideChatSession,
  sideChatCollapsed,
  onToggleCollapseSideChat,
  onCloseSideChat,
  onSideChat,
  settingsTabRequest,
  clearing,
  messageJumpTarget,
  settingsOpen,
  onOpenSettings,
  onCloseSettings,
  tasksPanelOpen,
  onOpenTasksPanel,
  onCloseTasksPanel,
  searchOpen,
  onOpenSearch,
  onCloseSearch,
  terminalOpen,
  onOpenTerminal,
  onCloseTerminal,
  worktreeOpen,
  onOpenWorktree,
  onCloseWorktree,
  onRegisterInterrupt,
  onRegisterRecap,
  onRegisterBackground,
  onRegisterTurnActive,
  onRegisterScrollNav,
  onInterruptFired,
  isResuming,
  snippets,
  onOpenSnippetsManager,
  onSaveCurrentAsSnippet,
  skin,
}: ChatPanelProps) {
  const effectiveTranscriptDetail = resolveSessionPrefs(session, globalPrefs).transcriptDetail
  // Panel swap via drag is a multi-panel desktop affordance; mobile is
  // single-panel and touch can't drag, so disable the drag handle there
  // (the panel stays a drop target — harmless on touch).
  const isMobile = useIsMobile()
  const diagnostics = useDiagnostics(session.id, errorCardState(session) !== null)
  // New-session project picker (the error card's relocation affordance):
  // recents are the same localStorage MRU the new-session dialog maintains,
  // threaded through the shared `useRecentCwds` adapter so every call site
  // (New Session, ChatPanel relocation, Skills tab) converges on one list.
  const { recents: recentCwds, remember: rememberCwd, forget: forgetCwd } = useRecentCwds()
  const [cwdPickerOpen, setCwdPickerOpen] = useState(false)
  // Phase-F dual-run: plugin-contributed overlays live beside the core ones.
  // ChatPanel owns the local selection because the panel is scoped to this
  // chat; opening any core overlay closes it (and vice versa via App's union).
  const [pluginPanel, setPluginPanel] = useState<{ pluginId: string; panelId: string } | null>(null)
  const closePluginPanel = useCallback(() => setPluginPanel(null), [])
  const sidePanelDocked = useContext(SidePanelDockContext)
  const openResource = useOptionalOpenResource()
  // Docked Side chat page: only the visible panel portals into the slot.
  const sideChatSlot = usePageSlot('side-chat', sidePanelDocked && panelVisible !== false)
  const resourcePane = useContext(ResourcePaneContext)
  const closeDockedSideChat = useCallback(() => {
    if (resourcePane) closeSidePage(resourcePane.store, session.id, 'side-chat')
  }, [resourcePane, session.id])
  const isSidePanelLocation = useIsSidePanelLocation()
  const openPluginPanel = useCallback(
    (pluginId: string, panelId: string) => {
      // Wide viewports: any `session.side` panel opens as its side-panel
      // page. Narrow viewports (no side panel) fall back to the overlay below.
      if (sidePanelDocked && openResource && isSidePanelLocation(pluginId, panelId)) {
        openResource(session.id, pluginPageResource(pluginId, panelId))
        return
      }
      onCloseSettings()
      onCloseTasksPanel()
      onCloseSearch()
      onCloseTerminal()
      onCloseWorktree()
      setPluginPanel({ pluginId, panelId })
    },
    [sidePanelDocked, openResource, isSidePanelLocation, session.id, onCloseSettings, onCloseTasksPanel, onCloseSearch, onCloseTerminal, onCloseWorktree],
  )
  useEffect(() => {
    if (settingsOpen || tasksPanelOpen || searchOpen || terminalOpen || worktreeOpen) {
      setPluginPanel(null)
    }
  }, [settingsOpen, tasksPanelOpen, searchOpen, terminalOpen, worktreeOpen])
  const handleSelectCwd = (path: string) => {
    // Record only after the relocation lands — a failed PATCH must not
    // pollute the shared recents list with a dead path.
    void api
      .patch(`/sessions/${session.id}`, { cwd: path })
      .then(() => rememberCwd(path))
      .catch((e) => {
        toast.error(tRuntime('chatPanel.workspaceFailed', { message: (e as Error).message }))
      })
  }
  // dnd-kit wiring: the header is the drag handle for panel swaps; the whole
  // panel section is the drop target (accepts another panel → swap, or a
  // sidebar card → replace this slot). Resolution lives in App's DndContext.
  const panelDrag = useDraggable({
    id: `panel-drag-${session.id}`,
    disabled: isMobile,
    data: dndData({ kind: 'main-panel', id: session.id }),
  })
  const panelDrop = useDroppable({
    id: `panel-drop-${session.id}`,
    data: dndData({ kind: 'main-panel', id: session.id }),
  })
  // Drop affordance: when this panel is the collision winner for a compatible
  // in-flight drag, ring + name the outcome exactly (swap vs replace). The active
  // payload comes from App's ActiveDragContext (flips twice per drag), never
  // from useDndContext (identity churns on every collision update — this is
  // the heaviest component in the tree). panelDropKind is the pure contract:
  // incompatible drags and self-targets keep the panel unlit, so the
  // affordance never promises an outcome handleDndEnd won't produce.
  const activeDrag = useActiveDrag()
  const dropHint = panelDrop.isOver ? panelDropKind(activeDrag, session.id) : null
  // Stable combined node ref for the section (draggable + droppable). The
  // draggable NODE is the whole panel: dnd-kit aligns the drag ghost and
  // measures the drop animation's target from this node's rect, and the
  // ghost content is a whole-panel clone — anchoring the node to the HEADER
  // (the old wiring) made the clone render at the header's rect instead of
  // the panel's: a pop at lift and a matching snap at the drop handoff. The
  // header stays the drag HANDLE via setActivatorNodeRef (activator event /
  // constraints). An inline arrow here would instead detach/reattach both
  // node refs on EVERY render of this heaviest component — transiently
  // nulling them mid-commit, drag included — so the combined callback is
  // memoized; both dnd-kit setters are stable, so it never churns.
  const panelNodeRef = useCallback((el: HTMLElement | null) => {
    panelDrop.setNodeRef(el)
    panelDrag.setNodeRef(el)
  }, [panelDrop.setNodeRef, panelDrag.setNodeRef])
  // The header floats over the transcript as an absolute title overlay, so
  // its live height is published on the panel as --chat-header-h for two
  // consumers: the Virtuoso top spacer (.virtuoso-top-spacer) and the top
  // overlay stack's offset. ResizeObserver rather than a one-shot measure —
  // row 2 (git chips) and plugin-contributed header chips mount later and
  // change the height.
  const headerRef = useRef<HTMLDivElement>(null)
  const headerNodeRef = useCallback((el: HTMLDivElement | null) => {
    headerRef.current = el
    panelDrag.setActivatorNodeRef(el)
  }, [panelDrag.setActivatorNodeRef])
  useLayoutEffect(() => {
    const header = headerRef.current
    const panel = header?.parentElement
    if (!header || !panel) return
    const sync = () => {
      // offsetHeight, not getBoundingClientRect: the panel-enter animation
      // scales the panel while the effect first runs, and a transformed
      // rect reads ~2% short.
      panel.style.setProperty('--chat-header-h', `${header.offsetHeight}px`)
    }
    sync()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(sync)
    ro.observe(header)
    return () => ro.disconnect()
  }, [])
  // A pickup within the panel-enter window (open → grab fast) must cancel
  // the entrance animation: its keyframes own `opacity` (fill both) and would
  // override the source-dim until they end — the drag would read as two full
  // panels, exactly what the dim prevents. onAnimEnd clears the entering flag
  // through App's existing channel; `animationend` would never fire for a
  // cancelled animation.
  useEffect(() => {
    if (panelDrag.isDragging && (entering || enteringReplay)) onAnimEnd?.(session.id)
  }, [panelDrag.isDragging, entering, enteringReplay, onAnimEnd, session.id])
  /** Tracks the `generatedAt` of the recap the user has dismissed. When it
   *  matches the current session.recap.generatedAt, the floating window
   *  stays hidden; a NEW recap (different generatedAt) auto-reopens it.
   *  The stamp is stable across one generation's pending → ready/error
   *  lifecycle (stamped at dispatch server-side), so a card closed while
   *  LOADING also stays closed when that generation completes.
   *  Null = no dismissal in effect → window shows whenever a recap exists.
   *  Reset on session switch (see effect below). */
  const [recapDismissedAt, setRecapDismissedAt] = useState<number | null>(null)
  useEffect(() => { setRecapDismissedAt(null) }, [session.id])
  const recapOpen =
    !!session.recap &&
    (recapDismissedAt === null || session.recap.generatedAt !== recapDismissedAt)
  /** Whether the model seat's dialog is open. The dialog is centered and
   *  body-level (opencode's model picker), so it carries no anchor. */
  const [modelDialogOpen, setModelDialogOpen] = useState<boolean>(false)
  /** In-flight model switch, as the LABEL to show while it runs (null = none).
   *  Kept as a label rather than a boolean so the chip's tooltip can name the
   *  target; the spinner itself is `modelSwitching` below, which waits out the
   *  flash-prevention delay. */
  const [modelSwitchLabel, setModelSwitchLabel] = useState<string | null>(null)
  const modelSwitching = useDelayedFlag(modelSwitchLabel !== null, MODEL_SWITCH_INDICATOR_DELAY_MS)
  /** Anchor for the permission-mode menu. Non-null = menu visible. A
   *  custom menu (rather than a native <select>) gives us full control
   *  over dark-theme styling; the native control's dropdown surface
   *  can't be restyled across browsers. */
  const [permMenu, setPermMenu] = useState<{ x: number; y: number } | null>(null)
  /** Anchor for the effort-level menu. Non-null = menu visible. */
  const [effortMenu, setEffortMenu] = useState<{ x: number; y: number } | null>(null)
  const [thinkingMenu, setThinkingMenu] = useState<{ x: number; y: number } | null>(null)
  /** Anchor for the persona (main-thread agent) menu. Non-null = visible. */
  const [personaMenu, setPersonaMenu] = useState<{ x: number; y: number; source: Element | null } | null>(null)
  // Shared confirmation host for destructive panel-menu actions (Delete session).
  // Keep DialogHosts at this panel-scoped DOM position so its perm overlay and
  // focus restoration behave exactly like the previous local ConfirmDialog.
  const dialogs = useDialogHosts()
  /** Global toast hub. Model/permission failures used to render an
   *  inline panel banner; they now surface as right-bottom toasts. */
  const toast = useToast()
  const tRuntime = useT('runtime')
  const tStatus = useT('status')
  const tCommon = useT('common')
  const t = useT('chat')
  const tNav = useT('nav')
  const tGit = useT('git')
  // Options for the model picker. We only start fetching when the user
  // opens the picker — no need to ping /sessions/:id/models + /config for
  // every panel that happens to be open. The hook keeps recents from
  // localStorage as a fallback so the list isn't empty during the brief
  // fetch window.
  const modelOptions = useModelOptions(session.id, !!modelDialogOpen && !!session.running, session.profileId)
  /** Resolve any model's reasoning metadata against the profile declarations
   *  (catalog fallback) — shared by the picker rows and the optimistic switch
   *  projection so the two cannot disagree. */
  const resolveModelReasoning = useCallback(
    (model: string) => resolveModelCapabilities(
      { modelCapabilities: modelOptions.modelCapabilities },
      model,
    ).reasoning,
    [modelOptions.modelCapabilities],
  )
  // Custom agent definitions, for the persona chip's menu. Fetched once on
  // mount (a small list) and re-fetched when the menu opens, so a definition
  // added or toggled elsewhere in the app shows up without a remount.
  const { agents: agentDefs, refresh: refreshAgentDefs } = useAgentDefinitions()
  const enabledAgentDefs = useMemo(() => agentDefs.filter((a) => a.enabled), [agentDefs])
  const chipsDisabled = !session.running || session.terminated
  // Git status powers the header plugin chip (always-visible summary) and the
  // worktree view. Hoisting the hook here means a single fetch satisfies both
  // consumers. Passing session.id wires the git-snapshot WS sink (frames carry
  // the full status; no refetch).
  // Git status is a read-only filesystem probe — it's valid whether or not
  // the SDK subprocess is mid-turn. Gating on session.running made the chip
  // vanish (and never return) the moment a session went idle, because the
  // hook resets data to null when disabled. Only the cwd matters here.
  const gitStatus = useGitStatus(session.cwd, session.id, { enabled: !!session.cwd })

  // Project chip (header row 2) + its detail popover. Replaces the old cwd
  // Tooltip with a New-session-style project display (avatar + basename);
  // clicking opens ProjectPopover, which carries the full path and the
  // Finder/Terminal/copy actions.
  const [projectOpen, setProjectOpen] = useState(false)
  /** Docked Git page segment, owned here so the composer branch chip can
   *  reveal the Worktree view even while the page is open on Repository. */
  const [gitSegment, setGitSegment] = useState<GitSegment>('repo')
  const projectChipRef = useRef<HTMLButtonElement | null>(null)

  // ── Inline title rename (double-click the header title) ──────────
  // The title span itself becomes contentEditable — no field chrome, the
  // text stays exactly where it was. Same commit contract as the sidebar
  // card's inline editor and SettingsPanel's title field: Enter / blur
  // commits, Escape cancels. Escape arms the skip flag before blurring, so
  // the blur→commit path cannot send the text it was meant to discard.
  const [titleEditing, setTitleEditing] = useState(false)
  const titleInputRef = useRef<HTMLSpanElement>(null)
  const titleDraftRef = useRef('')
  const skipTitleCommitRef = useRef(false)
  useEffect(() => {
    if (!titleEditing) return
    const el = titleInputRef.current
    if (!el) return
    el.textContent = titleDraftRef.current
    el.focus()
    const range = document.createRange()
    range.selectNodeContents(el)
    const sel = window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
  }, [titleEditing])
  // A slot swap reuses this component with another session; never carry an
  // open editor across sessions.
  useEffect(() => {
    setTitleEditing(false)
  }, [session.id])
  // Inline title rename/regenerate target THIS session's title. On a member
  // view the breadcrumb root is the LEAD's title (a back-to-lead link), so
  // both title affordances stay lead-view (and non-team) only.
  const canRenameTitle = !session.team || session.team.role === 'lead'
  const startTitleEdit = useCallback(() => {
    if (!canRenameTitle) return
    skipTitleCommitRef.current = false
    titleDraftRef.current = session.title ?? ''
    setTitleEditing(true)
  }, [canRenameTitle, session.title])
  const commitTitleEdit = useCallback(() => {
    setTitleEditing(false)
    if (skipTitleCommitRef.current) {
      skipTitleCommitRef.current = false
      return
    }
    // contentEditable can end up with block children (pasted/newline text);
    // fold the runs back into the single-line title the API expects.
    const next = (titleInputRef.current?.textContent ?? '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\u00a0/g, ' ')
      .trim()
    if (next === (session.title ?? '').trim()) return
    void api
      .patch<{ session: SessionInfo }>(`/sessions/${session.id}`, { title: next })
      .then((r) => onSessionUpdate(r.session))
      .catch((err) => {
        toast.error(tRuntime('app.renameSessionFailed', { message: (err as Error).message }))
      })
  }, [session.id, session.title, onSessionUpdate, toast, tRuntime])
  const cancelTitleEdit = useCallback(() => {
    skipTitleCommitRef.current = true
    titleInputRef.current?.blur()
    setTitleEditing(false)
  }, [])

  // ── Regenerate title (hover the header title → refresh button) ────
  // Only a live session can run the aux call (the manager's requireLive
  // 404s a dormant one). The click is the user's explicit overwrite; the
  // default auto-title path still never replaces a chosen name.
  const canRegenerateTitle = !chipsDisabled
  const [regeneratingTitle, setRegeneratingTitle] = useState(false)
  const regeneratingTitleRef = useRef(false)
  const titleSessionIdRef = useRef(session.id)
  useEffect(() => {
    titleSessionIdRef.current = session.id
    regeneratingTitleRef.current = false
    setRegeneratingTitle(false)
  }, [session.id])
  const regenerateTitle = useCallback(() => {
    if (!canRegenerateTitle || regeneratingTitleRef.current) return
    const targetId = session.id
    const { description, images } = titleRegenerationInput(
      sessionStoreRegistry.getOrCreate(targetId).getSnapshot().messages,
    )
    const previousTitle = session.title
    regeneratingTitleRef.current = true
    setRegeneratingTitle(true)
    // Generous timeout: the server runs an LLM call. The session-update
    // broadcast still renames the header if this request times out.
    void api.post<{ session: { title?: string } }>(`/sessions/${targetId}/title`, {
      description,
      ...(images.length > 0 ? { images } : {}),
      force: true,
    }, { timeoutMs: 60_000 })
      .then((res) => {
        if (titleSessionIdRef.current !== targetId) return
        regeneratingTitleRef.current = false
        setRegeneratingTitle(false)
        const newTitle = res.session?.title
        if (newTitle && newTitle !== previousTitle) {
          toast.success(t('panel.titleRegen.success', { title: newTitle }))
        }
      })
      .catch(() => {
        if (titleSessionIdRef.current !== targetId) return
        regeneratingTitleRef.current = false
        setRegeneratingTitle(false)
        toast.error(t('panel.titleRegen.failed'))
      })
  }, [canRegenerateTitle, session.id, session.title, toast, t])

  // Hover-only title regenerate button, shared by the plain title group and
  // the team breadcrumb's titleActions slot.
  const titleRegenButton = canRegenerateTitle ? (
    <HoverHint label={t('panel.titleRegen.hint')} side="bottom" align="end">
      <button
        type="button"
        className={`btn btn-icon-sm chat-panel-title-regen${regeneratingTitle ? ' regenerating' : ''}`}
        aria-label={t('panel.titleRegen.aria')}
        aria-busy={regeneratingTitle}
        disabled={regeneratingTitle}
        // The header is the drag handle; a press here is a click.
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation()
          regenerateTitle()
        }}
      >
        <IconRefresh
          size={14}
          className={regeneratingTitle ? 'glyph-spin' : undefined}
          aria-hidden
        />
      </button>
    </HoverHint>
  ) : null

  // Agent-driven worktree isolation state. The provider owns it and reports it
  // on SessionInfo.activeWorktree (persisted as last-known; EnterWorktree /
  // ExitWorktree transitions and the resume restore arrive as session-update),
  // so a trimmed transcript can never drop the claim.
  const activeWorktree = session.activeWorktree ?? null
  // Shared label used by both the composer chip and the overlay inputs: the
  // provider's branch, or the EnterWorktree convention when it could not
  // resolve one.
  const activeWorktreeBranch = activeWorktree
    ? (activeWorktree.branch ?? `worktree-${activeWorktree.name}`)
    : null
  // EnterWorktree is not in the pump's mutating-tool set, so entering a
  // worktree never broadcasts a git snapshot on its own. Refresh once when the
  // active worktree changes so the linkedWorktrees list gains it promptly.
  const activeWorktreePath = activeWorktree?.path ?? null
  const refreshGitStatus = gitStatus.refresh
  useEffect(() => {
    if (activeWorktreePath) refreshGitStatus()
  }, [activeWorktreePath, refreshGitStatus])
  // Data for the Worktree-changes overlay. Precomputed here (the header chip
  // already owns the worktree) and threaded into <Chat>, which hosts the overlay
  // inside .chat so its .git-overlay fills the body below the header — the
  // same positioning as the Git overlay. Memoized so Chat's memo() doesn't
  // re-render on every parent render when nothing relevant changed.
  const worktreeView = useMemo(
    () =>
      activeWorktree
        ? {
            cwd: activeWorktree.path,
            branchName: activeWorktreeBranch,
            baseRef: gitStatus.data?.isRepo === true ? (gitStatus.data.branch ?? 'main') : 'main',
            displayName: activeWorktree.name,
          }
        : null,
    [activeWorktree, activeWorktreeBranch, gitStatus.data],
  )
  // Close the Worktree overlay the moment the worktree it was showing goes
  // away (ExitWorktree / transcript cleared). The open flag lives at the App
  // level (settings/git mutual-exclusion group); without this it would stay
  // latched and a later EnterWorktree in the same session would auto-reopen
  // an overlay the user never asked to open.
  useEffect(() => {
    if (worktreeOpen && !activeWorktree) onCloseWorktree()
  }, [worktreeOpen, activeWorktree, onCloseWorktree])

  // Side Chat synchronization + permission lifecycle — owned HERE (at the
  // panel level) so the WS subscription stays alive across collapse/expand.
  // The SideChatDrawer unmounts on collapse; if the synchronizer lived in the
  // drawer, each expand would re-subscribe and re-fetch the tail. Instead
  // ChatPanel calls useSessionSynchronizer with the effective side chat id
  // and passes only the narrow `paging` (for OlderHistoryFloat) + the
  // permission channel down to the drawer.
  // useSessionSynchronizer is fully inert on an empty sessionId (no subscribe,
  // no fetch, no store retain), so this is free when no side chat exists —
  // matching the old useChatStream gating.
  const effectiveSideChatId = sideChatSession?.id ?? ''
  const sideChatPermissions = usePermissionChannel(effectiveSideChatId)
  const sideChatPaging = useSessionSynchronizer(
    effectiveSideChatId,
    {
      onRequest: sideChatPermissions.onRequest,
      onResolved: sideChatPermissions.onResolved,
      onCleared: sideChatPermissions.clearError,
    },
    sideChatSession?.running ?? false,
    sideChatSession?.terminated ?? false,
  )

  const commitPermissionMode = (preset: PermissionPresetId) => {
    // Compare by projection: opening a legacy session on acceptEdits and
    // picking Auto is a no-op, not a pointless write.
    if (preset === presetForMode(session.permissionMode)) return
    const mode = canonicalModeForPreset(preset)
    commitWithRollback(
      session,
      `/sessions/${session.id}/permission-mode`,
      { mode },
      { permissionMode: session.permissionMode },
      tRuntime('chatPanel.permissionModeFailed'),
      onSessionUpdate,
      toast.error,
    )
  }

  const commitFastMode = useCallback(() => {
    const next = !(session.fastMode ?? false)
    commitWithRollback(
      session,
      `/sessions/${session.id}/fast-mode`,
      { enabled: next },
      { fastMode: session.fastMode },
      tRuntime('chatPanel.fastModeFailed'),
      onSessionUpdate,
      toast.error,
    )
  }, [session, onSessionUpdate, toast.error, tRuntime])

  const commitEffortLevel = (level: EffortLevel | undefined) => {
    // The effort chip's flat menu (ContextMenu) closes itself on pick; the
    // model seat's flyout commits through commitModelEffort instead. Guard
    // against a no-op commit when the explicit level is unchanged
    // (undefined = Default / no explicit level).
    if (level === session.effortLevel) return
    // Optimistically update the session so the chip label follows instantly.
    // commitWithRollback reconciles to the server's response and rolls back
    // to `before` if the POST fails.
    const optimistic: SessionInfo = { ...session }
    if (level === undefined) delete optimistic.effortLevel
    else optimistic.effortLevel = level
    onSessionUpdate(optimistic)
    commitWithRollback(
      session,
      `/sessions/${session.id}/effort-level`,
      { level: level ?? null },
      { effortLevel: session.effortLevel },
      tRuntime('chatPanel.effortFailed'),
      onSessionUpdate,
      toast.error,
    )
  }

  /** The model seat's commit: one pick carries the model AND the reasoning
   *  level it should run with (undefined = no explicit level — the model's
   *  default applies). Same model → only the effort changes (the existing
   *  endpoint); a different model → a single /model POST with the effort so
   *  the pair lands atomically (the server validates the level against the
   *  target model before switching). */
  const commitModelEffort = (nextModel: string, effort: EffortLevel | undefined) => {
    setModelDialogOpen(false)
    if (chipsDisabled || modelSwitchLabel !== null) return
    const value = nextModel.trim()
    if (value === (session.model ?? '')) {
      commitEffortLevel(effort)
      return
    }
    setModelSwitchLabel(shortenModel(value, tStatus))
    const optimistic: SessionInfo = { ...session, model: value }
    if (effort === undefined) delete optimistic.effortLevel
    else optimistic.effortLevel = effort
    // Project the target model's reasoning metadata so the chip does not show
    // the previous model's level during the switch (the server response
    // replaces it with the authoritative projection).
    const target = resolveModelReasoning(value)
    optimistic.effortOptions = target.efforts.map(({ id, name }) => ({ id, name }))
    optimistic.effortDefault = target.defaultEffort
    onSessionUpdate(optimistic)
    void commitWithRollback(
      session,
      `/sessions/${session.id}/model`,
      { model: value, effort: effort ?? null },
      { model: session.model, effortLevel: session.effortLevel },
      tRuntime('chatPanel.modelFailed'),
      onSessionUpdate,
      toast.error,
    ).finally(() => setModelSwitchLabel(null))
  }
  /** Switch the MAIN-THREAD agent (persona) — its system prompt, model and
   *  tool restrictions. `null` clears it back to a plain session.
   *
   *  Not the same thing as "Run as agent" (RunAsAgentControl), which asks the
   *  model to DELEGATE a task to a subagent. This changes who the main
   *  conversation itself is. */
  const commitAgent = (name: string | null) => {
    setPersonaMenu(null)
    if ((name ?? '') === (session.agent ?? '')) return
    commitWithRollback(
      session,
      `/sessions/${session.id}/agent`,
      { agent: name },
      { agent: session.agent },
      tRuntime('chatPanel.agentFailed'),
      onSessionUpdate,
      toast.error,
    )
  }

  /** Current thinking display mode, or undefined when unset / thinking off. */
  const displayOf = (t: ThinkingSetting | undefined): ThinkingDisplay | undefined =>
    t && t.type !== 'disabled' ? t.display : undefined
  const currentDisplay = displayOf(session.thinking)

  /** Attach a display mode (no-op when thinking is off — the disabled variant
   *  carries no display, matching SDK ThinkingDisabled). */
  const withDisplay = (t: ThinkingSetting, display: ThinkingDisplay): ThinkingSetting =>
    t.type === 'disabled' ? t
      : t.type === 'adaptive' ? { type: 'adaptive', display }
      : { type: 'enabled', budgetTokens: t.budgetTokens, display }

  /** Strip the display mode — the "use default" choice. */
  const withoutDisplay = (t: ThinkingSetting): ThinkingSetting =>
    t.type === 'disabled' ? t
      : t.type === 'adaptive' ? { type: 'adaptive' }
      : { type: 'enabled', budgetTokens: t.budgetTokens }

  /** Carry the current display onto a budget/type change so switching budget
   *  never silently resets the user's display choice. */
  const preserveDisplay = (next: ThinkingSetting): ThinkingSetting =>
    next.type !== 'disabled' && next.display === undefined && currentDisplay
      ? { ...next, display: currentDisplay }
      : next

  const commitThinking = (setting: ThinkingSetting, opts?: { clearDisplay?: boolean }) => {
    const prev = session.thinking
    if (
      prev != null &&
      displayOf(setting) === displayOf(prev) &&
      ((setting.type === 'adaptive' && prev.type === 'adaptive') ||
        (setting.type === 'disabled' && prev.type === 'disabled') ||
        (setting.type === 'enabled' && prev.type === 'enabled' && prev.budgetTokens === setting.budgetTokens))
    ) return
    onSessionUpdate({ ...session, thinking: setting })
    commitWithRollback(
      session,
      `/sessions/${session.id}/thinking`,
      { thinking: setting, clearDisplay: opts?.clearDisplay === true },
      { thinking: session.thinking },
      tRuntime('chatPanel.thinkingFailed'),
      onSessionUpdate,
      toast.error,
    )
  }
  // A LIVE display switch is only expressible with a concrete token budget
  // (setMaxThinkingTokens(tokens, display)); a bare {type:'enabled'} — no
  // budget, accepted at create — has none, so the reasoning items would 400
  // on such a session. Hide the section there instead of shipping dead
  // buttons. (Everything else — unset, adaptive, budgeted enabled — passes.)
  const reasoningSwitchable =
    session.thinking?.type !== 'enabled' || session.thinking.budgetTokens != null
  // Thinking chip gating (three-state like effort): undefined capability →
  // show the chip (fail-open); false → hide it. The chip label shows the
  // effective setting — Auto (model decides) unless the user pinned Off or a
  // token budget.
  const thinkingVisible = session.thinkingSupported !== false
  const thinkingLabel =
    session.thinking == null || session.thinking.type === 'adaptive'
      ? t('panel.thinking.auto')
      : session.thinking.type === 'disabled'
        ? t('panel.thinking.off')
        : t('panel.thinking.budget', {
            value: Math.round((session.thinking.budgetTokens ?? 0) / 1024),
          })
  const THINKING_BUDGETS = [4096, 8192, 16384, 32768] as const
  // Effort chip reads the model's resolved reasoning metadata. No options →
  // hide the control (no global ladder fallback). Its flat menu always lists
  // Default first (no explicit level — the model's default applies), then
  // the model's levels; the chip shows the effective level's display name.
  const effortOptions = session.effortOptions ?? []
  const effortVisible = effortOptions.length > 0
  const explicitEffort = session.effortLevel !== undefined
    && effortOptions.some(option => option.id === session.effortLevel)
    ? session.effortLevel
    : undefined
  const modelDefaultEffort = session.effortDefault !== undefined
    && effortOptions.some(option => option.id === session.effortDefault)
    ? session.effortDefault
    : undefined
  const effectiveEffort = explicitEffort ?? modelDefaultEffort
  const effortLabel = effectiveEffort === undefined
    ? t('panel.effort.default')
    : effortOptions.find(option => option.id === effectiveEffort)?.name ?? effectiveEffort
  // The model picker's per-model reasoning resolver: the same shared resolver
  // the New Session dialog uses, over the profile's declarations (catalog
  // fallback). Memoized so ModelPicker's resolver callbacks stay stable.
  const pickerEffort = useMemo(() => ({
    current: explicitEffort,
    resolve: resolveModelReasoning,
  }), [explicitEffort, resolveModelReasoning])
  // Ctrl/⌘+T cycles the session's effort through Default + the model's levels
  // (same order as the effort chip's flat menu) and commits immediately.
  // The model dialog owns Ctrl+T while open (it stages the lit model's pick),
  // and only the focused panel reacts in a multi-panel layout.
  const cycleSessionEffort = () => {
    const ids = effortOptions.map((option) => option.id)
    commitEffortLevel(cycleEffortLevel(explicitEffort, ids, 1))
  }
  const cycleEffortRef = useRef(cycleSessionEffort)
  useLayoutEffect(() => {
    cycleEffortRef.current = cycleSessionEffort
  })
  useEffect(() => {
    if (!focused || modelDialogOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (!isEffortCycleShortcut(e)) return
      // Don't steal Ctrl+T while a dialog/menu/popover sits above the panel.
      if (getEscapeStackCount() > 0) return
      if (chipsDisabled || modelSwitchLabel !== null || !effortVisible) return
      e.preventDefault()
      cycleEffortRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [focused, modelDialogOpen, chipsDisabled, modelSwitchLabel, effortVisible])

  const permMode = session.permissionMode ?? 'default'
  /** Track the previous mode for the badge's icon slide transition. Runs in a
   *  layout effect so the outgoing icon is present before the first paint. */
  const prevPermModeRef = useRef(permMode)
  const [modeTransitionFrom, setModeTransitionFrom] = useState<PermissionMode | null>(null)
  useLayoutEffect(() => {
    if (prevPermModeRef.current !== permMode) {
      setModeTransitionFrom(prevPermModeRef.current)
      prevPermModeRef.current = permMode
    }
  }, [permMode])
  // Fast mode chip.
  //  - Visibility is gated on TWO signals: the per-route eligibility flag the
  //    server resolves from the route's DECLARED capabilities
  //    (fastModeSupported, same source as effortOptions/thinkingSupported), AND
  //    the SDK reporting a runtime state (old CLIs omitted the field). The
  //    runtime state alone is NOT a support signal — the CLI reports
  //    fast_mode_state ('off' included) on every init/result regardless of
  //    model, so without the route gate the chip showed on models that can
  //    never turn fast mode on (probe-verified on a GLM proxy session).
  //  - cooldown is a real runtime state (rate-limited) and must NOT be masked
  //    by the optimistic intent — it takes precedence.
  //  - on/off appearance follows the user INTENT (session.fastMode) so a
  //    click flips the chip instantly, even while idle (the SDK only reports
  //    fastModeState on the next init/result). The runtime state catches up
  //    and the POST response / WS update keeps intent authoritative.
  const fastState = session.fastModeState
  const fastVisible = session.fastModeSupported !== false && fastState !== undefined
  const fastCooldown = fastState === 'cooldown'
  const fastOn = !fastCooldown && (session.fastMode ?? false)

  // Session-level generation and permission controls live in the composer's
  // bottom toolbar. Their state and commit handlers stay here so all existing
  // menu/popover wiring remains unchanged.
  const composerControls = useMemo(() => (
    <>
      {/* Permission-mode control. Doubles as the at-a-glance cue and the
          switch control — clicking opens the mode menu. */}
      <HoverHint label={tCommon('permissionMode.chipHint', { mode: permissionModeLabel(permMode, tCommon) })} side="top">
        <span
          className="chat-panel-mode-badge-wrap"
          onMouseDown={(e) => e.stopPropagation()}
        >
          {modeTransitionFrom != null && (
            <span
              key={`out-${modeTransitionFrom}`}
              className={`btn btn-icon chat-panel-mode-badge mode-${modeTransitionFrom} mode-slide-out`}
              aria-hidden
            >
              <PermissionModeIcon mode={modeTransitionFrom} size={16} />
            </span>
          )}
          <button
            type="button"
            key={`mode-${permMode}`}
            className={`btn btn-icon chat-panel-mode-badge mode-${permMode}${modeTransitionFrom != null ? ' mode-slide-in' : ''}`}
            disabled={chipsDisabled}
            aria-label={tCommon('permissionMode.chipHint', { mode: permissionModeLabel(permMode, tCommon) })}
            onAnimationEnd={() => setModeTransitionFrom(null)}
            onClick={(e) => {
              e.stopPropagation()
              const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect()
              setPermMenu({ x: rect.left, y: rect.top - 4 })
            }}
          >
            <PermissionModeIcon mode={permMode} size={16} />
          </button>
        </span>
      </HoverHint>
      {/* Fast-mode control. Shown only when the route declared fast mode
          (server resolves it from the declaration — the CLI's fast_mode_state
          report is always present and doesn't discriminate) AND the SDK reports
          a runtime state. 'cooldown' means the speedup is rate-limited and
          temporarily inactive, so we disable the toggle and explain why.
          Clicking flips the persisted intent. */}
      {fastVisible && (
        <HoverHint
          label={
            fastCooldown
              ? t('panel.fast.cooldown')
              : t('panel.fast.hint', {
                  state: fastOn
                    ? t('panel.fast.stateOn')
                    : t('panel.fast.stateOff'),
                })
          }
          side="top"
        >
          <button
            type="button"
            className={`btn btn-icon chat-panel-fast-badge${fastOn ? ' fast-on' : ''}${fastCooldown ? ' fast-cooldown' : ''}`}
            disabled={chipsDisabled || fastCooldown}
            aria-pressed={fastOn}
            aria-label={t('panel.fast.aria', {
              state:
                fastState === 'cooldown'
                  ? t('panel.fast.cooldownState')
                  : fastState === 'on'
                    ? t('panel.fast.stateOn')
                    : t('panel.fast.stateOff'),
            })}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              commitFastMode()
            }}
          >
            <IconGauge size={16} aria-hidden />
          </button>
        </HoverHint>
      )}
      {/* Effort-level control. Shown when the current model declares at least
          one reasoning level; its flat menu always lists the localized
          Default plus every resolved level (the active pick checked). Chip
          shows the active level name, or the localized Default when none
          applies. */}
      {effortVisible && (
        <HoverHint
          label={t('panel.effort.hint', { level: effortLabel })}
          side="top"
        >
          <button
            type="button"
            key={`effort-${effectiveEffort ?? 'default'}`}
            className={`btn btn-icon chat-panel-effort-badge${effortMenu ? ' effort-expanded' : ''}`}
            data-effort-id={effectiveEffort}
            disabled={chipsDisabled}
            aria-haspopup="menu"
            aria-expanded={!!effortMenu}
            aria-label={t('panel.effort.aria', { level: effortLabel })}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect()
              setEffortMenu({ x: rect.left, y: rect.top - 4 })
            }}
          >
            <IconLayers size={14} aria-hidden />
            <span className="chat-panel-effort-label"><span>{effortLabel}</span></span>
          </button>
        </HoverHint>
      )}
      {/* Extended-thinking control. Shown unless the model is known to not
          support thinking (thinkingSupported === false → chip hidden);
          undefined capability fails open. Menu offers Auto (model decides),
          Off, and a few token budgets — the shape POST /thinking accepts.
          The chip label shows the effective setting. */}
      {thinkingVisible && (
        <HoverHint
          label={
            currentDisplay === 'omitted'
              ? t('panel.thinking.hintHidden', { label: thinkingLabel })
              : t('panel.thinking.hint', { label: thinkingLabel })
          }
          side="top"
        >
          <button
            type="button"
            key={`thinking-${thinkingLabel}`}
            className={`btn btn-icon chat-panel-thinking-badge${session.thinking?.type === 'disabled' ? ' thinking-off' : ''}${thinkingMenu ? ' thinking-expanded' : ''}`}
            disabled={chipsDisabled}
            aria-haspopup="menu"
            aria-expanded={!!thinkingMenu}
            aria-label={
              currentDisplay === 'omitted'
                ? t('panel.thinking.ariaHidden', { label: thinkingLabel })
                : t('panel.thinking.aria', { label: thinkingLabel })
            }
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect()
              setThinkingMenu({ x: rect.left, y: rect.top - 4 })
            }}
          >
            <IconBrain size={14} aria-hidden />
            <span className="chat-panel-thinking-label"><span>{thinkingLabel}</span></span>
            {currentDisplay === 'omitted' && <IconEyeOff size={12} aria-hidden />}
          </button>
        </HoverHint>
      )}
    </>
  ), [
    chipsDisabled,
    commitFastMode,
    currentDisplay,
    effectiveEffort,
    effortLabel,
    effortMenu,
    effortVisible,
    fastCooldown,
    fastOn,
    fastState,
    fastVisible,
    modeTransitionFrom,
    permMode,
    session,
    t,
    tCommon,
    thinkingLabel,
    thinkingMenu,
    thinkingVisible,
  ])

  // Composer shelf below the input card: the agent switch + directory picker on
  // the left and the model picker on the right, exactly where KiroCrew keeps
  // them. They keep their existing state/menus; only their mount point moved
  // off the header / toolbar.
  const composerShelf = useMemo(() => {
    // The readout follows the session's EFFECTIVE checkout: while the agent is
    // isolated in a worktree, the provider-reported activeWorktree names that
    // worktree's branch (falling back to the EnterWorktree convention
    // `worktree-<name>` when the provider could not resolve one).
    const worktreeBranch = activeWorktreeBranch
    const gitBranch = worktreeBranch ?? (gitStatus.data?.isRepo === true
      ? (gitStatus.data.detached
          ? tGit('status.detached')
          : (gitStatus.data.branch ?? tGit('status.unknown')))
      : null)
    // The Git workbench lives in the docked side panel; without the dock
    // (mobile) or the resource host (tests) the chip opens the Git page only
    // when both exist; a worktree readout falls back to the overlay below.
    const gitPageOpenable = gitBranch !== null && sidePanelDocked && openResource !== null
    // A worktree readout always has a destination: the docked Git page or the
    // per-panel Worktree-changes overlay (no dock required).
    const branchClickable = activeWorktree !== null || gitPageOpenable
    // Preset provenance. The chip keeps showing the LIVE persona — a
    // mid-session switch must stay visible — and the preset name rides the
    // hover hint/title instead. `presetRevision` is provenance only; there is
    // deliberately no live comparison against the current preset file.
    const personaHint = session.agent
      ? t('panel.persona.hint', { name: session.agent })
      : t('panel.persona.noneHint')
    const presetHint = session.preset
      ? session.agent === session.preset
        ? t('panel.persona.presetHint', { preset: session.preset })
        : t('panel.persona.presetDiffersHint', { preset: session.preset })
      : null
    return (
    <>
      {/* Persona control — the custom agent driving the MAIN thread (its
          system prompt, model and tool restrictions). Distinct from "Run as
          agent" in the panel menu, which delegates a task to a SUBagent.
          Always mounted: the Default row keeps the switch reachable before any
          custom agent exists, and an active persona tints the chip. */}
      <HoverHint
        label={presetHint ? `${personaHint} · ${presetHint}` : personaHint}
        side="top"
      >
        <button
          type="button"
          key={`persona-${session.agent ?? 'none'}`}
          className={`btn btn-icon chat-panel-persona-badge${session.agent ? ' persona-on' : ''}${personaMenu ? ' persona-expanded' : ''}`}
          disabled={chipsDisabled}
          title={presetHint ?? undefined}
          aria-haspopup="menu"
          aria-expanded={!!personaMenu}
          aria-label={t('panel.persona.aria', {
            name: session.agent ?? t('panel.persona.noneOption'),
          })}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            void refreshAgentDefs()
            const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect()
            setPersonaMenu({ x: rect.left, y: rect.top - 4, source: e.currentTarget })
          }}
        >
          <IconMask size={14} aria-hidden />
          <span className="chat-panel-persona-label">
            <span>{session.agent ?? t('panel.persona.placeholder')}</span>
          </span>
        </button>
      </HoverHint>
      {/* Project chip — the session's working directory. Click opens the
          project popover: full path, open-in actions, and the project
          switcher (recents + folder browser). */}
      {session.cwd && (
        <button
          ref={projectChipRef}
          type="button"
          className="chat-panel-project"
          aria-haspopup="dialog"
          aria-expanded={projectOpen}
          aria-label={tNav('projectPopover.aria', { name: basenameOf(session.cwd) })}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            setProjectOpen((v) => !v)
          }}
        >
          <IconFolder size={14} className="composer-shelf-project-icon" aria-hidden />
          <span className="chat-panel-project-name">{basenameOf(session.cwd)}</span>
        </button>
      )}
      {/* Branch readout. Follows the session's effective checkout: while the
          agent is isolated in a worktree this shows that worktree's branch
          (fork glyph); clicking it opens the docked Git page's Worktree
          segment, or the Worktree-changes overlay when there is no side panel
          to dock into. Otherwise it shows the launch checkout's branch and
          jumps to the Git page. */}
      {gitBranch !== null && (branchClickable ? (
        <button
          type="button"
          className="composer-shelf-branch"
          aria-label={activeWorktree
            ? tGit('composer.openWorktree', { branch: gitBranch })
            : tGit('composer.openBranch', { branch: gitBranch })}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            if (activeWorktree) {
              if (sidePanelDocked && openResource) {
                setGitSegment('worktree')
                openResource(session.id, pageResource('git'))
              } else {
                onOpenWorktree(session.id)
              }
            } else if (openResource) {
              openResource(session.id, pageResource('git'))
            }
          }}
        >
          {activeWorktree
            ? <IconGitFork size={12} className="composer-shelf-branch-icon" aria-hidden />
            : <IconGitBranch size={12} className="composer-shelf-branch-icon" aria-hidden />}
          <span className="composer-shelf-branch-name">{gitBranch}</span>
        </button>
      ) : (
        <span className="composer-shelf-branch">
          <IconGitBranch size={12} className="composer-shelf-branch-icon" aria-hidden />
          <span className="composer-shelf-branch-name">{gitBranch}</span>
        </span>
      ))}
      {/* Whole-log session statistics (activity + usage), inline on the shelf
          immediately left of the model badge. The leaf subscribes to its own
          stats field, so panel updates don't churn the stats and stat pushes
          don't churn the shelf. */}
      <SessionStatsPills sessionId={session.id} />
      <HoverHint
        label={
          modelSwitchLabel !== null
            ? t('panel.model.switchHint', { model: modelSwitchLabel })
            : t('panel.model.hint', {
                model: session.model ?? t('panel.model.default'),
              })
        }
        side="top"
        align="end"
      >
        <button
          type="button"
          className={`chat-panel-model-badge${modelDialogOpen ? ' open' : ''}${modelSwitching ? ' pending' : ''}`}
          // In-flight disable uses the UNDELAYED label, the same signal the
          // picker's own `disabled` reads: two different signals would let the
          // chip open a picker whose every row is already disabled.
          disabled={chipsDisabled || modelSwitchLabel !== null}
          aria-haspopup="dialog"
          aria-expanded={modelDialogOpen}
          aria-busy={modelSwitching}
          aria-label={
            modelSwitchLabel !== null
              ? t('panel.model.switchAria', { model: modelSwitchLabel })
              : t('panel.model.aria', {
                  model: session.model ?? t('panel.model.default'),
                })
          }
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            // Open the centered model dialog (opencode's model picker).
            setModelDialogOpen(true)
          }}
        >
          {modelSwitching && <IconLoader size={12} className="glyph-spin" aria-hidden />}
          <span className="chat-panel-model-badge-value">
            {shortenModel(session.model, tStatus)}
            {effortVisible && <span className="chat-panel-model-badge-effort"> · {effortLabel}</span>}
          </span>
        </button>
      </HoverHint>
    </>
    )
  }, [activeWorktree, activeWorktreeBranch, chipsDisabled, effortLabel, effortVisible, gitStatus.data, modelDialogOpen, modelSwitchLabel, modelSwitching, onOpenWorktree, openResource, personaMenu, projectOpen, refreshAgentDefs, session, sidePanelDocked, t, tGit, tNav, tStatus])

  return (
    <section
      ref={panelNodeRef}
      data-panel-id={session.id}
      data-panel-show-epoch={showEpoch}
      className={cx(
        'chat-panel',
        focused ? 'focused' : '',
        enteringReplay ? 'entering-replay' : entering ? 'entering' : '',
        // The lifted ghost IS this panel's frozen clone — recede the source
        // into a quiet hole for the drag (same .dnd-source-dim language the
        // sidebar cards use), so the screen doesn't read as two panels.
        panelDrag.isDragging ? 'dnd-source-dim' : '',
        dropHint ? 'drop-target' : '',
        `mode-${permMode}`,
      )}
      onAnimationEnd={(e) => {
        if ((entering || enteringReplay) && e.target === e.currentTarget) onAnimEnd?.(session.id)
      }}
      onMouseDownCapture={(e) => {
        // Focus on any mousedown inside the panel (capture phase so we win
        // against children). Clicking the close button still works because
        // onClose stops propagation, but focusing on the way down is harmless.
        if (!focused) onFocus(session.id)
        void e
      }}
    >
      {/* Drop-outcome pill — decorative (dnd-kit's live region owns the
          drag announcements); positioned by .dnd-drop-pill in dnd.css. */}
      {dropHint && (
        <div className="dnd-drop-pill" aria-hidden>
          {dropHint === 'swap'
            ? t('panel.drop.swap')
            : t('panel.drop.replace')}
        </div>
      )}
      <div
        ref={headerNodeRef}
        className="chat-panel-header"
        // The header is the drag handle for panel swaps — the body stays
        // non-draggable so textarea text selection and scrolling work.
        // Listeners only (no dnd-kit a11y attributes): the header already
        // contains focusable controls and the panel reorder has keyboard
        // alternatives in the panel context menu. The KeyboardSensor
        // activator is stripped — Enter/Space on the header's buttons must
        // activate them, not start a panel drag.
        {...(isMobile ? {} : pointerOnlyListeners(panelDrag.listeners))}
      >
        <div className="chat-panel-header-row1">
        {hasUnread && !focused && (
          <HoverHint label={t('panel.unread.hint')} side="bottom" align="start">
            <span
              className="chat-panel-unread"
              role="img"
              aria-label={t('panel.unread.aria')}
            />
          </HoverHint>
        )}
        {titleEditing ? (
          <span className="chat-panel-title-group">
            <span
              ref={titleInputRef}
              className="chat-panel-title chat-panel-title-input"
              contentEditable
              suppressContentEditableWarning
              role="textbox"
              aria-label={tNav('shell.renameTitle')}
              data-placeholder={tNav('shell.renamePlaceholder')}
              spellCheck={false}
              onBlur={commitTitleEdit}
              onKeyDown={(e) => {
                // The header is inside the panel and App's global Esc chain
                // reads keys with allowInInput — stop every key here, or
                // typing a title would reach those handlers.
                e.stopPropagation()
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  // Blur is the one commit path; entering it twice (keydown +
                  // blur) would double-PATCH.
                  titleInputRef.current?.blur()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  cancelTitleEdit()
                }
              }}
              // The header is the panel's drag handle. Without these the
              // pointer sensor would grab the panel as soon as a drag inside
              // the title passes its 5px threshold.
              onPointerDown={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
            />
          </span>
        ) : session.team ? (
          <TeamTitleBreadcrumb
            session={session}
            onSelectSession={onSelectSession}
            onOpenTeamPage={
              sidePanelDocked && openResource
                ? () => openResource(session.id, pageResource('team'))
                : undefined
            }
            onRenameLead={startTitleEdit}
            titleActions={canRenameTitle ? titleRegenButton : null}
          />
        ) : (
          <span className="chat-panel-title-group">
            <HoverHint
              // Full session title first: the header truncates long titles, so
              // hover is the only way to read the whole name. The cwd follows.
              label={
                sessionTitleOrFallback(session)
                + (session.cwd ? ` · ${session.cwd}` : '')
              }
              side="bottom"
              align="start"
            >
              <span
                className="chat-panel-title"
                onDoubleClick={(e) => {
                  e.stopPropagation()
                  startTitleEdit()
                }}
              >
                {sessionTitleOrFallback(session)}
              </span>
            </HoverHint>
            {titleRegenButton}
          </span>
        )}
        {/* Wide viewports: show / hide the side panel, at the row's right end. */}
        <SidePanelToggle sessionId={session.id} />
        <AnimatePresence>
          {permMenu && (
            <ContextMenu
              key="perm"
              x={permMenu.x}
              y={permMenu.y}
              placement="above"
              onClose={() => setPermMenu(null)}
              items={PERMISSION_PRESETS.map((preset) => ({
                label: tCommon(preset.labelKey),
                description: tCommon(preset.descriptionKey),
                icon: <PermissionModeIcon mode={preset.mode} size={16} />,
                checked: presetForMode(session.permissionMode) === preset.id,
                onClick: () => commitPermissionMode(preset.id),
              }))}
            />
          )}
        </AnimatePresence>
        <AnimatePresence>
          {personaMenu && (
            <AgentPicker
              key="persona"
              anchor={personaMenu}
              placement="above"
              current={session.agent ?? null}
              agents={enabledAgentDefs}
              disabled={chipsDisabled}
              onSelect={(name) => commitAgent(name)}
              onClose={() => setPersonaMenu(null)}
              onCreateAgent={onOpenAgentSettings}
            />
          )}
        </AnimatePresence>
        <AnimatePresence>
          {effortMenu && (
            <ContextMenu
              key="effort"
              x={effortMenu.x}
              y={effortMenu.y}
              placement="above"
              onClose={() => setEffortMenu(null)}
              items={[
                {
                  label: t('panel.effort.default'),
                  checked: explicitEffort === undefined,
                  disabled: chipsDisabled,
                  onClick: () => { setEffortMenu(null); commitEffortLevel(undefined) },
                },
                ...effortOptions.map((option) => ({
                  label: option.name,
                  checked: explicitEffort === option.id,
                  disabled: chipsDisabled,
                  onClick: () => { setEffortMenu(null); commitEffortLevel(option.id) },
                })),
              ]}
            />
          )}
        </AnimatePresence>
        <AnimatePresence>
          {thinkingMenu && (
            <ContextMenu
              key="thinking"
              x={thinkingMenu.x}
              y={thinkingMenu.y}
              placement="above"
              onClose={() => setThinkingMenu(null)}
              items={[
                {
                  label: t('panel.thinking.auto'),
                  icon: session.thinking == null || session.thinking.type === 'adaptive' ? <IconCheck size={14} /> : ' ',
                  onClick: () => { setThinkingMenu(null); commitThinking(preserveDisplay({ type: 'adaptive' })) },
                },
                {
                  label: t('panel.thinking.off'),
                  icon: session.thinking?.type === 'disabled' ? <IconCheck size={14} /> : ' ',
                  onClick: () => { setThinkingMenu(null); commitThinking({ type: 'disabled' }) },
                },
                ...THINKING_BUDGETS.map((n) => ({
                  label: t('panel.thinking.tokens', { value: Math.round(n / 1024) }),
                  icon: session.thinking?.type === 'enabled' && session.thinking.budgetTokens === n
                    ? <IconCheck size={14} />
                    : ' ',
                  onClick: () => { setThinkingMenu(null); commitThinking(preserveDisplay({ type: 'enabled', budgetTokens: n })) },
                })),
                // Reasoning-display section — only while thinking is actually on
                // (disabled carries no display; SDK ThinkingDisabled omits it)
                // and only when a live display switch is expressible (see
                // reasoningSwitchable — a bare enabled setting has no budget
                // to pair the display change with).
                ...(session.thinking?.type !== 'disabled' && reasoningSwitchable ? [
                  {},
                  {
                    label: t('panel.thinking.reasoningDefault'),
                    icon: currentDisplay === undefined ? <IconCheck size={14} /> : ' ',
                    onClick: () => { setThinkingMenu(null); if (currentDisplay !== undefined) commitThinking(withoutDisplay(session.thinking ?? { type: 'adaptive' }), { clearDisplay: true }) },
                  },
                  {
                    label: t('panel.thinking.reasoningSummarized'),
                    icon: currentDisplay === 'summarized' ? <IconCheck size={14} /> : ' ',
                    onClick: () => { setThinkingMenu(null); commitThinking(withDisplay(session.thinking ?? { type: 'adaptive' }, 'summarized')) },
                  },
                  {
                    // SDK 0.3.295: one short title per thinking stretch
                    // instead of the prose summary. Rejected by the API for
                    // non-first-party providers / experimental betas off /
                    // Claude 3 — the error surfaces via the commit path's
                    // toast and the display stays as it was.
                    label: t('panel.thinking.reasoningHighlights'),
                    icon: currentDisplay === 'highlights' ? <IconCheck size={14} /> : ' ',
                    onClick: () => { setThinkingMenu(null); commitThinking(withDisplay(session.thinking ?? { type: 'adaptive' }, 'highlights')) },
                  },
                  {
                    label: t('panel.thinking.reasoningHidden'),
                    icon: currentDisplay === 'omitted' ? <IconCheck size={14} /> : ' ',
                    onClick: () => { setThinkingMenu(null); commitThinking(withDisplay(session.thinking ?? { type: 'adaptive' }, 'omitted')) },
                  },
                ] : []),
              ]}
            />
          )}
        </AnimatePresence>
        <AnimatePresence>
          {modelDialogOpen && (
            <ModelPicker
              key="model"
              current={session.model}
              options={modelOptions}
              effort={pickerEffort}
              contextWindows={modelOptions.modelContextWindows}
              portalOwnerId={session.id}
              // Same in-flight signal as the chip's own `disabled` (not the
              // delayed spinner one): keeping the two in step is what stops the
              // chip from opening a picker whose every row is already disabled.
              disabled={chipsDisabled || modelSwitchLabel !== null}
              onSelect={(model, level) => commitModelEffort(model, level)}
              onClose={() => setModelDialogOpen(false)}
            />
          )}
        </AnimatePresence>
        <DialogHosts hosts={dialogs} />
        <AnimatePresence>
          {projectOpen && session.cwd && (
            <ProjectPopover
              key="project"
              path={session.cwd}
              switcher={{
                recents: recentCwds,
                busy: !!session.working || !!activeWorktree,
                onSelect: handleSelectCwd,
                onBrowse: () => setCwdPickerOpen(true),
                onForget: forgetCwd,
              }}
              triggerRef={projectChipRef}
              onClose={() => setProjectOpen(false)}
            />
          )}
        </AnimatePresence>
        {cwdPickerOpen && (
          <DirectoryPicker
            open
            initialPath={session.cwd}
            onPick={(p) => {
              setCwdPickerOpen(false)
              handleSelectCwd(p)
            }}
            onClose={() => setCwdPickerOpen(false)}
          />
        )}
        </div>
        {/* session.error renders as the body-area error card (SessionBody
            in .chat-panel-body) — the old header red band is gone. */}
        {/* Second header row — secondary metadata. Muted colour, smaller
            font, skipped when there's literally nothing to show. */}
        {gitStatus.data?.isRepo === true && (
          <div className="chat-panel-header-row2">
            {/* Plugin-contributed chips whose panel id is `git`. The built-in
                workbench opens from the side panel's Git page; the mount
                stays for third-party replacements. */}
            <PluginHeaderChipSlot session={session} panelId="git" onOpen={openPluginPanel} />
          </div>
        )}
        {/* App Plugin `chat.header` action slot. Renders nothing when no
            enabled plugin contributes an action here. */}
        <PluginContributionSlot location="chat.header" session={session} />
      </div>
      <div className="chat-panel-body">
        <SessionBody
          session={session}
          onResume={onResume ? () => onResume(session.id) : undefined}
          onFork={onForkFromLastCompleted ? () => onForkFromLastCompleted(session.id) : undefined}
          resuming={isResuming}
          stderrTail={diagnostics.data?.stderrTail}
          workspace={{
            recents: recentCwds,
            onSelect: handleSelectCwd,
            onForget: forgetCwd,
            onBrowse: () => setCwdPickerOpen(true),
          }}
        >
        {session.running || session.terminated ? (
          <Chat
            key={session.id}
            session={session}
            focused={focused}
            panelVisible={panelVisible}
            showEpoch={showEpoch}
            composerFocusSignal={composerFocusSignal}
            composerControls={composerControls}
            composerShelf={composerShelf}
            globalPrefs={globalPrefs}
            clearing={clearing}
            onSessionUpdate={onSessionUpdate}
            onResume={onResume}
            onForkFromLastCompleted={onForkFromLastCompleted}
            onForkFromAnchor={onForkFromAnchor}
            onRequestResumeForPanel={onRequestResumeForPanel}
            resumeOpen={resumeOpen}
            onResumeIntoPanel={onResumeIntoPanel}
            onCloseResume={onCloseResume}
            historyOpen={historyOpen}
            onCloseHistory={onCloseHistory}
            onClearSession={onClearSession}
            onHandoffSession={onHandoffSession}
            handoffing={handoffing}
            onCancelHandoff={onCancelHandoff}
            onDiscard={onDiscard}
            onOpenSettingsTab={onOpenSettingsTab}
            onShowHelp={onShowHelp}
            settingsTabRequest={settingsTabRequest}
            messageJumpTarget={messageJumpTarget}
            searchOpen={searchOpen}
            onOpenSearch={onOpenSearch}
            onCloseSearch={onCloseSearch}
            terminalOpen={terminalOpen}
            onOpenTerminal={onOpenTerminal}
            onCloseTerminal={onCloseTerminal}
            settingsOpen={settingsOpen}
            onCloseSettings={onCloseSettings}
            pluginPanel={pluginPanel}
            onClosePluginPanel={closePluginPanel}
            tasksPanelOpen={tasksPanelOpen}
            onCloseTasksPanel={onCloseTasksPanel}
            onOpenTasksPanel={onOpenTasksPanel}
            worktreeOpen={worktreeOpen}
            onCloseWorktree={onCloseWorktree}
            worktreeView={worktreeView}
            gitStatus={gitStatus}
            gitSegment={gitSegment}
            onGitSegmentChange={setGitSegment}
            recapOpen={recapOpen}
            onCloseRecap={() => setRecapDismissedAt(session.recap?.generatedAt ?? null)}
            onRegisterInterrupt={onRegisterInterrupt}
            onRegisterRecap={onRegisterRecap}
            onRegisterBackground={onRegisterBackground}
            onRegisterTurnActive={onRegisterTurnActive}
            onRegisterScrollNav={onRegisterScrollNav}
            onInterruptFired={onInterruptFired}
            onOpenSettingsPanel={onOpenSettings}
            snippets={snippets}
            onOpenSnippetsManager={onOpenSnippetsManager}
            onSaveCurrentAsSnippet={onSaveCurrentAsSnippet}
            onClosePanel={onClose}
            onDelete={onDelete}
            onAskConfirm={onDelete ? dialogs.askConfirm : undefined}
            groupLabel={groupLabel}
            onCloseGroupPanels={onCloseGroupPanels}
            onSideChat={onSideChat}
            sideChatCollapsed={sideChatCollapsed}
            sideChatWorking={!!sideChatSession?.working}
            onToggleCollapseSideChat={onToggleCollapseSideChat}
            skin={skin}
          />
        ) : (
          <div className="empty-state">
            <h2>{t('errorCard.dormantTitle')}</h2>
            <p>{t('panel.dormant.body')}</p>
            {onResume && (
              <button
                type="button"
                className="chat-panel-resume-btn"
                onClick={(e) => {
                  e.stopPropagation()
                  onResume(session.id)
                }}
              >
                {t('errorCard.resumeSession')}
              </button>
            )}
          </div>
        )}
        </SessionBody>
      </div>
      {sideChatSlot ? createPortal(
        // Docked (wide viewport): the Side chat page of the side panel. The
        // thread renders here whether or not it was "collapsed"; Hide leaves
        // the page (the thread stays alive), Delete ends it.
        sideChatSession && onCloseSideChat ? (
          <SideChatDrawer
            docked
            session={sideChatSession}
            parentSession={session}
            transcriptDetail={effectiveTranscriptDetail}
            paging={sideChatPaging}
            permissions={sideChatPermissions}
            onClose={() => {
              onCloseSideChat()
              closeDockedSideChat()
            }}
            onCollapse={closeDockedSideChat}
          />
        ) : (
          <div className="side-chat-docked-empty">
            <p>{t('sideChat.emptyTitle')}</p>
            <p className="side-chat-docked-hint">{t('sideChat.ephemeralHint')}</p>
            {onSideChat && !session.terminated && (
              <button type="button" className="btn btn-primary" onClick={() => onSideChat(session.id)}>
                {t('sideChat.title')}
              </button>
            )}
          </div>
        ),
        sideChatSlot,
      ) : sideChatSession && !sideChatCollapsed && onCloseSideChat && onToggleCollapseSideChat && (
        <SideChatDrawer
          session={sideChatSession}
          parentSession={session}
          transcriptDetail={effectiveTranscriptDetail}
          paging={sideChatPaging}
          permissions={sideChatPermissions}
          onClose={onCloseSideChat}
          onCollapse={onToggleCollapseSideChat}
        />
      )}
    </section>
  )
})
