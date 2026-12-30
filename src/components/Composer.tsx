// Chat composer: rich-text editor + attachments + send/interrupt buttons.
//
// Pure UI — all side-effecting bits (upload, send, interrupt, history
// persistence) are passed in. The keyboard handling is deliberately
// terminal-ish: Enter sends, Shift+Enter / Ctrl+Enter newlines, Ctrl/Cmd+P/N walks
// history, bare ↑/↓ walks history only at the text edge so multi-line
// drafts stay editable.

import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { InputHistoryApi } from '../hooks/useInputHistory'
import { toPersistedImage, type PersistedImage } from '../state/inputHistoryImages'
import type { HistoryImageRecallApi } from '../hooks/useHistoryImageRecall'
import type { ComposerSnippet, ComposerSnippetsApi } from '../hooks/useComposerSnippets'
import { useToast } from '../hooks/useToast'
import { useT } from '../i18n/useT'
import { writeClipboard } from '../hooks/useCopy'
import { usePastedTextEditing } from '../hooks/usePastedTextEditing'
import { formatQuoteRef, substituteQuoteRefs } from '../utils/pastedText'
import { formatQuoteText } from '../utils/quote-text'
import { ComposerImagePreviews } from './ComposerImagePreviews'
import { ComposerFilePreviews } from './ComposerFilePreviews'
import type { DraftFile } from '../hooks/useFileDrafts'
import { selectionOffsets, placeCaretIn, pasteAtCaret } from './richPromptApi'
import { RichPromptInput, type RichPromptHandle } from './RichPromptInput'
import { AnimatedCollapse } from './AnimatedCollapse'
import { PromptSuggestions } from './PromptSuggestions'
import type { PastedImage, SlashCommand, SessionInfo } from '../types'
import { CommandPicker } from './CommandPicker'
import { atWordBefore } from './richPromptCaret'
import { formatFileMention } from '../../shared/file-mention'
import { openDrillMention, formatScheduledRelative, formatScheduledExact } from './composer-helpers'
import { formatSessionMention } from '../../shared/session-mention'
import { URL_MENTION_PREFIX, isUrlMentionWord } from '../../shared/url-mention'
import { formatActionMention } from '../../shared/mention-actions'
import { formatPluginMention } from '../../shared/app-plugins/mention-sources'
import { api } from '../hooks/useApi'
import { useMentionCatalog } from '../hooks/useMentionCatalog'
import { useMentionSources } from '../hooks/useMentionSources'
import { useMentionSourceCandidates } from '../hooks/useMentionSourceCandidates'
import type { AtPickerRow } from './at-picker-rows'
import { sessionAtRow } from './at-picker-session-row'
import type { QuoteCandidate } from './quote-candidates'
import { useFileSearch, type FileSearchResult } from '../hooks/useFileSearch'
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import { Markdown } from './Markdown'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useCountUp } from '../hooks/useCountUp'
import { IconPaperclip, IconX, IconScissors, IconCopy, IconDownload, IconPencil, IconSettings, IconArrowUp, IconSquare, IconLoader, IconFileText, IconClock, IconAlertTriangle, IconListTodo, IconTerminal } from './icons/ToolIcons'
import type { ScheduledSendsApi } from '../hooks/useScheduledSends'
import type { TranscriptRecovery } from '../session-sync/session-synchronizer'
import type { RebuildWaitingState, TranscriptItem } from '../session-store/types'
import { QueuedMessages } from './QueuedMessages'
import { PANEL_SELECTOR } from '../theme'
import { SchedulePicker } from './SchedulePicker'
import { HoverHint } from './HoverHint'
import { PluginContributionSlot } from '../app-plugins/PluginContributionSlot'
import { FileInput } from './ui/FormControls'

// Mouse-wheel history navigation tuning. A single wheel notch fires several
// wheel events totalling ~100px of deltaY; accumulate across events and gate
// on time so one notch / trackpad swipe steps exactly one history entry.
const WHEEL_STEP_PX = 80 // accumulated px (deltaMode-normalized) to step once
const WHEEL_STEP_MS = 120 // min ms between history steps
const WHEEL_ACCUM_TTL = WHEEL_STEP_MS * 4 // a pause longer than this discards stale accumulated delta

/** Stable empty batch for hosts that never wire prompt suggestions, so the
 *  memoized strip's props keep their identity. */
const NO_SUGGESTIONS: readonly string[] = []

// The @file/@folder menu is a lazy chunk so the startup bundle never carries it.
const FilePicker = lazy(() => import('./FilePicker'))



interface Props {
  input: string
  setInput: (v: string) => void
  sending: boolean
  disabled: boolean
  /** True when the session has permanently ended (terminated). Shows a
   *  "session ended" message instead of the disabled textarea. */
  terminated?: boolean
  /** Why the session terminated (shown below the ended message). */
  terminatedReason?: string
  /** True when terminated with a transient reason (crash / query error) —
   *  recoverable. Renders a Resume / Fork-from-last-completed choice banner
   *  instead of the dead-end "session ended" text, so the user decides. */
  canRetryResume?: boolean
  /** Crash detail, shown in the choice banner when present. */
  error?: string
  /** Retry the session in place (resume). Only wired when canRetryResume. */
  onResume?: () => void
  /** Fork from the last completed turn (replacesSource). Only wired when
   *  canRetryResume. */
  onForkFromLastCompleted?: () => void
  /** Transcript recovery state (spec §10): degraded renders a Retry rebuild
   *  banner (input disabled by the host); blocked renders a passive notice
   *  (capable tabs keep working on the old generation). */
  recovery?: TranscriptRecovery | null
  /** Retry the transcript rebuild (POST /transcript/reconcile). Wired when
   *  recovery is degraded. */
  onRetryReconcile?: () => void
  /** Actionable rebuild-waiting status (spec §8.1): a pending rebuild is blocked
   *  long-term (background task / plugin invocation / turn / client-upgrade).
   *  Renders a banner above the editor with task-stop / Retry / defer actions.
   *  Null when no rebuild is waiting. */
  rebuildWaiting?: RebuildWaitingState | null
  /** Defer the pending rebuild (POST /transcript/defer-rebuild): restore
   *  admission, pause auto-scheduling, retain the payload. Wired with the
   *  rebuild-waiting banner's Defer button. */
  onDeferRebuild?: () => void
  /** Stop the session's running background tasks (the rebuild-waiting banner's
   *  task-stop action). Wired only when a background-task blocker is present. */
  onStopBackgroundTasks?: () => void
  dragOver: boolean
  onFilesPicked: (files: File[]) => void
  onDragOver: (e: React.DragEvent) => void
  onDragLeave: (e: React.DragEvent) => void
  onDrop: (e: React.DragEvent) => void

  history: InputHistoryApi
  /** History-recall image hand-off. Called on every history step:
   *  `recallEntry(id)` — a history entry is shown (null id = text-only entry,
   *  clears); `restoreDraft(stash)` — the live draft is shown again, restore
   *  the images stashed on browse entry. Optional so hosts/tests without the
   *  wiring skip it. */
  onRecallImages?: HistoryImageRecallApi
  /** Slash commands from the SDK, fetched by the parent. */
  commands?: SlashCommand[]
  /** Session whose cwd the @file/@folder picker searches. The @ trigger is
   *  inert without it (search is session-scoped); hosts that don't wire it keep
   *  the slash picker only. */
  sessionId?: string
  /** The active session, for plugin commands contributed to `chat.composer`
   *  (session-scoped `when` keys + session command context). Optional so the
   *  standalone composer tests keep working without a registry. */
  session?: SessionInfo
  /** Click on a settled @file/@folder mention chip in the editor. The host
   *  resolves the path against the session cwd and opens the resource
   *  preview; unwired hosts keep chips inert. */
  onMentionClick?: (mention: { path: string; dir: boolean }) => void
  /** Registers the select-to-quote insert capability with the host (Chat).
   *  Called with a function that inserts a quoted passage as a composer chip
   *  at the caret, and with null on unmount. The host's floating Quote toolbar
   *  invokes it; unwired hosts simply never register. */
  registerQuoteInsert?: (insert: ((text: string, comment?: string) => void) | null) => void
  /** Registers the whole-chip quote removal capability (the comment popover's
   *  Delete): removes the `[Quote #N]` chip with the given side-map id. */
  registerQuoteRemove?: (remove: ((id: number) => void) | null) => void
  /** Pending pasted images to send inline. */
  pastedImages: PastedImage[]
  /** True while at least one image is still being decoded. Sending and
   *  scheduling wait for it so a turn cannot race past an in-flight batch. */
  imagesPending: boolean
  /** Uploaded non-image drafts (chips above the editor). */
  files: readonly DraftFile[]
  onRemoveFile: (key: string) => void
  onRetryFile: (key: string) => void
  onPasteImages: (files: readonly File[]) => void | Promise<void>
  /** Non-image clipboard files (PDF, archive, unsupported raster image…). */
  onPasteFiles: (files: readonly File[]) => void | Promise<void>
  onRemovePastedImage: (id: string) => void
  /** Store a collapsed paste's full text and return the id its
   *  `[Pasted text #N]` reference should carry. Nothing else sees the body
   *  until the message is sent, when the parent expands the reference. */
  onAddPastedText: (content: string) => number
  /** Store a formatted blockquote run and return the id its `[Quote #N]`
   *  reference should carry. Same send-time expansion as pastes. */
  onAddQuote?: (content: string, comment?: string) => number
  /** Resolve a quote id to its stored run, for the chip's excerpt display. */
  quoteContentOf?: (id: number) => string | undefined
  /** Resolve a quote id to its stored comment (chip indicator + copy). */
  quoteCommentOf?: (id: number) => string | undefined
  /** Bumped when a quote comment edit changes the side map (chip rebuild). */
  quoteRevision?: number
  /** Click on a composer quote chip: the host opens the comment popover. */
  onQuoteChipClick?: (id: number, trigger: HTMLElement) => void
  /** Quotable passages from this session's transcript, newest first. The host
   *  derives them from its own store; the picker only filters and splices the
   *  chosen one through the same quote side map select-to-quote uses (no
   *  resolver). Omitted or empty hides the Quotes group. */
  quoteCandidates?: readonly QuoteCandidate[]
  onSend: () => void
  onInterrupt: () => void
  /** True only while there's an outstanding turn the server can interrupt.
   *  When no turn is in flight, Interrupt is a no-op, and leaving the
   *  button active just confuses users. */
  canInterrupt: boolean
  /** False when the session provider cannot background in-flight tasks. */
  backgroundTasksSupported?: boolean
  /** Top-level user turns queued behind the in-flight turn. When > 0, the
   *  interrupt the parent fires also withdraws them (cancelQueued) — the
   *  tooltip says so instead of leaving the queued messages' fate ambiguous. */
  queuedCount?: number
  /** Queued-not-published prompts (store `queuedItems`), rendered as dock
   *  cards above the editor instead of transcript bubbles. Acked cards carry
   *  a × (onCancelQueuedMessage); Stop's cancelQueued remains the whole-set
   *  affordance. */
  queuedMessages?: TranscriptItem[]
  /** Withdraw ONE acked-queued prompt by server uuid (the dock card's ×). */
  onCancelQueuedMessage?: (uuid: string) => void
  /** Promote ONE acked-queued prompt into the running turn (the dock card's
   *  steer action). Hidden when the session's provider cannot steer. */
  onSteerQueuedMessage?: (uuid: string) => void
  /** Bump this number whenever the parent wants the textarea refocused
   *  (e.g. after a successful send, where the click on the Send button
   *  would otherwise leave focus on the button). */
  focusSignal?: number
  /** One-shot initial selection applied after the mount focus — e.g. the
   *  example request after a prefilled `/automation ` draft, so typing
   *  replaces it immediately. Stable for the component's lifetime. */
  initialSelection?: { start: number; end: number } | null
  /** Trigger an on-demand session recap. Surfaced as a "Generate recap"
   *  item in the textarea's right-click menu. Disabled when canRecap is
   *  false (e.g. session has never completed a turn). */
  onRecap?: () => void
  canRecap?: boolean

