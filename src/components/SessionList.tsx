// Left sidebar: "New" create-menu button on top, full-height session list
// below. The new-session form lives inside a modal (<NewSessionDialog />) so
// the sidebar can dedicate its vertical space to listing sessions.

import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useT } from '../i18n/useT'
import { useDndContext, useDroppable } from '@dnd-kit/core'
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { dndData, dndPayloadOf } from '../dnd/payload'
import { SortableNode } from '../dnd/SortableNode'
import { prepareSessionMoveFlip } from '../utils/flip'
import { isWaiting } from '../utils/session-status'
import { sameSidebarBand } from '../utils/session-sort'
import { api } from '../hooks/useApi'
import { useToast } from '../hooks/useToast'
import type { NewSessionForm, SessionGroup, SessionInfo, SidebarSection } from '../types'
import { NewSessionDialog } from './session-list/NewSessionDialog'
import { SessionContextMenu } from './session-list/SessionContextMenu'
import { buildGroupContextMenuItems, type GroupDeleteHandler } from './session-list/groupMenuItems'
import { SessionCard } from './session-list/SessionCard'
import { CreateMenuButton } from './CreateMenuButton'
import { HoverHint } from './HoverHint'
import { HoverValue } from './HoverPopover'
import type { ConfirmRequest, PromptRequest } from '../hooks/useDialogHosts'
import { ContextMenu } from './ContextMenu'
import type { SessionDeleteHandler } from './session-delete-menu'
import { IconChevronRight, IconChevronDown, IconSquare, IconLayers, IconSquarePen, IconPlus, IconClock } from './icons/ToolIcons'
import { Skeleton } from './Skeleton'
import { Virtuoso } from 'react-virtuoso'
import { useExitPresence } from '../hooks/useExitPresence'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useSlidingLens } from '../hooks/useSlidingLens'
import { AnimatedCollapse } from './AnimatedCollapse'

// ── dnd-kit building blocks ──────────────────────────────────────────────
// One DndContext lives at App level (a session card can travel between the
// sidebar and the main grid). The sidebar only mounts the sortable/droppable
// nodes and delegates all event resolution upward. The shared SortableNode
// wrapper lives in src/dnd/SortableNode.tsx.

/** A group's session body — also the "drop session here" target when the
 *  pointer is over the body rather than a specific card (the dashed ring).
 *  Disabled while the group is full, unless the dragged card is a member. */
function GroupSessionBody({ group, maxGroupSize, sessions, renderCard, className, domId }: {
  group: SessionGroup
  maxGroupSize: number
  sessions: SessionInfo[]
  renderCard: (s: SessionInfo, containerGroupId?: string, isFirst?: boolean, isLast?: boolean, idx?: number) => ReactNode
  className?: string
  /** DOM id for the header's aria-controls (separate namespace from the
   *  dnd-kit droppable id). */
  domId?: string
}) {
  const dnd = useDndContext()
  const activePayload = dndPayloadOf(dnd.active?.data.current)
  const draggingCard = activePayload?.kind === 'sidebar-card' ? activePayload.id : null
  // The "drop session here" ring is for session cards only — a group-card or
  // panel-header drag crossing the body must never light it (nothing accepts
  // those here).
  const full = group.sessionIds.length >= maxGroupSize
  const acceptCard = !!draggingCard && (!full || group.sessionIds.includes(draggingCard))
  const { setNodeRef, isOver } = useDroppable({
    id: `group-body-${group.id}`,
    disabled: !acceptCard,
    data: dndData({ kind: 'group-card', id: group.id }),
  })
  return (
    <div
      id={domId}
      ref={setNodeRef}
      className={`${className ?? 'group-sessions'}${isOver ? ' drop-target' : ''}`}
    >
      <SortableContext items={sessions.map((s) => s.id)} strategy={verticalListSortingStrategy}>
        {sessions.map((s, i) => renderCard(s, group.id, false, i === sessions.length - 1, i))}
      </SortableContext>
    </div>
  )
}

