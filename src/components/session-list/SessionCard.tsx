// Individual session card in the sidebar. Extracted from SessionList so it
// can be wrapped in React.memo — prevents the entire list from re-rendering
// when only a single card's props change (e.g. a session's `working` flag
// flips during streaming).
//
// One line only: pending badge, permission-mode glyph, title, and the
// status marker shared with the header tabs. Everything else (cwd, model, message
// and viewer counts, sleep/delete) is deliberately absent — the HoverPopover
// carries the full status/path/counter detail and the right-click menu carries
// the actions, so the row stays scannable.

import { memo, useEffect, useRef, useState } from 'react'
import { useT } from '../../i18n/useT'
import { statusLabel, tabDotStatus } from '../../utils/session-status'
import { cx } from '../../utils/cx'
import type { SessionInfo } from '../../types'
import { HoverPopover } from '../HoverPopover'
import { SessionHoverContent } from './SessionHoverContent'
import { PermissionModeIcon, permissionModeLabel } from '../permission-mode-display'
import { PinnedGlyph } from '../PinnedGlyph'
import { SessionStatusDot } from '../SessionStatusDot'
import { IconUsers, IconX } from '../icons/ToolIcons'
import { leadTeamRootId, useTeamAttention } from '../../team/team-attention'
import { useSessionBadges, type SessionBadgeView } from '../../app-plugins/session-badges'

function PluginSessionBadge({ badge }: { badge: SessionBadgeView }) {
  const [failed, setFailed] = useState(false)
  const icon = badge.icon
  return (
    <span
      className="session-item-plugin-badge"
      role="img"
      aria-label={badge.title}
      title={badge.title}
    >
      {icon && !failed ? (
        <img
          className="session-item-plugin-badge-icon"
          src={`/api/app-plugins/${encodeURIComponent(badge.pluginId)}/assets/${icon.split('/').map(encodeURIComponent).join('/')}`}
          alt=""
          onError={() => setFailed(true)}
        />
      ) : (
        <span className="session-item-plugin-badge-dot" aria-hidden="true" />
      )}
    </span>
  )
}

export interface SessionCardProps {
  session: SessionInfo
  isOpen: boolean
  isFocused: boolean
  isResuming: boolean
  hasUnread: boolean
  /** Focused session id: a change dismisses this card's hover card. */
  focusKey?: string | null
  /** True while this card's dnd-kit ghost is in the air (App-level
   *  DndContext) — fades the card into a placeholder. */
  isDragging: boolean
  /** True while the delete-exit animation is playing. */
  isDeleting: boolean
  /** True when this card's inline rename input is active. */
  isRenaming: boolean
  /** dnd-kit pointer listeners from the shell's useSortable — the whole card
   *  surface is the drag activator. Spread BEFORE the card's own handlers so
   *  Enter/Space selection keeps precedence over the (unused) keyboard-drag
   *  activator. */
  dragListeners?: Record<string, unknown>

  onSelect: (id: string) => void
  onContextMenu: (e: React.MouseEvent, id: string) => void
  /** Delete the session (hover × on the card). Absent = no delete affordance
   *  (e.g. the drag ghost). */
  onDelete?: (id: string) => void

  /** Rename callbacks. The draft state and input ref live in SessionList
   *  so that only the currently-renaming card pays the cost. */
  renameDraft: string
  onRenameDraftChange: (draft: string) => void
  onCommitRename: (id: string, title: string, previousTitle: string) => void
  onCancelRename: () => void
  onStartRename: (session: SessionInfo) => void
}

