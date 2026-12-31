// Chat panel — orchestrates the stream, permissions, and
// renders the message list + composer. Side-effect hooks live in their
// own files; this module only wires things together.
//
// IMPORTANT: the parent MUST render this with `<Chat key={session.id} />`
// so React re-mounts the component on session switch. We rely on that
// instead of explicitly resetting state in an effect, which React 19's
// new rules flag as a cascading-render hazard. Re-mount is cheap because
// the sessions themselves are long-lived on the server.

import { lazy, memo, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { sessionTitleOrFallback } from '../utils/session-title'
import { shouldMountRecapWindow } from '../utils/recap-visibility'
import { isSetupRequiredError, setupRequiredDisplay } from '../setup-required'
// SettingsPanel is split into its own chunk: it is a per-panel overlay that
// many sessions never open, so keeping it out of the main bundle shrinks
// first paint. SettingsPanel stays mounted once opened (CSS-hidden when
// closed) to preserve its internal state, so we gate its first mount on
// `settingsEverOpened` rather than `settingsOpen`.
const SettingsPanel = lazy(() => import('./SettingsPanel').then((m) => ({ default: m.SettingsPanel })))
// The terminal overlay chrome is lazy; its xterm renderer is a NESTED lazy
// chunk (TerminalBody) so startup loads neither. Like SettingsPanel it stays
// mounted once opened (keep-alive) so the xterm body never remounts on
// open/close — first mount is gated on `terminalEverOpened`.
const TerminalOverlay = lazy(() => import('./terminal/TerminalOverlay').then((m) => ({ default: m.TerminalOverlay })))
const TasksPanel = lazy(() => import('./TasksPanel').then((m) => ({ default: m.TasksPanel })))
// ResumeSessionDialog is also a per-panel overlay (its 'panel' variant,
// rendered here) — lazy so the picker code stays out of the main bundle for
// sessions that never resume via the keyboard shortcut / `/resume`.
const ResumeSessionDialog = lazy(() =>
  import('./session-list/ResumeSessionDialog').then((m) => ({ default: m.ResumeSessionDialog })),
)
// InputHistoryPanel is a per-panel overlay (Mod+Shift+H) — lazy so the
// history browser code stays out of the main bundle for sessions that never
// open it.
const InputHistoryPanel = lazy(() =>
  import('./InputHistoryPanel').then((m) => ({ default: m.InputHistoryPanel })),
)
// The select-to-quote toolbar is lazy so the selection-projection code stays
// out of the startup bundle. It mounts with the transcript and listens for
// selections once its chunk lands (a local chunk, so effectively immediate).
const QuoteSelectionToolbar = lazy(() =>
  import('./QuoteSelectionToolbar').then((m) => ({ default: m.QuoteSelectionToolbar })),
)
import { ResourceModal } from '../resources/ResourceModal'
import { useOptionalOpenResource } from '../resources/context'
import { snapshotDiffResource, subagentResource, taskResource, turnDiffResource } from '../../shared/resource-address'
import { SidePanelDockContext } from '../side-panel/dock-context'
import { closeSidePage, useDockPageShown, usePageSlot, type ChatOwnedPage } from '../side-panel/page-slots'
import { GitPage, type GitSegment } from '../side-panel/GitPage'
import { ContextOrb, GitPanel, RecapWindow, SessionSearchPanel, SubagentOverlay, WorkflowOverlay, WorktreeChanges, prefetchContextOrb } from './lazy-overlays'
import { PluginSidePages } from '../side-panel/PluginSidePages'
import { ResourcePaneContext } from '../resources/context'
import { openMentionResource } from '../utils/mention-resource'
import { PinnedUserMessageHeader } from './PinnedUserMessageHeader'
import { SessionSearchPreview } from './SessionSearchPreview'
import { PinnedMessageStore } from '../utils/pinned-message-store'
import { mergeOutlineRows, type LoadedUserRow, type PinnedMessageRow } from '../utils/outline-merge'
import { api } from '../hooks/useApi'
import type { UseGitStatusReturn } from '../hooks/useGitStatus'
import { useLocalizedText } from '../i18n/localizedText'
import type { LocalizedText } from '../../shared/app-plugins/localized-text'
import { isPluginSessionSettingsEditable } from '../../shared/app-plugins/session-settings.js'
import { useSessionSynchronizer } from '../session-sync/useSessionSynchronizer'
import { useSessionStreamError } from '../session-sync/useSessionStreamError'
import { useSessionCommands } from '../hooks/useSessionCommands'
import { writeClipboard } from '../hooks/useCopy'
import { usePastedImages } from '../hooks/usePastedImages'
import { useFileDrafts } from '../hooks/useFileDrafts'
import { useDraftImages } from '../hooks/useDraftImages'
import { usePastedTexts } from '../hooks/usePastedTexts'
import { useInputHistory } from '../hooks/useInputHistory'
import { useTerminalChannel } from '../hooks/useTerminalChannel'
import { useHistoryImageRecall } from '../hooks/useHistoryImageRecall'
import type { HistoryPanelEntry } from '../hooks/useInputHistoryPanel'
import { toPersistedImage, deleteDraftImages } from '../state/inputHistoryImages'
import { usePermissionChannel } from '../hooks/usePermissionChannel'
import { useElicitationChannel } from '../hooks/useElicitationChannel'
import { useUserDialogChannel } from '../hooks/useUserDialogChannel'
import { Composer } from './Composer'
import { buildQuoteCandidates } from './quote-candidates'
import { ResetOverlay } from './ResetOverlay'
import { type ScrollNavigator } from './MessageList'
import { SessionMessageList } from './SessionMessageList'
import { PlanAnnotationsProvider } from '../hooks/usePlanStatus'
import { MessageMetadataProvider } from '../hooks/useMessageMetadata'
import { TurnChangesProvider } from './message-list/turn-changes-context'
import { TurnNavProvider, type TurnNavValue } from './message-list/turn-nav-context'
import { SessionWorkingBubble } from './message-list/SessionWorkingBubble'
import { SessionBottomCards } from './SessionBottomCards'
import { OlderHistoryFloat } from './message-list/transcript-chrome'
import { ChatEmptyStateEnv } from './ChatEmptyStateEnv'
import { PermissionDialog } from './PermissionDialog'
import { PlanReviewDialog } from './PlanReviewDialog'
import { QuestionDialog, type QuestionDraft } from './QuestionDialog'
import type { PlanReviewDraft } from '../utils/plan-annotations'
import { ElicitationDialog } from './ElicitationDialog'
import { UserDialog } from './UserDialog'
import { SubagentProvider } from '../hooks/useSubagentContext'
import { WorkflowProvider } from '../hooks/useWorkflowContext'
import { SkillProvider, skillRecordAsSubagent } from '../hooks/useSkillContext'
import { ReopenQuestionProvider } from '../hooks/useReopenQuestion'
import { useMinimizedSet } from '../hooks/useMinimizedSet'
// TodoChecklist and MonitorBar are now rendered via <SessionBottomCards>
// (Task 5 adapter), which subscribes to messages itself — no direct imports.
import type { ComposerSnippetsApi } from '../hooks/useComposerSnippets'
import { useSessionRecap } from '../hooks/useSessionRecap'
import { useRecapSettle } from '../hooks/useRecapSettle'
import { useScheduledSends } from '../hooks/useScheduledSends'
import { useTaskList } from '../hooks/useTaskList'
import type { MessagePreviewTarget } from '../hooks/useMessagePreview'
import { useSessionTaskCounts, useSessionField, useSessionSeqForUuid, useSessionSelector, getSessionStore, selectHasActivePhase, selectHasTranscriptBackground, selectHasLiveSyncSubagent } from '../session-store/selectors'
import { isTerminalTaskStatus } from '../../shared/tasks'
import { computeWaiting, computeTurnActive, autoTitleDescription, autoTitleImages, isHumanUserMessage, countQueuedUserTurns } from '../session-store/normalize'
import { createDedupGuard, shouldMountWorkingBubble, shouldOfferBackgroundAction } from '../utils/task-actions'
import { composeOutgoing } from '../utils/outgoing-text'
import { planSubmission } from '../utils/submission'
import type { PastedTextMap } from '../utils/pastedText'
import { buildPromptMetadata, composePromptModelText, type PendingQuote } from '../utils/prompt-comments'
import { PROMPT_COMMENT_MAX, PROMPT_COMMENTS_MAX } from '../../shared/prompt-comments'
import { isSlashInvocation } from '../../shared/skills'
import { usePendingQuotes } from '../hooks/usePendingQuotes'
import { AnnotationCommentPopover } from './AnnotationCommentPopover'
import type { AnchorRect } from './AnchoredPopover'
import type { QuoteSelectionContext } from './QuoteSelectionToolbar'
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import { permanentDeleteMenuItem, type SessionDeleteHandler } from './session-delete-menu'
import { ConfirmDialog } from './ConfirmDialog'
import { exportConversation, exportConversationJson, extractText } from '../utils/exportConversation'
import { resolveForkAnchor } from './message-list/fork-anchor'
import { useAllContributions } from '../app-plugins/usePluginRegistry'
import { usePluginCommands } from '../app-plugins/usePluginCommands'
import { buildWhenContext, filterContributions } from '../app-plugins/when'
import { IconSearch, IconFileText, IconFileCode, IconX, IconCopy, IconSettings, IconArrowUp, IconArrowDown, IconArrowDownToLine, IconTrash, IconGlobe, IconRotateCcw } from './icons/ToolIcons'
import { useToast } from '../hooks/useToast'
import { useT } from '../i18n/useT'
import { Overlay } from './Overlay'
import { ErrorBoundary } from './ErrorBoundary'
import { PluginPanelHost } from '../app-plugins/PluginPanelHost'

import { usePluginPanelServices } from '../app-plugins/usePluginPanelServices'
import { PluginSurfaceBoundary } from '../app-plugins/PluginSurfaceBoundary'
import { useSessionCatalog } from '../hooks/useSessionCatalog'
import { useExitPresence, usePresenceValue } from '../hooks/useExitPresence'
import { AnimatePresence } from 'motion/react'
import { BottomCardMotion } from './BottomCardMotion'
import type { PermissionRequest, RewindFilesResult, SessionInfo, SlashCommand, SdkMessage } from '../types'
import type { GlobalPrefs } from '../types/config'
import { resolveSessionPrefs } from '../types/config'
import { buildOutgoingBody } from '../utils/message-body'
import { intakeComposerFiles } from '../utils/image-intake'
import type { MessageJumpTarget } from '../../shared/message-jump'
import { LOCAL_COMMANDS, matchLocalCommand } from '../local-commands'
import type { ClearSessionOptions, SettingsTabName } from '../local-commands'
import { DRAFT_WRITE_DEBOUNCE_MS } from '../constants/storageKeys'
import { clearComposerDraftSeed, peekComposerDraftSeed } from '../utils/composer-drafts'

import { pendingDrafts, isQuestion, isPlanPermission, isNonPlanPermission, readDraft, writeDraft, writeDraftBodies, writeDraftQuotes, buildScheduledBody } from './chat-drafts'

/** Viewport rect of a DOMRect for an anchored popover fallback anchor. */
function toAnchorRect(rect: DOMRect): AnchorRect {
  return { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width, height: rect.height }
}

interface Props {
  session: SessionInfo
  /** Reserved for future push updates ?currently unused because session
   *  state is tracked via the WebSocket hub + top-level session list poll. */
  onSessionUpdate: (s: SessionInfo) => void
  /** Resume a terminated-but-recoverable session in place (the composer's
   *  choice-banner Resume button). */
  onResume?: (sessionId: string) => void
  /** Fork a terminated session from its last completed turn (the composer's
   *  choice-banner "Fork from last completed turn" button). */
  onForkFromLastCompleted?: (sessionId: string) => void
  /** Fork from a specific turn-tail anchor (keeps the source session; the
   *  turn-tail row's fork button). App wires this to handleFork with
   *  resumeSessionAt. */
  onForkFromAnchor?: (sessionId: string, assistantUuid: string) => void
  /** Open the resume picker scope to this panel — the chosen session
   *  replaces this panel's slot. Invoked by the `/resume` local command. */
  onRequestResumeForPanel: (panelSessionId: string) => void
  /** When true, render the resume picker as an in-panel overlay (column-
   *  scoped, mirroring Settings/Git) instead of the App-root modal. The
   *  chosen session replaces THIS panel's slot. */
  resumeOpen?: boolean
  /** Resume the picked session INTO this panel. Passed this panel's session
   *  id so the callback in App knows which slot to replace. */
  onResumeIntoPanel?: (pickedId: string, panelSessionId: string) => void
  /** Close the in-panel resume overlay (Esc / backdrop / cancel). */
  onCloseResume?: () => void
  /** Open this panel's settings overlay on a specific tab. Invoked by the
   *  `/mcp` local command. */
  onOpenSettingsTab: (panelSessionId: string, tab: SettingsTabName) => void
  /** Open the in-app help dialog with the given slash commands. Invoked by
   *  the `/help` local command. */
  onShowHelp: (commands: SlashCommand[]) => void
  /** `/clear` this panel. App owns the POST + panel id-swap (the server
   *  detaches the pre-clear conversation and returns a fresh session under a
   *  new id). Invoked by the `/clear` local command. */
  onClearSession: (panelSessionId: string, opts?: ClearSessionOptions) => void
  /** `/handoff` this panel. App owns the POST + panel id-swap (the server
   *  summarizes the conversation, spawns a fresh seeded continuation session
   *  and returns it). Invoked by the `/handoff` local command. Required (like
   *  /clear) so a missing pass-through fails loudly rather than swallowing
   *  `/handoff`. */
  onHandoffSession: (panelSessionId: string) => void
  /** True while this panel's /handoff POST is in flight. Selects the pill's
   *  "Handing off…" label and its Cancel surface (the only flow with a
   *  cancellable leg). The composer lock itself is `effectiveClearing`
   *  (OR'd with this flag so a /discard settling mid-/handoff cannot release
   *  it), and the server 409s sends during the summarize window, so input
   *  cannot race the X→Y swap from this or any other tab. */
  handoffing?: boolean
  /** Cancel this panel's in-flight /handoff summarisation — the veil's Cancel
   *  button. Resolves true when the server aborted the summarize window;
   *  false (or a failed request) re-enables the button for a retry. */
  onCancelHandoff: (panelSessionId: string) => Promise<boolean>
  /** Nonce-stamped request to switch the settings tab ?forwarded to
   *  SettingsPanel, which applies it when the nonce changes. */
  settingsTabRequest?: { tab: SettingsTabName; nonce: number } | null
  messageJumpTarget?: MessageJumpTarget | null
  /** Session-level search overlay state (owned by App, like the Git/Tasks
   *  panel overlays). */
  searchOpen?: boolean
  onOpenSearch: (sessionId: string) => void
  onCloseSearch: () => void
  /** When true, reveal the terminal overlay over this chat panel. Mutually
   *  exclusive with the other panel overlays (App enforces via the union).
   *  The overlay body is keep-alive: Chat mounts it once after first open. */
  terminalOpen?: boolean
  onCloseTerminal?: () => void
  /** Open this panel's terminal overlay. Consumed by the composer terminal
   *  button (shown while a shell is running); the Ctrl+` shortcut toggles the
   *  same overlay from App's overlay union. */
  onOpenTerminal?: (sessionId: string) => void
  /** When true, render the Settings overlay on top of this chat panel. */
  settingsOpen?: boolean
  onCloseSettings?: () => void
  /** Runtime-v2 plugin panel selected by ChatPanel. Null when no plugin
   *  panel is open. */
  pluginPanel?: { pluginId: string; panelId: string } | null
  onClosePluginPanel?: () => void
  /** When true, render the Worktree-changes overlay (the agent-isolated
   *  worktree diff view) over this chat panel. Hosted here inside .chat,
   *  alongside the Git overlay, so its .git-overlay fills the panel body
   *  below the header rather than the whole panel. */
  worktreeOpen?: boolean
  onCloseWorktree?: () => void
  /** Worktree-overlay inputs, precomputed by ChatPanel (which owns the
   *  git reconciliation). Null while no worktree is active. */
  worktreeView?: {
    cwd: string | null
    branchName: string | null
    baseRef: string
    displayName: string
  } | null
  /** The session's Git status probe, owned by ChatPanel. The docked Git
   *  page renders straight from it (and from its WS sink). */
  gitStatus: UseGitStatusReturn
  /** Docked Git page segment (repository workbench vs the active worktree),
   *  owned by ChatPanel so the composer shelf's worktree branch readout can
   *  reveal that view even while the page is open. */
  gitSegment?: GitSegment
  onGitSegmentChange?: (segment: GitSegment) => void
  /** When true, render the Tasks overlay (background-task list) on top of
   *  this chat panel. Data comes from the session store's `tasks` mirror —
   *  TasksPanel subscribes itself, no prop drilling of the list. */
  tasksPanelOpen?: boolean
  onCloseTasksPanel?: () => void
  /** Open the Tasks overlay for this session. The composer bar's tasks
   *  button is the only trigger now that the header chip is gone. */
  onOpenTasksPanel?: (sessionId: string) => void
  /** When true, render the floating Recap window at the top of the chat
   *  area. Owned by ChatPanel (which records the dismissal); Chat just
   *  renders the window and calls onCloseRecap when the user clicks X.
   *  There is no dedicated reopen button — a new generation (Alt+R) or a
   *  session switch reopens it. */
  recapOpen?: boolean
  onCloseRecap?: () => void
  /** Whether this panel is the currently focused (active) one. Used by
   *  useSessionRecap to track last-viewed timestamps. */
  focused?: boolean
  /** False while this panel is in the keep-alive cache (not in the open
   *  view). Drives MessageList's row-entrance replay: re-showing a cached
   *  panel replays the per-row cascade, DOM untouched. */
  panelVisible?: boolean
  /** App-owned show sequence forwarded to MessageList without subscriptions. */
  showEpoch?: number
  /** External composer-focus signal from App — bumped by the mod+1/2/3
   *  slot shortcuts. Combined with the local composerFocusSignal so the
   *  target panel's <Composer> refocuses after a slot switch. */
  composerFocusSignal?: number
  /** Session-level setting chips supplied by ChatPanel and rendered in the
   *  composer's bottom toolbar. Kept as a slot so their state and API commits
   *  remain owned by ChatPanel. */
  composerControls?: React.ReactNode
  /** Directory + model pickers rendered on a quiet shelf below the input
   *  card. Kept as a slot so their state and API commits remain owned by
   *  ChatPanel. */
  composerShelf?: React.ReactNode
  /** Global UI-pref defaults (server-backed). Effective values are
   *  `session.<field> ?? globalPrefs.<field>` — a per-session override
   *  wins, otherwise the global default applies. Forwarded to
   *  <SettingsPanel> for the override UI. */
  globalPrefs: GlobalPrefs
  /** True while App is playing the /clear fade-in on this panel. Combined
   *  with the local `clearing` state (which serves the SDK in-band cleared
   *  path) via `effectiveClearing = clearingProp || localClearing`. */
  clearing?: boolean
  /** Called once on mount so the parent can store a reference to this
   *  panel's interrupt() function. Enables the ESC shortcut in App to
   *  trigger the same code-path as the Composer's interrupt button. */
  onRegisterInterrupt?: (sessionId: string, fn: () => void) => () => void
  /** Called once on mount so the parent can store a reference to this
   *  panel's recap.refresh() function. Enables the Alt+R shortcut in App. */
  onRegisterRecap?: (sessionId: string, fn: () => void) => () => void
  /** Called once on mount so the parent can store a reference to this
   *  panel's backgroundTasks() function. Enables the Alt+B shortcut in App —
   *  the keyboard path that backgrounds EVERY in-flight foreground task (the
   *  per-card background buttons target one tool_use at a time). */
  onRegisterBackground?: (sessionId: string, fn: () => void) => () => void
  /** Called once on mount so the parent can poll this panel's optimistic
   *  turn-active state (session.working OR the pendingTurn bridge that
   *  covers the send→server-confirm gap). App's escape handler consults it
   *  so an Esc right after a send interrupts the just-started turn instead
   *  of opening the resume picker; Alt+B uses the same signal as its
   *  guard. */
  onRegisterTurnActive?: (sessionId: string, fn: () => boolean) => () => void
  /** Called when MessageList registers its transcript navigator, so the
   *  parent can route the Alt+↑ / Alt+↓ shortcuts to the focused panel's
   *  prev/next user-message jumps. Re-invoked whenever the navigator's
   *  identity changes; the returned unregister runs on unmount. */
  onRegisterScrollNav?: (sessionId: string, nav: ScrollNavigator) => () => void
  /** Called whenever this panel fires an interrupt (the single funnel
   *  covers the Composer button and App's Esc path). Lets App arm the
   *  post-interrupt Esc suppression window for EVERY interrupt path, not
   *  just the keyboard one — without it, a trailing Esc right after a
   *  button interrupt pops the resume picker. */
  onInterruptFired?: (sessionId: string) => void
  /** When true, render the input-history browser as an in-panel overlay
   *  (Mod+Shift+H), scoped to this panel. App gates this on the focused panel
   *  so only one panel shows it at a time. */
  historyOpen?: boolean
  /** Close the in-panel input-history overlay (Esc / backdrop / select). */
  onCloseHistory?: () => void
  /** Global composer-snippets api (single shared instance owned by App).
   *  Passed straight to <Composer>; the manager + save dialogs live in App. */
  snippets: ComposerSnippetsApi
  onOpenSnippetsManager: () => void
  onSaveCurrentAsSnippet: (content: string) => void
  /** Close this panel (session stays alive). Forwarded from ChatPanel so the
   *  message-area context menu can offer a "Close panel" item now that the
   *  header X button is gone. */
  onClosePanel?: (sessionId: string) => void
  /** Delete the session entirely (App.handleDelete — exit animation then
   *  immediate server delete). Offered as a "Delete session" item in the
   *  panel context menu, mirroring the sidebar's. */
  onDelete?: SessionDeleteHandler
  /** Request a confirmation dialog (rendered by ChatPanel) before a
   *  destructive action. Mirrors SessionList's onAskConfirm so the panel
   *  menu's Delete uses the same confirm UX as the sidebar's. The optional
   *  checkbox fields render a controlled checkbox below the message (used
   *  by "discard from here" for the "permanently delete" toggle). */
  onAskConfirm?: (config: {
    title: string
    message: React.ReactNode
    confirmLabel: string
    destructive?: boolean
    checkboxLabel?: string
    checkboxChecked?: boolean
    onCheckboxChange?: (checked: boolean) => void
    onConfirm: () => void | Promise<void>
  }) => void
  /** Discard every message after a given assistant message (fork-from-
   *  anchor + panel swap). `deleteOriginal` also unlinks the source
   *  transcript. Driven by the turn-tail discard button.
   *  Returns a promise so the caller's confirm dialog can await it and
   *  close (or un-busy) on completion — on success the Chat unmounts (id
   *  swap) so the resolution is a no-op; on failure the dialog reopens. */
  onDiscard?: (sessionId: string, fromAssistantUuid: string, deleteOriginal: boolean) => Promise<void> | void
  /** Owning group name, or undefined when ungrouped. Relabels the close
   *  menu item to "Remove from <group>" since closing a group member
   *  removes it from the group (App.closeSession). */
  groupLabel?: string
  /** Deactivate this session's group — close every open panel in the group
   *  while preserving membership (App.closeGroupPanels). Shown in the panel
   *  context menu as "Close all panels in <group>", only for grouped
   *  sessions. */
  onCloseGroupPanels?: () => void
  /** Open this panel's settings overlay. Forwarded from ChatPanel so the
   *  message-area context menu can offer a "Settings" item now that the
   *  header gear button is gone. */
  onOpenSettingsPanel?: (sessionId: string) => void
}

interface SendMessageResponse {
  ok: boolean
  message?: {
    uuid?: string
    receivedAt?: number
    clientOperationId?: string
  }
}

/** Safety net for the optimistic turn bridge: if a POST resolves but neither
 *  `session.working` nor a stream phase ever arrives (a hung turn), clear the
 *  bridge so the WorkingBubble can't stick forever. Far above the real
 *  send→confirm latency (sub-second); it only ever applies to that window. */
const PENDING_TURN_SAFETY_MS = 30_000

/** How long the background-task dedup key stays held after a successful POST.
 *  Covers the window between the request resolving and the server reflecting
 *  the change (the card's toolStatus flip arrives over WS a beat later), so a
 *  double-click can't fire a duplicate POST that toasts a contradictory "no
 *  longer running". */
const BACKGROUND_DEDUP_HOLD_MS = 2_000

/** Default for the controlled Git page segment when a caller (tests) does
 *  not wire it. */
function ignoreGitSegment(): void {}

export const Chat = memo(function Chat({
  session,
  clearing: clearingProp,
  settingsOpen, onCloseSettings,
  pluginPanel, onClosePluginPanel,
  worktreeOpen, onCloseWorktree, worktreeView, gitStatus, gitSegment, onGitSegmentChange,
  tasksPanelOpen, onCloseTasksPanel, onOpenTasksPanel,
  recapOpen, onCloseRecap,
  onSessionUpdate, onRequestResumeForPanel, resumeOpen, onResumeIntoPanel, onCloseResume, onOpenSettingsTab, onShowHelp, onClearSession, onHandoffSession, onCancelHandoff, handoffing, settingsTabRequest, messageJumpTarget, searchOpen, onOpenSearch, onCloseSearch, terminalOpen, onCloseTerminal, onOpenTerminal, focused, panelVisible, showEpoch, composerFocusSignal: externalComposerFocusSignal, composerControls, composerShelf, globalPrefs, onRegisterInterrupt, onRegisterRecap, onRegisterBackground, onRegisterTurnActive, onRegisterScrollNav, onInterruptFired, historyOpen, onCloseHistory,
  onResume, onForkFromLastCompleted, onForkFromAnchor,
  snippets, onOpenSnippetsManager, onSaveCurrentAsSnippet, onClosePanel, onDelete, onAskConfirm, onDiscard, groupLabel, onCloseGroupPanels, onOpenSettingsPanel,
}: Props) {
  // Lazy init reads the persisted draft for THIS session from sessionStorage.
  // The parent remounts Chat on session switch (<Chat key={session.id}>), so
  // this initializer runs exactly once per mount — the right place to hydrate.
  // Restored once per mount: the draft text plus the paste bodies its
  // `[Pasted text #N]` references resolve against.
  const [restoredDraft] = useState(() => readDraft(session.id))
  // One-shot selection seeded with the draft (e.g. the example request after
  // a prefilled `/automation ` command). Peek here, clear once mounted so a
  // later remount restores the plain draft without re-selecting.
  const [initialDraftSelection] = useState(() => peekComposerDraftSeed(session.id)?.selection ?? null)
  useEffect(() => {
    clearComposerDraftSeed(session.id)
  }, [session.id])
  // Pending quote cards (composer quote strip above the editor — quotes are
  // not tokens in the draft text anymore). Restored with the draft and
  // persisted next to the text / paste bodies.
  const persistQuotes = useCallback(
    (next: PendingQuote[]) => writeDraftQuotes(session.id, next),
    [session.id],
  )
  const {
    quotes,
    add: addPendingQuote,
    setComment: setPendingQuoteComment,
    remove: removePendingQuote,
    consume: consumePendingQuotes,
  } = usePendingQuotes(restoredDraft.quotes, persistQuotes)
  // One-time legacy draft migration (`[Quote #N]` labels → quote cards): write
  // the cleaned draft shape back so the labels are not re-migrated on mount.
  useEffect(() => {
    if (!restoredDraft.migratedQuoteDraft) return
    writeDraft(session.id, restoredDraft.text)
    writeDraftBodies(session.id, restoredDraft.texts)
    writeDraftQuotes(session.id, restoredDraft.quotes)
    // Volatile app state — strictly for the restored draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const [input, setInputState] = useState(restoredDraft.text)
  const [sending, setSending] = useState(false)
  // SettingsPanel is kept mounted (CSS-hidden) once shown so its internal
  // state survives close/reopen. We defer its first mount — and thus its
  // lazy chunk download — until the user first opens it. Latches true and
  // never resets for the lifetime of this Chat mount. Stored as state
  // (not a ref) so the write during render goes through React's normal
  // scheduling; a ref would break `react-hooks/refs` and also wouldn't
  // trigger the re-render that reveals the panel on first open.
  const openResource = useOptionalOpenResource()
  // Composer mention chip click → file preview. Wired only when both the
  // opener and the session cwd are in scope; otherwise chips stay inert.
  const sessionCwd = session.cwd
  const handleMentionClick = openResource && sessionCwd
    ? (mention: { path: string; dir: boolean }) =>
        openMentionResource(openResource, session.id, sessionCwd, mention.path)
    : undefined
  const [settingsEverOpened, setSettingsEverOpened] = useState(false)
  if (settingsOpen && !settingsEverOpened) setSettingsEverOpened(true)
  // Host services for runtime-v2 client panels (app toasts + pushed Git
  // snapshots). Stable per session; a panel that never opens costs nothing.
  const pluginPanelServices = usePluginPanelServices(session.id)
  const pluginSettingsEditable = isPluginSessionSettingsEditable(session)
  // Terminal keep-alive latch (same pattern as settings): the overlay chrome +
  // xterm body mount once on first open and stay mounted for this Chat's life,
  // hidden via the union when closed. The channel subscription is gated on the
  // latch so panels that never open a terminal carry no terminal WS traffic.
  const [terminalEverOpened, setTerminalEverOpened] = useState(false)
  if (terminalOpen && !terminalEverOpened) setTerminalEverOpened(true)
  // Three-state capability collapse, same convention as taskControlSupported
  // (`!== false` everywhere — App's shortcut gate included): the server
  // always stamps a boolean, and an unknown/undefined capability on a legacy
  // frame retains the Claude-compatible UI.
  const terminalSupported = session.terminalSupported !== false
  const terminalChannel = useTerminalChannel(session.id, terminalSupported && terminalEverOpened)
  // Composer terminal entry: the SessionInfo lifecycle fact, broadcast on
  // every terminal transition (spawn / exit / close / dispose). It works
  // BEFORE first open, after a reload, and in bystander tabs — none of which
  // have a terminal channel subscription (the latch above gates that on
  // first open). The overlay itself keeps reading the channel's live state.
  // Lifecycle-only: session-update never fires per output chunk, so the
  // memoized Composer only re-renders when the running fact itself flips.
  const terminalRunning = session.terminalRunning === true
  // Closing the terminal (X / backdrop / replaced by a sibling overlay) returns
  // focus to the composer. Keyed on the open prop — not onClose — so a sibling
  // overlay replacing the terminal also restores focus. The focus trap cannot
  // do this itself: the body focuses xterm on open, so the trap's saved focus
  // is the (now hidden) xterm textarea.
  const prevTerminalOpenRef = useRef(false)
  useEffect(() => {
    if (prevTerminalOpenRef.current && !terminalOpen) {
      setComposerFocusSignal((n) => n + 1)
    }
    prevTerminalOpenRef.current = !!terminalOpen
  }, [terminalOpen])
  // In-chat quick search was replaced by the full-history search dialog in
  // ChatPanel; the transcript no longer owns a search bar.
  // Effective UI prefs: a per-session override (session.<field>) wins,
  // otherwise the global default (globalPrefs.<field>, server-backed) applies.
  // Computed via the shared resolver so a SettingsPanel override or a
  // global-settings save re-renders this panel with the new effective value
  // immediately. `firstPartyTools` is forwarded to <SettingsPanel>; the
  // server-stamped injection revision below refreshes the empty state's
  // built-in chips after every injection.
  const sessionPrefs = resolveSessionPrefs(session, globalPrefs)
  const effectiveShowPinned = sessionPrefs.showPinnedUserMessage
  const effectiveAutoRecap = sessionPrefs.autoRecap
  const effectiveTranscriptDetail = sessionPrefs.transcriptDetail
  // Pinned "current question" header — the user message of the turn in view,
  // shown when it has scrolled above the viewport. The pinned value lives in a
  // per-panel store, NOT Chat state: a scroll that crosses a user-message
  // boundary must not re-render Chat (it would re-render the provider chain,
  // composer and task list inside Virtuoso's synchronous scroll flush). Chat
  // subscribes to presence only (mount/exit animation + RecapWindow's mount
  // predicate); the header subscribes to the full snapshot, and the store
  // retains the last text through the exit animation. Presence is also gated
  // by the effective `showPinnedUserMessage` pref so disabling it fades the
  // bar out.
  const [pinnedStore] = useState(() => new PinnedMessageStore())
  const hasPinnedUserMessage = useSyncExternalStore(pinnedStore.subscribe, pinnedStore.getPresence)
  const handlePinnedUserMessageChange = useCallback(
    (info: { id: string; text: string } | null) => {
      pinnedStore.set(info)
    },
    [pinnedStore],
  )
  // Full list of rendered user messages, lifted from MessageList for the
  // pinned-header dropdown. Dedup is done in MessageList (length+ids), so a
  // setState here only fires when the set genuinely changed.
  const [userMessages, setUserMessages] = useState<LoadedUserRow[]>([])
  const handleUserMessagesChange = useCallback((msgs: LoadedUserRow[]) => {
    setUserMessages(msgs)
  }, [])
  // The pinned dropdown is the SERVER outline merged with the loaded rows:
  // the outline carries every prompt in the session (plus each span's
  // bounded answer), the loaded rows supply the navigator id/index. When the
  // outline is absent (fetch failed / not yet landed) this degrades to
  // today's loaded-window list.
  const outline = useSessionField(session.id, 'outline')
  // Question row → read-only snapshot overlay (the same preview component
  // the search panel embeds), for loaded and unloaded rows alike. Kept out of
  // the transcript on purpose: it never touches the live store or the scroll
  // invariants.
  const [outlinePreviewUuid, setOutlinePreviewUuid] = useState<string | null>(null)
  // Unloaded-row jump (loadThrough): the uuid to land on once the pages land,
  // and the one-line failure shown under the list when the jump cannot reach
  // it. The target is held by UUID (not index) because the landing row's
  // index is only known after the pages are applied.
  const [pendingOutlineJump, setPendingOutlineJump] = useState<string | null>(null)
  /** Monotonic jump attempt; only the latest one may write jump state. */
  const outlineJumpAttemptRef = useRef(0)
  const [outlineJumpError, setOutlineJumpError] = useState<string | null>(null)
  const outlinePreviewPresence = usePresenceValue(outlinePreviewUuid)
  // Stable target identity: `useMessagePreview` refetches on target identity,
  // so an inline object would abort/reload the page on every Chat render.
  const outlinePreviewTarget = useMemo<MessagePreviewTarget | null>(
    () => (outlinePreviewPresence.value
      ? { kind: 'uuid', uuid: outlinePreviewPresence.value, query: '' }
      : null),
    [outlinePreviewPresence.value],
  )
  // Seq for every loaded row: the window's seq is the same space the outline
  // indexes, so the dropdown can talk seq to the transcript protocol (jump
  // target resolution) without trusting a uuid→seq guess. Placeholder rows
  // that never entered the seq space stay null.
  const seqForUuid = useSessionSeqForUuid(session.id)
  const loadedUserRows = useMemo(
    () => userMessages.map((row) => (row.uuid ? { ...row, seq: seqForUuid(row.uuid) } : row)),
    [userMessages, seqForUuid],
  )
  const pinnedMessageRows = useMemo(
    () => mergeOutlineRows(outline, loadedUserRows),
    [outline, loadedUserRows],
  )
  // In-panel resume picker (variant="panel"). Only renders when this panel
  // is the resume target; the global / empty-state flow uses the App-root
  // modal instead. Mounted conditionally like the git overlay, so the
  // entrance animation fires on mount.
  const resumePresence = useExitPresence(!!resumeOpen)
  // Mirrors resumePresence: keeps InputHistoryPanel mounted through
  // PanelOverlay's exit animation after historyOpen flips false.
  const historyPresence = useExitPresence(!!historyOpen)
  // Synchronous reentrancy guard. setSending is async ?between two
  // rapid keypresses (e.g. Enter pressed twice within one frame), React
  // hasn't committed the state update yet, so the closure inside send()
  // sees `sending === false` both times and POSTs twice. The ref flips
  // synchronously so the second call short-circuits immediately. Same
  // pattern PermissionDialog uses for its busy guard.
  const sendingRef = useRef(false)
  // Bridges the gap between the optimistic user message (committed
  // synchronously on send) and the server confirming the turn started
  // (`session.working` rises over WS, ~1 frame later even on localhost).
  // Without this bridge the WorkingBubble mounts one frame AFTER the message
  // is painted, shrinking the message-list viewport by ~28px and triggering a
  // scroll snap — the "message jumps down / scrollbar flashes on send" jitter.
  // Holding an optimistic turn flag lets the WorkingBubble mount in the SAME
  // commit as the message, so the viewport is already at its working-size when
  // the message first paints. Stored as the start timestamp so the elapsed
  // timer has something to count from until `workingSince` arrives.
  const [pendingTurnSince, setPendingTurnSince] = useState<number | null>(null)
  // Per-turn change review. It is a `turn-diff` resource: the right side
  // panel gets one tab per turn on wide viewports, the resource modal hosts it
  // on narrow ones. The clicked row's index rides navigation params, so
  // reopening the same turn for another file focuses the existing tab and
  // selects there.
  const openTurnReview = useCallback((resultUuid: string, index: number) => {
    openResource?.(session.id, turnDiffResource(session.id, resultUuid), {
      params: { index: String(index) },
    })
  }, [openResource, session.id])
  const turnChangesContext = useMemo(() => ({ openTurnReview }), [openTurnReview])
  // Non-stale mirror of session.working: handleSend's useCallback deps don't
  // include `session.working`, so reading it directly there would be stale.
  const workingRef = useRef(session.working)
  workingRef.current = session.working
  // Ref mirror of the turn-active signal for App's Escape / Alt+B guards. It
  // deliberately omits the `activePhase` leg (an SDK auto-continuation turn is
  // not the user's own turn), and goes through the same tested predicate as
  // `turnActive` below so the liveness gate can't be dropped from this copy
  // without failing a test.
  const turnActiveRef = useRef(false)
  turnActiveRef.current = computeTurnActive({
    working: session.working,
    pendingTurnSince,
    hasActivePhase: false,
    terminated: session.terminated,
  })
  const [localError, setLocalError] = useState<string | null>(null)
  /** Local /clear signal. No producer sets this to `true` today — the local
   *  `/clear` command drives the animation via the App-owned `clearingProp`,
   *  and `onCleared` only resets it to `false`. Retained as the reset half
   *  of a future SDK-emitted `cleared` control signal so wiring the producer
   *  later is a one-line change; until then this state is effectively dead. */
  const [localClearing, setLocalClearing] = useState(false)
  /** Effective clearing signal for the downstream classes on TodoChecklist /
   *  MessageList / MonitorBar. During a local `/clear` fade-in it comes from
   *  App via prop; during an SDK-emitted clear it comes from local state. */
  const effectiveClearing = (clearingProp ?? false) || localClearing

  // ── Transcript settle on recap close ──────────────────────────────────
  // The RecapWindow overlays the transcript (absolute .chat-top-stack), so
  // closing it used to pop the covered messages into view with no motion.
  // RecapWindow now folds its height away on exit (useTopCardMotion); the
  // settle pairs with that: for one animation the whole message area
  // translates up from +10px, so the reveal reads as the history sliding up
  // into the freed space. Only the user close (recapOpen true→false with the
  // recap data still on the session) gets it — a server invalidation (new
  // turn) or a /clear moves the transcript for real, and the hook cuts those
  // off mid-flight too. Opening search over the recap also unmounts it
  // through the same AnimatePresence exit (collapse included; recapOpen
  // unchanged) — deliberately no settle, and the window drops back in when
  // search closes. Reaching the transcript's true top (shouldMountRecapWindow's
  // scroll legs, see utils/recap-visibility) is the same shape: recapOpen
  // stays true, no settle, and the card drops back in once a user message is
  // above the viewport again.
  const { settleActive: recapSettle, handleAnimationEnd: handleRecapSettleEnd } =
    useRecapSettle(!!recapOpen, !!session.recap, effectiveClearing)

  // Permissions first — its onRequest/onResolved are passed into the
  // stream hook so SDK messages and permission events share one WebSocket.
  // Moved here (before the pendingTurnSince effect) so hasActivePhase
  // is available in the effect's closure and dep array.
  const permissions = usePermissionChannel(session.id)
  const elicitations = useElicitationChannel(session.id)
  const dialogs = useUserDialogChannel(session.id)

  // ── Session-bound synchronization + narrow field subscriptions ───────
  //
  // Main Chat no longer uses the aggregate useChatStream hook. Instead it
  // composes three narrow adapters:
  //   · useSessionSynchronizer — owns the WS listener, REST tail/gap-fill,
  //     and the paging snapshot (loadingOlder / olderError / loadOlder).
  //   · useSessionCommands — the five optimistic-delivery actions
  //     (insertUserMessage / ackUserMessage / rollbackUserMessage /
  //     clearError / dismissSubagent).
  //   · useSessionStreamError — the projected error banner string.
  //
  // The transcript fields Chat itself reads (items, messages, the overlay
  // indexes, the tool/plan maps, context usage, prompt suggestion) are
  // subscribed individually via useSessionField — each re-renders Chat only
  // when that specific field's reference changes. The three boolean
  // turn-status primitives (hasActivePhase, hasTranscriptBackground,
  // hasLiveSyncSubagent) use useSessionSelector so a derived primitive flip
  // re-renders exactly once.
  //
  // The session-bound wrappers (SessionMessageList / SessionBottomCards /
  // SessionWorkingBubble) subscribe to their OWN fields — Chat does NOT
  // forward items / replayReady / toolStatus / activeSubagents / apiRetry
  // / oldestSeq / hasOlder / loadingOlder to them as props.
  const paging = useSessionSynchronizer(session.id, {
    onRequest: permissions.onRequest,
    onResolved: permissions.onResolved,
    onCleared: () => {
      permissions.reset()
      setLocalClearing(false)
    },
    onElicitationRequest: elicitations.onRequest,
    onElicitationResolved: elicitations.onResolved,
    onDialogRequest: dialogs.onRequest,
    onDialogResolved: dialogs.onResolved,
    // Refusal-fallback "edit prompt": prefill the composer with the evicted
    // leg's original user message so the user edits it rather than retyping.
    onEditPrompt: (text) => {
      setInput(text)
      setComposerFocusSignal((n) => n + 1)
    },
  }, session.running, session.terminated)
  const sessionCommands = useSessionCommands(session.id)
  const streamError = useSessionStreamError(session.id)

  // Narrow field subscriptions — Chat reads each of these directly (search,
  // export, pending jump, overlay stacks, context UI). Each is a
  // useSessionField with an Object.is guard, so a LIVE_TURN_FLUSH (which
  // mutates only liveTurn / draft) does NOT re-render Chat.
  const items = useSessionField(session.id, 'items')
  // Quotable messages for the composer's `@` menu, newest first. Derived from
  // the same `items` the transcript renders (plainText is the canonical text
  // view), so a quote never disagrees with what the user selected.
  const quoteCandidates = useMemo(() => buildQuoteCandidates(items), [items])
  const messages = useSessionField(session.id, 'messages')
  // The render pair above excludes queued-not-published placeholders (they
  // render as dock cards via queuedItems). fullMessages is the unfiltered
  // chronological merge — the export and queue-count source only.
  const queuedItems = useSessionField(session.id, 'queuedItems')
  const fullMessages = useSessionField(session.id, 'fullMessages')
  const subagentIndex = useSessionField(session.id, 'subagentIndex')
  const workflowIndex = useSessionField(session.id, 'workflowIndex')
  const skillIndex = useSessionField(session.id, 'skillIndex')
  const planStatus = useSessionField(session.id, 'planStatus')
  const planContent = useSessionField(session.id, 'planContent')
  const questionAnswers = useSessionField(session.id, 'questionAnswers')
  const toolStatus = useSessionField(session.id, 'toolStatus')
  const toolResults = useSessionField(session.id, 'toolResults')
  const contextUsage = useSessionField(session.id, 'contextUsage')
  const promptSuggestion = useSessionField(session.id, 'promptSuggestion')
  const promptSuggestions = useSessionField(session.id, 'promptSuggestions')
  const rebuildWaiting = useSessionField(session.id, 'rebuildWaiting')
  const hasOlder = useSessionField(session.id, 'hasOlder')
  // Boolean turn-status primitives — derived so a transition re-renders
  // exactly once, not on every snapshot dispatch.
  const hasActivePhase = useSessionSelector(session.id, selectHasActivePhase)
  const transcriptBackground = useSessionSelector(session.id, selectHasTranscriptBackground)
  const hasLiveSyncSubagent = useSessionSelector(session.id, selectHasLiveSyncSubagent)

  // Mirror the live values into refs so the fire-and-forget auto-title guard
  // inside `send` reads CURRENT messages/title without recreating `send` on
  // every message (adding them to the deps would churn the composer submit
  // handler — `messages` changes on every streamed message).
  // fullMessages, NOT the render pair: the first-turn auto-title guard must
  // see a docked queued prompt (a first send still awaiting consumption), or
  // a second send would re-trigger the title call from the wrong message.
  const messagesRef = useRef(fullMessages)
  messagesRef.current = fullMessages
  const sessionTitleRef = useRef(session.title)
  sessionTitleRef.current = session.title
  // Top-level user turns queued behind the in-flight turn (server-acked, not
  // yet consumed) — drives the Composer's interrupt-button tooltip. The scan
  // is cheap: `messages` is reference-stable during token streaming
  // (deltas fold into the live-turn mirror, not the durable list), so this
  // recomputes only when a durable message lands.
  const queuedCount = useMemo(() => countQueuedUserTurns(fullMessages), [fullMessages])

  // Clear the optimistic turn bridge once the real turn is confirmed
  // (session.working rose OR the first stream phase arrived). The old fixed 4s
  // timeout cleared the bridge mid-turn for any turn longer than 4s, dropping
  // the Working indicator and popping it back on the next stream event (the
  // flicker). Now the bridge only survives the short send→confirm window; the
  // safety net covers a hung turn (POST resolved, neither signal ever came).
  useEffect(() => {
    if (pendingTurnSince == null) return
    // Clear the bridge the moment the server contradicts it: the turn started
    // (`session.working` / `activePhase`), or the session died, where no
    // confirmation can ever arrive. The termination arm matters because the
    // bridge otherwise keeps `turnActive`, `turnActiveRef` and the
    // WorkingBubble's ACTIVE state true on a dead session until the safety net
    // fires 30s later.
    if (session.terminated || session.working || hasActivePhase) {
      setPendingTurnSince(null)
      return
    }
    const t = setTimeout(() => setPendingTurnSince(null), PENDING_TURN_SAFETY_MS)
    return () => clearTimeout(t)
  }, [pendingTurnSince, session.working, hasActivePhase, session.terminated])
  // Drop any pending bridge when switching the panel to another session.
  useEffect(() => {
    setPendingTurnSince(null)
  }, [session.id])
  const turnStartedAt = session.workingSince ?? pendingTurnSince ?? undefined
  /** Increments whenever we want the Composer's textarea refocused.
   *  Bumped after a successful send ?otherwise the click on the Send
   *  button would leave focus on the button, breaking the
   *  type-enter-type-enter flow. */
  const [composerFocusSignal, setComposerFocusSignal] = useState(0)
  /** Sum of the local signal and App's external slot-switch signal. Composer
   *  only cares that the value CHANGES to refocus; both counters are
   *  monotonic, so the sum is a valid signal. */
  const effectiveComposerFocusSignal = composerFocusSignal + (externalComposerFocusSignal ?? 0)

  // Slash commands are fetched per session and cached by the shared catalog
  // hook (race-guarded initial fetch, manual refresh, and commands-changed WS
  // updates; see useSessionCatalog).
  const { commands, refreshCommands } = useSessionCatalog(session.id, session.running)
  // Local commands (e.g. /resume, /mcp) merged in ONLY for the Composer's "/"
  // picker, so they're discoverable. They're handled in-app by send()'s
  // matchLocalCommand check. The SDK may ALSO advertise a same-name command
  // (Claude Code ships a built-in /mcp): local wins, so we drop any SDK entry
  // whose name collides ?otherwise the picker shows duplicates and React
  // warns on the duplicate `key={cmd.name}`.
  const tChat = useT('chat')
  const tNav = useT('nav')
  const mergedCommands = useMemo<SlashCommand[]>(() => {
    const localNames = new Set(LOCAL_COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]))
    return [
      ...LOCAL_COMMANDS.map((c) => ({
        name: c.name,
        description: tChat(c.descriptionKey),
        argumentHint: c.argumentHint ?? '',
        aliases: c.aliases,
      })),
      ...commands.filter((c) => !localNames.has(c.name)),
    ]
  }, [commands, tChat])

  // A paste too large to sit in the textarea collapses to a `[Pasted text #N]`
  // reference; the bodies are held here and spliced back in on send — and
  // persisted separately so they survive a reload.
  const persistPastedBodies = useCallback(
    (texts: PastedTextMap) => writeDraftBodies(session.id, texts),
    [session.id],
  )
  const {
    add: addPastedText,
    expand: expandPastedText,
  } = usePastedTexts(
    restoredDraft.texts,
    persistPastedBodies,
  )

  /** Write-through setter: mirror every change to sessionStorage so the
   *  draft survives a tab reload or a session switch-and-back.
   *
   *  The draft is written EXPANDED. Paste bodies are React state and do not
   *  survive a reload, so a restored `[Pasted text #1]` would have nothing
   *  behind it — and sending it would put the bare placeholder in front of the
   *  model. The trade is that a reload loses the collapse and shows the text.
   *
   *  Expansion is skipped unless the draft actually holds a reference:
   *  re-serializing a pasted body on every keystroke is a cost the collapse
   *  exists to avoid, and once the reference is gone there is nothing to
   *  expand. */
  // Draft writes are debounced. The draft is the EXPANDED text, so a
  // synchronous sessionStorage write per keystroke re-serializes the whole
  // pasted body — a 500 KB paste measured ~9.5 ms per write. The trailing edge
  // is flushed on unmount and on page hide, so an edit made just as the panel
  // or tab goes away is still persisted.
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingDraftRef = useRef<string | null>(null)

  const flushDraft = useCallback(() => {
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
    if (pendingDraftRef.current === null) return
    writeDraft(session.id, pendingDraftRef.current)
    pendingDraftRef.current = null
  }, [session.id])

  const setInput = useCallback(
    (v: string) => {
      setInputState(v)
      // The draft keeps the REFERENCE form. It is short, so the per-keystroke
      // write stays O(text) rather than re-serializing the whole paste; the
      // bodies persist under their own key, written on paste.
      if (v) pendingDrafts.set(session.id, v)
      else pendingDrafts.delete(session.id)
      // Clearing is immediate: a send consumes the draft, and a deferred write
      // would leave it in storage to be restored as a phantom draft later.
      if (v === '') {
        pendingDraftRef.current = ''
        flushDraft()
        return
      }
      pendingDraftRef.current = v
      if (draftTimerRef.current !== null) clearTimeout(draftTimerRef.current)
      draftTimerRef.current = setTimeout(flushDraft, DRAFT_WRITE_DEBOUNCE_MS)
    },
    [session.id, flushDraft],
  )

  useEffect(() => {
    // `pagehide` covers tab close / navigation; `visibilitychange` covers the
    // bfcache path where `pagehide` doesn't fire.
    const flush = () => flushDraft()
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', flush)
      flushDraft()
    }
  }, [flushDraft])

  // Shell-style history is persisted in one localStorage ring but partitioned
  // by session: composer navigation (Mod+?? Ctrl+P/N) only walks this
  // session's entries, so one panel never surfaces another's prompts. The
  // Mod+Shift+H panel still reads the whole ring across sessions.
  // Bash-mode history filter: in `!` mode, navigation walks only shell
  // commands (entries starting with `!`); otherwise it skips them so chat
  // history and shell history stay isolated. The filter is memoized on the
  // mode flip, so it only changes identity when the user enters/leaves bash
  // mode — not on every keystroke.
  const bashMode = input.startsWith('!')
  const historyFilter = useMemo(
    () => (bashMode ? (s: string) => s.startsWith('!') : (s: string) => !s.startsWith('!')),
    [bashMode],
  )
  const history = useInputHistory(session.id, historyFilter)

  const [dragOver, setDragOver] = useState(false)
  const pastedImages = usePastedImages(session.id)
  // Stable callback (usePastedImages memoises it), so intake handlers do not
  // change identity when only the images list or error string does.
  const addPastedImages = pastedImages.addImages
  const fileDrafts = useFileDrafts(session.id)
  const addFilesToDraft = fileDrafts.addFiles
  // The draft's image half. The text half survives unmounts via
  // sessionStorage (readDraft/writeDraft above); the image half survives via
  // the IDB side store — restored here on mount, debounced-written on every
  // change, flushed on unmount — so a panel swap (session-group switch,
  // session switch, panel close) no longer silently drops pasted images.
  useDraftImages(session.id, pastedImages.images, pastedImages.mutationsRef, pastedImages.applyImages)
  // History-recall image hand-off: the Composer decides when (entry vs draft
  // restore), this loads the entry's images from the IDB side store and
  // restores them into the composer (seq-guarded against slow loads).
  // Destructured so the stable useCallback identities flow into the wrapped
  // handlers below — the hook's returned OBJECT is fresh every render and
  // would defeat Composer's React.memo.
  const { recallEntry: recallHistoryEntryImages, restoreDraft: restoreHistoryDraftImages, invalidate: invalidateHistoryImages } =
    useHistoryImageRecall(pastedImages.applyImages)
  // Stable api object for the Composer prop — the three members are
  // useCallback-stable, so this memo never invalidates and Composer's
  // React.memo keeps skipping per-tick re-renders.
  const historyImageRecallApi = useMemo(
    () => ({
      recallEntry: recallHistoryEntryImages,
      restoreDraft: restoreHistoryDraftImages,
      invalidate: invalidateHistoryImages,
    }),
    [recallHistoryEntryImages, restoreHistoryDraftImages, invalidateHistoryImages],
  )
  // User-driven image mutations must invalidate any in-flight recall load —
  // the seq guard only orders recall STEPS against each other, so without
  // this a slow IDB load landing after a paste/remove would silently
  // overwrite the user's edit.
  const onRemovePastedImage = useCallback(
    (id: string) => {
      invalidateHistoryImages()
      pastedImages.removeImage(id)
    },
    [invalidateHistoryImages, pastedImages],
  )
  /** clear() + invalidate — used where the composer's images are consumed
   *  (send / scheduled send) so a stale recall load can't repopulate the
   *  emptied composer with phantom images. */
  const clearPastedImages = useCallback(() => {
    invalidateHistoryImages()
    pastedImages.clear()
  }, [invalidateHistoryImages, pastedImages])
  // Turn is "active" for layout purposes the instant the user sends, even
  // before `session.working` arrives — this is what keeps the WorkingBubble in
  // the same commit as the optimistic message (see pendingTurnSince comment).
  // Also active during an SDK-driven auto-continuation turn (e.g. the model
  // processing a background subagent's <task-notification> after the parent
  // turn ended): those turns don't go through send() so `session.working`
  // stays false and `pendingTurnSince` is null, but the store's `activePhase`
  // is non-null (`hasActivePhase`) while the SDK streams its response.
  // `activePhase` is cleared by
  // the result frame (in both replay and live), so this never false-fires on
  // a reconnect replay whose final state has no live turn.
  // The liveness gate lives in computeTurnActive — see it for why the whole
  // predicate (not just the `activePhase` term) is the thing being gated.
  const turnActive = computeTurnActive({
    working: session.working,
    pendingTurnSince,
    hasActivePhase,
    terminated: session.terminated,
  })
  // The WorkingBubble's dwelled phase label (transient sub-300ms blips between
  // phases don't churn it) is computed inside LiveWorkingBubble, which owns
  // the phase / token-rate subscriptions so their changes re-render only that
  // leaf. `turnActive` above reads the raw `activePhase != null`, so turn-end
  // detection stays immediate.
  // Authoritative background-task counts from the session store's `tasks`
  // mirror (same data TasksPanel reads). Read via a primitive-count selector
  // so unrelated task-list identity changes don't re-render Chat.
  //   `indicatorTaskCount` — the single indicator count (non-terminal, minus
  //     ambient/skipTranscript housekeeping). Drives BOTH the composer tasks
  //     button's digit and the Waiting gate, and the TasksPanel header reads
  //     the same selector, so the two surfaces can't disagree.
  //   `taskCount` — every non-terminal task, ambient included. Drives the
  //     composer button's lit-vs-dim state and the WorkingBubble mount gate
  //     (see shouldMountWorkingBubble); never rendered as a digit.
  const { all: taskCount, indicator: indicatorTaskCount } = useSessionTaskCounts(session.id)
  /** A background (async) subagent still in flight after the parent turn ended
   *  — see hasTranscriptBackground for which statuses count. The WorkingBubble
   *  stays mounted in a `Waiting` state while any such subagent exists, so the
   *  user sees that background work is ongoing — instead of the bubble silently
   *  unmounting and the only trace being a card buried in the transcript.
   *
   *  NOT itself gated on session liveness — the flag is term-agnostic, and the
   *  `!terminated` guard lives in its consumers (`computeWaiting`'s `terminated`
   *  param and the mount predicate). A dead session never receives the
   *  completion signal, so the bare flag would mount an eternal Waiting;
   *  hoisting it into another mount path must carry that guard along. */
  const waiting = computeWaiting({
    turnActive,
    terminated: session.terminated,
    runningCount: indicatorTaskCount,
    hasTranscriptBackground: transcriptBackground,
  })
  /** Open this panel's Tasks overlay. Stable callback so the memoized
   *  Composer (which carries the tasks button now) doesn't re-render on
   *  every Chat render. */
  const openTasksPanel = useCallback(() => onOpenTasksPanel?.(session.id), [onOpenTasksPanel, session.id])
  /** Open this panel's terminal overlay (composer terminal button). Same
   *  stable-callback contract as openTasksPanel for the memoized Composer. */
  const openTerminal = useCallback(() => onOpenTerminal?.(session.id), [onOpenTerminal, session.id])

  // 鈹€鈹€ Subagent overlay state 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€
  // Stack of toolUseIds: empty = closed; otherwise the last entry is the
  // currently-shown subagent. Pushed when the user clicks a SubagentCard
  // (either in the main transcript or inside the overlay itself, for
  // nested drill-down). Popped on the back button; cleared on close.
  const [subagentStack, setSubagentStack] = useState<string[]>([])
  const [subagentClosing, setSubagentClosing] = useState(false)
  const [subagentTransitionDirection, setSubagentTransitionDirection] = useState<'forward' | 'back' | null>(null)
  const openSubagent = useCallback((toolUseId: string) => {
    if (subagentStack[subagentStack.length - 1] === toolUseId) return
    setSubagentClosing(false)
    setSubagentTransitionDirection(subagentStack.length > 0 ? 'forward' : null)
    setSubagentStack((prev) => [...prev, toolUseId])
  }, [subagentStack])
  const popSubagent = useCallback(() => {
    setSubagentTransitionDirection('back')
    setSubagentStack((prev) => prev.slice(0, -1))
  }, [])
  const closeSubagent = useCallback(() => {
    setSubagentClosing(true)
    setSubagentTransitionDirection(null)
  }, [])
  const handleSubagentExited = useCallback(() => {
    setSubagentClosing(false)
    setSubagentStack([])
    setSubagentTransitionDirection(null)
  }, [])
  // With the side panel docked (wide viewports), a subagent opens as a
  // `subagent` resource tab beside the chat instead of the overlay; reopening
  // the same agent focuses its tab. Narrow viewports keep the overlay. Skill
  // drill-in below stays on the overlay stack (its records are not agents).
  const sidePanelDocked = useContext(SidePanelDockContext)
  const openAgent = useCallback((toolUseId: string) => {
    if (sidePanelDocked && openResource) {
      const result = openResource(session.id, subagentResource(session.id, toolUseId))
      if (result.status !== 'none') return
    }
    openSubagent(toolUseId)
  }, [sidePanelDocked, openResource, session.id, openSubagent])
  // Memoize the provider value so SubagentCard's `memo()` survives
  // unrelated Chat re-renders. Both providers below share this object.
  const subagentCtxValue = useMemo(
    () => ({ index: subagentIndex, messages, open: openAgent }),
    [subagentIndex, messages, openAgent],
  )

  // 鈹€鈹€ Workflow overlay state 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€
  // Simpler than the subagent stack: WorkflowOverlay owns its own focus state
  // (Workflow → child drill-in) internally, so Chat only needs to know WHICH
  // workflow is open (its tool_use_id) + the close/exit animation flags.
  // `workflowOpenId` is null when closed. openWorkflow is what WorkflowCard's
  // ctx.open() calls.
  const [workflowOpenId, setWorkflowOpenId] = useState<string | null>(null)
  const [workflowClosing, setWorkflowClosing] = useState(false)
  const openWorkflow = useCallback((toolUseId: string) => {
    setWorkflowClosing(false)
    setWorkflowOpenId(toolUseId)
  }, [])
  const closeWorkflow = useCallback(() => {
    setWorkflowClosing(true)
  }, [])
  const handleWorkflowExited = useCallback(() => {
    setWorkflowClosing(false)
    setWorkflowOpenId(null)
  }, [])
  // Docked: a workflow opens its task record as a `task` tab beside the chat.
  // The card knows only its tool_use id, so the task is looked up by it; a
  // workflow without a task record yet keeps the overlay.
  const openWorkflowView = useCallback((toolUseId: string) => {
    if (sidePanelDocked && openResource) {
      const task = getSessionStore(session.id).getSnapshot().tasks.find((t) => t.toolUseId === toolUseId)
      if (task && openResource(session.id, taskResource(session.id, task.taskId)).status !== 'none') return
    }
    openWorkflow(toolUseId)
  }, [sidePanelDocked, openResource, session.id, openWorkflow])
  const workflowCtxValue = useMemo(
    () => ({ index: workflowIndex, open: openWorkflowView }),
    [workflowIndex, openWorkflowView],
  )

  // ── Skill drill-in ──────────────────────────────────────────────────────
  // A forked skill is a sidechain parent (its inner frames carry
  // parent_tool_use_id = the Skill's tool_use id), and that is exactly what
  // SubagentOverlay renders — so the drill-in reuses the subagent stack rather
  // than growing a third overlay. The only adaptation needed is the record
  // shape: the overlay reads label/status/timing/result off an ActiveSubagent.
  const skillCtxValue = useMemo(
    () => ({ index: skillIndex, open: openSubagent }),
    [skillIndex, openSubagent],
  )
  /** The subagent index plus every skill record adapted into it, so one lookup
   *  serves both kinds of drill-in. Returns the subagent index UNCHANGED when
   *  no skill has been seen (the common case), keeping the overlay's memo
   *  intact — a fresh Map every render would defeat it. */
  const overlayIndex = useMemo(() => {
    if (skillIndex.size === 0) return subagentIndex
    const merged = new Map(subagentIndex)
    for (const [id, record] of skillIndex) merged.set(id, skillRecordAsSubagent(record))
    return merged
  }, [subagentIndex, skillIndex])
  /** A skill fork has no chip to dismiss, so the overlay's × must not offer
   *  "dismiss and close" while one is on top of the stack (DISMISS_SUBAGENT
   *  keys off the subagent index and would find nothing anyway). */
  const overlayTopIsSkill = skillIndex.has(subagentStack[subagentStack.length - 1] ?? '')

  // 鈹€鈹€ AskUserQuestion minimize / re-open 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€
  // A minimized question dialog is hidden (not resolved) so the user can
  // read the conversation behind it; the inline QuestionCard re-opens it.
  // Keyed by the pending request's `id`.
  // Persist in-progress answers across minimize/re-open (the dialog unmounts
  // when minimized). Keyed by request id. Held as stable state (mutable Map
  // from a lazy useState init) rather than a ref: reads/writes still don't
  // trigger re-renders, but we're not accessing `.current` during render,
  // which keeps `react-hooks/refs` quiet.
  const [questionDrafts] = useState<Map<string, QuestionDraft>>(() => new Map())
  // Same retention rule for plan-review draft annotations + overall feedback
  // (the dialog also unmounts when minimized).
  const [planDrafts] = useState<Map<string, PlanReviewDraft>>(() => new Map())


  // Minimize/reopen state for the three pending-request kinds. All three
  // share the same state machine (raw user intent Set -> derived view
  // intersected with live pending ids -> tool_use_id set for the inline
  // card); only the predicate that selects which pending requests belong
  // to each set differs. See src/hooks/useMinimizedSet.ts for the contract.
  const { minimized: minimizedQ, minimizedToolUseIds, minimize: minimizeQuestion, reopen: reopenQuestion } =
    useMinimizedSet(permissions.pending, isQuestion)
  const {
    minimized: minimizedPlan,
    minimizedToolUseIds: minimizedPlanToolUseIds,
    minimize: minimizePlan,
    reopen: reopenPlan,
  } = useMinimizedSet(permissions.pending, isPlanPermission)
  const {
    minimized: minimizedPermission,
    minimizedToolUseIds: minimizedPermissionToolUseIds,
    reopen: reopenPermission,
  } = useMinimizedSet(permissions.pending, isNonPlanPermission)

  const reopenCtxValue = useMemo(
    () => ({
      minimizedToolUseIds,
      minimizedPlanToolUseIds,
      minimizedPermissionToolUseIds,
      onReopen: reopenQuestion,
      onReopenPlan: reopenPlan,
      onReopenPermission: reopenPermission,
    }),
    [minimizedToolUseIds, minimizedPlanToolUseIds, minimizedPermissionToolUseIds, reopenQuestion, reopenPlan, reopenPermission],
  )
  const activePendingRequest = permissions.pending[0]
  const isMinimizedQuestion = activePendingRequest?.kind === 'question' && minimizedQ.has(activePendingRequest.id)
  const isMinimizedPlan = activePendingRequest?.kind === 'plan-review' && minimizedPlan.has(activePendingRequest.id)
  const isMinimizedPermission = activePendingRequest?.kind === 'permission' && minimizedPermission.has(activePendingRequest.id)
  const activeVisiblePendingRequest = (isMinimizedQuestion || isMinimizedPlan || isMinimizedPermission) ? null : activePendingRequest
  const pendingDialogPresence = usePresenceValue(activeVisiblePendingRequest)
  // Elicitation (MCP auth) dialog state. Kept separate from the permission
  // presence machine: the elicitation dialog yields to any permission/
  // question dialog (see the second dialog IIFE below) rather than stacking
  // two perm-variant overlays at once.
  const activeElicitation = elicitations.pending[0] ?? null
  const elicitationPresence = usePresenceValue(activeElicitation)
  // User dialog (refusal fallback) state. Same yielding chain: permission/
  // question first, then elicitation, then this — one perm-variant overlay
  // at a time.
  const activeDialog = dialogs.pending[0] ?? null
  const dialogPresence = usePresenceValue(activeDialog)
  // Composer gate: any pending interactive request (permission / question /
  // elicitation / user dialog) means the turn is blocked waiting on user
  // input, so the composer is disabled. Whole-array check, not just the
  // dialog head: a request minimized out of view is still pending, and
  // tail-of-queue requests still block this turn.
  const interactivePending =
    permissions.pending.length > 0 ||
    elicitations.pending.length > 0 ||
    dialogs.pending.length > 0
  // One gate for the composer controls and file intake: a terminated session,
  // a pending interactive request, an in-flight reset (/clear, /clear-permanent,
  // /discard, /handoff), or a degraded transcript (spec §10 read-only fence)
  // blocks new turns. A capability-blocked rebuild does NOT disable send —
  // capable tabs keep working. `effectiveClearing || handoffing` covers every
  // reset flow; OR-ing `handoffing` matters because a /discard that settles
  // mid-/handoff clears App's `clearingIds` (and thus `clearing`) while the
  // summarize POST is still in flight. The server's clearing guard 409s sends
  // during the window anyway, so the composer must not advertise a turn it
  // cannot accept (the old `!!handoffing`-only gate left the composer live
  // under the "Clearing…" pill).
  const composerDisabled = session.terminated || interactivePending || effectiveClearing || !!handoffing || paging.recovery?.kind === 'degraded'
  // Drop persisted draft entries once a question resolves so questionDrafts
  // doesn't accumulate stale ids over a long session. The corresponding
  // minimize state is derived on read (see `minimizedQ` above), so we no
  // longer setState here.
  useEffect(() => {
    const dropSettled = (drafts: Map<string, unknown>, kind: PermissionRequest['kind']) => {
      const live = new Set(permissions.pending.filter((p) => p.kind === kind).map((p) => p.id))
      for (const id of drafts.keys()) {
        if (!live.has(id)) drafts.delete(id)
      }
    }
    dropSettled(questionDrafts, 'question')
    dropSettled(planDrafts, 'plan-review')
  }, [permissions.pending, questionDrafts, planDrafts])

  // Message-area right-click menu. `selection` is captured at open time —
  // clicking a menu item can collapse the live selection, so we snapshot it.
  // `targetId` is the uuid of the message row the user right-clicked (via
  // `data-message-uuid`), used by the rewind-files menu item.
  const [exportMenuPos, setExportMenuPos] = useState<
    { x: number; y: number; selection: string; targetId?: string } | null
  >(null)
  // Prefetched discard cut points: the uuids of every successfully-completed
  // turn's last assistant message, with a short preview of each. A turn-tail
  // row is a legal discard point iff its turn's last assistant uuid is in
  // this map. Fetched once when the panel opens a session that has completed
  // turns (lastTurnAt set), so the turn-tail button can check locally with
  // zero latency.
  const [discardAnchors, setDiscardAnchors] = useState<Map<string, string>>(new Map())
  useEffect(() => {
    if (!session.lastTurnAt || !onDiscard) { setDiscardAnchors(new Map()); return }
    let cancelled = false
    void api.get<{ anchors: Array<{ uuid: string; preview: string }> }>(`/sessions/${session.id}/discard-anchors`)
      .then((res) => {
        if (cancelled) return
        setDiscardAnchors(new Map(res.anchors.map((a) => [a.uuid, a.preview] as const)))
      })
      .catch(() => { /* session gone / not yet flushed — no anchors */ })
    return () => { cancelled = true }
  }, [session.id, session.lastTurnAt, onDiscard])
  // Plugin selection-menu commands (e.g. Translate). Injected into the
  // existing right-click menu when the user has a text selection.
  const allContribs = useAllContributions()
  const text = useLocalizedText()
  const { execute: executePluginCommand } = usePluginCommands()

  /** True when `uuid` is a recorded turn anchor — a successfully-completed
   *  turn's last assistant message. Only such a uuid is a legal "discard
   *  from here" cut point (cutting mid-turn would orphan tool pairs). */
  const isDiscardableAnchor = useCallback((uuid: string | undefined) => {
    return !!uuid && discardAnchors.has(uuid)
  }, [discardAnchors])

  /** Open the discard confirmation modal (rendered locally via
   *  `discardConfirm`). The checkbox toggles `deleteOriginal` (also unlink
   *  the source transcript, irreversible). confirmLabel follows the
   *  checkbox so the button matches the chosen severity. */
  const [discardConfirm, setDiscardConfirm] = useState<{
    anchorUuid: string
    preview: string
    deleteOriginal: boolean
    busy: boolean
  } | null>(null)
  const openDiscardConfirm = useCallback((anchorUuid: string) => {
    if (!onDiscard) return
    setDiscardConfirm({
      anchorUuid,
      preview: discardAnchors.get(anchorUuid) ?? '',
      deleteOriginal: false,
      busy: false,
    })
  }, [discardAnchors, onDiscard])

  // ── File-snapshot rewind (shadow-repo sidecar) ───────────────────
  /** Prefetched file-snapshot anchors: the set of user-message ids that
   *  have a recorded snapshot and can be rewound to. Fetched on session
   *  mount, on turn settlement, and when the context menu opens so newly
   *  captured anchors are visible without a page reload. */
  const [rewindAnchors, setRewindAnchors] = useState<{ available: boolean; anchorIds: Set<string> }>({ available: false, anchorIds: new Set() })
  const refreshRewindAnchors = useCallback(() => {
    let cancelled = false
    void api.get<{ available: boolean; reason?: string; anchors: Array<{ messageId: string }> }>(
      `/sessions/${session.id}/file-snapshots`,
    )
      .then((res) => {
        if (cancelled) return
        setRewindAnchors({ available: res.available, anchorIds: new Set(res.anchors.map((a) => a.messageId)) })
      })
      .catch(() => { if (!cancelled) setRewindAnchors({ available: false, anchorIds: new Set() }) })
    return () => { cancelled = true }
  }, [session.id])
  // Re-fetch on turn settlement (lastTurnAt bumps when a result lands) so the
  // always-visible turn-tail rewind button sees the newest anchor — the
  // context-menu refresh alone left the primary "undo what just happened"
  // flow buttonless until a right-click.
  useEffect(() => { return refreshRewindAnchors() }, [refreshRewindAnchors, session.lastTurnAt])

  /** True when `uuid` resolves to a top-level user message in the current
   *  transcript. Such a row's id IS the server-minted prompt uuid the
   *  manager maps to the SDK on-disk uuid. Synthetic user frames (tool
   *  results, task notifications) carry a non-null parent_tool_use_id and
   *  never qualify. This is a UI nicety only — the server re-validates. */
  const isRewindableUserMessage = useCallback((uuid: string | undefined) => {
    if (!uuid) return false
    const item = items.find((i) => i.id === uuid)
    return !!item && item.msg.type === 'user' && item.msg.parent_tool_use_id == null && isHumanUserMessage(item.msg)
  }, [items])

  /** True when `uuid` is a rewindable user message AND the snapshot
   *  sidecar has a recorded anchor for it. */
  const isRewindableWithSnapshot = useCallback((uuid: string | undefined) => {
    return !!uuid && isRewindableUserMessage(uuid) && rewindAnchors.available && rewindAnchors.anchorIds.has(uuid)
  }, [isRewindableUserMessage, rewindAnchors])

  /** Rewind confirmation modal. On open we fire a dry-run POST so the
   *  dialog can show the diff the rewind would apply (files / +/- lines);
   *  confirm then posts the real rewind. */
  const [rewindConfirm, setRewindConfirm] = useState<{
    messageId: string
    dry: RewindFilesResult | null
    dryError: string | null
    busy: boolean
  } | null>(null)
  const openRewindConfirm = useCallback((messageId: string) => {
    setRewindConfirm({ messageId, dry: null, dryError: null, busy: false })
    void api.post<{ rewind: RewindFilesResult }>(`/sessions/${session.id}/rewind-files`, { messageId, dryRun: true })
      .then((res) => {
        setRewindConfirm((prev) => (prev && prev.messageId === messageId ? { ...prev, dry: res.rewind } : prev))
      })
      .catch((err: unknown) => {
        const message =
          err instanceof Error ? err.message : tChat('rewind.previewFailedShort')
        setRewindConfirm((prev) => (prev && prev.messageId === messageId ? { ...prev, dryError: message } : prev))
      })
  }, [session.id, tChat])

  // ── Turn-tail actions (turn-tail spec, 2026-11-30) ──────────────────
  const copyTextForTurn = useCallback((assistantUuid: string) => {
    const msg = fullMessages.find((m) => m.uuid === assistantUuid)
    return msg ? extractText(msg) : null
  }, [fullMessages])
  const handleForkTurn = useCallback((assistantUuid: string) => {
    onForkFromAnchor?.(session.id, assistantUuid)
  }, [onForkFromAnchor, session.id])
  const safeForkAnchorIds = useMemo(() => new Set(discardAnchors.keys()), [discardAnchors])
  const resolveTailForkAnchor = useCallback(
    (resultMsg: SdkMessage, turnAssistantUuid: string | null) =>
      resolveForkAnchor(fullMessages, resultMsg, turnAssistantUuid, safeForkAnchorIds),
    [fullMessages, safeForkAnchorIds],
  )

  /** Build plugin ContextMenuItems for the current selection. Returns []
   *  when there's no selection or no enabled plugin contributes a
   *  `message.selectionContextMenu` command whose `when` holds. */
  const buildPluginMenuItems = useCallback((selection: string): ContextMenuItem[] => {
    if (!selection.trim()) return []
    const items: Array<{ id: string; title: LocalizedText; commandId: string; when?: string; order?: number; pluginId: string }> = []
    for (const c of allContribs) {
      for (const m of c.contextMenus) {
        if (m.location === 'message.selectionContextMenu') {
          items.push({ ...m, pluginId: c.pluginId })
        }
      }
    }
    const ctx = buildWhenContext({ sessionWorking: !!session.working, messageHasSelection: true, messageSelectionLength: selection.length })
    const filtered = filterContributions(items, ctx)
    return filtered.map((m) => ({
      label: text(m.title) ?? m.id,
      icon: <IconGlobe size={14} />,
      onClick: () => {
        // Capture the selection's screen rect at click time so the popover
        // anchors to where the user selected, not where they clicked the
        // menu item.
        const sel = window.getSelection()
        const rect = sel && sel.rangeCount > 0
          ? sel.getRangeAt(0).getBoundingClientRect()
          : new DOMRect(window.innerWidth / 2, window.innerHeight / 2, 0, 0)
        void executePluginCommand({
          pluginId: m.pluginId,
          commandId: m.commandId,
          context: {
            source: 'message-selection',
            invocationId: '',
            commandId: m.commandId,
            invokedAt: Date.now(),
            sessionId: session.id,
            messageId: '',
            message: { role: 'assistant', contentBlockType: 'text' },
            selection: { text: selection, length: selection.length, truncated: false },
          } as never,
          anchor: { messageId: '', element: null, rect },
        })
      },
    }))
  }, [allContribs, executePluginCommand, session.id, session.working, text])
  // Export-success feedback now goes through the global toast hub.
  const toast = useToast()
  const tRuntime = useT('runtime')
  // One image intake path for paste, drag and the paperclip: attach the batch,
  // then surface the hook's first refusal. Toast the RETURNED message (not the
  // state value) so dropping the same oversized file twice still reports.
  const intakeImages = useCallback(async (images: readonly File[]) => {
    if (composerDisabled) return
    invalidateHistoryImages()
    const error = await addPastedImages(images)
    if (error !== null) toast.error(error)
  }, [composerDisabled, invalidateHistoryImages, addPastedImages, toast])
  // File drafts cap themselves; surface a dropped-file refusal.
  const addDraftFiles = useCallback((files: readonly File[]) => {
    if (composerDisabled) return
    const error = addFilesToDraft(files)
    if (error !== null) toast.info(error)
  }, [composerDisabled, addFilesToDraft, toast])
  // ── Search preview ────────────────────────────────────────────────
  // The panel owns the hit preview; the transcript is never re-anchored.
  const [searchSeed, setSearchSeed] = useState('')
  // Bumped per seeded open: the docked search panel stays mounted across
  // page switches, so a new seed must remount it to take the new query.
  const [searchSeedNonce, setSearchSeedNonce] = useState(0)
  const openSearch = useCallback((query = '') => {
    const seed = query.trim()
    // A multi-line or oversized selection is not a useful query.
    const usable = seed && !seed.includes('\n') && seed.length <= 200 ? seed : ''
    setSearchSeed(usable)
    if (usable) setSearchSeedNonce((n) => n + 1)
    onOpenSearch(session.id)
  }, [onOpenSearch, session.id])
  useEffect(() => {
    if (!focused) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && !e.shiftKey) {
        const target = e.target as HTMLElement
        if (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') return
        e.preventDefault()
        openSearch()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [focused, openSearch])

  const initialSearchTarget = useMemo<MessagePreviewTarget | undefined>(
    () =>
      messageJumpTarget && messageJumpTarget.sessionId === session.id
        ? {
            kind: 'uuid',
            uuid: messageJumpTarget.messageUuid,
            query: messageJumpTarget.query,
            matchOrdinal: messageJumpTarget.matchOrdinal,
            messageMatchOrdinal: messageJumpTarget.messageMatchOrdinal,
          }
        : undefined,
    [messageJumpTarget, session.id],
  )

  // Session recap ?phase-driven auto-generation. The hook reads
  // session.phase + session.lastTurnAt + session.recap (all kept current
  // by App-level WS frames) and schedules a single POST /recap when the
  // session has been idle for IDLE_THRESHOLD_MS with no fresh recap
  // covering it. The recap object lives on session.recap (broadcast via
  // session-recap-update / session-update); we render it as a floating
  // window at the top of the chat area (see <RecapWindow> below).
  const recap = useSessionRecap(session, effectiveAutoRecap)

  const scheduled = useScheduledSends(session.id)

  const taskList = useTaskList(session.id)

  // Composer snippets are a single GLOBAL instance owned by App and passed
  // down via props (`snippets`, `onOpenSnippetsManager`,
  // `onSaveCurrentAsSnippet`). The manager + save dialogs render once at
  // App level. The only panel-local snippet behaviour is "insert at caret",
  // which lives in <Composer>.

  // Pull out the specific functions/values we actually use downstream.
  // Putting the whole hook object in a dep list re-creates callbacks every
  // render and can churn child re-renders (the composer's onChange in
  // particular ?that's what caused the "can't send / can't type" freeze).
  const { insertUserMessage, ackUserMessage, rollbackUserMessage, clearError: clearStreamError, dismissSubagent } = sessionCommands
  const { clearError: clearPermissionsError } = permissions

  // Unified error banner: whichever subsystem reported something.
  const error = localError ?? streamError ?? permissions.error
  const clearError = useCallback(() => {
    setLocalError(null)
    clearStreamError()
    clearPermissionsError()
  }, [clearStreamError, clearPermissionsError])

  const onDragOver = useCallback(
    (e: React.DragEvent) => {
      // Needed for drop to fire. Only visually highlight when actual files
      // are being dragged (ignore text selections etc.) AND intake is open —
      // the drop handler refuses while the composer is disabled, so the
      // highlight must not promise a target.
      if (composerDisabled || !e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      setDragOver(true)
    },
    [composerDisabled],
  )

  const onDragLeave = useCallback(
    (e: React.DragEvent) => {
      // relatedTarget is null when the pointer leaves the window entirely;
      // otherwise it's wherever the pointer went. Only clear the highlight
      // when we've actually left the drop zone (not moved to a child).
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
      setDragOver(false)
    },
    [],
  )

  const onFilesPicked = useCallback(
    (files: File[]) => {
      // The paperclip is disabled in these states; drop/paste must honor the
      // same gate instead of starting an upload the user cannot send.
      if (composerDisabled) return
      // One intake rule for drag + paperclip: supported images join the inline
      // draft (paste already goes there), everything else becomes an upload
      // draft chip. The uploads manager is a separate audit surface now.
      intakeComposerFiles(files, {
        addImages: intakeImages,
        addFiles: addDraftFiles,
      })
    },
    [composerDisabled, intakeImages, addDraftFiles],
  )

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      setDragOver(false)
      const files = Array.from(e.dataTransfer.files)
      if (files.length > 0) onFilesPicked(files)
    },
    [onFilesPicked],
  )

  const requestClearSession = useCallback((sessionId: string, opts?: ClearSessionOptions) => {
    // App owns the POST + panel id-swap. The ordinary clear detaches a
    // resumable pre-clear conversation; the permanent variant deletes its
    // transcript. Both return a fresh session Y under a new id and swap this
    // panel from X to Y. The wait pill is App-driven: resetSession sets
    // `clearingIds` for every local /clear, which reaches Chat as the
    // `clearing` prop → `effectiveClearing` → ResetOverlay's "Clearing…".
    // This callback does not set Chat's local `clearing` state; that state
    // remains the reset half of a future SDK-emitted `cleared` signal.
    clearError()
    onClearSession(sessionId, opts)
  }, [clearError, onClearSession])

  const requestHandoffSession = useCallback((sessionId: string) => {
    // App owns the POST + panel id-swap, mirroring /clear: the server
    // summarizes X's history (aux LLM), spawns a fresh session Y seeded with
    // the hand-off summary, and returns Y; App swaps this panel X → Y.
    clearError()
    onHandoffSession(sessionId)
  }, [clearError, onHandoffSession])

  // MessageList registers its scroll navigator here so the send paths below,
  // the chat-area right-click menu ("Scroll to previous/next user message")
  // and App's Alt+↑ / Alt+↓ shortcuts can drive the transcript without
  // prop-threading through the message list. The navigator is also forwarded
  // to App's per-session registry (keyed by session id, same shape as the
  // recap/background registrations). MessageList re-invokes registerNavigate
  // whenever the navigator's identity changes, so the registry entry is
  // refreshed in lockstep; the disposer ref plus the unmount effect keep the
  // registry free of entries for closed panels.
  const scrollNavRef = useRef<ScrollNavigator | null>(null)

  /** Run a `!`/`!!` bash command: optimistic placeholder → POST /exec →
   *  ack/rollback. `share:true` (`!!`) injects the result into the SDK
   *  transcript so the model sees it (triggers a model turn); the default
   *  `share:false` (`!`) is local-only — zero model round-trips. Either way
   *  the client manages the placeholder lifecycle like a normal send. */
  const runBashCommand = useCallback(async (command: string, opts: { share?: boolean } = {}) => {
    clearError()
    const placeholder = `<bash-input>${command}</bash-input>`
    const pendingId = insertUserMessage(placeholder, turnActiveRef.current)
    // A user send always returns to the live tail and re-arms follow.
    scrollNavRef.current?.toBottom()
    sendingRef.current = true
    setSending(true)
    // Shared bash (`!!`) triggers a real model turn — bridge the WorkingBubble
    // the same way a normal send does. Local `!` produces no turn, so skip it.
    if (opts.share && !workingRef.current) setPendingTurnSince(Date.now())
    try {
      const res = await api.post<{
        message: { uuid: string; receivedAt?: number }
      }>(`/sessions/${session.id}/exec`, { command, confirm: true, share: opts.share }, { timeoutMs: 0 })
      if (pendingId && typeof res.message?.uuid === 'string') {
        ackUserMessage(pendingId, res.message.uuid, res.message.receivedAt)
      }
      // Preserve the share mode in history: `!cmd` vs `!!cmd` so recalling a
      // previously-shared command re-runs it shared, not silently downgraded
      // to local. The bash-history filter matches both (`startsWith('!')`).
      history.add(`${opts.share ? '!!' : '!'}${command}`)
      setInput('')
      setComposerFocusSignal((n) => n + 1)
    } catch (e) {
      setLocalError(setupRequiredDisplay((e as Error).message) ?? (e as Error).message)
      if (pendingId) rollbackUserMessage(pendingId)
      setPendingTurnSince(null)
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }, [session.id, history, insertUserMessage, ackUserMessage, rollbackUserMessage, clearError, setInput])

  const send = useCallback(async () => {
    // Synchronous guard FIRST ?before any await or React state read,
    // so two rapid Enter presses (within one frame) can't both pass.
    if (sendingRef.current) return
    // `!` bash mode — run a shell command directly in the session cwd,
    // bypassing the model. Detected before slash-command matching so a
    // command starting with `!` (rare) still routes here. Mirrors Claude
    // Code's `!` prefix: the command runs unsandboxed in the user's shell.
    //   `!cmd`  — local only, zero model round-trips, model never sees output.
    //   `!!cmd` — share with model: injects output into the transcript so the
    //             model sees it on the next turn (triggers a real model turn).
    // Routing reads what the user TYPED, never the expanded prompt — a
    // collapsed paste whose body begins with `!` must reach the model, not the
    // shell. See planSubmission.
    const typed = input.trim()
    const plan = planSubmission(typed, expandPastedText)
    if (plan.mode === 'bash') {
      setInput('')
      await runBashCommand(plan.command, plan.share ? { share: true } : undefined)
      return
    }
    // Expanded here, after routing, so every path below works on the pasted
    // bodies instead of `[Pasted text #N]`. No alias rewriting — the old
    // /summarize rewrite died with the app-side compact flow (see
    // outgoing-text.ts).
    const { text: bodyExpanded } = composeOutgoing(input, expandPastedText)
    // A slash invocation is a command, not a prompt: send its body alone and
    // keep the pending quote cards for the next normal message.
    const slashCommand = isSlashInvocation(typed)
    const sentQuotes = slashCommand ? [] : quotes
    // Model-facing text: quote blocks first (`> …` + blank line + comment),
    // then a blank line and the user's prose (opencode's model_text layout).
    // Structured metadata rides alongside: the display body is the prose and
    // the comments are the quote cards; undefined when there are no cards.
    const full = composePromptModelText(bodyExpanded, sentQuotes)
    const promptMetadata = buildPromptMetadata(bodyExpanded, sentQuotes)
    // Client-side local commands (e.g. /resume) are intercepted here and
    // handled in-app instead of being POSTed to the SDK. Matched strictly
    // (first token only) so real SDK/plugin commands still pass through.
    const local = matchLocalCommand(typed)
    if (local) {
      setInput('')
      local.run({
        sessionId: session.id,
        commands: mergedCommands,
        requestResumeForPanel: onRequestResumeForPanel,
        openSettingsTab: onOpenSettingsTab,
        showHelp: onShowHelp,
        clearSession: requestClearSession,
        handoffSession: requestHandoffSession,
      })
      return
    }
    // Image intake is still decoding. Blocking here (not in the composer)
    // leaves `!cmd` and local `/commands` above working — those never carry
    // images — while a normal send cannot race past the in-flight batch.
    if (pastedImages.pending || fileDrafts.pending) {
      toast.info(tRuntime('chat.attachmentsProcessing'))
      return
    }
    if (fileDrafts.failed) {
      toast.info(tRuntime('chat.attachmentsFailedSend'))
      return
    }
    if (!full && pastedImages.images.length === 0 && fileDrafts.ready.length === 0) return
    sendingRef.current = true
    setSending(true)
    // Optimistically mark the turn active in the SAME commit as the message
    // insert below, so the WorkingBubble mounts alongside the message instead
    // of one frame later (which shifted the viewport and caused scroll jitter).
    // Guard on workingRef so a mid-turn queued send doesn't leave it stuck.
    if (!workingRef.current) setPendingTurnSince(Date.now())
    clearError()
    // Insert the optimistic placeholder BEFORE the POST. The server
    // broadcasts the same user message back over WS the moment send/
    // sendContent runs, so by the time the POST resolves the broadcast
    // is already on its way. With this ordering the broadcast lands on
    // an existing pendingUserMessageId and reducer.applyMessage replaces
    // the placeholder by id ?which works regardless of content shape
    // (multimodal arrays included). Previously the optimistic insert
    // ran AFTER await, so the broadcast arrived first and the dedup
    // (which compares content with ===) failed for image arrays,
    // leaving two "you" bubbles in the transcript.
    // First real user turn? Only the session's first HUMAN-typed message
    // should trigger auto-title (isHumanUserMessage — not the replay-dedup
    // signature — so command logs and other synthetic user frames that
    // arrived earlier or via disk replay don't count). Computed BEFORE the
    // optimistic insert so the placeholder we just inserted can't skew the
    // count.
    const isFirstUserTurn = !messagesRef.current.some(isHumanUserMessage)
    // Build the full outgoing payload BEFORE the optimistic insert so the
    // placeholder carries the same content (text + image refs + files) the POST
    // sends — the queued-not-published window then renders images/files
    // immediately instead of text-only until materialization. Pure; refs are
    // ready past the pending/failed gates above. Reused for the POST below.
    const outgoing = buildOutgoingBody(full, pastedImages.images, fileDrafts.ready)
    // Capture the title images BEFORE the success path clears the composer
    // drafts; the fire-and-forget title call below reads this pre-clear array.
    const titleImages = isFirstUserTurn ? autoTitleImages(pastedImages.images) : []
    const pendingId = insertUserMessage('content' in outgoing ? outgoing.content : outgoing.text, turnActiveRef.current)
    // A user send always returns to the live tail and re-arms follow — also
    // for a mid-turn queued send, so its materialized row stays in view.
    scrollNavRef.current?.toBottom()
    // Idempotency key for the POST (spec §8.3): the optimistic placeholder id.
    // Every send now inserts a placeholder (a text-less images/files-only send
    // carries the attachment array), so the key is always the placeholder id.
    const clientOperationId = pendingId

    try {
      // clientOperationId (spec §8.3): the server dedups a retried POST (a lost
      // ACK the user re-sends) so it cannot mint a second prompt. `outgoing` was
      // built before the optimistic insert and is reused here — the placeholder
      // and the POST carry identical content.
      const res: SendMessageResponse = await api.post<SendMessageResponse>(
        `/sessions/${session.id}/messages`,
        { ...outgoing, ...(promptMetadata === undefined ? {} : { metadata: promptMetadata }), clientOperationId },
      )
      if (typeof res.message?.uuid === 'string') {
        ackUserMessage(pendingId, res.message.uuid, res.message.receivedAt)
      }
      // Record the sent text + images in the input history (images persist to
      // the IDB side store keyed by the new entry's id). Unconditional: an
      // images-only send (empty text) is a legal shape and must be recallable
      // — the store ignores empty text-only adds itself. Read from
      // pastedImages BEFORE the clear() below wipes them.
      history.add(full, pastedImages.images.map(toPersistedImage))
      setInput('')
      // A successful prompt consumes only the cards it captured; a slash
      // command left them for the next message, and cards added while the
      // POST was in flight survive.
      consumePendingQuotes(sentQuotes.map((q) => q.key))
      clearPastedImages()
      fileDrafts.clearFiles()
      // Delete the draft's image record IMPERATIVELY, not via the
      // useDraftImages effect: this continuation runs after the POST, and if
      // the panel unmounted mid-POST (group switch / close) the effect is
      // gone and clearPastedImages' setImages is a no-op on the dead
      // component — without this the unmount flush's record would come back
      // as a phantom draft of already-sent images. The catch path
      // deliberately does NOT delete: a failed send leaves the draft.
      void deleteDraftImages(session.id)
      // Put focus back on the textarea so the user can keep typing. If
      // they used Enter-to-send the focus is already there; if they
      // clicked the Send button it's currently on the button and the
      // next keystroke wouldn't show up.
      setComposerFocusSignal((n) => n + 1)
      // Auto-title (fire-and-forget): on the first user turn of an untitled
      // session, ask the server to generate a title from this message. The
      // server no-ops if the user has already named the session, so a
      // user-chosen title is never overwritten. Image refs ride along so the
      // naming model can see what the user attached; without them an
      // image-plus-text turn titles as "asked about an image, none provided".
      // A failed title call must never affect message sending.
      if (isFirstUserTurn && !sessionTitleRef.current) {
        const description = autoTitleDescription(bodyExpanded, full)
        void api.post(`/sessions/${session.id}/title`, {
          description,
          ...(titleImages.length > 0 ? { images: titleImages } : {}),
        }).catch(() => {})
      }
    } catch (e) {
      setLocalError(setupRequiredDisplay((e as Error).message) ?? (e as Error).message)
      // Roll back the optimistic placeholder so the user sees that the
      // send failed (text stays in the input, transcript stays clean). Every
      // send inserts a placeholder, so pendingId is always set.
      rollbackUserMessage(pendingId)
      setPendingTurnSince(null)
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }, [input, session.id, history, insertUserMessage, ackUserMessage, rollbackUserMessage, clearError, setInput, clearPastedImages, pastedImages, fileDrafts, expandPastedText, quotes, consumePendingQuotes, mergedCommands, onRequestResumeForPanel, onOpenSettingsTab, onShowHelp, requestClearSession, requestHandoffSession, runBashCommand, toast, tRuntime])

  // The Overlay primitive owns the focus traps and presence for the settings
  // and plugin-panel overlays; its `mounted && open` active gate engages the
  // trap only once an overlay is actually mounted, so the header chip's
  // :focus tooltip doesn't stick open. NOTE: the backdrops are deliberately NOT scroll
  // containers (see .tasks-overlay in tasks-panel.css) and their cards are
  // max-height: 100% capped, so instrumenting a backdrop with an overlay
  // scrollbar would be dead weight (pinned by overlay-backdrop-scroll.test.ts).
  const interrupt = useCallback(async () => {
    // Arm App's post-interrupt Esc suppression window at REQUEST time (not
    // after the await): the trailing Esc of an impatient double-press can
    // land while the POST is still in flight. This is the single interrupt
    // funnel — the Composer button and App's Esc path both route through
    // here, so one stamp covers every path.
    onInterruptFired?.(session.id)
    // "Stop means stop everything" — ALWAYS ask the server to withdraw queued
    // user turns (host input-queue drain + SDK interrupt_cancel_queued_v1),
    // not just when this tab's local count is non-zero: a message whose POST
    // is still in flight isn't counted yet, and only the server knows its own
    // queue truth. With nothing queued the withdrawal is a no-op.
    try {
      const res = await api.post<{ ok: boolean; cancelled?: number }>(
        `/sessions/${session.id}/interrupt`,
        { cancelQueued: true },
      )
      if (res.cancelled && res.cancelled > 0) {
        toast.success(
          tRuntime.plural('chat.interrupted', res.cancelled, { count: res.cancelled }),
        )
      }
    } catch (e) {
      setLocalError(setupRequiredDisplay((e as Error).message) ?? (e as Error).message)
    }
  }, [session.id, onInterruptFired, toast, tRuntime])

  /** Background in-flight foreground tasks (Ctrl+B semantics) — the turn
   *  continues while the running command/subagent detaches to the background
   *  task list. With `toolUseId` only that ONE task is detached (the per-card
   *  button); without it every foreground task goes (Alt+B). Per the SDK
   *  contract the result is `false` ONLY when a `toolUseId` was given and it
   *  matched no foreground task (e.g. the card's tool_result landed between
   *  render and click) — a no-arg call can't fail that way, and App's Alt+B
   *  guard already keeps it from firing with no live turn. In-flight calls
   *  for the same target are deduped so a double-click can't fire two POSTs;
   *  the dedup key is held a beat AFTER success so a click landing between
   *  the response and the server's toolStatus flip is swallowed too (the
   *  second POST would toast a contradictory "no longer running"). */
  // Lazy-initialized once via useState (useRef(factory()) would run the
  // factory on every render and throw the result away). The guard is torn
  // down on unmount; a late in-flight POST resolving after that is a no-op
  // (the guard is inert once disposed) — it can't schedule an orphaned hold
  // timer.
  const [backgroundDedupGuard] = useState(() => createDedupGuard(BACKGROUND_DEDUP_HOLD_MS))
  // React StrictMode (dev) runs an effect's cleanup right after its first
  // mount, then re-runs the effect. dispose() is the cleanup — without a
  // reset() in the effect body the guard would stay inert from the spurious
  // simulated unmount and every "background" click would silently no-op.
  useEffect(() => {
    backgroundDedupGuard.reset()
    return () => backgroundDedupGuard.dispose()
  }, [backgroundDedupGuard])
  const backgroundTasks = useCallback(async (toolUseId?: string) => {
    const key = toolUseId ?? '*'
    if (!backgroundDedupGuard.tryAcquire(key)) return
    try {
      const res = await api.post<{ backgrounded?: boolean }>(`/sessions/${session.id}/tasks/background`, toolUseId ? { toolUseId } : {})
      if (res.backgrounded) toast.success(tRuntime('chat.backgrounded'))
      else if (toolUseId) toast.info(tRuntime('chat.taskNoLongerRunning'))
      else toast.info(tRuntime('chat.noRunningTask'))
      backgroundDedupGuard.releaseAfter(key)
    } catch (e) {
      setLocalError(setupRequiredDisplay((e as Error).message) ?? (e as Error).message)
      backgroundDedupGuard.releaseNow(key)
    }
  }, [session.id, toast, backgroundDedupGuard, tRuntime])

  /** Force-stop the current in-flight `!`/`!!` command (SIGKILL the child),
   *  like Ctrl+C. The server then completes execInSession with
   *  interrupted:true and injects the result as a normal bash message, so no
   *  placeholder rollback is needed here — the existing echo-merge replaces
   *  the optimistic placeholder with the interrupted result. */
  const abortBashCommand = useCallback(async () => {
    try {
      await api.post(`/sessions/${session.id}/exec/abort`, {})
    } catch (e) {
      setLocalError(setupRequiredDisplay((e as Error).message) ?? (e as Error).message)
    }
  }, [session.id])

  /** Defer a pending transcript rebuild (spec §8.1): the user chooses to keep
   *  working on the old projection. The server restores admission, pauses
   *  auto-scheduling, and retains the payload; it emits an empty-blockers
   *  rebuild-waiting frame that clears the banner. A new anomaly or Retry resumes. */
  const deferRebuild = useCallback(async () => {
    try {
      await api.post(`/sessions/${session.id}/transcript/defer-rebuild`, {})
    } catch (e) {
      setLocalError(setupRequiredDisplay((e as Error).message) ?? (e as Error).message)
    }
  }, [session.id])

  /** Stop the session's running background tasks — the rebuild-waiting banner's
   *  task-stop action clears a background-task blocker so the auto-rebuild can
   *  quiesce. Reads the task list at click time (no subscription churn) and stops
   *  every non-terminal backgrounded record (mirrors backgroundWorkCount). */
  const stopBackgroundTasks = useCallback(async () => {
    const tasks = getSessionStore(session.id).getSnapshot().tasks
    const running = tasks.filter((t) =>
      t.isBackgrounded !== false && t.ambient !== true && t.skipTranscript !== true && !isTerminalTaskStatus(t.status),
    )
    try {
      await Promise.all(running.map((t) =>
        api.post(`/sessions/${session.id}/tasks/${encodeURIComponent(t.taskId)}/stop`, {}),
      ))
    } catch (e) {
      setLocalError(setupRequiredDisplay((e as Error).message) ?? (e as Error).message)
    }
  }, [session.id])

  // Expose the interrupt callback to the parent so the ESC shortcut in
  // App.tsx can trigger the same code-path. The "interrupted" (? result
  // label is now derived from the SDK result message's `terminal_reason`,
  // not from any client-side interrupt flag.
  useEffect(() => {
    // register returns a stale-guarded unregister; returning it from the
    // effect ensures the entry is dropped on unmount (panel close / session
    // switch / delete) instead of leaking the closure for the tab's lifetime.
    return onRegisterInterrupt?.(session.id, interrupt)
  }, [session.id, interrupt, onRegisterInterrupt])

  // Expose the recap.refresh callback to the parent so the Alt+R shortcut
  // can trigger a recap fetch for the focused session.
  useEffect(() => {
    return onRegisterRecap?.(session.id, recap.refresh)
  }, [session.id, recap.refresh, onRegisterRecap])

  // Inject a selected history entry into this panel's composer. Now that the
  // history panel is rendered in-panel (not at App root), this is a direct
  // local call — no registry indirection. setInput also write-throughs to the
  // per-session draft, so the recalled text persists. Images follow the entry
  // (loaded from the IDB side store); a text-only entry clears them — same
  // replace semantics as the ↑/↓ walk (the panel has no "back" path, so the
  // replaced draft is not stashed, matching the pre-existing text behaviour).
  const handleHistorySelect = useCallback((entry: HistoryPanelEntry) => {
    setInput(entry.text)
    recallHistoryEntryImages(entry.id)
    history.reset()
    setComposerFocusSignal((n) => n + 1)
  }, [setInput, recallHistoryEntryImages, history, setComposerFocusSignal])

  /** Pinned-dropdown primary action for a row the transcript has never
   *  loaded: page backwards until its seq is on screen, then land on it.
   *  Loaded rows never reach here (they scroll directly). Failures fall back
   *  to the preview eye instead of a transcript re-anchor. */
  const handleOutlineJump = useCallback(async (row: PinnedMessageRow) => {
    if (row.seq == null || row.uuid == null) return
    // A degraded (un-reconciled) session serves a read-only old-generation
    // snapshot — paging into it would land on content the server no longer
    // considers authoritative.
    if (paging.recovery?.kind === 'degraded') {
      setOutlineJumpError(tChat('outlineJump.degraded'))
      return
    }
    setOutlineJumpError(null)
    // A second click supersedes the first: the loser's result must not write
    // state (its 'generation-changed' is OUR cancellation, not a stale
    // snapshot), and its uuid must not stay parked waiting to land.
    const attempt = ++outlineJumpAttemptRef.current
    const result = await paging.loadThroughSeq(row.seq, row.uuid)
    if (outlineJumpAttemptRef.current !== attempt) return
    if (result === 'loaded') {
      // The seq is inside the window, but the ROW can still be missing: a
      // question the server tombstoned keeps its seq slot, so a covering page
      // lands without it and the landing effect would wait forever.
      if (seqForUuid(row.uuid) == null) {
        setOutlineJumpError(tChat('outlineJump.notInTranscript'))
        return
      }
      setPendingOutlineJump(row.uuid)
    } else if (result === 'not-found') {
      setOutlineJumpError(tChat('outlineJump.notInTranscript'))
    } else if (result === 'exhausted-guard') {
      setOutlineJumpError(tChat('outlineJump.exhausted'))
    } else if (result === 'generation-changed') {
      setOutlineJumpError(tChat('outlineJump.generationChanged'))
    }
  }, [paging, seqForUuid, tChat])

  // Land on the jumped row once it exists in the render log. The index is
  // read from the CURRENT list (paging prepends shift it), and the rAF lets
  // Virtuoso finish measuring the newly inserted rows before the scroll.
  useEffect(() => {
    if (!pendingOutlineJump) return
    const row = loadedUserRows.find((m) => m.uuid === pendingOutlineJump)
    if (!row) return
    const raf = requestAnimationFrame(() => {
      scrollNavRef.current?.to(row.index)
      setPendingOutlineJump(null)
    })
    return () => cancelAnimationFrame(raf)
  }, [pendingOutlineJump, loadedUserRows])

  // The turn minimap lives in MessageList (it owns the scroller geometry) but
  // the whole-session outline and the page-back jump live here. One memoized
  // value feeds it; only the minimap consumes the context, so jump progress
  // never re-renders the transcript rows.
  const turnNavValue = useMemo<TurnNavValue>(() => ({
    rows: pinnedMessageRows,
    // A complete outline can still know turns the window has not paged in;
    // in degraded mode (no outline) `hasOlder` is the only signal.
    windowed: pinnedMessageRows.some((row) => !row.loaded) || (!outline && hasOlder),
    onJumpToUnloaded: handleOutlineJump,
    jumpingUuid: paging.jump?.uuid ?? null,
    jumpLoaded: paging.jump?.loaded ?? null,
    jumpError: outlineJumpError,
  }), [pinnedMessageRows, outline, hasOlder, handleOutlineJump, paging.jump, outlineJumpError])
  // Structured prompt-comment metadata for the transcript comment cards
  // (SessionInfo.messageMetadata, keyed by user message uuid).
  const messageMetadataValue = useMemo(
    () => ({ sessionId: session.id, metadata: session.messageMetadata }),
    [session.id, session.messageMetadata],
  )
  const scrollNavDisposeRef = useRef<(() => void) | null>(null)
  const registerNavigate = useCallback((nav: ScrollNavigator) => {
    scrollNavRef.current = nav
    scrollNavDisposeRef.current?.()
    scrollNavDisposeRef.current = onRegisterScrollNav?.(session.id, nav) ?? null
  }, [session.id, onRegisterScrollNav])
  useEffect(() => () => { scrollNavDisposeRef.current?.() }, [])

  // Select-to-quote: the floating toolbar (mounted over the transcript area)
  // hands a projected passage to the pending-quote cards (the composer quote
  // strip above the editor — quotes are not tokens in the draft text).
  // Selection → anchored comment popover (the shared AnnotationCommentPopover
  // the plan annotations use): Save adds a card with the optional comment;
  // Cancel/Esc/outside click discards. Clicking a card reopens the same popover
  // to edit its comment (quote text stays immutable); Delete removes the whole
  // card (quote + comment); empty Save clears the comment but keeps the card.
  const transcriptAreaRef = useRef<HTMLDivElement>(null)
  const [quotePopover, setQuotePopover] = useState<
    | { kind: 'new'; text: string; anchor: AnchorRect }
    | { kind: 'edit'; key: number; text: string; comment: string; anchor: AnchorRect }
    | null
  >(null)
  const quotePopoverTriggerRef = useRef<HTMLElement | null>(null)
  const closeQuotePopover = useCallback(() => {
    quotePopoverTriggerRef.current = null
    setQuotePopover(null)
  }, [])
  const handleQuoteSelection = useCallback((text: string, context: QuoteSelectionContext) => {
    if (composerDisabled) return
    const quote = text.trim()
    if (quote === '') return
    const rects = [...context.range.getClientRects()]
    const first = rects[0] ?? context.range.getBoundingClientRect()
    quotePopoverTriggerRef.current = null
    setQuotePopover({ kind: 'new', text: quote, anchor: toAnchorRect(first) })
  }, [composerDisabled])
  // Add a pending quote card with user feedback: used by the `@` menu Quotes
  // group (which keeps the query word when this returns false) and by the
  // selection popover's Save.
  const addQuoteCard = useCallback((text: string, comment?: string): boolean => {
    if (composerDisabled || text.trim() === '') return false
    const key = addPendingQuote(text, comment)
    if (key === null) {
      toast.info(tChat('composer.quote.limit', { max: PROMPT_COMMENTS_MAX }))
      return false
    }
    return true
  }, [composerDisabled, addPendingQuote, toast, tChat])
  const handleQuoteCardRemove = useCallback((key: number) => {
    removePendingQuote(key)
    setQuotePopover((p) => (p?.kind === 'edit' && p.key === key ? null : p))
  }, [removePendingQuote])
  const handleQuoteCardClick = useCallback((key: number, trigger: HTMLElement) => {
    const quote = quotes.find((q) => q.key === key)
    if (quote === undefined) return
    quotePopoverTriggerRef.current = trigger
    setQuotePopover({
      kind: 'edit',
      key,
      text: quote.text,
      comment: quote.comment ?? '',
      anchor: toAnchorRect(trigger.getBoundingClientRect()),
    })
  }, [quotes])
  // An edit popover whose card disappeared (strip ×, or send/schedule
  // consuming the cards) closes itself — the card is its anchor.
  const visibleQuotePopover =
    quotePopover?.kind === 'edit' && !quotes.some((q) => q.key === quotePopover.key)
      ? null
      : quotePopover
  const handleQuotePopoverSave = useCallback((comment: string) => {
    if (visibleQuotePopover === null) {
      closeQuotePopover()
      return
    }
    if (visibleQuotePopover.kind === 'new') {
      // Cap hit: keep the popover open so the typed comment is not lost.
      if (!addQuoteCard(visibleQuotePopover.text, comment)) return
    } else {
      setPendingQuoteComment(visibleQuotePopover.key, comment)
    }
    closeQuotePopover()
  }, [visibleQuotePopover, addQuoteCard, setPendingQuoteComment, closeQuotePopover])
  const handleQuotePopoverDelete = useCallback(() => {
    if (visibleQuotePopover !== null && visibleQuotePopover.kind === 'edit') {
      // Delete removes the WHOLE card (quote + comment), matching the sent
      // card's Delete and the strip's × button. Clearing the comment but
      // keeping the quote is the Save-with-empty-text path.
      removePendingQuote(visibleQuotePopover.key)
    }
    closeQuotePopover()
  }, [visibleQuotePopover, removePendingQuote, closeQuotePopover])

  // Stable wrapper so MessageList's `itemContent` useCallback (whose dep
  // array includes onSwitchModel) keeps a stable identity across streaming
  // token deltas. An inline arrow here would recreate itemContent on every
  // token, busting MessageView.memo and re-running every visible row per
  // delta. onSwitchModel is only consumed in the rare model_not_found branch.
  const handleSwitchModel = useCallback(
    () => onOpenSettingsTab(session.id, 'general'),
    [onOpenSettingsTab, session.id],
  )

  // Note: we used to poll /sessions/:id 500ms after every SDK message to
  // keep the header badges fresh. That added O(messages 脳 sessions) HTTP
  // requests on top of the WebSocket streams, and with three panels open it was
  // enough to saturate the browser's HTTP/1.1 connection pool. Model /
  // permissionMode only change via user actions (which already update
  // session state), and `working` is now derived from the message stream
  // itself (result messages clear it) ?so no background poll is needed.

  // Stable wrappers so Composer's React.memo isn't defeated by inline arrows.
  const handleSend = useCallback(() => void send(), [send])
  /** Schedule the current draft for a future time. Shares send()'s body
   *  construction; on success clears the composer exactly like a send. */
  const handleSendScheduled = useCallback(async (fireAtMs: number) => {
    if (pastedImages.pending || fileDrafts.pending) {
      toast.info(tRuntime('chat.attachmentsProcessing'))
      return
    }
    if (fileDrafts.ready.length > 0) {
      toast.info(tRuntime('chat.filesCannotSchedule'))
      return
    }
    if (fileDrafts.failed) {
      toast.info(tRuntime('chat.attachmentsFailedSchedule'))
      return
    }
    // Slash commands are commands, not prompts: like send(), ship the body
    // alone and leave the pending quote cards for the next normal message.
    const slashCommand = isSlashInvocation(input.trim())
    const sentQuotes = slashCommand ? [] : quotes
    const built = buildScheduledBody(
      input,
      pastedImages.images,
      expandPastedText,
      sentQuotes,
    )
    if (!built) return
    try {
      await scheduled.schedule(fireAtMs, built)
      setInput('')
      consumePendingQuotes(sentQuotes.map((q) => q.key))
      clearPastedImages()
      // Same imperative draft-record delete as send()'s success path — the
      // schedule consumed the images, and the await above can straddle a
      // panel unmount exactly like the POST does.
      void deleteDraftImages(session.id)
      setComposerFocusSignal((n) => n + 1)
    } catch (e) {
      setLocalError(setupRequiredDisplay((e as Error).message) ?? (e as Error).message)
    }
  }, [input, scheduled, setInput, consumePendingQuotes, clearPastedImages, pastedImages, fileDrafts, expandPastedText, quotes, setComposerFocusSignal, setLocalError, session.id, toast, tRuntime])
  /** Snippets are persisted server-side and re-inserted in later sessions, so
   *  a `[Pasted text #N]` reference saved as-is would outlive the body backing
   *  it and resolve to nothing (or to a different paste). Store the composed
   *  model text — expanded pastes + the quote blocks — so the snippet keeps its
   *  quote content (as plain text; snippet recall does not rebuild cards). */
  const handleSaveCurrentAsSnippet = useCallback(
    (content: string) => onSaveCurrentAsSnippet(
      composePromptModelText(composeOutgoing(content, expandPastedText).full, quotes),
    ),
    [onSaveCurrentAsSnippet, expandPastedText, quotes],
  )
  const handleInterrupt = useCallback(() => void interrupt(), [interrupt])
  /** Per-card queued-prompt withdrawal (the dock card's ×) — cancels exactly
   *  that prompt, not the running turn. The server's messages-withdrawn frame
   *  drops the card on every tab; a 409 means the model already took it (toast
   *  instead of leaving a dead card clickable). */
  const handleCancelQueuedMessage = useCallback((uuid: string) => {
    void api.post(`/sessions/${session.id}/messages/${encodeURIComponent(uuid)}/withdraw`).catch(() => {
      toast.error(tChat('queued.cancelFailed'))
    })
  }, [session.id, toast, tChat])
  /** Per-card steer (the dock card's zap) — promotes exactly that queued
   *  prompt into the running turn. `steered: false` is not an error: the turn
   *  already ended or admission closed, so the prompt simply keeps its place
   *  in the normal queue (light info toast instead of an error). */
  const handleSteerQueuedMessage = useCallback((uuid: string) => {
    void api
      .post<{ steered?: boolean }>(`/sessions/${session.id}/messages/${encodeURIComponent(uuid)}/steer`)
      .then((res) => {
        if (res?.steered !== true) toast.info(tChat('queued.steerMissed'))
      })
      .catch(() => {
        toast.error(tChat('queued.steerFailed'))
      })
  }, [session.id, toast, tChat])
  // Alt+B-only entry: the Composer's shared control no longer morphs into
  // Background (phase-keyed morph flickered on every phase transition), so
  // this callback's only consumer is the App-level shortcut registry.
  const handleBackground = useCallback(() => void backgroundTasks(), [backgroundTasks])
  // Per-tool variant for the running-card background buttons (Bash cards +
  // synchronous subagent cards + subagent-overlay Bash cards).
  const handleBackgroundTool = useCallback((toolUseId: string) => void backgroundTasks(toolUseId), [backgroundTasks])
  // Gate the per-card buttons on a live turn — the same signal App's Alt+B
  // guard uses. A card stuck on 'running' without a live turn (subprocess
  // died before its tool_result, a split disk page seeding an old tool_use)
  // must not offer an action that POSTs against a dead session and surfaces
  // a persistent 410 error banner instead of a toast. The context value
  // flips to undefined the moment the turn ends, unmounting every button.
  //
  // The one exception is an SDK auto-continuation turn (e.g. the model
  // processing a background subagent's <task-notification> after the parent
  // turn ended): there `turnActive` is false when includePartialMessages is
  // off (no activePhase to signal the live stream), yet a synchronous
  // subagent is genuinely mid-flight and the session is live. A live sync
  // subagent record keeps the action available for that window.
  // hasLiveSyncSubagent is subscribed above via useSessionSelector — the
  // boolean primitive re-renders Chat only when a sync subagent starts or
  // stops running, not on every activeSubagents identity churn.
  /** Whether this panel mounts the WorkingBubble at all. A tested predicate
   *  (utils/task-actions) rather than an inline expression: the mount condition
   *  is subtle — it deliberately carries no separate `waiting` disjunct, and
   *  the reason is an invariant of useSessionTaskCounts. See its doc. */
  const mountWorkingBubble = shouldMountWorkingBubble({
    turnActive,
    terminated: session.terminated,
    compacting: session.compacting === true,
    taskCount,
    hasTranscriptBackground: transcriptBackground,
    hasLiveSyncSubagent,
  })
  const backgroundToolAction = shouldOfferBackgroundAction({
    turnActive,
    terminated: session.terminated,
    hasLiveSyncSubagent,
    taskControlSupported: session.taskControlSupported !== false,
  }) ? handleBackgroundTool : undefined

  // Expose the backgroundTasks callback to the parent so the Alt+B shortcut
  // can background in-flight tasks for the focused session — same
  // stale-guarded register/unregister pattern as interrupt/recap above.
  // Declared AFTER handleBackground (deps are evaluated at render time — a
  // registration effect placed before the definition would TDZ-throw).
  useEffect(() => {
    return onRegisterBackground?.(session.id, handleBackground)
  }, [session.id, handleBackground, onRegisterBackground])

  // Expose the optimistic turn-active getter (session.working OR
  // pendingTurn). App's escape handler consults it so an Esc in the
  // send→server-confirm gap interrupts the just-started turn instead of
  // opening the resume picker; Alt+B uses it as its guard. turnActiveRef is
  // defined near pendingTurnSince (far above), so no TDZ concern here.
  useEffect(() => {
    return onRegisterTurnActive?.(session.id, () => turnActiveRef.current)
  }, [session.id, onRegisterTurnActive])

  // Stable identity for the transcript's bottom overlay. An inline fragment
  // would be a NEW element on every Chat render — and Chat re-renders on every
  // composer keystroke — failing MessageList's memo() shallow compare and
  // re-rendering the whole virtualized transcript for nothing. Every other
  // prop at that call site is referentially stable, so this was the only one
  // that could break the memo.
  // The composer dock portals into a stable slot inside MessageList's
  // `bottomOverlay` (same stack as TodoChecklist / MonitorBar): messages scroll
  // behind and show through the frosted surfaces. The WorkingBubble portal
  // target instead lives in the transcript's in-flow tail (`transcriptFooter`,
  // Virtuoso's Footer): it is the last content row, directly under the last
  // message, and scrolls with the transcript. The slots are referentially
  // stable so high-frequency re-renders (timer, token rate, composer
  // keystrokes) never invalidate MessageList's memo.
  const [workingSlot, setWorkingSlot] = useState<HTMLDivElement | null>(null)
  const [dockSlot, setDockSlot] = useState<HTMLDivElement | null>(null)
  // ContextOrb portals into the composer bar. Held outside Composer's props
  // so a new contextUsage object every WS tick does not re-render the editor.
  const [orbSlot, setOrbSlot] = useState<HTMLSpanElement | null>(null)
  // Warm the lazy ContextOrb chunk after mount: the orb only appears once
  // contextUsage arrives over WS, so the chunk lands well before it is needed
  // and the first paint keeps the chunk out of the entry bundle.
  useEffect(() => {
    prefetchContextOrb()
  }, [])

  const bottomOverlay = useMemo(
    () => (
      <>
        <SessionBottomCards
          sessionId={session.id}
          working={session.working}
          clearing={effectiveClearing}
          serverTasks={taskList}
        />
        {/* Composer dock is last so it stays pinned to the panel bottom;
            MessageList measures the overlay and reserves a Virtuoso footer
            spacer equal to its height. */}
        <div ref={setDockSlot} className="chat-dock-slot" />
      </>
    ),
    [session.working, effectiveClearing, session.id, taskList],
  )

  // The transcript tail: the WorkingBubble's portal target, rendered by
  // MessageList inside Virtuoso's Footer — after the last row, before the
  // overlay spacer. Memoized with no deps: the slot element never changes, so
  // MessageList's memo stays intact across Chat re-renders.
  const transcriptFooter = useMemo(
    () => <div ref={setWorkingSlot} className="working-bubble-slot" />,
    [],
  )

  // Empty-state environment section: the MCP servers / built-in tools /
  // plugins associated with this session (ChatEmptyStateEnv renders null when
  // no row has content). Memoized on joined/serialized CONTENT, not object
  // identities: every session snapshot re-parses fresh instances, so depending
  // on them directly would fail MessageList's memo() shallow compare on every
  // session-list tick (same reasoning as the bottomOverlay memo above).
  const mcpNamesSig = session.mcpServerNames?.join('\u0000') ?? ''
  const pluginsSig = session.enabledPlugins?.join('\u0000') ?? ''
  const firstPartyRevision = session.firstPartyRevision ?? ''
  const emptyStateExtra = useMemo(
    () => (
      <ChatEmptyStateEnv
        mcpServerNames={session.mcpServerNames}
        enabledPlugins={session.enabledPlugins}
        sessionId={session.id}
        running={session.running}
        firstPartyRevision={firstPartyRevision}
      />
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the content sigs ARE the real deps; the objects are content-stable whenever the sigs match
    [mcpNamesSig, pluginsSig, firstPartyRevision, session.id, session.running],
  )

  // ── Side-panel pages (wide viewports) ───────────────────────────────
  // Settings / Tasks / Search render the same panels either in their
  // overlay (narrow) or portaled into the dock's page slot. Only the VISIBLE
  // Chat portals; a slot exists while its page tab is open (shown or not), so
  // a portaled panel keeps its state across page switches. `*Shown` says
  // whether that page is on screen, for panels that pause while hidden.
  const dockSlotsEnabled = sidePanelDocked && panelVisible !== false
  const tasksShown = useDockPageShown('tasks')
  const searchShown = useDockPageShown('search')
  const terminalShown = useDockPageShown('terminal')
  const settingsSlot = usePageSlot('settings', dockSlotsEnabled)
  const tasksSlot = usePageSlot('tasks', dockSlotsEnabled)
  const searchSlot = usePageSlot('search', dockSlotsEnabled)
  const gitSlot = usePageSlot('git', dockSlotsEnabled)
  const terminalSlot = usePageSlot('terminal', dockSlotsEnabled)
  const resourcePane = useContext(ResourcePaneContext)
  const closeDockedPage = (page: ChatOwnedPage) => {
    if (resourcePane) closeSidePage(resourcePane.store, session.id, page)
  }
  const renderSettingsPanel = (onClose: () => void) => (
    <SettingsPanel
      key={session.id}
      session={session}
      globalPrefs={globalPrefs}
      onClose={onClose}
      onSessionUpdate={onSessionUpdate}
      contextUsage={contextUsage}
      tabRequest={settingsTabRequest}
      onSkillsReloaded={() => { refreshCommands() }}
    />
  )
  const renderTasksPanel = (onClose: () => void) => (
    <TasksPanel
      key={session.id}
      sessionId={session.id}
      cwd={session.cwd}
      transcriptDetail={effectiveTranscriptDetail}
      panelVisible={panelVisible !== false && (!tasksSlot || tasksShown)}
      liveOutputSupported={session.taskOutputStreamSupported !== false}
      onClose={onClose}
    />
  )
  const renderSearchPanel = (onClose: () => void) => (
    <Suspense fallback={null}>
      <SessionSearchPanel
        key={`${messageJumpTarget?.nonce ?? 'search'}:${searchSeedNonce}`}
        sessionId={session.id}
        initialQuery={searchSeed}
        shown={!searchSlot || searchShown}
        initialTarget={initialSearchTarget}
        cwd={session.cwd}
        transcriptDetail={effectiveTranscriptDetail}
        onClose={onClose}
      />
    </Suspense>
  )

  return (
    <div className="chat">
      {exportMenuPos && (
        <ContextMenu
          x={exportMenuPos.x}
          y={exportMenuPos.y}
          onClose={() => setExportMenuPos(null)}
          items={[
            ...(exportMenuPos.selection.trim()
              ? [
                  {
                    label: tChat('menu.copy'),
                    icon: <IconCopy size={14} />,
                    onClick: () => {
                      // The menu closes on click, so there is no inline
                      // affordance to flip: failure toasts, success stays
                      // silent like the native Ctrl+C this mirrors.
                      void writeClipboard(exportMenuPos.selection).then((ok) => {
                        if (!ok) toast.error(tRuntime('copy.failed'))
                      })
                    },
                  },
                  { label: '' },
                ]
              : []),
            // Plugin selection-menu items (e.g. Translate) — injected above
            // "Search messages" when the user has a selection and a plugin
            // contributes a matching command.
            ...(() => {
              const pluginItems = buildPluginMenuItems(exportMenuPos.selection)
              return pluginItems.length > 0 ? [...pluginItems, { label: '' } as ContextMenuItem] : []
            })(),
            {
              label: tChat('menu.searchMessages'),
              icon: <IconSearch size={14} />,
              onClick: () => openSearch(exportMenuPos.selection),
            },
            { label: '' },
            {
              label: tChat('menu.prevUser'),
              icon: <IconArrowUp size={14} />,
              onClick: () => scrollNavRef.current?.prev(),
            },
            {
              label: tChat('menu.nextUser'),
              icon: <IconArrowDown size={14} />,
              onClick: () => scrollNavRef.current?.next(),
            },
            {
              // Replaces the removed floating jump-to-bottom button as the
              // away-state's way back. Always enabled: jumpToBottom no-ops
              // when the viewport is already at the bottom (the rAF loop
              // finds remaining ≈ 0 and finalizes).
              label: tChat('menu.scrollBottom'),
              icon: <IconArrowDownToLine size={14} />,
              onClick: () => scrollNavRef.current?.toBottom(),
            },
            { label: '' },
            // File-snapshot rewind: restore worktree files to their state
            // at the right-clicked user message. Requires a recorded
            // snapshot anchor — the server re-guards phase on the real POST
            // (409 if working, 410/412 for terminated/dormant).
            {
              label: tChat('menu.rewindFiles'),
              icon: <IconRotateCcw size={14} />,
              danger: true,
              disabled: !isRewindableWithSnapshot(exportMenuPos.targetId),
              title: !isRewindableUserMessage(exportMenuPos.targetId)
                ? tChat('menu.rewindNotUser')
                : !rewindAnchors.available
                  ? tChat('menu.rewindNoSnapshots')
                  : !rewindAnchors.anchorIds.has(exportMenuPos.targetId ?? '')
                    ? tChat('menu.rewindNoSnapshot')
                    : undefined,
              onClick: () => {
                const mid = exportMenuPos.targetId
                if (mid && isRewindableWithSnapshot(mid)) {
                  openRewindConfirm(mid)
                }
              },
            } as ContextMenuItem,
            { label: '' },
            {
              label: tChat('menu.exportMarkdown'),
              icon: <IconFileText size={14} />,
              onClick: () => {
                exportConversation(fullMessages, sessionTitleOrFallback(session))
                toast.success(tRuntime('chat.exportedMarkdown'))
              },
            },
            {
              label: tChat('menu.exportJson'),
              icon: <IconFileCode size={14} />,
              onClick: () => {
                exportConversationJson(fullMessages, sessionTitleOrFallback(session))
                toast.success(tRuntime('chat.exportedJson'))
              },
            },
            { label: '' },
            ...(onOpenSettingsPanel
              ? [
                  {
                    label: tChat('menu.settings'),
                    icon: <IconSettings size={14} />,
                    onClick: () => onOpenSettingsPanel(session.id),
                  },
                ]
              : []),
            // Deactivate the whole group: close every open panel in it while
            // keeping membership (App.closeGroupPanels). Distinct from the
            // "Remove from <group>" item below, which closes just this panel
            // and ungroups it. Only offered for grouped sessions.
            ...(onCloseGroupPanels && groupLabel
              ? [
                  {
                    label: tChat('menu.closeGroup', { name: groupLabel }),
                    icon: <IconX size={14} />,
                    onClick: () => onCloseGroupPanels(),
                  },
                ]
              : []),
            ...(onClosePanel
              ? [
                  {
                    label: groupLabel
                      ? tChat('menu.removeFromGroup', { name: groupLabel })
                      : tChat('menu.closePanel'),
                    icon: <IconX size={14} />,
                    onClick: () => onClosePanel(session.id),
                  },
                ]
              : []),
            // Delete the session entirely (same handler as the sidebar's
            // Delete). Always confirm first, even for empty scratch
            // sessions. Mirrors SessionContextMenu's Delete row.
            ...(onDelete
              ? [
                  { label: '' },
                  {
                    label: tChat('menu.delete'),
                    icon: <IconTrash size={14} />,
                    danger: true,
                    onClick: () => {
                      const title = sessionTitleOrFallback(session)
                      if (onAskConfirm) {
                        onAskConfirm({
                          title: tChat('menu.deleteTitle'),
                          message: (
                            <>
                              <p>{tChat('menu.deleteMessage', { name: title })}</p>
                              <p>{tChat('menu.deleteDetail')}</p>
                            </>
                          ),
                          confirmLabel: tChat('action.delete'),
                          destructive: true,
                          onConfirm: () => onDelete(session.id),
                        })
                        return
                      }
                      onDelete(session.id)
                    },
                  },
                  { label: '' },
                  permanentDeleteMenuItem(session, onDelete, tNav, onAskConfirm),
                ]
              : []),
          ]}
        />
      )}

      <SubagentProvider value={subagentCtxValue}>
        <WorkflowProvider value={workflowCtxValue}>
        <SkillProvider value={skillCtxValue}>
        <ReopenQuestionProvider value={reopenCtxValue}>
        <div
          ref={transcriptAreaRef}
          className={`chat-messages-area${recapSettle ? ' chat-messages-area-settle' : ''}`}
          onAnimationEnd={(e) => handleRecapSettleEnd(e.animationName)}
          onContextMenu={(e) => {
            e.preventDefault()
            const selection = window.getSelection()?.toString() ?? ''
            const targetEl = (e.target as HTMLElement).closest('[data-message-id]')
            // The UUID, not the row id: split assistant runs carry derived row
            // ids (`uuid:rN`) but share the message uuid the discard/rewind
            // anchors key on. data-message-id stays the row identity for
            // scroll/anchor/reveal consumers.
            const targetId = targetEl?.getAttribute('data-message-uuid') ?? undefined
            setExportMenuPos({ x: e.clientX, y: e.clientY, selection, targetId })
            // Refresh rewind anchors so newly-captured snapshots are
            // visible in the context menu without a page reload.
            refreshRewindAnchors()
          }}
        >
        <TurnChangesProvider value={turnChangesContext}>
        <TurnNavProvider value={turnNavValue}>
        <PlanAnnotationsProvider value={session.planAnnotations}>
        <MessageMetadataProvider value={messageMetadataValue}>
        <SessionMessageList
          sessionId={session.id}
          transcriptDetail={effectiveTranscriptDetail}
          loadingOlder={paging.loadingOlder}
          loadOlder={paging.loadOlder}
          working={turnActive}
          expectHistory={session.messageCount > 0}
          clearing={effectiveClearing}
          transcriptRevealKey={session.id}
          panelVisible={panelVisible}
          showEpoch={showEpoch}
          onRegisterNavigate={registerNavigate}
          onSwitchModel={handleSwitchModel}
          onAbortBash={abortBashCommand}
          copyTextForTurn={copyTextForTurn}
          onForkTurn={handleForkTurn}
          onRewindTurn={openRewindConfirm}
          isRewindable={isRewindableWithSnapshot}
          onDiscardTurn={onDiscard ? openDiscardConfirm : undefined}
          isDiscardable={isDiscardableAnchor}
          resolveForkAnchor={resolveTailForkAnchor}
          onPinnedUserMessageChange={handlePinnedUserMessageChange}
          onUserMessagesChange={handleUserMessagesChange}
          cwd={session.cwd}
          onBackgroundTool={backgroundToolAction}
          tasklist={taskList}
          // The task checklist + monitor bar are bottom OVERLAYS of the
          // transcript, not siblings of it: rendering them here puts them in
          // `.chat-bottom-stack`, so settled messages scroll behind their
          // frosted backgrounds and their real height is reserved through
          // MessageList's Footer spacer (never permanently hidden).
          // `bottomOverlay` is memoized above — see the note there.
          bottomOverlay={bottomOverlay}
          // The WorkingBubble slot rides the transcript tail (Virtuoso Footer,
          // in flow): the status line is the last content row, under the last
          // message, and scrolls away with the transcript when the user reads
          // back. Memoized above.
          transcriptFooter={transcriptFooter}
          emptyStateExtra={emptyStateExtra}
        />
        </MessageMetadataProvider>
        </PlanAnnotationsProvider>
        </TurnNavProvider>
        </TurnChangesProvider>
        <Suspense fallback={null}>
          <QuoteSelectionToolbar rootRef={transcriptAreaRef} onQuote={handleQuoteSelection} />
        </Suspense>
        {visibleQuotePopover !== null && (
          <AnnotationCommentPopover
            key={visibleQuotePopover.kind === 'new'
              ? `new:${visibleQuotePopover.anchor.top}:${visibleQuotePopover.anchor.left}:${visibleQuotePopover.text.length}`
              : `edit:${visibleQuotePopover.key}`}
            quote={visibleQuotePopover.text}
            initialComment={visibleQuotePopover.kind === 'edit' ? visibleQuotePopover.comment : ''}
            anchor={visibleQuotePopover.anchor}
            triggerRef={quotePopoverTriggerRef}
            existing={visibleQuotePopover.kind === 'edit'}
            allowEmpty
            maxLength={PROMPT_COMMENT_MAX}
            onSave={handleQuotePopoverSave}
            onCancel={closeQuotePopover}
            onDelete={handleQuotePopoverDelete}
          />
        )}
        {/* Reset wait pill — centered over the blurred transcript while any
            reset POST is in flight (/clear, /clear-permanent, /discard, /handoff).
            Gated on `effectiveClearing || handoffing`: App's `clearingIds` is
            released by whichever reset settles first (a /discard that settles
            mid-/handoff clears it), while `handoffing` keeps its own
            counter-gated lifecycle — OR-ing keeps the summarize wait's signal
            alive across that race.
            The pill is a small centered card with `pointer-events: none`, so
            it does NOT block the transcript beneath: context-menu actions
            (discard / rewind) stay reachable during a wait. The composer lock
            (above, `composerDisabled`) is the panel-local input gate, and the
            server 409s sends during the clearing window regardless.
            The Cancel button is rendered ONLY for /handoff — the sole flow
            with a cancellable leg (the summarize window); a /clear has none,
            so a Cancel there could only ever report failure. For /discard the
            ConfirmDialog (`busy` → "Working...") paints above the pill
            (`.perm-overlay` z-index 7 vs `.reset-veil` z-index 3), so the
            dialog is the visible progress UI there and the pill is occluded —
            it still mounts for a uniform reset-in-progress state. Conditional
            MOUNT (not an `active` prop) — remounting resets the elapsed
            counter and the button's disabled state. */}
        {(effectiveClearing || !!handoffing) ? (
          <ResetOverlay
            label={handoffing ? tChat('handoff.handingOff') : tChat('handoff.clearing')}
            onCancel={handoffing ? () => onCancelHandoff(session.id) : undefined}
            cancelLabel={handoffing ? tChat('handoff.cancel') : undefined}
          />
        ) : null}
        </div>
        {discardConfirm && (
          <ConfirmDialog
            title={tChat('discard.title')}
            message={
              <>
                <p>
                  {tChat('discard.message', {
                    target: discardConfirm.preview
                      ? `「${discardConfirm.preview}」`
                      : tChat('discard.thisReply'),
                  })}
                </p>
                <p className="confirm-dialog-hint">
                  {discardConfirm.deleteOriginal ? (
                    <>
                      {tChat('discard.deletePrefix')}{' '}
                      <strong>{tChat('discard.deleteStrong')}</strong>{' '}
                      {tChat('discard.deleteSuffix')}
                    </>
                  ) : (
                    <>
                      {tChat('discard.keepPrefix')} <code>/resume</code>
                      {tChat('discard.period')}
                    </>
                  )}
                </p>
              </>
            }
            confirmLabel={
              discardConfirm.deleteOriginal
                ? tChat('discard.confirmDelete')
                : tChat('discard.confirm')
            }
            destructive
            busy={discardConfirm.busy}
            checkboxLabel={tChat('discard.checkbox')}
            checkboxChecked={discardConfirm.deleteOriginal}
            onCheckboxChange={(checked) => setDiscardConfirm((prev) => prev && { ...prev, deleteOriginal: checked })}
            onConfirm={async () => {
              if (!onDiscard) return
              setDiscardConfirm((prev) => prev && { ...prev, busy: true })
              try {
                await onDiscard(session.id, discardConfirm.anchorUuid, discardConfirm.deleteOriginal)
                // On success the panel swaps to the forked session id and
                // this Chat unmounts (key=session.id), so the close below is
                // a no-op. Keep it for the rare same-id-success edge.
                setDiscardConfirm(null)
              } catch {
                // Failure: App.handleDiscard already toasted the error.
                // Reopen the dialog so the user can retry or cancel.
                setDiscardConfirm((prev) => prev && { ...prev, busy: false })
              }
            }}
            onCancel={() => { if (!discardConfirm.busy) setDiscardConfirm(null) }}
          />
        )}
        {rewindConfirm && (
          <ConfirmDialog
            title={tChat('rewind.title')}
            message={
              <>
                <p>{tChat('rewind.body')}</p>
                {rewindConfirm.dryError && (
                  <p className="confirm-dialog-hint">
                    {tChat('rewind.previewFailed', { error: rewindConfirm.dryError })}
                  </p>
                )}
                {!rewindConfirm.dryError && !rewindConfirm.dry && (
                  <p className="confirm-dialog-hint">{tChat('rewind.previewLoading')}</p>
                )}
                {rewindConfirm.dry && !rewindConfirm.dry.canRewind && (
                  <p className="confirm-dialog-hint">
                    {tChat('rewind.cannot', {
                      reason: rewindConfirm.dry.error ?? tChat('rewind.unknownReason'),
                    })}
                  </p>
                )}
                {rewindConfirm.dry?.canRewind && (() => {
                  const files = rewindConfirm.dry?.filesChanged ?? []
                  const ins = rewindConfirm.dry?.insertions ?? 0
                  const del = rewindConfirm.dry?.deletions ?? 0
                  return (
                    <p className="confirm-dialog-hint">
                      {files.length > 0
                        ? (
                          <>
                            {tChat.plural('rewind.affects', files.length, {
                              files: files.slice(0, 3).join(', ') + (files.length > 3 ? ', …' : ''),
                              ins,
                              del,
                            })}
                          </>
                        ) : (
                          <>{tChat('rewind.noChanges', { ins, del })}</>
                        )}
                    </p>
                  )
                })()}
                {openResource &&
                  rewindConfirm.dry?.canRewind &&
                  (rewindConfirm.dry.filesChanged?.length ?? 0) > 0 && (
                    <p className="confirm-dialog-hint">
                      {/* Opens the structured snapshot diff above the dialog. */}
                      <button
                        type="button"
                        className="btn"
                        onClick={() =>
                          openResource(
                            session.id,
                            snapshotDiffResource(session.id, rewindConfirm.messageId),
                          )
                        }
                      >
                        {tChat('rewind.viewChanges')}
                      </button>
                    </p>
                  )}
              </>
            }
            confirmLabel={tChat('rewind.confirm')}
            destructive
            busy={rewindConfirm.busy}
            confirmDisabled={session.working}
            confirmDisabledHint={
              session.working ? tChat('rewind.busyHint') : undefined
            }
            onConfirm={async () => {
              setRewindConfirm((prev) => prev && { ...prev, busy: true })
              try {
                const res = await api.post<{ rewind: RewindFilesResult }>(
                  `/sessions/${session.id}/rewind-files`,
                  { messageId: rewindConfirm.messageId },
                )
                if (res.rewind.canRewind) {
                  // skippedLinks (SDK 0.3.216) is only populated on a real
                  // run: tracked files left untouched because a symlink /
                  // hard link sat at the tracked path. Never set on the
                  // dry-run preview, so it can only appear here.
                  const skipped = res.rewind.skippedLinks ?? 0
                  toast.success(
                    skipped > 0
                      ? tRuntime.plural('chat.filesRewound', skipped, { count: skipped })
                      : tRuntime('chat.filesRewoundPlain'),
                  )
                  setRewindConfirm(null)
                } else {
                  // canRewind:false came back on the REAL run — surface the
                  // reason and refresh the preview so the dialog reflects it.
                  toast.error(
                    tRuntime('chat.rewindFailed', {
                      reason: res.rewind.error ?? tRuntime('chat.rewindFailedUnknown'),
                    }),
                  )
                  setRewindConfirm((prev) => (prev ? { ...prev, busy: false, dry: res.rewind } : prev))
                }
              } catch (err) {
                toast.error(err instanceof Error ? err.message : tRuntime('chat.rewindFailedUnknown'))
                setRewindConfirm((prev) => prev && { ...prev, busy: false })
              }
            }}
            onCancel={() => { if (!rewindConfirm.busy) setRewindConfirm(null) }}
          />
        )}
        </ReopenQuestionProvider>
        </SkillProvider>
        </WorkflowProvider>
      </SubagentProvider>

      {/* Bottom dock (error + composer) portaled into MessageList's
          bottom-overlay stack — same mount path as TodoChecklist / MonitorBar,
          so the frosted cards sit over the transcript and messages scroll
          behind them. (The WorkingBubble is NOT in this stack: it portals into
          the in-flow transcript footer.) */}
      {dockSlot &&
        createPortal(
          <div className="chat-dock">
            {/* Always-mounted live region — see `.error-bar-empty`. */}
            <div
              className={`error-bar${error ? '' : ' error-bar-empty'}`}
              role="alert"
              aria-live="polite"
            >
              {error != null && isSetupRequiredError(error) ? tRuntime('setup.apiKeyRequired') : error ?? ''}
            </div>
            <Composer
              composerControls={composerControls}
              composerShelf={composerShelf}
              suggestion={promptSuggestion}
              suggestions={promptSuggestions}
              input={input}
              setInput={setInput}
              sending={sending}
              disabled={composerDisabled}
              terminated={session.terminated}
              terminatedReason={session.terminatedReason}
              canRetryResume={session.canRetryResume}
              error={session.error}
              recovery={paging.recovery}
              onRetryReconcile={() => void paging.retryReconcile()}
              rebuildWaiting={rebuildWaiting}
              onDeferRebuild={() => void deferRebuild()}
              onStopBackgroundTasks={() => void stopBackgroundTasks()}
              onResume={onResume ? () => onResume(session.id) : undefined}
              onForkFromLastCompleted={
                onForkFromLastCompleted ? () => onForkFromLastCompleted(session.id) : undefined
              }
              dragOver={dragOver}
              onFilesPicked={onFilesPicked}
              onDragOver={onDragOver}
              onDragLeave={onDragLeave}
              onDrop={onDrop}
              history={history}
              onRecallImages={historyImageRecallApi}
              commands={mergedCommands}
              sessionId={session.id}
              session={session}
              onMentionClick={handleMentionClick}
              quotes={quotes}
              activeQuoteKey={visibleQuotePopover?.kind === 'edit' ? visibleQuotePopover.key : null}
              onQuoteCardClick={handleQuoteCardClick}
              onQuoteRemove={handleQuoteCardRemove}
              pastedImages={pastedImages.images}
              imagesPending={pastedImages.pending}
              files={fileDrafts.files}
              onRemoveFile={fileDrafts.removeFile}
              onRetryFile={fileDrafts.retryFile}
              onPasteImages={intakeImages}
              onPasteFiles={addDraftFiles}
              onRemovePastedImage={onRemovePastedImage}
              onAddPastedText={addPastedText}
              onAddQuote={addQuoteCard}
              quoteCandidates={quoteCandidates}
              onSend={handleSend}
              onInterrupt={handleInterrupt}
              canInterrupt={session.working}
              backgroundTasksSupported={session.taskControlSupported !== false}
              queuedCount={queuedCount}
              queuedMessages={queuedItems}
              onCancelQueuedMessage={handleCancelQueuedMessage}
              onSteerQueuedMessage={session.steeringSupported === false ? undefined : handleSteerQueuedMessage}
              focusSignal={effectiveComposerFocusSignal}
              initialSelection={initialDraftSelection}
              onRecap={recap.refresh}
              canRecap={!!session.lastTurnAt}
              snippets={snippets}
              onOpenSnippetsManager={onOpenSnippetsManager}
              onSaveCurrentAsSnippet={handleSaveCurrentAsSnippet}
              scheduled={{
                schedules: scheduled.schedules,
                now: scheduled.now,
                cancel: scheduled.cancel,
                dismiss: scheduled.dismiss,
              }}
              onSendScheduled={handleSendScheduled}
              contextOrbSlotRef={setOrbSlot}
              onOpenTasks={openTasksPanel}
              taskCount={indicatorTaskCount}
              totalTaskCount={taskCount}
              onOpenTerminal={onOpenTerminal ? openTerminal : undefined}
              terminalRunning={terminalRunning}
            />
          </div>,
          dockSlot,
        )}

      {orbSlot &&
        contextUsage != null &&
        createPortal(
          <Suspense fallback={null}>
            <ContextOrb
              usage={contextUsage}
              sessionId={session.id}
              disabled={session.terminated || !session.running}
            />
          </Suspense>,
          orbSlot,
        )}

      {/* WorkingBubble — portaled into the in-flow transcript footer slot
          (`transcriptFooter`), NOT the bottom overlay stack. The mount
          condition (and why it carries no separate `waiting` disjunct) lives
          in shouldMountWorkingBubble. */}
      {workingSlot &&
        createPortal(
          <AnimatePresence initial={false}>
            {mountWorkingBubble && (
              <BottomCardMotion key="working-bubble" fixed>
                {/* activePhase (dwelled) / thinkingTokens are
                    subscribed inside the leaf — see LiveWorkingBubble. */}
                <SessionWorkingBubble
                  sessionId={session.id}
                  dwellPhase
                  showThinkingTokens
                  active={turnActive}
                  startedAt={turnStartedAt}
                  recapping={session.compacting ?? false}
                  waiting={waiting}
                  onOpenSubagent={openAgent}
                />
              </BottomCardMotion>
            )}
          </AnimatePresence>,
          workingSlot,
        )}

      {/* Pending permission dialogs. The question dialog closes
          immediately on submit ?the parent drops it from the pending
          queue optimistically (see usePermissionChannel). */}
      {(() => {
        const pendingHead = pendingDialogPresence.value
        const pendingDialogOpen = activeVisiblePendingRequest?.id === pendingHead?.id
        if (pendingHead?.kind === 'question') {
          return (
            <QuestionDialog
              key={pendingHead.id}
              open={pendingDialogOpen}
              request={pendingHead}
              initialDraft={questionDrafts.get(pendingHead.id)}
              onDraftChange={(draft) => {
                questionDrafts.set(pendingHead.id, draft)
              }}
              onMinimize={() => minimizeQuestion(pendingHead.id)}
              onSubmit={(answers) => {
                void permissions.answerQuestion(pendingHead.id, answers)
              }}
              onClarify={(feedback) => {
                void permissions.clarifyQuestion(pendingHead.id, feedback)
              }}
              onSkipAll={() => {
                void permissions.answerQuestion(
                  pendingHead.id,
                  (pendingHead.questions ?? []).map(() => null),
                )
              }}
            />
          )
        }

        if (pendingHead?.kind === 'plan-review') {
          return (
            <PlanReviewDialog
              key={pendingHead.id}
              open={pendingDialogOpen}
              request={pendingHead}
              initialDraft={planDrafts.get(pendingHead.id)}
              onDraftChange={(draft) => {
                planDrafts.set(pendingHead.id, draft)
              }}
              onDecide={(action, feedback, annotations) => {
                void permissions.reviewPlan(
                  pendingHead.id,
                  annotations ? { action, feedback, annotations } : { action, feedback },
                )
              }}
              onMinimize={() => minimizePlan(pendingHead.id)}
            />
          )
        }

        if (pendingHead?.kind === 'permission') {
          return (
            <PermissionDialog
              key={pendingHead.id}
              open={pendingDialogOpen}
              request={pendingHead}
              onDecide={(d) => void permissions.decide(pendingHead.id, d)}
            />
          )
        }

        return null
      })()}

      {/* Pending MCP elicitation (auth) dialog. Yields to any permission/
          question dialog above — two simultaneous perm-variant overlays is
          worse UX than a short wait; when the permission dialog clears (or
          is minimized), this one appears. usePresenceValue keeps the dialog
          mounted through its exit animation when the head changes. */}
      {(() => {
        if (pendingDialogPresence.value != null) return null
        const head = elicitationPresence.value
        if (!head) return null
        return (
          <ElicitationDialog
            key={head.id}
            open={activeElicitation?.id === head.id}
            request={head}
            onDecide={(d) => void elicitations.decide(head.id, d)}
          />
        )
      })()}

      {/* Pending user dialog (refusal fallback). Yields to permission/
          question AND elicitation dialogs — last in the one-overlay-at-a-
          time chain. usePresenceValue keeps the dialog mounted through its
          exit animation when the head changes. */}
      {(() => {
        if (pendingDialogPresence.value != null) return null
        if (elicitationPresence.value != null) return null
        const head = dialogPresence.value
        if (!head) return null
        return (
          <UserDialog
            key={head.id}
            open={activeDialog?.id === head.id}
            request={head}
            onDecide={(d) => void dialogs.decide(head.id, d)}
          />
        )
      })()}

      {settingsSlot ? createPortal(
        // Docked (wide viewport): the side panel's Settings page hosts the
        // same panel. Its close button closes that page tab.
        <Suspense fallback={null}>
          <ErrorBoundary resetKey={session.id}>
            {renderSettingsPanel(() => closeDockedPage('settings'))}
          </ErrorBoundary>
        </Suspense>,
        settingsSlot,
      ) : (
      <Overlay
        variant="settings"
        ariaLabel={tChat('panel.settingsAria')}
        open={settingsOpen}
        onClose={() => onCloseSettings?.()}
        renderCard={false}
        trapRefTarget="backdrop"
        focusEscapeSelector=".chat-panel"
        keepMounted={settingsEverOpened}
      >
        {settingsEverOpened && (
          <Suspense fallback={null}>
            {/* Contain a crashed settings tab inside the overlay; resetKey
                (not the legacy children heuristic) so a chat re-render can't
                retry the crashed subtree. */}
            <ErrorBoundary resetKey={session.id}>
            {renderSettingsPanel(() => onCloseSettings?.())}
            </ErrorBoundary>
          </Suspense>
        )}
      </Overlay>
      )}

      <Overlay
        variant="git"
        ariaLabel={tChat('panel.pluginAria')}
        open={!!pluginPanel}
        onClose={() => onClosePluginPanel?.()}
        renderCard={false}
        trapRefTarget="backdrop"
        focusEscapeSelector=".chat-panel"
      >
        {pluginPanel && (
          <PluginSurfaceBoundary pluginId={pluginPanel.pluginId}>
            <PluginPanelHost
              pluginId={pluginPanel.pluginId}
              panelId={pluginPanel.panelId}
              sessionId={session.id}
              cwd={session.cwd}
              pluginSettings={session.pluginSettings}
              settingsEditable={pluginSettingsEditable}
              onClose={() => onClosePluginPanel?.()}
              services={pluginPanelServices}
            />
          </PluginSurfaceBoundary>
        )}
      </Overlay>

      {/* Embedded terminal — keep-alive. Mounted once after first open and
          kept mounted (the Overlay's keepMounted hides the backdrop via
          .terminal-overlay.hidden when closed), so the xterm body inside never
          remounts on open/close and the channel subscription stays live. The
          body unmounts only when this Chat unmounts (panel cache eviction). */}
      {terminalEverOpened && (terminalSlot ? createPortal(
        // Docked: the side panel's Terminal page. Its slot lives while the
        // tab is open (shown or not), so the xterm survives page switches;
        // `open` is whether the page is on screen. × closes the page tab.
        <Suspense fallback={null}>
          <TerminalOverlay
            sessionId={session.id}
            open={terminalShown}
            onClose={() => closeDockedPage('terminal')}
            supported={terminalSupported}
            channel={terminalChannel}
            docked
          />
        </Suspense>,
        terminalSlot,
      ) : (
        <Suspense fallback={null}>
          <TerminalOverlay
            sessionId={session.id}
            open={!!terminalOpen}
            onClose={() => onCloseTerminal?.()}
            supported={terminalSupported}
            channel={terminalChannel}
          />
        </Suspense>
      ))}

      {/* Docked Git page: the built-in workbench, mounted into the side
          panel's slot. */}
      {gitSlot && createPortal(
        // The Worktree segment appears while the agent works in an isolated
        // worktree — the docked entry to WorktreeChanges.
        <GitPage
          sessionId={session.id}
          worktree={worktreeView ?? null}
          segment={gitSegment ?? 'repo'}
          onSegmentChange={onGitSegmentChange ?? ignoreGitSegment}
        >
          <Suspense fallback={null}>
            <GitPanel
              sessionId={session.id}
              cwd={session.cwd}
              status={gitStatus.data}
              loading={gitStatus.loading}
              error={gitStatus.error}
              onRefresh={gitStatus.refresh}
              onClose={() => closeDockedPage('git')}
              docked
            />
          </Suspense>
        </GitPage>,
        gitSlot,
      )}

      {/* Docked plugin pages: every enabled plugin's `session.side` panel
          whose page tab is open, portaled into its dock slot. */}
      {dockSlotsEnabled && (
        <PluginSidePages
          sessionId={session.id}
          cwd={session.cwd}
          pluginSettings={session.pluginSettings}
          settingsEditable={pluginSettingsEditable}
          services={pluginPanelServices}
          enabled={dockSlotsEnabled}
        />
      )}

      {/* Worktree-changes overlay — the agent-isolated worktree diff view.
          Self-contained (renders its own `git`-variant Overlay), so it's
          mounted directly here inside .chat, giving it the same body-only
          footprint as the Git overlay above rather than covering the whole
          panel incl. the header. Data is precomputed by ChatPanel. The
          overlay is the no-dock fallback for the composer shelf's worktree
          branch readout (ChatPanel -> onOpenWorktree). */}
      {worktreeOpen && worktreeView && (
        <Suspense fallback={null}>
          <WorktreeChanges
            sessionId={session.id}
            cwd={worktreeView.cwd}
            branchName={worktreeView.branchName}
            baseRef={worktreeView.baseRef}
            displayName={worktreeView.displayName}
            onClose={() => onCloseWorktree?.()}
          />
        </Suspense>
      )}

      {tasksSlot ? createPortal(
        <Suspense fallback={null}>
          <ErrorBoundary resetKey={session.id}>
            {renderTasksPanel(() => closeDockedPage('tasks'))}
          </ErrorBoundary>
        </Suspense>,
        tasksSlot,
      ) : (
      <Overlay
        variant="tasks"
        ariaLabel={tChat('panel.tasksAria')}
        open={tasksPanelOpen}
        onClose={() => onCloseTasksPanel?.()}
        renderCard={false}
        trapRefTarget="backdrop"
        focusEscapeSelector=".chat-panel"
      >
        <Suspense fallback={null}>
          <ErrorBoundary resetKey={session.id}>
          {renderTasksPanel(() => onCloseTasksPanel?.())}
          </ErrorBoundary>
        </Suspense>
      </Overlay>
      )}

      {searchSlot ? createPortal(
        renderSearchPanel(() => closeDockedPage('search')),
        searchSlot,
      ) : (
      <Overlay
        variant="search"
        ariaLabel={tChat('panel.searchAria')}
        open={searchOpen}
        onClose={() => onCloseSearch()}
        renderCard={false}
        trapRefTarget="backdrop"
        focusEscapeSelector=".chat-panel"
      >
        {renderSearchPanel(() => onCloseSearch())}
      </Overlay>
      )}

      {/* Question preview (variant="panel"): a read-only snapshot around an
          outline row, loaded or not. Column-scoped like the settings/git
          overlays; Esc or the backdrop dismisses it. */}
      {outlinePreviewPresence.value && (
        <Overlay
          variant="panel"
          ariaLabel={tChat('panel.questionPreviewAria')}
          open={!outlinePreviewPresence.isExiting}
          onClose={() => setOutlinePreviewUuid(null)}
        >
          {outlinePreviewTarget && (
            <SessionSearchPreview
              sessionId={session.id}
              ariaLabel={tChat('panel.questionPreviewAria')}
              backLabel={tChat('panel.closePreview')}
              target={outlinePreviewTarget}
              cwd={session.cwd}
              transcriptDetail={effectiveTranscriptDetail}
              onBack={() => setOutlinePreviewUuid(null)}
            />
          )}
        </Overlay>
      )}

      {/* In-panel resume picker (variant="panel"). Column-scoped overlay
          mirroring the Settings/Git overlays: only covers this chat panel,
          not the whole app. The chosen session replaces THIS panel's slot
          via onResumeIntoPanel. The global / empty-state flow (no focused
          panel) uses the App-root modal instead, so this only mounts when
          this panel is the explicit target. */}
      {resumePresence.shouldRender && (
        <Suspense fallback={null}>
          <ResumeSessionDialog
            variant="panel"
            open={!!resumeOpen}
            defaultCwd={session.cwd}
            onResume={(id) => onResumeIntoPanel?.(id, session.id)}
            onCancel={() => onCloseResume?.()}
          />
        </Suspense>
      )}

      {/* In-panel input-history browser (Mod+Shift+H). Column-scoped overlay:
          only covers this chat panel, not the whole app. App gates `historyOpen`
          on the focused panel, so only one panel mounts it at a time. A selected
          entry is injected into THIS panel's composer via handleHistorySelect.
          Gated on historyPresence (not historyOpen directly) so the panel stays
          mounted through PanelOverlay's exit animation. */}
      {historyPresence.shouldRender && (
        <Suspense fallback={null}>
          <InputHistoryPanel
            open={!!historyOpen}
            currentSessionId={session.id}
            onSelect={handleHistorySelect}
            onClose={() => onCloseHistory?.()}
          />
        </Suspense>
      )}

      {/* Top-anchored overlay stack — non-modal, dismissible. Holds the
          session recap (when open) and the pinned "current question" header
          (when the user message of the turn in view has scrolled out of the
          viewport), stacked vertically: recap on top, pinned question
          beneath. The stack carries the absolute positioning + a 45%
          max-height cap (resolves against .chat's definite height), so
          RecapWindow drops its own absolute positioning and becomes a flex
          child; its body already scrolls, so the cap distributes gracefully
          when both children are present. `pointer-events:none` on the stack
          lets clicks fall through to the transcript where neither child is;
          each child re-enables pointer-events. */}
      <div className="chat-top-stack">
        <AnimatePresence>
          {/* Mount policy — including the scroll legs that hide the card at
              the transcript's true top (all history loaded AND no user
              message above the viewport) — lives in utils/recap-visibility.
              The trailing `session.recap` leg is not policy: it narrows the
              prop type for RecapWindow (the predicate takes a boolean). */}
          {shouldMountRecapWindow({
            recapOpen: !!recapOpen,
            searchOpen: false,
            hasRecap: session.recap != null,
            hasOlder: hasOlder,
            hasPinnedUserMessage,
          }) && session.recap && (
            <Suspense key="recap" fallback={null}>
              <RecapWindow
                recap={session.recap}
                clearing={effectiveClearing}
                onClose={() => onCloseRecap?.()}
                onRetry={recap.refresh}
              />
            </Suspense>
          )}
          {effectiveShowPinned && hasPinnedUserMessage && (
            <PinnedUserMessageHeader
              key="pinned"
              store={pinnedStore}
              clearing={effectiveClearing}
              userMessages={pinnedMessageRows}
              omittedCount={outline?.omittedCount ?? 0}
              onPreview={(uuid) => setOutlinePreviewUuid(uuid)}
              onJump={(row) => void handleOutlineJump(row)}
              jumpingUuid={paging.jump?.uuid ?? null}
              jumpLoaded={paging.jump?.loaded ?? null}
              jumpError={outlineJumpError}
              onJumpTo={(id) => {
                const msg = userMessages.find((m) => m.id === id)
                if (msg) scrollNavRef.current?.to(msg.index)
              }}
              onClick={() => scrollNavRef.current?.prev()}
            />
          )}
        </AnimatePresence>
        {/* Older-history paging float (loading / failure-with-retry). A flex
            sibling — NOT inside AnimatePresence — so it stacks beneath the
            recap and pinned-question cards instead of overlapping them, and
            skips their exit animations. Hidden unless a page is loading or
            the last page failed. */}
        <OlderHistoryFloat
          loading={paging.loadingOlder}
          error={paging.olderError}
          onRetry={paging.loadOlder}
        />
      </div>

      {subagentStack.length > 0 && (
        <SubagentProvider value={subagentCtxValue}>
        {/* A skill can be called from inside a subagent (or from inside another
            skill's fork), so the drill-in has to be reachable from the overlay
            too — otherwise a nested fork is unreachable for the same reason the
            top-level one was. `open` pushes onto this same stack. */}
        <SkillProvider value={skillCtxValue}>
          <Suspense fallback={null}>
            <SubagentOverlay
              stack={subagentStack}
              sessionId={session.id}
              cwd={session.cwd}
              transcriptDetail={effectiveTranscriptDetail}
              visible={panelVisible !== false}
              items={items}
              index={overlayIndex}
              onClose={closeSubagent}
              onPop={popSubagent}
              onDismiss={overlayTopIsSkill ? undefined : dismissSubagent}
              isExiting={subagentClosing}
              transitionDirection={subagentTransitionDirection}
              onExited={handleSubagentExited}
              toolStatus={toolStatus}
              toolResults={toolResults}
              planStatus={planStatus}
              planContent={planContent}
              questionAnswers={questionAnswers}
              onBackgroundTool={backgroundToolAction}
            />
          </Suspense>
        </SkillProvider>
        </SubagentProvider>
      )}

      {/* Workflow overlay — two-column phase tree + messages. Rendered when a
          Workflow card's open() fired. The record is read from the workflow
          index; if it has vanished (session reset / fork) we close the overlay
          rather than render a null panel (mirrors SubagentOverlay's guard). */}
      {workflowOpenId && workflowCtxValue.index.get(workflowOpenId) && (
        <SubagentProvider value={subagentCtxValue}>
          <WorkflowProvider value={workflowCtxValue}>
          <SkillProvider value={skillCtxValue}>
            <Suspense fallback={null}>
              <WorkflowOverlay
                sessionId={session.id}
                record={workflowCtxValue.index.get(workflowOpenId)!}
                items={items}
                transcriptDetail={effectiveTranscriptDetail}
                onClose={closeWorkflow}
                isExiting={workflowClosing}
                onExited={handleWorkflowExited}
                toolStatus={toolStatus}
                toolResults={toolResults}
                planStatus={planStatus}
                planContent={planContent}
                questionAnswers={questionAnswers}
              />
            </Suspense>
          </SkillProvider>
          </WorkflowProvider>
        </SubagentProvider>
      )}
      {/* Per-session resource preview (portal modal). Always mounted so the
          host can collapse a latched `expanded` when this panel is hidden
          (keep-alive cache / session switch); it renders itself only when
          visible. */}
      <ResourceModal sessionId={session.id} cwd={session.cwd} transcriptDetail={effectiveTranscriptDetail} visible={panelVisible !== false} />
    </div>
  )
})