interface Props {
  sessions: SessionInfo[]
  /** False until the first WS sessions-snapshot lands. Drives the sidebar
   *  skeleton so "No sessions yet" doesn't flash during initial load. */
  sessionsLoaded?: boolean
  /** All sessions currently open in the chat grid (0-maxOpen). Any item whose
   *  id is in here is rendered as "open" in the sidebar (distinct from
   *  "focused" — the single panel receiving keyboard input). */
  openIds: string[]
  /** The id of the focused panel, or null. Gets the strongest highlight. */
  focusedId: string | null
  defaults: { cwd?: string; model?: string }
  /** Server-configured model list (from /api/config). Shown first in the
   *  new-session dialog's Model picker so the user always has a baseline. */
  serverModels?: string[]
  /** Active profile's model capability declarations (reasoning levels for the dialog). */
  modelCapabilities?: Record<string, import('../../shared/model-capability').ModelCapabilityDeclaration>
  /** Ids currently being resumed — item is disabled while the POST is in flight. */
  resumingIds?: Set<string>
  /** Map of sessionId → true when the session has a newer lastTurnAt than
   *  the user has seen (and isn't currently open). */
  unread?: Record<string, boolean>
  /** Ids playing the local delete-exit animation while the server DELETE is
   *  in flight. */
  deletingIds?: Set<string>
  onSelect: (id: string) => void
  onCreate: (form: NewSessionForm) => void
  /** Opens the global Plugin Center. Rendered as a sidebar action directly
   *  below the New button. Omitted in embedders that do not host it. */
  onOpenPluginCenter?: () => void
  /** Opens the global Automations page (sidebar action). */
  onOpenAutomations?: () => void
  /** Whether the Plugin Center main page is the active main-column page. */
  pluginCenterActive?: boolean
  /** Whether the Automations page is the active main-column page. */
  automationsActive?: boolean
  /** Immediately create from server defaults, without opening the dialog. */
  onNewDefaultSession?: () => void
  /** Global first-party tool defaults (server config map) — forwarded to
   *  <NewSessionDialog> so the create form can offer per-server checkboxes
   *  pre-checked from the global default. */
  firstPartyTools?: Record<string, { enabled: boolean }>
  onDelete: SessionDeleteHandler
  /** Put a live, idle session into dormant state (release the SDK
   *  subprocess) without deleting it. Reversible via resume. */
  onSleep: (id: string) => void
  /** Pin/unpin a session to the top of its sidebar section. */
  onTogglePin?: (id: string) => void
  /** Close the panel for a session if it's currently open in the main grid.
   *  No-op when the session isn't open. Used by the right-click menu. */
  onClosePanel?: (id: string) => void
  /** Fork a session — server spawns a new session whose transcript is
   *  seeded from this one. Used by the right-click menu. */
  onFork?: (id: string) => void
  /** Open the automations manager pre-targeted at this session. */
  onAutomate?: (id: string) => void
  /** Create a new empty session reusing the source's cwd/model/permissionMode
   *  but without any conversation history. Used by the right-click menu. */
  onNewLikeThis?: (id: string) => void
  /** Delete the session and create a fresh one with the same config. */
  onRestart?: (id: string) => void
  /** Called when the user drops a card onto another one. `position` tells
   *  the parent whether to insert before or after the target. */
  onReorder?: (draggedId: string, targetId: string, position: 'before' | 'after') => void
  /** Drop a card onto a group header or its empty body. The session is
   *  added to the group's `sessionIds` (if not already present). Tag
   *  semantics — the session stays in any other groups it's in. */
  onDropIntoGroup?: (sessionId: string, groupId: string) => void
  /** Drop a card onto another card that lives inside a group. Ensures
   *  the dragged session is in the group, then reorders within the
   *  group's sessionIds. Separate from onReorder because the latter
   *  only touches the global sidebarOrder — never the group tag
   *  membership. */
  onReorderInGroup?: (
    draggedId: string,
    targetId: string,
    position: 'before' | 'after',
    groupId: string,
  ) => void
  /** Drag-and-drop reorder of the `groups` array. Drag surface = the group
   *  section headers (vertical). Position is relative to the target group. */
  onReorderGroups?: (draggedId: string, targetId: string, position: 'before' | 'after') => void
  /** Keyboard / context-menu fallback — swap a group with its neighbour. */
  onMoveGroup?: (groupId: string, direction: 'up' | 'down') => void
  /** App-level dialog hosts (App's stripDialogs). Deliberately lifted, not
   *  local useDialogHosts state: the perm-variant Overlay these dialogs use
   *  is panel-scoped BY DESIGN (see Overlay's FIXED_BACKDROP_VARIANTS), so a
   *  locally-rendered host would confine every prompt/confirm to the sidebar
   *  box. Rendering App-level makes them full-viewport like the header's. */
  askConfirm: (config: ConfirmRequest) => void
  askPrompt: (config: PromptRequest) => void
  /** New-session dialog open state is lifted so App-level shortcuts
   *  (Alt+N) can open it. Uncontrolled mode falls back to internal state. */
  newSessionDialogOpen?: boolean
  onNewSessionDialogChange?: (open: boolean) => void
  /** Group pre-targeted by the group menu's "New session in this group…"
   *  row (App-owned so the nav-strip surface shares it). Overrides the
   *  active-group fallback in the dialog's group picker. */
  newSessionInitialGroupId?: string
  /** Opens the new-session dialog pre-targeted at a group — the group
   *  context menu's create row. App wires both menu surfaces to one owner. */
  onNewSessionInGroup?: (groupId: string) => void
  // --- Group management ---
  /** Persisted list of user-created session groups. */
  groups: SessionGroup[]
  /** Pre-computed sidebar sections for grouped rendering. Empty when no groups exist. */
  sidebarSections: SidebarSection[]
  /** Map of groupId → true when the group is collapsed. */
  collapsedGroups: Record<string, boolean>
  /** Open a group: show the member it last showed. An empty group has
   *  nothing to show — App opens the new-session dialog pre-targeted at it. */
  onActivateGroup: (groupId: string) => void
  /** Create a new empty group and return its id. */
  onCreateGroup: (name: string) => string
  /** Delete a group. Members fall back to "Ungrouped" unless the confirm
   *  dialog's opt-in checkbox asks to delete them too. */
  onDeleteGroup: GroupDeleteHandler
  /** Rename an existing group. */
  onRenameGroup: (groupId: string, name: string) => void
  /** Move a session to a group (exclusive — removes from current group). */
  onAddToGroup: (sessionId: string, groupId: string) => void
  /** Toggle a group's collapsed state in the sidebar. */
  onToggleGroupCollapse: (groupId: string) => void
  /** The id of the group whose sessions are currently open in the main
   *  grid, or null when no group is active. Used to pre-select the group
   *  in the new-session dialog. */
  activeGroupId?: string | null
  /** Per-group capacity (App's `maxGroupSize`). This is the number of sessions
   *  allowed in a group — NOT squeezed to 1 on mobile the way panel count is,
   *  so it's the correct threshold for deciding whether a group is full. */
  maxGroupSize: number
  /** On mobile only one panel shows at a time, so "activating" a group (a
   *  panel-swap affordance) is meaningless. When true, group headers toggle
   *  collapse instead. */
  isMobile?: boolean
}