export const SessionCard = memo(function SessionCard({
  session: s,
  isOpen,
  isFocused,
  isResuming,
  hasUnread,
  focusKey,
  isDragging,
  isDeleting,
  isRenaming,
  dragListeners,
  onSelect,
  onContextMenu,
  onDelete,
  renameDraft,
  onRenameDraftChange,
  onCommitRename,
  onCancelRename,
  onStartRename,
}: SessionCardProps) {
  const tStatus = useT('status')
  const t = useT('nav')
  const tChat = useT('chat')
  const renameInputRef = useRef<HTMLInputElement>(null)
  const rowRef = useRef<HTMLDivElement>(null)

  // Rename reveal: the inline editor replaces the title row while the PATCH is
  // in flight, so the new title arrives later via the WS broadcast. Compare
  // against the previous prop during render (state, not a ref, so a discarded
  // concurrent render rolls the edge back) and bump a nonce so the span
  // remounts under a new key. The class latches for one play and the
  // `animationend` handler clears it, keeping the mask off the resting text.
  // Initial mounts and Virtuoso scroll remounts seed equal and stay static.
  const [prevTitle, setPrevTitle] = useState(s.title)
  const [titleRevealSeq, setTitleRevealSeq] = useState(0)
  const [titleRevealing, setTitleRevealing] = useState(false)
  if (s.title !== prevTitle) {
    setPrevTitle(s.title)
    setTitleRevealSeq((n) => n + 1)
    setTitleRevealing(true)
  }

  // Auto-focus + select the inline rename input when it appears.
  useEffect(() => {
    if (isRenaming && renameInputRef.current) {
      renameInputRef.current.focus()
      renameInputRef.current.select()
    }
  }, [isRenaming])

  const dormant = !s.running && !s.terminated
  const pendingCount = s.pendingPermissionCount ?? 0

  // Status presentation is the header tabs' fold, not a second vocabulary:
  // tabDotStatus() folds a plain live session to null (dot-free = normal),
  // crash recovery and resume to 'working', and a running-but-errored session
  // to 'err'. A resume in flight is App state the fold cannot see, so it is
  // layered on top exactly as the nav strip does. Precedence mirrors the
  // header: working spinner > unread > the exceptional status dot.
  const dotStatus = isResuming ? 'working' : tabDotStatus(s)
  const dot = dotStatus === 'working' ? 'working' : hasUnread ? 'unread' : dotStatus
  // The wording the row no longer prints stays reachable: title/aria on the
  // dot. Appending the raw error covers the one state whose statusLabel branch
  // outranks it (a session waiting on a background subagent that also errored).
  const statusText = isResuming ? tStatus('session.resuming') : statusLabel(s, tStatus)
  const dotTitle = s.error != null && !statusText.includes(s.error)
    ? `${statusText} — ${s.error}`
    : statusText
  const dotAria = hasUnread ? `${tStatus('session.unread')}, ${dotTitle}` : dotTitle
  const permissionMode = s.permissionMode ?? 'default'
  const label = s.title ?? s.id.slice(0, 8)
  // Hover delete mirrors the header tab: every card carries it, the × swaps
  // in over the trailing status dot (no reflow), and a session mid-turn keeps
  // the × disabled so a running turn can't be deleted by mistake.
  const deletable = !!onDelete
  // A turn in flight or a resume still waking the session both block the
  // delete — the card reads "working" for either, so the × matches.
  const deleteDisabled = !!s.working || isResuming
  const deleteLabel = t('sessionCard.deleteAria', { label })
  const deleteTitle = s.working
    ? t('sessionCard.deleteWorking')
    : isResuming
      ? t('sessionCard.deleteResuming')
      : deleteLabel
  const pluginBadges = useSessionBadges(s.id)

  // Team lead rows carry a compact status line below the title row when there
  // is team attention to show (running / dormant members, pending approvals,
  // unread team messages). Ordinary rows and zero-attention leads keep the
  // single-line layout.
  const teamRootId = leadTeamRootId(s)
  const teamAttention = useTeamAttention(teamRootId)
  const teamChips: Array<{ key: string; className: string; label: string }> = []
  if (teamRootId) {
    const live = teamAttention.liveMembers.length
    const working = teamAttention.workingMembers.length
    if (live > 0) {
      // In-turn teammates are called out inside the live chip; its key carries
      // the counts so a change replays the chip-enter pop and the pulsing dot
      // appears only while someone is actually inside a turn.
      teamChips.push({
        key: `live-${live}-${working}`,
        className: `session-team-chip team-chip-live${working > 0 ? ' team-chip-working' : ''}`,
        label: live === 1
          ? working > 0
            ? tChat('team.attention.memberWorking', { name: teamAttention.liveMembers[0] })
            : tChat('team.attention.memberRunning', { name: teamAttention.liveMembers[0] })
          : working > 0
            ? tChat('team.attention.membersRunningWorking', { running: live, working })
            : tChat('team.attention.membersRunning', { count: live }),
      })
    }
    if (teamAttention.pendingApprovals > 0) {
      teamChips.push({
        key: 'approvals',
        className: 'session-team-chip team-chip-approvals',
        label: tChat.plural('team.attention.approvals', teamAttention.pendingApprovals, { count: teamAttention.pendingApprovals }),
      })
    }
    if (teamAttention.unread > 0) {
      teamChips.push({
        key: 'unread',
        className: 'session-team-chip team-chip-unread',
        label: tChat.plural('team.attention.unread', teamAttention.unread, { count: teamAttention.unread }),
      })
    }
  }

  return (
    <>
      <div
        ref={rowRef}
        onContextMenu={(e) => {
          e.preventDefault()
          onContextMenu(e, s.id)
        }}
      className={cx(
        'session-item',
        isFocused ? 'focused' : '',
        isOpen && !isFocused ? 'open' : '',
        s.terminated ? 'terminated' : '',
        dormant ? 'dormant' : '',
        isResuming ? 'resuming' : '',
        // Unread additionally brightens the title (.session-item.unread strong)
        // so the card reads at a glance.
        hasUnread ? 'unread' : '',
        isDragging ? 'dragging' : '',
        isDeleting ? 'deleting' : '',
        `mode-${permissionMode}`,
      )}
      role="button"
      tabIndex={0}
      aria-disabled={isResuming || isDeleting}
      {...dragListeners}
      onClick={() => !isResuming && !isDeleting && onSelect(s.id)}
      onKeyDown={(e) => !isResuming && !isDeleting && (e.key === 'Enter' || e.key === ' ') && onSelect(s.id)}
    >
      {isRenaming ? (
        <div className="session-item-rename-row">
          <input
            ref={renameInputRef}
            className="session-item-rename-input"
            value={renameDraft}
            onChange={(e) => onRenameDraftChange(e.target.value)}
            onBlur={() => void onCommitRename(s.id, renameDraft, s.title ?? '')}
            onKeyDown={(e) => {
              // Always stopPropagation. This input sits inside the card, whose
              // own onKeyDown opens the session on Enter/Space (it is a
              // role="button" row). Without this, typing a multi-word title
              // fired onSelect on every Space and wiped the open panels.
              e.stopPropagation()
              if (e.key === 'Enter') {
                e.preventDefault()
                void onCommitRename(s.id, renameDraft, s.title ?? '')
              } else if (e.key === 'Escape') {
                // Also keep it out of App's escape chain — idle-Esc opens the
                // resume picker (escapeAction).
                e.preventDefault()
                onCancelRename()
              }
            }}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
          />
        </div>
      ) : (
        <div className="session-item-row">
          <strong className="session-item-title">
            {pendingCount > 0 && (
              // Pending = tool-permission requests + AskUserQuestion questions
              // waiting on the user; the label reads correctly for both.
              <span
                className="session-item-perm-badge"
                aria-label={t.plural('sessionCard.pendingAria', pendingCount)}
              >
                {pendingCount > 9 ? '9+' : pendingCount}
              </span>
            )}
            <span
              className={`session-item-mode-badge mode-${permissionMode}`}
              aria-label={tStatus('permissionMode.label', { mode: permissionModeLabel(permissionMode, tStatus) })}
            >
              <PermissionModeIcon mode={permissionMode} size={12} />
            </span>
            <span
              key={titleRevealSeq}
              className={cx('session-item-title-text', titleRevealing && 'session-item-title-reveal')}
              onAnimationEnd={(e) => {
                if (e.animationName === 'session-item-title-reveal') setTitleRevealing(false)
              }}
              onDoubleClick={(e) => {
                e.stopPropagation()
                onStartRename(s)
              }}
            >
              {s.title ?? <span className="session-item-id">{label}</span>}
            </span>
            {s.team?.role === 'lead' && (
              <span
                className="session-item-team-badge"
                role="img"
                aria-label={t('sessionCard.teamLeadAria')}
                title={t('sessionCard.teamLeadAria')}
              >
                <IconUsers size={12} />
              </span>
            )}
            {pluginBadges.map((badge) => (
              <PluginSessionBadge key={badge.badgeId} badge={badge} />
            ))}
            {s.pinned && <PinnedGlyph className="session-item-pin" />}
          </strong>
          {deletable ? (
            <span className="session-item-trail">
              {dot !== null && <SessionStatusDot status={dot} role="img" aria-label={dotAria} />}
              <button
                type="button"
                className="session-item-delete"
                aria-label={deleteLabel}
                title={deleteTitle}
                aria-disabled={deleteDisabled || undefined}
                inert={isDeleting}
                // Keep the card's click/select, its keyboard activation and
                // the drag activator out of the delete affordance's event path.
                onPointerDown={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  if (deleteDisabled) return
                  onDelete?.(s.id)
                }}
              >
                <IconX size={12} />
              </button>
            </span>
          ) : (
            dot !== null && (
              <SessionStatusDot status={dot} role="img" aria-label={dotAria} />
            )
          )}
        </div>
      )}
      {!isRenaming && teamChips.length > 0 && (
        <div className="session-item-team-status">
          {teamChips.map((chip) => (
            <span key={chip.key} className={chip.className}>{chip.label}</span>
          ))}
        </div>
      )}
      </div>
      <HoverPopover
        triggerRef={rowRef}
        side="right"
        align="start"
        disabled={isRenaming || isDragging || isDeleting}
        closeKey={focusKey}
      >
        <SessionHoverContent
          session={s}
          statusText={isResuming ? tStatus('session.resuming') : undefined}
        />
      </HoverPopover>
    </>
  )
})