  /** Snippets state + CRUD api. Owned by the parent (Chat) so the manager
   *  + save dialogs can render at panel level instead of being squeezed
   *  into the composer strip. */
  snippets: ComposerSnippetsApi
  /** Open the snippets manager dialog. Parent controls the visibility
   *  state and renders the dialog at panel level. */
  onOpenSnippetsManager: () => void
  /** Capture the current composer text and ask the parent to prompt
   *  for a label. Only called when the input is non-empty. */
  onSaveCurrentAsSnippet: (content: string) => void

  /** Predicted next-user-prompt from the SDK (`promptSuggestions`). Shown
   *  as the placeholder while the input is empty; a bare Tab fills the
   *  input with it. Replaces the old above-composer chip. */
  suggestion?: string | null
  /** The whole batch behind `suggestion`, best first. A real batch (2+) is
   *  offered as a chip strip above the card; one entry renders nothing new
   *  (the placeholder already is that candidate). */
  suggestions?: readonly string[]

  /** Subset of ScheduledSendsApi the pure-UI Composer needs to render chips
   *  and cancel/dismiss them. schedule()/hasPending stay in Chat. */
  scheduled?: Pick<ScheduledSendsApi, 'schedules' | 'now' | 'cancel' | 'dismiss'>
  /** Called when the user picks a fire-at time from the schedule popover. */
  onSendScheduled?: (fireAtMs: number) => void

  /** Session-level setting chips rendered between the attachment controls and
   *  the flexible spacer. Optional for hosts without a session header. */
  composerControls?: ReactNode
  /** Directory + model pickers on the shelf below the input card. Kept as a
   *  slot so their state and API commits remain owned by the host. */
  composerShelf?: ReactNode

  /** Slot for the ContextOrb, portaled in by the host. Usage frames change
   *  identity every WS tick — keeping the orb outside Composer's props is
   *  what lets React.memo skip re-rendering the rich editor on each one. */
  contextOrbSlotRef?: (el: HTMLSpanElement | null) => void

  /** Opens the Tasks overlay. Wiring this also mounts the tasks button in
   *  the composer bar; leave it undefined and the button stays hidden (for
   *  hosts that don't own a Tasks overlay — today every Composer host does,
   *  but the prop stays optional so a future host isn't forced to). */
  onOpenTasks?: () => void
  /** The single indicator count — non-terminal tasks minus ambient /
   *  skipTranscript housekeeping (`useSessionTaskCounts().indicator`). Drives
   *  the digit; the TasksPanel header renders the same selector value, so the
   *  two surfaces cannot disagree. */
  taskCount?: number
  /** Every non-terminal task, ambient included (`useSessionTaskCounts().all`).
   *  Decides lit vs dim: 0 total dims the icon (panel still reachable — it
   *  also lists terminal history); ambient-only lights the icon without a
   *  digit. Deliberately NOT the old pill's muted treatment: the pill sat in
   *  the working bar where a lit marker claimed ACTIVITY, while this button
   *  is a panel entry — "lit" only means the panel has live rows to show. */
  totalTaskCount?: number

  /** Opens this panel's terminal overlay. The terminal button mounts only
   *  when this AND terminalRunning are set — a running shell is the only
   *  state with something to show, so idle/exited panels carry no button. */
  onOpenTerminal?: () => void
  /** The session's terminal slot holds a live shell (SessionInfo's
   *  terminalRunning lifecycle fact — broadcast on terminal transitions
   *  only, never output churn; works without a terminal subscription). */
  terminalRunning?: boolean
}

const TERMINATED_REASON_KEYS = {
  query_error: 'composer.reason.queryError',
  query_ended: 'composer.reason.queryEnded',
  process_killed: 'composer.reason.processKilled',
  process_exited: 'composer.reason.processExited',
  spawn_failed: 'composer.reason.spawnFailed',
  init_stuck: 'composer.reason.initStuck',
  stuck: 'composer.reason.stuck',
  deleted: 'composer.reason.deleted',
  transcript_missing: 'composer.reason.transcriptMissing',
  no_data: 'composer.reason.noData',
  crash_recovered_fork: 'composer.reason.crashRecoveredFork',
} as const