export const SessionList = memo(function SessionList({
  sessions,
  sessionsLoaded,
  openIds,
  focusedId,
  defaults,
  serverModels,
  modelCapabilities,
  resumingIds,
  unread,
  deletingIds,
  groups,
  sidebarSections,
  collapsedGroups,
  onActivateGroup,
  onCreateGroup,
  onDeleteGroup,
  onRenameGroup,
  onAddToGroup,
  onToggleGroupCollapse,
  onSelect,
  onCreate,
  onOpenPluginCenter,
  pluginCenterActive,
  onOpenAutomations,
  automationsActive,
  onNewDefaultSession,
  firstPartyTools,
  onDelete,
  onSleep,
  onTogglePin,
  onClosePanel,
  onFork,
  onNewLikeThis,
  onAutomate,
  onRestart,
  onReorder,
  onDropIntoGroup,
  onReorderInGroup,
  onReorderGroups,
  onMoveGroup,
  newSessionDialogOpen,
  onNewSessionDialogChange,
  newSessionInitialGroupId,
  onNewSessionInGroup,
  activeGroupId,
  maxGroupSize,
  isMobile,
  askConfirm,
  askPrompt,
}: Props) {
  const [uncontrolledShow, setUncontrolledShow] = useState(false)
  const showDialog = newSessionDialogOpen ?? uncontrolledShow
  const newSessionPresence = useExitPresence(showDialog)
  const setShowDialog = (v: boolean) => {
    if (onNewSessionDialogChange) onNewSessionDialogChange(v)
    else setUncontrolledShow(v)
  }
  // A fresh dialog instance per open. useExitPresence keeps the dialog mounted
  // through its 180ms exit, so a reopen inside that window would otherwise
  // reuse the previous open's form state (group pick, pending new-group name,
  // cwd prefill, the submitting latch). Bumping a key on the open rising edge
  // — during render, before paint — remounts the dialog so every field seeds
  // from the current props at one decision point.
  //
  // React's "adjust state when a prop changes" pattern: the previous value is
  // STATE, not a ref, so a discarded concurrent render rolls the edge back
  // with it (a ref write would survive the discard and consume the edge
  // without committing the key bump). The guarded render-phase setState
  // converges in one re-render.
  const [dialogOpenKey, setDialogOpenKey] = useState(0)
  const [prevDialogShow, setPrevDialogShow] = useState(showDialog)
  if (showDialog !== prevDialogShow) {
    setPrevDialogShow(showDialog)
    if (showDialog) setDialogOpenKey((k) => k + 1)
  }
  /** Which card is currently in inline-rename mode, and the draft text. */
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  /** Title the card had when inline-rename OPENED. Used to tell "the user
   *  typed nothing" apart from "the user deliberately re-typed the old value"
   *  — the first must never send (it would revert a rename some other surface
   *  made while the field was open), the second must. */
  const renameOpenedRef = useRef('')
  /** Id whose rename the editor currently belongs to. A late PATCH failure may
   *  land after the user has already moved on to renaming a different session;
   *  it must not steal the editor back. */
  const renameOwnerRef = useRef<string | null>(null)
  /** Active right-click menu. `id` tells us which session it targets. */
  const t = useT('nav')
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null)
  /** When the user drags a folder onto the "New" button we
   *  pre-fill the dialog's cwd here and open it. `undefined` means
   *  "use defaults" (the dialog behaves as before). */
  const [prefilledCwd, setPrefilledCwd] = useState<string | undefined>(undefined)
  /** Visual highlight while a file is being dragged over the button. */
  const [dropZoneActive, setDropZoneActive] = useState(false)
  /** Global toast hub. `showFolderDropError` becomes `toast.error(...)`
   *  and the previous inline `successMsg` banner becomes `toast.success(...)`. */
  const toast = useToast()
  // --- Confirm / Prompt dialogs come from App (see the askConfirm/askPrompt
  // props) — the app-level hosts render full-viewport; a local host would be
  // panel-scoped. ---
  /** Pending group context menu target — the group id whose right-click
   *  context menu (on the section header) should open. Null when closed. */
  const [groupMenuTarget, setGroupMenuTarget] = useState<string | null>(null)
  const [groupMenuPos, setGroupMenuPos] = useState<{ x: number; y: number } | null>(null)
  // One-shot entrance stagger: the sidebar's session cards fade+rise in a
  // cascade for the short window after the list actually populates, then the
  // session-entering class drops so Virtuoso's scroll re-mounts (and any
  // later re-render) never replay it.
  const [entered, setEntered] = useState(false)
  // Start the window only once cards are present (not at mount — a slow load
  // shows the skeleton, and flipping `entered` under it would skip the
  // cascade). Window = STAGGER_MS + the moderate 180ms animation, so even the
  // last staggered card's animation finishes inside the armed window.
  const ENTRANCE_WINDOW_MS = 650
  useEffect(() => {
    if (entered || sessions.length === 0) return
    const id = setTimeout(() => setEntered(true), ENTRANCE_WINDOW_MS)
    return () => clearTimeout(id)
  }, [entered, sessions.length])
  // Overlay scrollbar: covers the grouped view (.session-list scrolls
  // natively) and the flat view (Virtuoso's internal scroller). Only the
  // axis that actually overflows shows a thumb, so wiring both is safe.
  const setListScroller = useOverlayScrollbar({ autoHide: 'leave' })
  // The focused session's halo travels between rows — the tab lens language
  // translated to a vertical list. The halo shares the scroller's ref.
  const listRef = useRef<HTMLDivElement>(null)
  const { lensRef: listHaloRef, ready: listHaloReady } = useSlidingLens(
    listRef,
    '.session-item-shell.focused',
  )
  const setListRef = useCallback((el: HTMLDivElement | null) => {
    listRef.current = el
    setListScroller(el)
  }, [setListScroller])
  const setVirtuosoScroller = useOverlayScrollbar({ autoHide: 'leave' })
  // Virtuoso's scrollerRef passes Window | HTMLElement | null; narrow to
  // HTMLElement for the overlay hook (Virtuoso's internal scroller is always
  // an element in practice).
  const virtuosoScrollerRef = useCallback((ref: Window | HTMLElement | null) => {
    setVirtuosoScroller(ref instanceof HTMLElement ? ref : null)
  }, [setVirtuosoScroller])

  /** Capture the current nav positions (sidebar cards + header strip slots)
   *  and return a function that animates any moved rows after React applies a
   *  reorder — the classic FLIP pattern (see `src/utils/flip.ts`). Used by
   *  both drag/drop reorder and keyboard/context-menu moves; the shared util
   *  keeps the curve and reduced-motion gate identical to the group reorder.
   *  Both surfaces animate because both show the same list at once (see
   *  utils/nav-strip-mount). */
  const prepareMoveAnimation = useCallback(() => prepareSessionMoveFlip(), [])

  // ── Stable callbacks for SessionCard ─────────────────────────
  const handleCardContextMenu = useCallback((e: React.MouseEvent, id: string) => {
    setMenu({ x: e.clientX, y: e.clientY, id })
  }, [])

  // Drag/reorder now flows through the App-level DndContext (dnd-kit):
  // sortable nodes here only report geometry, and the live/cross-container
  // moves are resolved there. The FLIP wrappers below still serve the
  // keyboard/context-menu reorder paths.

  const handleRenameDraftChange = useCallback((draft: string) => {
    setRenameDraft(draft)
  }, [])

  const startRename = useCallback((s: SessionInfo) => {
    setRenamingId(s.id)
    setRenameDraft(s.title ?? '')
    renameOpenedRef.current = s.title ?? ''
    renameOwnerRef.current = s.id
  }, [])

  /** Commit an inline rename.
   *
   *  `previousTitle` is the session's CURRENT title at commit time (the card
   *  passes `s.title`, which tracks the WS broadcast), not the snapshot taken
   *  at startRename — a rename that re-asserts the value seen at open must
   *  still be sent if some other surface (SettingsPanel's title field, fork,
   *  auto-title) changed the title underneath.
   *
   *  The no-op check compares against the STORED value verbatim: only skip
   *  when the PATCH would write back exactly what is already there. A
   *  whitespace-only tidy of a padded title IS a change and must be sent. */
  const commitRename = useCallback(async (id: string, title: string, previousTitle: string) => {
    const next = title.trim()
    const close = () => {
      setRenamingId(null)
      if (renameOwnerRef.current === id) renameOwnerRef.current = null
    }
    // (a) The user typed nothing at all. Do NOT send: while the field was open
    //     another surface (SettingsPanel's title field, fork, auto-title) may
    //     have renamed the session, and a blind PATCH here would revert it.
    // (b) The value we would write is already stored. Nothing to do.
    //     A whitespace-only tidy of a padded title is NOT this case — the
    //     stored value is compared verbatim, so trimming padding still sends.
    if (title === renameOpenedRef.current || next === previousTitle) {
      close()
      return
    }
    close()
    try {
      await api.patch<{ session: SessionInfo }>(`/sessions/${id}`, { title: next })
    } catch (err) {
      // Reopen with the typed text only if this rename still owns the editor.
      // A late failure must not yank focus away from whatever the user is
      // doing now (they may be mid-typing another rename, or in the composer).
      if (renameOwnerRef.current == null) {
        setRenamingId(id)
        setRenameDraft(next)
        renameOpenedRef.current = next
        renameOwnerRef.current = id
      }
      toast.error(t('sessionList.renameFailed', { message: (err as Error).message }))
    }
  }, [toast, t])

  const cancelRename = useCallback(() => {
    setRenamingId(null)
    renameOwnerRef.current = null
  }, [])

  /** Extract an absolute path from a drop event. Browsers don't expose
   *  file system paths on File objects (unlike Electron), but on Linux /
   *  macOS desktop file managers populate `text/uri-list` with
   *  `file:///abs/path\n` — that's what we rely on. Returns null when
   *  no usable path was carried. */
  const extractDroppedPath = (e: React.DragEvent): string | null => {
    const uris = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain')
    if (!uris) return null
    // uri-list lines are the URIs themselves; comments start with '#'.
    const line = uris
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#'))
    if (!line) return null
    if (!line.startsWith('file://')) return null
    try {
      const url = new URL(line)
      // file:///home/x → /home/x. decodeURI turns %20 etc. back.
      return decodeURIComponent(url.pathname)
    } catch {
      return null
    }
  }

  /** Resolve the dropped path to a cwd via the server (file → parent
   *  directory) and open the dialog pre-filled. Errors become an alert;
   *  no stored state. */
  const handleFolderDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    setDropZoneActive(false)
    const path = extractDroppedPath(e)
    if (!path) {
      // User might have dragged from another browser window or dropped
      // a non-file source (selected text). Nothing actionable.
      return
    }
    try {
      const res = await api.get<{ cwd: string }>(
        `/fs/resolve-cwd?path=${encodeURIComponent(path)}`,
      )
      setPrefilledCwd(res.cwd)
      setShowDialog(true)
    } catch (err) {
      toast.error(t('sessionList.folderFailed', { message: (err as Error).message }))
    }
  }

  /** O(1) lookups for open-session state. */
  const openIdSet = useMemo(() => new Set(openIds), [openIds])

  /** Wrapped cross-section move (context-menu "Move to group" / "Remove from
   *  group"; the drag-drop path is resolved by App's DndContext). Without
   *  FLIP the row teleports to its new section the instant `groups` state
   *  flips — using the same animation as keyboard reorder keeps the
   *  motion language consistent. */
  const animatedAddToGroup = useCallback(
    (sessionId: string, groupId: string) => {
      const animateMove = prepareMoveAnimation()
      ;(onDropIntoGroup ?? onAddToGroup)(sessionId, groupId)
      animateMove()
    },
    [onDropIntoGroup, onAddToGroup, prepareMoveAnimation],
  )

  /** Render a SessionCard with all shared props pre-bound. Extracted from
   *  the 3 render sites (grouped, ungrouped-section, flat) to avoid
   *  duplicating 17+ props. The shell div is the dnd-kit sortable node; the
   *  drag activator is the card surface itself (dragListeners spread on the
   *  card root, before its own handlers so selection keys win). */
  const renderCard = useCallback(
    (s: SessionInfo, containerGroupId?: string, isFirst = false, isLast = false, idx = 0) => {
      const isDeleting = deletingIds?.has(s.id) ?? false
      const isResuming = resumingIds?.has(s.id) ?? false
      const sortableDisabled = isMobile || isResuming || isDeleting || (!onReorder && !onReorderInGroup)
      return (
        <SortableNode
          key={s.id}
          id={s.id}
          data={dndData({ kind: 'sidebar-card', id: s.id }, { containerGroupId })}
          disabled={sortableDisabled}
          className={`session-item-shell${isDeleting ? ' deleting' : ''}${isFirst ? ' list-first' : ''}${isLast ? ' list-last' : ''}${s.id === focusedId ? ' focused' : ''}`}
          style={{ '--stagger': `${Math.min(idx, 12) * 30}ms` } as CSSProperties}
          nodeAttrs={{ 'data-session-card-id': s.id }}
        >
          {({ isDragging, listeners }) => (
            <SessionCard
              session={s}
              isOpen={openIdSet.has(s.id)}
              isFocused={s.id === focusedId}
              isResuming={isResuming}
              hasUnread={!!unread?.[s.id]}
              focusKey={focusedId}
              isDragging={isDragging}
              isDeleting={isDeleting}
              isRenaming={renamingId === s.id}
              dragListeners={listeners}
              onSelect={onSelect}
              onContextMenu={handleCardContextMenu}
              onDelete={onDelete}
              renameDraft={renameDraft}
              onRenameDraftChange={handleRenameDraftChange}
              onCommitRename={commitRename}
              onCancelRename={cancelRename}
              onStartRename={startRename}
            />
          )}
        </SortableNode>
      )
    },
    [isMobile, openIdSet, focusedId, resumingIds, unread, deletingIds, renamingId, onSelect, handleCardContextMenu, onDelete, onReorder, onReorderInGroup, renameDraft, handleRenameDraftChange, commitRename, cancelRename, startRename],
  )

  /** Resolve which ordered list a session belongs to and, when it lives in
   *  a group, that group's id. The flat view orders `sessions`; the
   *  grouped view splits across sections. Returns the sibling list (in
   *  display order) plus the containing groupId (undefined for the flat
   *  view or the Ungrouped section). */
  const resolveSiblings = useCallback(
    (id: string): { list: SessionInfo[]; groupId?: string } | null => {
      if (sidebarSections.length > 0) {
        for (const sec of sidebarSections) {
          if (sec.sessions.some((s) => s.id === id)) {
            return {
              list: sec.sessions,
              groupId: sec.kind === 'group' ? sec.group.id : undefined,
            }
          }
        }
        return null
      }
      return sessions.some((s) => s.id === id) ? { list: sessions } : null
    },
    [sidebarSections, sessions],
  )

  /** Keyboard-accessible reorder. Moves `id` one step up/down within its
   *  current section by delegating to the same handlers drag-and-drop uses
   *  — so the two paths stay behaviourally identical. */
  const handleMove = useCallback(
    (id: string, direction: 'up' | 'down') => {
      const sib = resolveSiblings(id)
      if (!sib) return
      const idx = sib.list.findIndex((s) => s.id === id)
      if (idx < 0) return
      const offset = direction === 'up' ? -1 : 1
      const target = sib.list[idx + offset]
      // Section order is bucket-partitioned (pinned -> active -> dormant):
      // edges and band boundaries are both no-ops (pin/unpin changes bands).
      if (!target || !sameSidebarBand(target, sib.list[idx])) return
      const animateMove = prepareMoveAnimation()
      const position = direction === 'up' ? 'before' : 'after'
      if (sib.groupId && onReorderInGroup) onReorderInGroup(id, target.id, position, sib.groupId)
      else onReorder?.(id, target.id, position)
      animateMove()
    },
    [resolveSiblings, onReorder, onReorderInGroup, prepareMoveAnimation],
  )

  /** Determine whether a group's sessions currently occupy the main-area
   *  panels (i.e. its sessions match `openIds`). Used for the active highlight. */
  const isGroupActive = (group: SessionGroup): boolean => {
    if (openIds.length === 0) return false
    const set = new Set(group.sessionIds)
    return openIds.every((id) => set.has(id))
  }

  return (
    <>
      <div className="session-list-top">
        <HoverHint
          label={t('newButton.hint')}
          side="bottom"
          align="start"
        >
          {/* Shared create menu: New session… opens the dialog, the optional
              default item creates immediately, and New group… opens the name
              prompt. Folder drops always open the pre-filled dialog. */}
          <CreateMenuButton
            className={`sidebar-action-btn new-session-btn ${dropZoneActive ? 'drop-target' : ''}`}
            onNewSession={() => setShowDialog(true)}
            onNewDefaultSession={onNewDefaultSession}
            onCreateGroup={onCreateGroup}
            askPrompt={askPrompt}
            onDragOver={(e) => {
              // Accept anything that carries a file-uri — that covers folder
              // drops from native file managers (Nautilus, Finder, Windows
              // Explorer all write text/uri-list). We *don't* preventDefault
              // for in-app session-card drags; those are handled elsewhere.
              if (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes('text/uri-list')) {
                e.preventDefault()
                setDropZoneActive(true)
              }
            }}
            onDragLeave={() => setDropZoneActive(false)}
            onDrop={(e) => void handleFolderDrop(e)}
          >
            <IconSquarePen size={16} />
            {t('newButton.label')}
          </CreateMenuButton>
        </HoverHint>
        {onOpenPluginCenter && (
          <HoverHint label={t('plugins.hint')} side="bottom" align="start">
            <button
              type="button"
              className={`sidebar-action-btn${pluginCenterActive ? ' active' : ''}`}
              aria-current={pluginCenterActive ? 'page' : undefined}
              onClick={onOpenPluginCenter}
            >
              <IconLayers size={16} />
              {t('plugins.open')}
            </button>
          </HoverHint>
        )}
        {onOpenAutomations && (
          <HoverHint label={t('automations.hint')} side="bottom" align="start">
            <button
              type="button"
              className={`sidebar-action-btn${automationsActive ? ' active' : ''}`}
              aria-current={automationsActive ? 'page' : undefined}
              onClick={onOpenAutomations}
            >
              <IconClock size={16} />
              {t('automations.open')}
            </button>
          </HoverHint>
        )}
      </div>
      <div className={`session-list${entered ? '' : ' session-entering'}`} ref={setListRef}>
          <span
            className="session-list-halo"
            ref={listHaloRef}
            data-ready={listHaloReady ? 'true' : undefined}
            aria-hidden="true"
          />
          {sessions.length === 0 ? (
            sessionsLoaded === false ? (
              <Skeleton rows={5} className="sidebar-skeleton" />
            ) : (
              <div className="sidebar-empty-note">
                {t('empty.none')}
              </div>
            )
          ) : sidebarSections.length > 0 ? (
          // ── Sectioned view (groups exist). One SortableContext over all
          // group sections: useSortable needs it to resolve an item's index
          // (without it sections never compute displacement transforms). The
          // Ungrouped section isn't a sortable member — its cards have their
          // own context below.
          <SortableContext items={sidebarSections.filter((s) => s.kind === 'group').map((s) => s.group.id)} strategy={verticalListSortingStrategy}>
          {sidebarSections.map((sec) => {
            if (sec.kind === 'group') {
              const collapsed = !!collapsedGroups[sec.group.id]
              const active = isGroupActive(sec.group)
              // A group with no member in the sidebar list (never filled, or
              // every member was moved out / deleted) has no session to show.
              const isEmpty = sec.sessions.length === 0
              // Aggregate badges for the collapsed header so a user who has
              // hidden a group still sees something is happening inside it.
              // Unread is "session has a newer turn than user has seen AND
              // isn't currently open"; pending counts permission/question
              // requests waiting for the user; waiting counts sessions whose
              // parent turn ended but still have background subagents running.
              // All are per-session signals — we sum across the group's
              // sessions only when collapsed (when expanded each card carries
              // its own).
              let groupUnread = 0
              let groupPending = 0
              let groupWaiting = 0
              // Computed even when expanded: the hover card and the collapsed
              // badges share one source (the badges only render while collapsed).
              for (const s of sec.sessions) {
                if (unread?.[s.id]) groupUnread += 1
                groupPending += s.pendingPermissionCount ?? 0
                // Waiting mirrors the per-card status dot: the parent turn
                // finished but background (async) subagents are still running.
                // Shared isWaiting() keeps this in lockstep with the card.
                if (isWaiting(s)) groupWaiting += 1
              }
              const groupHover = (
                <div className="hover-pop-stack">
                  <div>
                    {isEmpty
                      ? t('group.hover.newSession', { name: sec.group.name })
                      : isMobile
                        ? t(collapsed ? 'group.hover.expand' : 'group.hover.collapse', { name: sec.group.name })
                        : t('group.hover.activate', { name: sec.group.name })}
                  </div>
                  <div>
                    <HoverValue>{sec.sessions.length}</HoverValue>{' '}
                    {t.plural('group.sessionsSuffix', sec.sessions.length)}
                  </div>
                  {!isMobile && (
                    <div>{t('group.hover.contextHint')}</div>
                  )}
                  {groupPending > 0 && (
                    <div>
                      <HoverValue>{groupPending}</HoverValue>{' '}
                      {t.plural('group.pendingSuffix', groupPending)}
                    </div>
                  )}
                  {groupWaiting > 0 && (
                    <div>
                      <HoverValue>{groupWaiting}</HoverValue>{' '}
                      {t.plural('group.waitingSuffix', groupWaiting)}
                    </div>
                  )}
                  {groupUnread > 0 && (
                    <div>
                      <HoverValue>{groupUnread}</HoverValue>{' '}
                      {t.plural('group.unreadSuffix', groupUnread)}
                    </div>
                  )}
                </div>
              )
              const groupBodyId = `group-body-${sec.group.id}`
              const handleHeaderAction = () => {
                // Opening a group is App's single decision point: non-empty
                // shows its remembered member; empty opens the new-session
                // dialog targeted at it. On mobile only a non-empty group has
                // a body to collapse.
                if (isMobile && !isEmpty) onToggleGroupCollapse(sec.group.id)
                else onActivateGroup(sec.group.id)
              }
              return (
                // The whole section is the sortable node (live-displaces when
                // groups reorder); the header strip is the drag activator.
                // Dropping a session card on the header or body moves it into
                // the group — resolved by App's DndContext onDragEnd (the
                // payload kind of the section node is `group-card`).
                <SortableNode
                  key={sec.group.id}
                  id={sec.group.id}
                  data={dndData(
                    { kind: 'group-card', id: sec.group.id },
                    // origin drives App's renderDndGhost: a section drag lifts
                    // a real header+cards preview.
                    { axis: 'y', origin: 'sidebar-section' },
                  )}
                  disabled={!onReorderGroups || isMobile || groups.length <= 1}
                  className={`session-section ${active ? 'group-active' : ''}`}
                  nodeAttrs={{ 'data-group-section-id': sec.group.id }}
                  extraDrop={{
                    // Independent drop target for "move a session card into
                    // this group" — must stay enabled even when the section
                    // sortable is disabled (single group), and it drives the
                    // header's drop ring.
                    id: `group-head-${sec.group.id}`,
                    data: dndData({ kind: 'group-card', id: sec.group.id }),
                    disabled: isMobile || !onDropIntoGroup,
                  }}
                >
                  {({ isDragging: groupDragging, isOverDrop, setActivatorNodeRef, listeners }) => (
                    <>
                  <HoverHint
                    label={groupHover}
                    side="right"
                    align="start"
                  >
                  <div
                    ref={setActivatorNodeRef}
                    className={`session-group-header list-first${collapsed || isEmpty ? ' list-last' : ''} ${
                      groupDragging ? 'dragging' : ''
                    } ${
                      isOverDrop ? 'drop-target' : ''
                    }`}
                    role="button"
                    tabIndex={0}
                    aria-label={
                      isEmpty
                        ? t('group.newSession', { name: sec.group.name })
                        : isMobile
                          ? collapsed
                            ? t('group.expand', { name: sec.group.name })
                            : t('group.collapse', { name: sec.group.name })
                          : t('group.activate', { name: sec.group.name })
                    }
                    {...listeners}
                    aria-controls={isEmpty ? undefined : groupBodyId}
                    // An empty group has no session to activate: opening it runs
                    // App's handleActivateGroup, which opens the new-session dialog
                    // pre-targeted at it. On mobile a single panel is shown, so
                    // "activating" a non-empty group (swapping the whole panel set)
                    // is meaningless — the header toggles collapse instead, and
                    // sessions are opened by tapping the cards inside. On desktop
                    // it activates the group as usual.
                    onClick={handleHeaderAction}
                    onKeyDown={(e) => {
                      // Native button semantics: Space + Enter run the same action
                      // as click. We don't intercept Tab/Shift+Tab so focus order
                      // stays natural (header → collapse arrow → cards).
                      if (e.target !== e.currentTarget) return
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        handleHeaderAction()
                      }
                    }}
                    // Group management (rename / delete / reorder) lives in
                    // this right-click menu — it used to be reachable from the
                    // group pills too, but the pills are gone (creating a group
                    // is the "New" menu; opening a group is this header).
                    onContextMenu={(e) => {
                      e.preventDefault()
                      setGroupMenuTarget(sec.group.id)
                      setGroupMenuPos({ x: e.clientX, y: e.clientY })
                    }}
                  >
                    {isEmpty ? (
                      // No body to collapse — a muted plus marks the header as
                      // "create a session in this group" while keeping the
                      // same 16px slot so names stay aligned across groups.
                      <span className="group-collapse-arrow" aria-hidden>
                        <IconPlus size={12} />
                      </span>
                    ) : (
                      <button
                        className="group-collapse-arrow"
                        onClick={(e) => { e.stopPropagation(); onToggleGroupCollapse(sec.group.id) }}
                        onKeyDown={(e) => {
                          // Stop Enter/Space from bubbling to the parent
                          // header (which would re-activate the group). The
                          // arrow toggles collapse only.
                          if (e.key === 'Enter' || e.key === ' ') e.stopPropagation()
                        }}
                        title={
                          collapsed
                            ? t('group.expand', { name: sec.group.name })
                            : t('group.collapse', { name: sec.group.name })
                        }
                        aria-expanded={!collapsed}
                        aria-controls={groupBodyId}
                        aria-label={
                          collapsed
                            ? t('group.expand', { name: sec.group.name })
                            : t('group.collapse', { name: sec.group.name })
                        }
                      >
                        {collapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
                      </button>
                    )}
                    <span className="group-header-name">{sec.group.name}</span>
                    <span className="group-header-count">{sec.sessions.length}</span>
                    {collapsed && groupPending > 0 && (
                      <span
                        className="group-header-badge group-header-badge-pending"
                        aria-label={t.plural('group.pendingBadge', groupPending)}
                      >
                        {groupPending}
                      </span>
                    )}
                    {collapsed && groupWaiting > 0 && (
                      <span
                        className="group-header-badge group-header-badge-waiting"
                        aria-label={t('group.waitingBadge', { count: groupWaiting })}
                      >
                        {groupWaiting}
                      </span>
                    )}
                    {collapsed && groupUnread > 0 && (
                      <span
                        className="group-header-badge group-header-badge-unread"
                        aria-label={t('group.unreadBadge', { count: groupUnread })}
                      >
                        {groupUnread}
                      </span>
                    )}
                  </div>
                  </HoverHint>
                  <AnimatedCollapse open={!collapsed} className="session-group-collapse">
                    {sec.sessions.length > 0 ? (
                      <GroupSessionBody
                        group={sec.group}
                        maxGroupSize={maxGroupSize}
                        sessions={sec.sessions}
                        renderCard={renderCard}
                        domId={groupBodyId}
                      />
                    ) : null}
                  </AnimatedCollapse>
                    </>
                  )}
                </SortableNode>
              )
            }
            if (sec.kind === 'ungrouped') {
              return (
                <div key="ungrouped" className="session-section session-section-ungrouped">
                  <div className="session-section-header ungrouped-header">
                    <span className="ungrouped-header-icon"><IconSquare size={12} /></span>
                    <span className="group-header-name">{t('section.ungrouped')}</span>
                    <span className="group-header-count">{sec.sessions.length}</span>
                  </div>
                  <div className="group-sessions">
                    <SortableContext items={sec.sessions.map((s) => s.id)} strategy={verticalListSortingStrategy}>
                      {sec.sessions.map((s, i) =>
                        renderCard(s, undefined, i === 0, i === sec.sessions.length - 1, i),
                      )}
                    </SortableContext>
                  </div>
                </div>
              )
            }
            return null
          })}
          </SortableContext>
          ) : (
            // ── Flat view (no groups) — virtualized. SortableContext wraps
            // the list so cards reorder live; only rendered items register
            // as droppables, which is fine for pointer-driven drags.
            <SortableContext items={sessions.map((s) => s.id)} strategy={verticalListSortingStrategy}>
              <Virtuoso
                data={sessions}
                className="u-grow"
                scrollerRef={virtuosoScrollerRef}
                itemContent={(index, s) =>
                  renderCard(s, undefined, index === 0, index === sessions.length - 1, index)
                }
              />
            </SortableContext>
          )}
      </div>

      {menu && (() => {
        const sib = resolveSiblings(menu.id)
        const idx = sib ? sib.list.findIndex((s) => s.id === menu.id) : -1
        const sameBand = (offset: number) => {
          if (!sib || idx < 0) return false
          const neighbour = sib.list[idx + offset]
          return !!neighbour && sameSidebarBand(neighbour, sib.list[idx])
        }
        const canMoveUp = !!onReorder && sameBand(-1)
        const canMoveDown = !!onReorder && sameBand(1)
        return <SessionContextMenu
        anchor={menu}
        session={sessions.find((s) => s.id === menu.id)}
        isOpen={openIdSet.has(menu.id)}
        onClose={() => setMenu(null)}
        onRename={(s) => startRename(s)}
        onClosePanel={(id) => onClosePanel?.(id)}
        onDelete={onDelete}
        onSleep={(id) => onSleep(id)}
        onTogglePin={onTogglePin}
        onMove={handleMove}
        canMoveUp={canMoveUp}
        canMoveDown={canMoveDown}
        onFork={(id) => onFork?.(id)}
        onNewLikeThis={(id) => onNewLikeThis?.(id)}
        onAutomate={onAutomate}
        onRestart={(id) => onRestart?.(id)}
        groups={groups}
        onAddToGroup={animatedAddToGroup}
        maxGroupSize={maxGroupSize}
        onShowSuccess={toast.success}
        onAskConfirm={askConfirm}
      />
      })()}

      {newSessionPresence.shouldRender && (
        <NewSessionDialog
          key={dialogOpenKey}
          open={showDialog}
          defaults={defaults}
          serverModels={serverModels}
          modelCapabilities={modelCapabilities}
          initialCwd={prefilledCwd}
          initialGroupId={newSessionInitialGroupId ?? activeGroupId ?? undefined}
          groups={groups}
          maxGroupSize={maxGroupSize}
          firstPartyTools={firstPartyTools}
          onCancel={() => {
            setShowDialog(false)
            setPrefilledCwd(undefined)
          }}
          onSubmit={(form) => {
            onCreate(form)
            setShowDialog(false)
            setPrefilledCwd(undefined)
          }}
        />
      )}

      {/* Group context menu (replaces window.prompt) */}
      {groupMenuTarget && groupMenuPos && (() => {
        const g = groups.find((grp) => grp.id === groupMenuTarget)
        if (!g) return null
        const groupIdx = groups.findIndex((grp) => grp.id === g.id)
        const groupCanMoveUp = groupIdx > 0
        const groupCanMoveDown = groupIdx >= 0 && groupIdx < groups.length - 1
        return (
          <ContextMenu
            x={groupMenuPos.x}
            y={groupMenuPos.y}
            onClose={() => setGroupMenuTarget(null)}
            items={buildGroupContextMenuItems({
              group: g,
              canMoveUp: groupCanMoveUp,
              canMoveDown: groupCanMoveDown,
              maxGroupSize,
              onMove: (id, dir) => onMoveGroup?.(id, dir),
              onNewSession: (id) => onNewSessionInGroup?.(id),
              onRename: onRenameGroup,
              onDelete: onDeleteGroup,
              dialogs: { askConfirm, askPrompt },
              t,
            })}
          />
        )
      })()}
    </>
  )
})