export const Composer = memo(function Composer({
  input,
  setInput,
  sending,
  disabled,
  terminated,
  terminatedReason,
  canRetryResume,
  error,
  onResume,
  onForkFromLastCompleted,
  recovery,
  onRetryReconcile,
  rebuildWaiting,
  onDeferRebuild,
  onStopBackgroundTasks,
  dragOver,
  onFilesPicked,
  onDragOver,
  onDragLeave,
  onDrop,
  history,
  onRecallImages,
  commands,
  sessionId,
  session,
  onMentionClick,
  registerQuoteInsert,
  registerQuoteRemove,
  pastedImages,
  imagesPending,
  files,
  onRemoveFile,
  onRetryFile,
  onPasteFiles,
  onPasteImages,
  onRemovePastedImage,
  onAddPastedText,
  onAddQuote,
  quoteContentOf,
  quoteCommentOf,
  quoteRevision,
  onQuoteChipClick,
  quoteCandidates = [],
  onSend,
  onInterrupt,
  canInterrupt,
  backgroundTasksSupported = true,
  queuedCount,
  queuedMessages = [],
  onCancelQueuedMessage,
  onSteerQueuedMessage,
  focusSignal,
  initialSelection,
  onRecap,
  canRecap,
  snippets,
  onOpenSnippetsManager,
  onSaveCurrentAsSnippet,
  suggestion,
  suggestions = NO_SUGGESTIONS,
  scheduled,
  onSendScheduled,
  composerControls,
  composerShelf,
  contextOrbSlotRef,
  onOpenTasks,
  taskCount,
  totalTaskCount,
  onOpenTerminal,
  terminalRunning,
}: Props) {
  const t = useT('chat')
  // RichPromptInput monkey-patches the RichPromptHandle methods onto this
  // div in a useLayoutEffect (deps: [value, ref, onChange]).  The ref's
  // type already carries the `& RichPromptHandle` intersection, so the
  // `as unknown as RichPromptHandle | null` casts below are safe narrowing
  // no-ops — they document that the methods are attached dynamically.
  const editorRef = useRef<HTMLDivElement & RichPromptHandle>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  /** Character offset of the caret in the editor. */
  const getCaretOffset = (): number => {
    const el = editorRef.current
    if (!el) return 0
    const sel = el.ownerDocument.getSelection()
    if (!sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) return 0
    const offsets = (el as unknown as RichPromptHandle).selectionOffsets()
    return offsets?.start ?? 0
  }
  /** Interrupt-button suffix naming the queued turns the Stop click will
   *  withdraw — interpolated into both the tooltip and the aria-label so the
   *  pluralization can't drift between them. Empty when nothing is queued. */
  const queueNote = queuedCount
    ? ` ${t.plural('composer.queueNote', queuedCount)}`
    : ''

  // ── Tasks button (TasksPanel entry) ─────────────────────────────
  //
  // Moved here from WorkingBubble, whose pill was the only entry to the
  // Tasks overlay but vanished with the working bar. The composer button is
  // always mounted (when wired), so the panel is reachable while idle too.
  // Digit semantics match the old pill: the count is the indicator count,
  // never ambient housekeeping. Visuals deliberately differ on ambient-only
  // (lit here, muted on the pill): the pill sat in the working bar where a
  // lit marker claimed ACTIVITY; this button is a panel entry — lit only
  // means the panel has live rows. Zero tasks dims the icon without hiding
  // the button.
  const tasksIndicator = taskCount ?? 0
  const tasksTotal = Math.max(totalTaskCount ?? tasksIndicator, tasksIndicator)
  const tasksIdle = tasksTotal === 0
  const tasksAmbientOnly = tasksIndicator === 0 && tasksTotal > 0
  // Glide the digit so a burst of task starts/ends reads as a count ticking
  // rather than strobing — same treatment the working-bar pill had.
  const countTasks = Math.round(useCountUp(tasksIndicator, 300))
  // The tween eases from the PREVIOUS value, so on the first task start the
  // rounded glide still reads 0 for the first ~60ms of the 300ms ramp while
  // the digit is already mounted — clamp the displayed value to ≥1 whenever
  // tasks exist: the digit may never contradict the lit state.
  const shownCount = Math.max(1, countTasks)
  const tasksLabel = tasksIdle
    ? t('composer.tasks.label')
    : tasksAmbientOnly
      ? t.plural('composer.tasks.housekeeping', tasksTotal)
      : t.plural('composer.tasks.running', tasksIndicator)
  const tasksTitle = tasksIdle
    ? t('composer.tasks.open')
    : tasksAmbientOnly
      ? t.plural('composer.tasks.housekeepingTitle', tasksTotal)
      : t.plural('composer.tasks.runningTitle', tasksIndicator)

  // ── Right-click context menu state ─────────────────────────────
  //
  // The editor's native context menu is replaced with our own so we can
  // mix application-level actions (recap, snippets) with the standard
  // edit operations. Because clicking a menu item moves focus off the
  // editor, we snapshot the selection at the moment of right-click —
  // every Cut / Copy / Paste / Insert action references THAT range, not
  // whatever the editor reports later.
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null)
  const [savedSelection, setSavedSelection] = useState<{ start: number; end: number }>({ start: 0, end: 0 })
  // Clipboard hint failures (cut/copy/paste from the context menu) now
  // surface as global toasts instead of an inline footer.
  const toast = useToast()
  const tRuntime = useT('runtime')
  const tStatus = useT('status')

  // ---- Slash command picker state ----
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerQuery, setPickerQuery] = useState('')
  const [pickerIndex, setPickerIndex] = useState(0)

  // ---- @ file/folder picker state (parallel to the slash block) ----
  const [atPickerOpen, setAtPickerOpen] = useState(false)
  const [atQuery, setAtQuery] = useState('')
  /** The forming word is an open quoted span (`@"…`): restricts to files unless
   *  it is a trailing-slash drill, and drives the drill string's quoting. */
  const [atQuoted, setAtQuoted] = useState(false)
  const [atIndex, setAtIndex] = useState(0)
  /** The query at the last Esc/Shift+Tab dismissal. The picker stays closed
   *  while the query equals this (no flicker on caret restore); the first
   *  different query clears it and reopens. Null = not dismissed. */
  const atDismissedQueryRef = useRef<string | null>(null)
  /** `!` bash mode is active when the input starts with `!`. Driven from
   *  input (not a separate setter) so paste/undo/programmatic edits stay in
   *  sync. While active: a mode indicator shows, slash-command autocomplete
   *  is suppressed, and the placeholder switches. */
  const bashMode = input.startsWith('!')
  /** `!!` prefix → shared mode: output is injected into the SDK transcript so
   *  the model sees it (triggers a model turn). Plain `!` is local-only. */
  const sharedMode = input.startsWith('!!')

  // ── Expanded mode (Alt+Enter) ──────────────────────────────────
  // Enlarges the textarea (max-height 180px → 70vh) and shows an Edit/Preview
  // toggle above it. Preview renders the current input as Markdown.
  const [expanded, setExpanded] = useState(false)
  const [previewMode, setPreviewMode] = useState(false)
  const setPreviewOs = useOverlayScrollbar({ autoHide: 'leave' })

  /** Filter commands by prefix match against name + aliases. */
  const filteredCommands = useMemo(() => {
    if (!commands) return []
    if (!pickerQuery) return commands
    const q = pickerQuery.toLowerCase()
    return commands.filter(
      (c) =>
        c.name.toLowerCase().startsWith(q) ||
        c.aliases?.some((a) => a.toLowerCase().startsWith(q)),
    )
  }, [commands, pickerQuery])

  /** Replace the current "/xxx" token with the confirmed command name. */
  const confirmPicker = useCallback(() => {
    const cmd = filteredCommands[pickerIndex]
    if (!cmd) return
    // RichPromptHandle.replaceSlashWord does the splice and caret restore.
    const h = editorRef.current as unknown as RichPromptHandle | null
    if (!h) return
    h.replaceSlashWord('/' + cmd.name + ' ')
    setPickerOpen(false)
  }, [pickerIndex, filteredCommands])

  // ---- @ file/folder picker: search, flat order, settle/drill/dismiss ----
  const fileSearch = useFileSearch(sessionId ?? null, atQuery, atPickerOpen)
  /** Action-mention candidates (`@agent:` / `$skill` / `@plugin:`). Loaded once
   *  per session, up front: the menu would otherwise flash file results for a
   *  bare `@` and then repaint when the catalog lands. */
  const mentionCatalog = useMentionCatalog(sessionId ?? null, sessionId != null)
  /** Plugin mention sources (`@<prefix><id>`, phase 5.3). Same up-front load:
   *  a source's hint row appears on the first `@`, not after a round trip. */
  const mentionSources = useMentionSources(sessionId ?? null, sessionId != null)
  /** Sessions are loaded once per composer lifetime, on the first `@`. A failed
   *  load resets the latch so a later `@` retries; the picker degrades to
   *  file-only rather than blocking on a broken /sessions. */
  const [sessionRows, setSessionRows] = useState<SessionInfo[] | null>(null)
  const sessionsLatchRef = useRef(false)
  useEffect(() => {
    if (!atPickerOpen || sessionsLatchRef.current) return
    sessionsLatchRef.current = true
    let cancelled = false
    void api.get<{ sessions: SessionInfo[] }>('/sessions')
      .then((res) => { if (!cancelled) setSessionRows(res.sessions ?? []) })
      .catch(() => { sessionsLatchRef.current = false; if (!cancelled) setSessionRows(null) })
    return () => { cancelled = true }
  }, [atPickerOpen])

  /** Session candidates: excluding the current one (self-reference buys
   *  nothing), filtered locally by title/cwd.
   *  A quoted span or a trailing-slash drill is a FILE scope, so sessions stay
   *  out of both. The status dot/label comes from the sidebar's own fold (see
   *  sessionAtRow), so it can never disagree with the card. */
  const sessionAtRows = useMemo<AtPickerRow[]>(() => {
    if ((atQuoted && !atQuery.endsWith('/')) || atQuery.endsWith('/')) return []
    const q = atQuery.toLowerCase()
    const rows: AtPickerRow[] = []
    for (const s of sessionRows ?? []) {
      if (q !== '' && !(s.title ?? '').toLowerCase().includes(q) && !(s.cwd ?? '').toLowerCase().includes(q)) continue
      const row = sessionAtRow(s, sessionId, tStatus)
      if (row !== null) rows.push(row)
    }
    return rows
  }, [sessionRows, atQuery, atQuoted, sessionId, tStatus])

  /** The typed-URL affordance (spec §5: sources with no candidate list still
   *  get one synthetic row). It only inserts the `@url:` prefix — pasting the
   *  link is the user's step, and the token stays plain text until send.
   *
   *  Hidden for a bare `@`: that word is the send path (Phase 1 invariant), and
   *  a synthetic row must never become its implicit Enter target. It appears
   *  once the user narrows to it (`@li`, `@url`). */
  const urlAtRows = useMemo<AtPickerRow[]>(() => {
    if (atQuoted || atQuery.endsWith('/')) return []
    const q = atQuery.trim().toLowerCase()
    if (q === '' || q.startsWith('url:')) return []
    return 'link'.startsWith(q) || 'url'.startsWith(q) ? [{ kind: 'url' }] : []
  }, [atQuery, atQuoted])

  /** Quote candidates: this transcript's own messages. Same scope rules as
   *  sessions — a quoted span or a trailing-slash drill is a FILE scope. The
   *  row label is a one-line excerpt; `text` is the full passage the chip
   *  will store. */
  const quoteAtRows = useMemo<AtPickerRow[]>(() => {
    if ((atQuoted && !atQuery.endsWith('/')) || atQuery.endsWith('/')) return []
    const q = atQuery.trim().toLowerCase()
    return quoteCandidates
      .filter((c) => q === '' || c.text.toLowerCase().includes(q))
      .map((c) => ({
        kind: 'quote' as const,
        id: c.id,
        label: c.excerpt,
        subtitle: c.role === 'user' ? 'You' : 'Assistant',
        text: c.text,
      }))
  }, [quoteCandidates, atQuery, atQuoted])

  /** Action candidates, filtered by the same query the file list gets. A
   *  kind's own prefix (`agent:` / `plugin:`) is stripped before matching, so
   *  `@agent:rev` narrows agents; a skill query has no prefix to strip.
   *  Capped per kind: the menu is a shortcut, not a catalog browser.
   *
   *  Each row carries what the token will DO (phase 7.8): agents are static
   *  because the subagent round is fixed, a skill prefers its own one-line
   *  description, and a plugin prefers its description plus the MCP server names
   *  it ships (7.9) when the server could read them. */
  const actionAtRows = useMemo<AtPickerRow[]>(() => {
    if (atQuoted && !atQuery.endsWith('/')) return []
    const q = atQuery.trim().toLowerCase()
    const hint = (action: 'agent' | 'skill' | 'plugin', name: string): string => {
      if (action === 'agent') return t('composer.at.agentHint')
      if (action === 'skill') {
        return mentionCatalog.skillDescriptions?.[name] ?? t('composer.at.skillHint')
      }
      const parts: string[] = []
      const description = mentionCatalog.pluginDescriptions?.[name]
      if (description !== undefined) parts.push(description)
      // Names only: what the plugin's tools are, never how the host launches
      // them (that stays server-side).
      const servers = mentionCatalog.pluginMcpServers?.[name]
      if (servers !== undefined && servers.length > 0) {
        parts.push(t('composer.at.mcp', { servers: servers.join(', ') }))
      }
      return parts.length === 0 ? t('composer.at.pluginHint') : parts.join(' · ')
    }
    const pick = (action: 'agent' | 'skill' | 'plugin', names: string[], prefix: string | null): AtPickerRow[] => {
      const otherPrefix =
        (action !== 'agent' && q.startsWith('agent:')) || (action !== 'plugin' && q.startsWith('plugin:'))
      if (otherPrefix) return []
      const needle = prefix !== null && q.startsWith(prefix) ? q.slice(prefix.length) : q
      return names
        .filter((name) => needle === '' || name.toLowerCase().includes(needle))
        .slice(0, 12)
        .map((name) => ({ kind: 'action' as const, action, name, hint: hint(action, name) }))
    }
    return [
      ...pick('agent', mentionCatalog.agents, 'agent:'),
      ...pick('skill', mentionCatalog.skills, null),
      ...pick('plugin', mentionCatalog.plugins, 'plugin:'),
    ]
  }, [atQuery, atQuoted, mentionCatalog, t])

  /** Which plugin source (if any) the query addresses: `@jira:PRO` is the
   *  `jira:` source with the query `PRO`. A quoted span stays file-only, same
   *  as every other non-file family. */
  const activeSource = useMemo(() => {
    if (atQuoted && !atQuery.endsWith('/')) return null
    const q = atQuery.trim().toLowerCase()
    return mentionSources.find((source) => q.startsWith(source.prefix)) ?? null
  }, [atQuery, atQuoted, mentionSources])
  const sourceQuery = activeSource === null ? '' : atQuery.trim().slice(activeSource.prefix.length)
  const sourceCandidates = useMentionSourceCandidates(
    sessionId ?? null,
    activeSource?.id ?? null,
    sourceQuery,
  )

  /** Candidates for the active plugin source, in the plugin's own order. */
  const sourceAtRows = useMemo<AtPickerRow[]>(() => {
    if (activeSource === null) return []
    return sourceCandidates.items.map((item) => ({
      kind: 'source' as const,
      sourceId: activeSource.id,
      prefix: activeSource.prefix,
      title: activeSource.title,
      id: item.id,
      label: item.label,
      ...(item.description === undefined ? {} : { description: item.description }),
    }))
  }, [activeSource, sourceCandidates.items])

  /** One `@<prefix>` hint per source, ONLY on a bare `@`: the hint is how a
   *  source becomes discoverable without calling it on every keystroke. */
  const sourceHintRows = useMemo<AtPickerRow[]>(() => {
    if (atQuery.trim() !== '') return []
    return mentionSources.map((source) => ({
      kind: 'sourceHint' as const,
      sourceId: source.id,
      prefix: source.prefix,
      title: source.title,
    }))
  }, [atQuery, mentionSources])

  /** The picker's flat render/nav order: quotes, sessions, action candidates,
   *  plugin-source hints, folders, files, then the synthetic link row. A typed
   *  action or source prefix owns the menu. An open quoted span that is not a
   *  trailing-slash drill restricts to files. The keyboard-selected index
   *  resolves against THIS order (CommandPicker parity). */
  const atRows = useMemo<AtPickerRow[]>(() => {
    // A typed action prefix is an action-only menu: file results for the
    // literal `agent:` prefix would shadow the candidates the user is after.
    const q = atQuery.trim().toLowerCase()
    if (q.startsWith('agent:') || q.startsWith('plugin:')) return actionAtRows
    // A typed source prefix likewise owns the menu: `@jira:PRO` must not list
    // files whose names happen to contain it.
    if (activeSource !== null) return sourceAtRows
    const visible = atQuoted && !atQuery.endsWith('/')
      ? fileSearch.results.filter((r) => !r.dir)
      : fileSearch.results
    const fileRows: AtPickerRow[] = [
      ...visible.filter((r) => r.dir),
      ...visible.filter((r) => !r.dir),
    ].map((result) => ({ kind: 'file', result }))
    return [...quoteAtRows, ...sessionAtRows, ...actionAtRows, ...sourceHintRows, ...fileRows, ...urlAtRows]
  }, [fileSearch.results, atQuoted, atQuery, sessionAtRows, quoteAtRows, urlAtRows, actionAtRows, activeSource, sourceAtRows, sourceHintRows])

  // Keep the highlight in range when rows shrink (a typed query narrows the
  // candidate list between keystrokes); Enter must settle what is highlighted.
  useEffect(() => {
    if (atIndex >= atRows.length) setAtIndex(0)
  }, [atRows.length, atIndex])

  /** Settle a candidate: splice the canonical token + a trailing space so the
   *  caret lands past its end and the chip forms immediately (Task 2 gate).
   *  Session tokens are structured (`@[Label](claude-session:…)`) and go through
   *  the same handle splice; the label is display-only.
   *
   *  Quotes take the select-to-quote path instead of a mention token: the
   *  passage goes into the host's quote side map, and the row's `@query` word
   *  is replaced by the `[Quote #N]` chip label in the SAME splice (the
   *  handle's two insert helpers each rewrite from the closure's stale `value`,
   *  so they must not be chained). No resolver, no server round-trip.
   *
   *  The link row inserts only the `@url:` prefix — the token stays plain text
   *  (no chip) and the server fetches it at send time. */
  const settleAt = useCallback((row: AtPickerRow) => {
    const h = editorRef.current as unknown as RichPromptHandle | null
    if (!h) return
    if (row.kind === 'quote') {
      if (!onAddQuote) return
      const id = onAddQuote(formatQuoteText(row.text))
      h.replaceAtWord(formatQuoteRef(id) + ' ')
    } else if (row.kind === 'url') {
      // No trailing space: the paste lands flush against the prefix, which is
      // what the token grammar needs. The at-scan then closes the menu (see
      // onChange's `isUrlMentionWord` guard).
      h.replaceAtWord(URL_MENTION_PREFIX)
    } else if (row.kind === 'session') {
      h.replaceAtWord(formatSessionMention({ id: row.id, label: row.label }) + ' ')
    } else if (row.kind === 'action') {
      // Typed-only token, exactly what the server validates: no chip, and the
      // trailing space lands the caret past the token so the next word types
      // normally.
      h.replaceAtWord(formatActionMention(row.action, row.name) + ' ')
    } else if (row.kind === 'source') {
      // `@<prefix><id>` — the plugin's own token, typed-only (the server
      // resolves it at send time, fail-open to literal).
      h.replaceAtWord(formatPluginMention(row.prefix, row.id) + ' ')
    } else if (row.kind === 'sourceHint') {
      // Prefix only, no trailing space: the user types the id next, and the
      // at-scan keeps the menu open on the now-active source.
      h.replaceAtWord(`@${row.prefix}`)
    } else {
      h.replaceAtWord(formatFileMention(row.result.path, row.result.dir) + ' ')
    }
    setAtPickerOpen(false)
    atDismissedQueryRef.current = null
  }, [onAddQuote])

  const confirmAtPicker = useCallback(() => {
    const row = atRows[atIndex]
    if (row) settleAt(row)
  }, [atRows, atIndex, settleAt])

  /** Drill into a folder: splice the editable open `@dir/` form. replaceAtWord
   *  restores the caret and its onChange re-scans it, so the picker stays open
   *  on the drilled directory's listing. An empty path is the root breadcrumb. */
  const drillAtResult = useCallback((r: FileSearchResult) => {
    const h = editorRef.current as unknown as RichPromptHandle | null
    if (!h) return
    h.replaceAtWord(r.path === '' ? '@' : openDrillMention(r.path))
  }, [])

  const dismissAtPicker = useCallback(() => {
    atDismissedQueryRef.current = atQuery
    setAtPickerOpen(false)
  }, [atQuery])

  // After a history step the textarea's caret is still where it was,
  // which on a multi-line recall puts you in the middle of the prompt.
  // Move it to the end so the next keystroke feels like editing the tail,
  // matching bash / Claude Code CLI history behaviour.
  const recall = useCallback(
    (text: string) => {
      setInput(text)
      requestAnimationFrame(() => {
        const h = editorRef.current as unknown as RichPromptHandle | null
        if (!h) return
        h.placeCaretIn(text.length)
      })
    },
    [setInput],
  )

  // The live draft's pending images, captured (persisted shape — no
  // previewUrl/id, so the stash never references blob URLs that a later
  // restore() revokes) when history browsing starts and handed back when ↓
  // returns to the draft. Overwritten on every browse entry; safe to leave
  // stale after a send (the next entry re-stashes).
  const draftImagesStashRef = useRef<PersistedImage[]>([])

  // One history step (↑/↓/Ctrl+P/N/wheel). Returns false when there is
  // nowhere to go (empty history / at the ends) so callers can keep native
  // behaviour (e.g. let the wheel scroll the box).
  const recallHistory = useCallback(
    (dir: 'prev' | 'next'): boolean => {
      // isBrowsing must be read BEFORE prev/next — prev flips it on the
      // entering step, which is exactly the stash point.
      const wasBrowsing = history.isBrowsing()
      const next = dir === 'prev' ? history.prev(input) : history.next()
      if (next == null) return false
      if (next.isDraft) {
        // Back to the live draft — hand back what we stashed on entering.
        onRecallImages?.restoreDraft(draftImagesStashRef.current)
        draftImagesStashRef.current = []
      } else {
        // Entry recall. Entering browse stashes the current pending images
        // (persisted shape) before the entry's images replace them; a null
        // id = text-only entry → recallEntry clears what the previous step
        // showed.
        if (!wasBrowsing) draftImagesStashRef.current = pastedImages.map(toPersistedImage)
        onRecallImages?.recallEntry(next.id)
      }
      recall(next.text)
      return true
    },
    [history, input, pastedImages, onRecallImages, recall],
  )

  // Focus the editor when the composer (re)mounts for a new session.
  useEffect(() => {
    const el = editorRef.current
    if (!el) return
    el.focus()
    if (initialSelection) {
      (el as unknown as RichPromptHandle).selectRange(initialSelection.start, initialSelection.end)
    }
  }, [initialSelection])

  // Refocus on parent request (e.g. after send, where clicking the Send
  // button moved focus off the editor). A number signal instead of a
  // boolean so repeated identical requests still fire — every increment
  // is a distinct event even if the previous one hadn't settled.
  useEffect(() => {
    if (focusSignal == null) return
    editorRef.current?.focus()
  }, [focusSignal])

  // Expose the select-to-quote insert to the host's floating Quote toolbar.
  // The closure reads editorRef live, so it always targets the current editor
  // (the handle methods are attached by RichPromptInput's layout effect).
  useEffect(() => {
    if (!registerQuoteInsert) return
    registerQuoteInsert((text, comment) => {
      editorRef.current?.insertQuoteAtCaret(text, comment)
    })
    return () => registerQuoteInsert(null)
  }, [registerQuoteInsert])

  useEffect(() => {
    if (!registerQuoteRemove) return
    registerQuoteRemove((id) => {
      editorRef.current?.removeQuoteAt(id)
    })
    return () => registerQuoteRemove(null)
  }, [registerQuoteRemove])

  // ── Mouse-wheel history navigation ─────────────────────────────
  //
  // The textarea scrolls its own content once the draft overflows
  // max-height. We hijack the wheel for history only at the scroll edges
  // (or when the box isn't scrollable at all), so a long multi-line draft
  // still scrolls normally — the terminal feel. React registers `onWheel`
  // passively at the root (preventDefault is a no-op), so the listener is
  // attached natively with `{ passive: false }`.
  const wheelLockRef = useRef(-Infinity) // Date.now() of the last history step
  const wheelAccumRef = useRef(0) // |deltaY| accumulated toward a step
  const wheelAtRef = useRef(-Infinity) // Date.now() of the last wheel event

  // `recallHistory` (fresh identity per render — it closes over history /
  // input / pastedImages / onRecallImages) changes every keystroke, and
  // `pickerOpen` / `disabled` flip on interaction; read them through refs so
  // the native listener stays attached instead of rebinding per render.
  const latestRef = useRef({ recallHistory })
  latestRef.current = { recallHistory }
  const pickerOpenRef = useRef(pickerOpen)
  pickerOpenRef.current = pickerOpen
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled

  // The editor is swapped for a preview div in preview mode and gone when
  // terminated; re-attach the listener whenever its on-screen presence
  // changes (the effect bails out on identical derived booleans otherwise).
  const editorShown = !terminated && !(expanded && previewMode)
  useEffect(() => {
    if (!editorShown) return
    const el = editorRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      // Wheel is a pointer-position event (unlike the keyboard history keys,
      // which are inherently focus-gated): only navigate when the composer is
      // actually focused, so scrolling over an unfocused/empty box scrolls the
      // page instead of clobbering the draft and stealing focus.
      if (document.activeElement !== el) return
      // Wheel events don't carry isComposing; track IME via composition
      // events (mirrors the Enter/Tab guards). Focus loss ends composition
      // even when some IMEs skip compositionend, so onBlur resets it too.
      if (pickerOpenRef.current || disabledRef.current) return
      // Check IME composition state via the RichPromptHandle.
      if ((el as unknown as RichPromptHandle).isComposing?.()) return

      // deltaMode: 0 = pixels, 1 = lines, 2 = pages → normalize to px.
      let dy = e.deltaY
      if (e.deltaMode === 1) dy *= 16
      else if (e.deltaMode === 2) dy *= el.clientHeight
      if (dy === 0) return

      const now = Date.now()
      // A pause longer than the accumulator TTL means the previous partial
      // notch is no longer in flight — start over so a stale surplus can't
      // trigger a phantom step on the next tiny nudge.
      if (now - wheelAtRef.current > WHEEL_ACCUM_TTL) wheelAccumRef.current = 0
      wheelAtRef.current = now

      // Accumulate; a direction flip resets so alternating jitter can't
      // build up toward a step.
      if (Math.sign(dy) !== Math.sign(wheelAccumRef.current)) wheelAccumRef.current = 0
      wheelAccumRef.current += dy
      if (Math.abs(wheelAccumRef.current) < WHEEL_STEP_PX) return

      // Scroll-edge guard: let a long draft scroll internally first. When it
      // diverts to native scroll the delta is consumed by the draft scroll,
      // so drop the surplus.
      //
      // The editor TWEENS its height on typing (syncEditorHeight), so
      // `clientHeight` mid-tween is the animated value, not where the box will
      // settle. Testing the live box would make one that is merely growing read
      // as still having room to scroll and swallow the wheel-down that should
      // have recalled history. Judge against the TARGET height instead: the
      // inline px is the settled size, clamped by max-height (a long draft
      // writes its full content height there while max-height holds it short).
      const maxHeight = Number.parseFloat(getComputedStyle(el).maxHeight)
      const target = Number.parseFloat(el.style.height)
      const settledHeight = Number.isFinite(target)
        ? (Number.isFinite(maxHeight) ? Math.min(target, maxHeight) : target)
        : el.clientHeight
      const scrollable = el.scrollHeight > settledHeight + 1
      if (scrollable) {
        if (dy < 0 && el.scrollTop > 0) { wheelAccumRef.current = 0; return }
        if (dy > 0 && el.scrollTop + settledHeight < el.scrollHeight - 1) { wheelAccumRef.current = 0; return }
      }

      // Time gate: one step per notch; clamps fast trackpad momentum. On a
      // block, carry the surplus so a fast swipe doesn't lose a step.
      if (now - wheelLockRef.current < WHEEL_STEP_MS) return

      // Navigate exactly like Ctrl+P/N / bare arrows.
      const { recallHistory } = latestRef.current
      if (!recallHistory(dy < 0 ? 'prev' : 'next')) {
        wheelAccumRef.current = 0
        return // at ends / empty history → keep native scroll
      }
      wheelAccumRef.current = 0
      wheelLockRef.current = now
      e.preventDefault()
    }
    el.addEventListener('wheel', onWheel as EventListener, { passive: false })
    return () => el.removeEventListener('wheel', onWheel as EventListener)
  }, [editorShown])

  const openFilePicker = () => fileInputRef.current?.click()

  // ── Context menu helpers ──────────────────────────────────────
  //
  // All edits operate on the snapshot taken when the menu opened, never
  // on the live editor selection (which is gone the moment the menu
  // takes focus). insertAtSavedSelection replaces the snapshot range with
  // `text` and moves the caret to the end of the inserted text.
  const insertAtSavedSelection = useCallback(
    (text: string) => {
      const { start, end } = savedSelection
      const next = input.slice(0, start) + text + input.slice(end)
      setInput(next)
      requestAnimationFrame(() => {
        const el = editorRef.current
        if (!el) return
        placeCaretIn(el, start + text.length)
      })
    },
    [input, savedSelection, setInput],
  )

  // Paste policy — collapse long pastes into `[Pasted text #N]` references.
  // The rich editor handles the DOM side (Backspace/Delete/arrow atomics,
  // double-click widening, paste routing) natively on its chip elements.
  const { placePastedText } = usePastedTextEditing({
    addPastedText: onAddPastedText,
  })

  const handleCut = useCallback(async () => {
    const { start, end } = savedSelection
    if (start === end) return
    const sel = substituteQuoteRefs(input.slice(start, end), quoteContentOf, quoteCommentOf)
    // `allowFallback: false` because this is the one path where a `true` result
    // DELETES user text. Only a resolving `writeText` promise verifies that the
    // text reached the clipboard; the legacy fallback cannot, so it is not
    // allowed to authorise the delete. That trade-off is deliberate: on an
    // origin without `navigator.clipboard` Cut is a no-op with a clear message,
    // which is strictly better than silently losing the draft.
    if (await writeClipboard(sel, { allowFallback: false })) insertAtSavedSelection('')
    else toast.error(tRuntime('composer.cutFailed'))
  }, [savedSelection, input, insertAtSavedSelection, toast, quoteContentOf, quoteCommentOf, tRuntime])

  const handleCopy = useCallback(async () => {
    const { start, end } = savedSelection
    if (start === end) return
    // Quote labels substitute to their stored runs, matching the editor's
    // native onCopy — the clipboard gets the quoted text, not `[Quote #N]`.
    const sel = substituteQuoteRefs(input.slice(start, end), quoteContentOf, quoteCommentOf)
    // Plain `writeClipboard`, not `useCopy`: the menu closes on click so there
    // is no element to flip, and success stays silent the way the native Ctrl+C
    // this stands in for does.
    if (!(await writeClipboard(sel))) toast.error(tRuntime('composer.copyFailed'))
  }, [savedSelection, input, toast, quoteContentOf, quoteCommentOf, tRuntime])

  const handlePaste = useCallback(async () => {
    try {
      const raw = await navigator.clipboard.readText()
      if (!raw) return
      // Goes to the range snapshotted when the menu opened, not the live
      // caret: the menu holds focus, so the editor is blurred while this
      // runs. insertAtSavedSelection also restores focus afterwards. The
      // collapsed ref's trailing-space guard reads the text after the range.
      placePastedText(raw, insertAtSavedSelection, undefined, input.slice(savedSelection.end))
    } catch {
      toast.error(tRuntime('composer.pasteFailed'))
    }
  }, [insertAtSavedSelection, placePastedText, toast, input, savedSelection, tRuntime])

  const handleSelectAll = useCallback(() => {
    requestAnimationFrame(() => {
      const h = editorRef.current as unknown as RichPromptHandle | null
      if (!h) return
      h.selectAll()
    })
  }, [])

  const handleInsertSnippet = useCallback(
    (s: ComposerSnippet) => {
      insertAtSavedSelection(s.content)
    },
    [insertAtSavedSelection],
  )

  const handleSaveCurrentAsSnippet = useCallback(() => {
    if (input.trim() === '') return
    onSaveCurrentAsSnippet(input)
  }, [input, onSaveCurrentAsSnippet])

  const handleEditorContextMenu = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      // The slash-command picker is its own keyboard-routed UI; popping a
      // second floating panel on top of it is confusing. Defer to the
      // browser default in that case (cheap escape hatch).
      if (pickerOpen) return
      e.preventDefault()
      const el = editorRef.current
      if (el) {
        setSavedSelection(selectionOffsets(el) ?? { start: 0, end: 0 })
      }
      // Pull the latest snippets from the server so the menu reflects edits
      // made in another tab/panel (cheap; matches the "refetch on open"
      // sync model used by the manager dialog).
      void snippets.refresh()
      setMenuPos({ x: e.clientX, y: e.clientY })
    },
    [pickerOpen, snippets],
  )

  const closeMenu = useCallback(() => setMenuPos(null), [])

  const menuItems = useMemo<ContextMenuItem[]>(() => {
    const hasSelection = savedSelection.start !== savedSelection.end
    const items: ContextMenuItem[] = [
      { label: t('composer.menu.cut'), icon: <IconScissors size={14} />, onClick: () => void handleCut(), disabled: !hasSelection || disabled },
      { label: t('composer.menu.copy'), icon: <IconCopy size={14} />, onClick: () => void handleCopy(), disabled: !hasSelection },
      { label: t('composer.menu.paste'), icon: <IconDownload size={14} />, onClick: () => void handlePaste(), disabled: disabled },
      { label: t('composer.menu.selectAll'), onClick: handleSelectAll, disabled: input.length === 0 },
    ]
    if (onRecap) {
      items.push({})
      items.push({
        label: t('composer.menu.recap'),
        icon: <IconPencil size={14} />,
        onClick: onRecap,
        disabled: !canRecap,
      })
    }
    items.push({})
    for (const s of snippets.snippets) {
      items.push({
        label: s.label,
        onClick: () => handleInsertSnippet(s),
        disabled,
      })
    }
    if (snippets.snippets.length > 0) items.push({})
    items.push({
      label: t('composer.menu.saveSnippet'),
      icon: '+',
      onClick: handleSaveCurrentAsSnippet,
      disabled: input.trim() === '',
    })
    items.push({
      label: t('composer.menu.manageSnippets'),
      icon: <IconSettings size={14} />,
      onClick: onOpenSnippetsManager,
    })
    return items
  }, [
    savedSelection.start,
    savedSelection.end,
    input,
    disabled,
    handleCut,
    handleCopy,
    handlePaste,
    handleSelectAll,
    onRecap,
    canRecap,
    snippets.snippets,
    handleInsertSnippet,
    handleSaveCurrentAsSnippet,
    onOpenSnippetsManager,
    t,
  ])

  // ── Scheduled send popover state ─────────────────────────────
  /** Popover anchor plus the panel that opened it. The picker portals to
   *  body, so it needs the panel up front for its [data-portaled] stamp. */
  const [scheduleAnchor, setScheduleAnchor] = useState<{ rect: DOMRect; owner: Element | null } | null>(null)

  const pendingScheduled = scheduled?.schedules.filter((s) => s.status === 'pending') ?? []
  /** Due but parked by a pending transcript rebuild; the manager retries it
   *  in order once admission restores, so it must stay visible (distinct from
   *  a failure) instead of silently vanishing from the chip row. */
  const deferredScheduled = scheduled?.schedules.filter((s) => s.status === 'deferred') ?? []
  const failedScheduled = scheduled?.schedules.filter((s) => s.status === 'failed') ?? []
  const filesPending = files.some((file) => file.status === 'uploading')
  const filesFailed = files.some((file) => file.status === 'error')
  const hasFiles = files.length > 0
  const attachmentsPending = imagesPending || filesPending
  // `!`/local-command submissions are routed before Chat.send's attachment
  // guard, so a failed file must not disable them.
  const commandLike = /^[!/]/.test(input.trim())
  const canSchedule =
    !disabled && !attachmentsPending && !hasFiles && (input.trim() !== '' || pastedImages.length > 0)

  const confirmScheduled = useCallback((fireAtMs: number) => {
    setScheduleAnchor(null)
    onSendScheduled?.(fireAtMs)
  }, [onSendScheduled])

  /** Right-click on the shared send/interrupt control is the scheduled-send
   *  entry (the clock button that used to sit beside it was removed). The
   *  native menu is always suppressed; the picker opens for a schedulable
   *  draft in EITHER state — scheduling while a turn runs is allowed, and
   *  left-click still sends / interrupts. */
  const handleSendContextMenu = useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault()
    if (!canSchedule) return
    setScheduleAnchor({
      rect: e.currentTarget.getBoundingClientRect(),
      owner: e.currentTarget.closest(PANEL_SELECTOR),
    })
  }, [canSchedule])

  const canSend =
    !disabled && !sending && !attachmentsPending && (!filesFailed || commandLike)
    && (input.trim() !== '' || pastedImages.length > 0 || files.some((file) => file.status === 'ready'))
  const blockedReason = canInterrupt
    ? null
    : attachmentsPending
      ? t('composer.attachments.processing')
      : filesFailed && !commandLike
        ? t('composer.attachments.failed')
        : null
  /** Hover copy for the shared send/interrupt control. The scheduling hint
   *  applies in BOTH states: right-click schedules the draft even mid-turn. */
  const sendControlHint =
    (canInterrupt
      ? t('composer.send.interrupt') +
        queueNote +
        (backgroundTasksSupported ? ` ${t('composer.send.background')}` : '')
      : blockedReason ?? t('composer.send.send')) +
    (canSchedule ? ` · ${t('composer.send.schedule')}` : '')

  // Degraded transcript (spec §10): a read-only snapshot replaces the editor
  // with a Retry rebuild banner (the host also disables send). Takes
  // precedence over the terminated banner. A capability-BLOCKED rebuild does
  // NOT replace the editor — capable tabs keep working on the old generation;
  // its passive notice is rendered as a row above the editor below.
  if (recovery?.kind === 'degraded') {
    return (
      <div className="session-ended transcript-recovery">
        <span>{t('composer.rebuild.failed')}</span>
        {recovery.message && <span className="session-ended-hint">{recovery.message}</span>}
        {onRetryReconcile && (
          <div className="session-ended-actions">
            <button type="button" className="chat-panel-resume-btn" onClick={onRetryReconcile}>
              {t('composer.rebuild.retry')}
            </button>
          </div>
        )}
        <span ref={contextOrbSlotRef} className="ctx-orb-slot session-ended-orb" />
      </div>
    )
  }

  if (terminated) {
    const reasonKey = terminatedReason
      ? TERMINATED_REASON_KEYS[terminatedReason as keyof typeof TERMINATED_REASON_KEYS]
      : undefined
    const reasonText = reasonKey ? t(reasonKey) : null
    // Recoverable (transient) crash: the input is disabled (terminated
    // branch), so offer the user the choice instead of a dead-end message.
    if (canRetryResume) {
      return (
        <div className="session-ended">
          <span>
            {t('composer.ended.unexpected')}
            {reasonText ? `: ${reasonText}` : error ? `: ${error}` : ''}.
          </span>
          <span className="session-ended-hint">{t('errorCard.resumeOrFork')}</span>
          <div className="session-ended-actions">
            <button type="button" className="chat-panel-resume-btn" onClick={onResume}>
              {t('errorCard.resume')}
            </button>
            <button type="button" className="chat-panel-resume-btn" onClick={onForkFromLastCompleted}>
              {t('errorCard.fork')}
            </button>
          </div>
          {/* Keep the orb slot mounted so Chat can still portal ContextOrb
              (disabled) — the user may want to inspect how full the window
              was when the session died. */}
          <span ref={contextOrbSlotRef} className="ctx-orb-slot session-ended-orb" />
        </div>
      )
    }
    return (
      <div className="session-ended">
        <span>
          {t('composer.ended.ended')}
          {reasonText ? `: ${reasonText}` : ''}.
        </span>
        <span className="session-ended-hint">{t('errorCard.newSessionHint')}</span>
        <span ref={contextOrbSlotRef} className="ctx-orb-slot session-ended-orb" />
      </div>
    )
  }

  // The stack above the editor is built as ONE list and the collapse is keyed
  // off its length. Previously a hand-mirrored `hasComposerRows` predicate had
  // to be kept in sync with the five render conditions below; any new row that
  // forgot one side made the wrapper either not open or never collapse. A
  // single array removes the chance to disagree.
  const composerRows: ReactNode[] = []
  // Actionable rebuild-waiting banner (spec §8.1): a pending rebuild is blocked
  // long-term, so offer task-stop / Retry / defer instead of an infinite load.
  // The editor stays rendered (the host keeps send enabled; a send while admission
  // is closed surfaces REBUILD_REQUIRED). Precedes the passive blocked notice.
  if (rebuildWaiting && rebuildWaiting.blockers.length > 0) {
    const blockerText = rebuildWaiting.blockers
      .map((b) =>
        b === 'background-task'
          ? t('composer.rebuild.blocker.background')
          : b === 'plugin-invocation'
            ? t('composer.rebuild.blocker.plugin')
            : b === 'turn'
              ? t('composer.rebuild.blocker.turn')
              : t('composer.rebuild.blocker.olderTab'),
      )
      .join(', ')
    const hasBackgroundBlocker = rebuildWaiting.blockers.includes('background-task')
    composerRows.push(
      <div className="transcript-recovery transcript-recovery-waiting" key="rebuild-waiting" role="status">
        <IconAlertTriangle size={14} aria-hidden className="transcript-recovery-icon" />
        <span className="transcript-recovery-text">
          {t('composer.rebuild.waitingFor', { blockers: blockerText })}
          {rebuildWaiting.pendingOperationCount > 1
            ? ` ${t('composer.rebuild.pendingOps', {
                count: rebuildWaiting.pendingOperationCount,
              })}`
            : ''}
          .
        </span>
        <div className="transcript-recovery-actions">
          {hasBackgroundBlocker && onStopBackgroundTasks && (
            <button type="button" className="transcript-recovery-quiet-btn" onClick={onStopBackgroundTasks}>
              {t('composer.rebuild.stopTasks')}
            </button>
          )}
          {onDeferRebuild && (
            <button type="button" className="transcript-recovery-quiet-btn" onClick={onDeferRebuild}>
              {t('composer.rebuild.defer')}
            </button>
          )}
          {onRetryReconcile && (
            <button type="button" className="btn btn-sm" onClick={onRetryReconcile}>
              {t('composer.rebuild.retry')}
            </button>
          )}
        </div>
      </div>,
    )
  }
  // Capability-blocked rebuild (spec §8.3): a passive notice ABOVE the editor —
  // the editor stays rendered and enabled, capable tabs keep working on the
  // old generation while an incapable legacy tab blocks the rebuild.
  if (recovery?.kind === 'blocked') {
    composerRows.push(
      <div className="transcript-recovery transcript-recovery-blocked" key="transcript-recovery" role="status">
        <IconAlertTriangle size={14} aria-hidden className="transcript-recovery-icon" />
        <span className="transcript-recovery-text">{recovery.message ?? t('composer.rebuild.waitingOlderTab')}</span>
      </div>,
    )
  }
  if ((pendingScheduled.length > 0 || deferredScheduled.length > 0 || failedScheduled.length > 0) && scheduled) {
    composerRows.push(
      <div className="scheduled-sends" key="scheduled-sends">
        {pendingScheduled.map((s) => (
          <span key={s.id} className="scheduled-chip" title={formatScheduledExact(s.fireAt)}>
            <IconClock size={12} aria-hidden />
            <span>{formatScheduledRelative(s.fireAt, scheduled.now)}</span>
            <button
              type="button"
              className="scheduled-chip-cancel"
              aria-label={t('composer.schedule.cancelAria', { id: s.id })}
              onClick={() => void scheduled.cancel(s.id)}
            >
              <IconX size={12} />
            </button>
          </span>
        ))}
        {deferredScheduled.map((s) => (
          <span
            key={s.id}
            className="scheduled-chip scheduled-chip-deferred"
            title={t('composer.schedule.deferredTitle', {
              time: formatScheduledExact(s.fireAt),
            })}
          >
            <IconClock size={12} aria-hidden />
            <span>{t('composer.schedule.waiting')}</span>
            <button
              type="button"
              className="scheduled-chip-cancel"
              aria-label={t('composer.schedule.cancelAria', { id: s.id })}
              onClick={() => void scheduled.cancel(s.id)}
            >
              <IconX size={12} />
            </button>
          </span>
        ))}
        {failedScheduled.map((s) => (
          <span key={s.id} className="scheduled-chip scheduled-chip-failed" title={s.error}>
            <IconAlertTriangle size={12} aria-hidden />
            <span className="scheduled-chip-failed-reason truncate">{s.error ?? t('composer.schedule.failed')}</span>
            <button
              type="button"
              className="scheduled-chip-dismiss"
              aria-label={t('composer.schedule.dismissAria', { id: s.id })}
              onClick={() => void scheduled.dismiss(s.id)}
            >
              <IconX size={12} />
            </button>
          </span>
        ))}
      </div>,
    )
  }
  if (pastedImages.length > 0) {
    composerRows.push(
      <ComposerImagePreviews key="image-previews" images={pastedImages} onRemove={onRemovePastedImage} />,
    )
  }
  if (files.length > 0) {
    composerRows.push(
      <ComposerFilePreviews
        key="file-previews"
        files={files}
        onRemove={onRemoveFile}
        onRetry={onRetryFile}
      />,
    )
  }
  if (bashMode) {
    composerRows.push(
      <div
        className="composer-bash-indicator"
        aria-label={t('composer.bash.aria')}
        key="bash-indicator"
      >
        <span className="composer-bash-badge" aria-hidden>{sharedMode ? '!!' : '!'}</span>
        <span className="composer-bash-label">
          {sharedMode
            ? t('composer.bash.shared')
            : t('composer.bash.plain')}
        </span>
      </div>,
    )
  }
  if (expanded) {
    composerRows.push(
      <div className="composer-expanded-tabs" key="expanded-tabs">
        <button
          type="button"
          className={`composer-expanded-tab${!previewMode ? ' active' : ''}`}
          onClick={() => setPreviewMode(false)}
        >
          <IconPencil size={12} />
          {t('composer.expanded.edit')}
        </button>
        <button
          type="button"
          className={`composer-expanded-tab${previewMode ? ' active' : ''}`}
          onClick={() => setPreviewMode(true)}
        >
          <IconFileText size={12} />
          {t('composer.expanded.preview')}
        </button>
        <button
          type="button"
          className="composer-expanded-close"
          onClick={() => { setExpanded(false); setPreviewMode(false) }}
          aria-label={t('composer.expanded.exitAria')}
        >
          <IconX size={14} />
        </button>
      </div>,
    )
  }

  return (
    // Outer element is the dock: horizontal reading-column inset + bottom
    // breathing room only. The visual surface (fill / border / radius /
    // focus ring) lives on the floating .composer-card inside it, so the
    // card reads as lifted off the panel instead of a full-bleed strip.
    <div
      className={`chat-composer ${dragOver ? 'chat-composer-drag' : ''}`}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <PromptSuggestions
        suggestions={suggestions}
        visible={input === '' && !disabled}
        onPick={recall}
      />
      <div className="composer-card">
      <div className="composer-main">
        {/* Queued prompts mount/unmount INSTANTLY, outside the collapse: the
            card and the materialized transcript bubble must swap in one
            commit — an exit tween here would keep the card mounted (prompt
            visible in both places) for the tween's duration. Per-card
            chip-enter still animates the entrance. */}
        {queuedMessages.length > 0 && (
          <QueuedMessages
            items={queuedMessages}
            onCancel={onCancelQueuedMessage}
            onSteer={onSteerQueuedMessage}
          />
        )}
        {/* Rows above the editor. One AnimatedCollapse owns their height, so a
            row appearing or disappearing tweens instead of jumping the card —
            and it renders the same `composerRows` array its `open` is derived
            from, so the two can never drift. */}
        <AnimatedCollapse
          open={composerRows.length > 0}
          animateResize
          className="composer-rows"
          contentClassName="composer-rows-content"
        >
          {composerRows}
        </AnimatedCollapse>
        {expanded && previewMode ? (
          <div className="composer-preview" ref={setPreviewOs}>
            {input.trim() ? (
              <Markdown text={input} />
            ) : (
              <div className="composer-preview-empty">{t('composer.preview.empty')}</div>
            )}
          </div>
        ) : (
          <RichPromptInput
            editorRef={editorRef}
            value={input}
            onPasteImages={(files) => void onPasteImages(files)}
            onPasteFiles={(files) => void onPasteFiles(files)}
            onChange={(val) => {
              setInput(val)
              if (history.isBrowsing()) history.reset()
              // Slash command trigger.
              const caret = getCaretOffset()
              const before = val.slice(0, caret)
              const wordStart = before.lastIndexOf(' ') + 1
              const word = before.slice(wordStart)
              if (!val.startsWith('!') && word.startsWith('/') && !word.includes(' ') && commands && commands.length > 0) {
                setPickerOpen(true)
                setPickerQuery(word.slice(1))
                setPickerIndex(0)
                // The two pickers are mutually exclusive — a slash word wins here
                // and closes any @ picker.
                setAtPickerOpen(false)
                atDismissedQueryRef.current = null
                return
              }
              if (pickerOpen) setPickerOpen(false)
              // @ trigger (quote-aware; inert without a session). `@url:` stays
              // typed-only with no candidates; `@agent:` / `@plugin:` DO open
              // the menu now (phase 5.2), filtered to their own kind.
              const at = !val.startsWith('!') && sessionId != null ? atWordBefore(val, caret) : null
              if (at && !isUrlMentionWord(at.word)) {
                const q = at.quoted ? at.word.slice(2) : at.word.slice(1)
                // Dismissed stays dismissed until the query changes.
                if (atDismissedQueryRef.current !== q) {
                  atDismissedQueryRef.current = null
                  setAtPickerOpen(true)
                  setAtQuery(q)
                  setAtQuoted(at.quoted)
                  setAtIndex(0)
                }
              } else {
                atDismissedQueryRef.current = null
                setAtPickerOpen(false)
              }
            }}
            ariaLabel={t('composer.input.aria')}
            className={`textarea${expanded ? ' textarea-expanded' : ''} rich-prompt`}
            placeholder={
              dragOver
                ? t('composer.input.drop')
                : bashMode
                  ? t('composer.input.bash')
                  : suggestion && input === ''
                    ? suggestion
                    : t('composer.input.send')
            }
            disabled={disabled}
            onSubmit={onSend}
            onPasteText={pasteAtCaret(placePastedText)}
            onContextMenu={handleEditorContextMenu}
            onMentionClick={onMentionClick}
            addQuote={onAddQuote}
            quoteContentOf={quoteContentOf}
            quoteCommentOf={quoteCommentOf}
            quoteRevision={quoteRevision}
            onQuoteChipClick={onQuoteChipClick}
            onNewline={() => {
              // Insert at the live caret (not the context-menu snapshot).
              // execCommand is a jsdom no-op (it does not exist there) but
              // works in real browsers; the onInput handler then reports the
              // serialized DOM back through onChange.
              if (typeof document.execCommand === 'function') {
                document.execCommand('insertText', false, '\n')
              }
            }}
            onKeyDown={(e) => {
              // Alt+Enter: toggle expanded mode. Must be checked before
              // the picker routing below.
              if (e.key === 'Enter' && e.altKey) {
                e.preventDefault()
                e.stopPropagation()
                setExpanded((v) => !v)
                setPreviewMode(false)
                return
              }
              // When the slash command picker is open, route arrow/enter/escape
              // to the picker instead of the existing history/send handlers.
              // Modifier-held arrows are excluded: Ctrl/Cmd+↑/↓ are the
              // app-level prev/next-turn transcript jumps, and the picker must
              // not ALSO move on them.
              if (pickerOpen) {
                if (e.key === 'ArrowUp' && !e.ctrlKey && !e.metaKey) {
                  e.preventDefault()
                  setPickerIndex((i) => {
                    const n = filteredCommands.length
                    if (n <= 1) return 0
                    return i > 0 ? i - 1 : n - 1
                  })
                  return
                }
                if (e.key === 'ArrowDown' && !e.ctrlKey && !e.metaKey) {
                  e.preventDefault()
                  setPickerIndex((i) => {
                    const n = filteredCommands.length
                    if (n <= 1) return 0
                    return i < n - 1 ? i + 1 : 0
                  })
                  return
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault()
                  confirmPicker()
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setPickerOpen(false)
                  return
                }
              }
              // @ session/file/folder picker routing (mirrors the slash block).
              // The editor keeps focus; arrows wrap, Enter settles (or sends when
              // the candidate list settled empty), Tab drills a folder / settles a
              // file or session, Shift+Tab and Escape dismiss.
              if (atPickerOpen) {
                if (e.key === 'ArrowUp' && !e.ctrlKey && !e.metaKey) {
                  e.preventDefault()
                  setAtIndex((i) => {
                    const n = atRows.length
                    if (n <= 1) return 0
                    return i > 0 ? i - 1 : n - 1
                  })
                  return
                }
                if (e.key === 'ArrowDown' && !e.ctrlKey && !e.metaKey) {
                  e.preventDefault()
                  setAtIndex((i) => {
                    const n = atRows.length
                    if (n <= 1) return 0
                    return i < n - 1 ? i + 1 : 0
                  })
                  return
                }
                if (e.key === 'Enter') {
                  // A highlighted row owns Enter: committing the selection is
                  // the picker's primary action (standard combobox), including
                  // on a bare `@` where quotes/sessions/actions are listed.
                  // Sending is the fallback only when there is nothing to
                  // commit: the list settled empty for the CURRENT query, or
                  // the query is a bare `@` (which never searches, so its empty
                  // list is already settled). Escape dismisses the picker, so a
                  // sentence-final `@` is still sendable. While the search is
                  // debounce-pending or in flight the swallow stays — a fast
                  // typist must not send a half-formed query, and stale-visible
                  // rows still settle.
                  if (
                    !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.nativeEvent.isComposing &&
                    atRows.length === 0 &&
                    (atQuery === '' ||
                      (!fileSearch.loading && fileSearch.settledQuery === atQuery))
                  ) {
                    // Own the close here: the editor's Enter handler sends
                    // next, and the value-driven clear on send never runs
                    // onChange's at-word scan.
                    setAtPickerOpen(false)
                    atDismissedQueryRef.current = null
                    return
                  }
                  e.preventDefault()
                  confirmAtPicker()
                  return
                }
                if (e.key === 'Tab') {
                  e.preventDefault()
                  if (e.shiftKey) {
                    dismissAtPicker()
                    return
                  }
                  const row = atRows[atIndex]
                  if (row?.kind === 'file' && row.result.dir) drillAtResult(row.result)
                  else if (row) settleAt(row)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  dismissAtPicker()
                  return
                }
              }
              // Bare Tab with an empty input fills the predicted prompt
              // suggestion (if any).
              if (
                e.key === 'Tab' &&
                !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey &&
                input === '' && suggestion &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault()
                recall(suggestion)
                return
              }
              // Ctrl/Cmd+P / Ctrl/Cmd+N — unconditional history nav.
              if ((e.ctrlKey || e.metaKey) && (e.key === 'p' || e.key === 'n')) {
                e.preventDefault()
                recallHistory(e.key === 'p' ? 'prev' : 'next')
                return
              }
              // Bare ↑ / ↓ recall history at line edges. Modifier-held arrows
              // are excluded: Ctrl/Cmd+↑/↓ are the app-level prev/next-turn
              // transcript jumps, and a history recall must not ALSO mutate
              // the draft on the same keypress.
              const h = editorRef.current as unknown as RichPromptHandle | null
              if (!h) return
              if (e.key === 'ArrowUp' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
                if (h.caretOnFirstLine()) {
                  if (recallHistory('prev')) e.preventDefault()
                }
              } else if (e.key === 'ArrowDown' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
                const offsets = h.selectionOffsets()
                const caretAtBottom = offsets
                  ? (offsets.end === input.length || !input.slice(offsets.end).includes('\n'))
                  : true
                if (caretAtBottom && history.isBrowsing()) {
                  if (recallHistory('next')) e.preventDefault()
                }
              }
            }}
          />
        )}
        {pickerOpen && filteredCommands.length > 0 && (
          <CommandPicker
            commands={filteredCommands}
            query={pickerQuery}
            selectedIndex={pickerIndex}
            anchorRef={editorRef}
            onSelect={() => {
              confirmPicker()
            }}
            onClose={() => setPickerOpen(false)}
          />
        )}
        {atPickerOpen && (
          <Suspense fallback={null}>
            <FilePicker
              rows={atRows}
              loading={fileSearch.loading}
              query={atQuery}
              selectedIndex={atIndex}
              anchorRef={editorRef}
              onPick={settleAt}
              onDrill={drillAtResult}
              onClose={dismissAtPicker}
            />
          </Suspense>
        )}
      </div>
      {/* Bottom toolbar inside the floating card. Replaces the old right-side
          vertical action column: attach lives left, send/interrupt is a
          circular control on the right. Same buttons, same titles — only the
          axis and the send chrome changed. */}
      <div className="composer-bar">
        <HoverHint label={t('composer.attach')} side="top">
          <button
            className="btn btn-icon"
            type="button"
            onClick={openFilePicker}
            disabled={disabled}
            aria-label={t('composer.attach')}
          >
            <IconPaperclip size={16} />
          </button>
        </HoverHint>
        {/* App Plugin `chat.composer` actions — inline with the attach
            control, before the session-specific task/terminal controls. */}
        <PluginContributionSlot
          location="chat.composer"
          session={session}
          className="composer-plugin-actions"
        />
        {onOpenTasks && (
          <HoverHint label={tasksTitle} side="top">
            <button
              type="button"
              className={
                'btn btn-icon composer-tasks'
                + (tasksIdle ? ' composer-tasks-idle' : '')
                + (tasksIndicator > 0 ? ' composer-tasks-live' : '')
              }
              onClick={onOpenTasks}
              aria-label={tasksLabel}
            >
            {/* Icon ⇄ digit share one fixed 18×18 slot — the digit REPLACES
                the icon instead of widening the button (motion design lives
                in chat.css .composer-tasks-face). `key` remounts the digit
                per displayed integer so the pop animation replays per
                increment; useCountUp glides through the intermediates so a
                burst reads as ticking. aria-hidden: the button's aria-label
                already carries the count text. */}
            <span className="composer-tasks-face" aria-hidden>
              <IconListTodo size={16} className="composer-tasks-icon slot-morph" />
              {tasksIndicator > 0 && (
                <span key={shownCount} className="composer-tasks-count slot-morph">
                  {shownCount}
                </span>
              )}
            </span>
            </button>
          </HoverHint>
        )}
        {onOpenTerminal && terminalRunning && (
          <HoverHint label={t('composer.terminal.running')} side="top">
            <button
              type="button"
              className="btn btn-icon composer-terminal"
              onClick={onOpenTerminal}
              aria-label={t('composer.terminal.openAria')}
            >
              <IconTerminal size={16} />
            </button>
          </HoverHint>
        )}
        {composerControls && (
          <div className="composer-session-controls">{composerControls}</div>
        )}
        <span className="composer-bar-spacer" aria-hidden />
        {/* ContextOrb is portaled here by Chat — see contextOrbSlotRef. */}
        <span ref={contextOrbSlotRef} className="ctx-orb-slot" />
        {/* Send / Interrupt share one stable control — a two-state morph
            (arrow → stop-square) so the composer's height never changes.
            Background (Ctrl+B semantics) is NOT a button state: keying it on
            the streaming phase made the control flicker between
            Interrupt/Background on every phase transition. Backgrounding
            stays reachable via the Alt+B shortcut, advertised in the
            Interrupt tooltip. The queued-removal note is computed once so the
            title and the aria-label (which screen readers announce) can't
            drift apart on the pluralization again. */}
        <HoverHint
          label={sendControlHint}
          side="top"
        >
          <button
            className={'btn btn-icon composer-send ' + (canInterrupt ? 'btn-danger-solid' : 'btn-primary')}
            type="button"
            onClick={canInterrupt ? onInterrupt : onSend}
            onContextMenu={handleSendContextMenu}
            disabled={!canInterrupt && !canSend}
            aria-label={
            canInterrupt
              ? t('composer.send.interrupt') + queueNote
              : blockedReason ?? t('composer.sendAria')
          }
        >
          {(sending || attachmentsPending) && !canInterrupt ? (
            <IconLoader size={16} className="composer-send-spinner" />
          ) : (
            <span className={'composer-action-toggle ' + (canInterrupt ? 'interrupt' : 'send')}>
              <IconArrowUp size={16} className="slot-morph composer-toggle-send" />
              <IconSquare size={16} className="slot-morph composer-toggle-stop" />
            </span>
          )}
        </button>
        </HoverHint>
      </div>
      </div>
      {/* Agent + directory + branch + stats + model — one quiet shelf BELOW
          the floating card (KiroCrew's composer shelf), not another toolbar
          row inside it. */}
      {composerShelf && <div className="composer-shelf">{composerShelf}</div>}
      <FileInput
        ref={fileInputRef}
        multiple
        aria-hidden
        tabIndex={-1}
        className="u-hidden"
        onChange={(e) => {
          const files = e.target.files ? Array.from(e.target.files) : []
          // Reset the input so selecting the same file twice in a row
          // still triggers a change event.
          e.target.value = ''
          if (files.length > 0) onFilesPicked(files)
        }}
      />

      {menuPos && (
        <ContextMenu x={menuPos.x} y={menuPos.y} items={menuItems} onClose={closeMenu} />
      )}

      {scheduleAnchor && (
        <SchedulePicker
          anchorRect={scheduleAnchor.rect}
          ownerPanel={scheduleAnchor.owner}
          onPick={confirmScheduled}
          onClose={() => setScheduleAnchor(null)}
        />
      )}

    </div>
  )
})


