// Team session header title: a breadcrumb "lead title / member ▾".
//
// The root is the lead session's title (a back-to-lead link when the panel is
// showing a member); the suffix is the current member (status dot + team name
// + pending approvals) and opens the member-switch menu. Switching reuses the
// App's session-select handler; the menu itself is the shared portalled
// ContextMenu. A team with no other members yet (lead-only, or a roster that
// has not loaded) falls back to the plain title so no dangling slash appears.

import { useCallback, useRef, useState, type ReactElement, type ReactNode } from 'react'
import type { SessionInfo } from '../types'
import type { FloatingDismissReason } from '../hooks/floating-surface-registry'
import { useT } from '../i18n/useT'
import { HoverHint } from './HoverHint'
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import { SessionStatusDot } from './SessionStatusDot'
import { IconChevronDown, IconChevronUp, IconSidebar, IconUsers } from './icons/ToolIcons'
import { sessionTitleOrFallback } from '../utils/session-title'
import { statusLabel, teamMemberDotModifier } from '../utils/session-status'
import { teamMemberDisplayName, useTeamRoster } from '../team/team-attention'

export interface TeamTitleBreadcrumbProps {
  session: SessionInfo
  /** Switch the visible panel to another team session (App.handleSelectFromSidebar). */
  onSelectSession?: (sessionId: string) => void
  /** Open the Team page in the docked side panel (undefined hides the menu footer item). */
  onOpenTeamPage?: () => void
  /** Start inline rename of the lead title (lead view / fallback only). */
  onRenameLead?: () => void
  /** Trailing action(s) rendered after the root title (the existing regen button). */
  titleActions?: ReactNode
}

export function TeamTitleBreadcrumb(props: TeamTitleBreadcrumbProps): ReactElement {
  const { session } = props
  const rootId = session.team?.rootId ?? null
  const roster = useTeamRoster(rootId)
  const lead = roster.find((m) => m.team?.role === 'lead') ?? null

  if (!session.team || !lead || roster.length < 2) {
    const title = sessionTitleOrFallback(session)
    const canRename = !session.team || session.team.role === 'lead'
    return (
      <span className="chat-panel-title-group">
        <HoverHint
          label={title + (session.cwd ? ` · ${session.cwd}` : '')}
          side="bottom"
          align="start"
        >
          <span
            className="chat-panel-title"
            onDoubleClick={(e) => {
              if (!canRename) return
              e.stopPropagation()
              props.onRenameLead?.()
            }}
          >
            {title}
          </span>
        </HoverHint>
        {props.titleActions}
      </span>
    )
  }

  // Keyed per session: a slot swap (or a roster that fell back and recovered)
  // remounts the body with the menu closed, so an implicitly unmounted menu
  // can never pop back open on its own.
  return <TeamBreadcrumbBody key={session.id} {...props} roster={roster} lead={lead} />
}

interface TeamBreadcrumbBodyProps extends TeamTitleBreadcrumbProps {
  roster: SessionInfo[]
  lead: SessionInfo
}

function TeamBreadcrumbBody({
  session,
  roster,
  lead,
  onSelectSession,
  onOpenTeamPage,
  onRenameLead,
  titleActions,
}: TeamBreadcrumbBodyProps): ReactElement {
  const t = useT('chat')
  const tStatus = useT('status')
  const isLeadView = session.id === (session.team?.rootId ?? null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuPos, setMenuPos] = useState({ x: 0, y: 0 })
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  // A user dismissal (Escape / item pick / outside click) returns focus to the
  // trigger; a policy/layout dismissal (`reason` set) must not steal focus —
  // same contract as CreateMenuButton.
  const closeMenu = useCallback((reason?: FloatingDismissReason) => {
    setMenuOpen(false)
    if (reason) return
    const active = document.activeElement
    const inMenuFlow =
      triggerRef.current?.contains(active) ||
      (active instanceof Element && active.closest('[role="menu"]') !== null)
    if (inMenuFlow) triggerRef.current?.focus({ preventScroll: true })
  }, [])

  const rootTitle = sessionTitleOrFallback(lead)
  const displayName = teamMemberDisplayName(session)
  const dot = teamMemberDotModifier(session)
  const pending = session.pendingPermissionCount ?? 0
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation()

  const openMenu = () => {
    const rect = triggerRef.current?.getBoundingClientRect()
    setMenuPos({ x: rect?.left ?? 0, y: (rect?.bottom ?? 0) + 4 })
    setMenuOpen(true)
  }

  const items: ContextMenuItem[] = roster.map((m) => {
    const isLead = m.team?.role === 'lead'
    const memberPending = m.pendingPermissionCount ?? 0
    const branch = m.worktree?.branch ?? m.activeWorktree?.branch
    const parts: string[] = []
    if (memberPending > 0) {
      parts.push(t.plural('team.pendingPermissions', memberPending, { count: memberPending }))
    }
    if (isLead) parts.push(t('team.roleLead'))
    parts.push(statusLabel(m, tStatus))
    if (branch) parts.push(branch)
    return {
      icon: isLead ? (
        <IconUsers size={14} />
      ) : (
        <SessionStatusDot status={teamMemberDotModifier(m)} className="team-breadcrumb-dot" />
      ),
      label: teamMemberDisplayName(m),
      description: parts.join(' · '),
      checked: m.id === session.id,
      onClick: () => {
        // ContextMenu closes the menu after the row handler (onClose runs
        // closeMenu); this handler only performs the switch.
        if (m.id !== session.id) onSelectSession?.(m.id)
      },
    }
  })
  if (onOpenTeamPage) {
    items.push({}, {
      label: t('team.openTeamPage'),
      icon: <IconSidebar size={14} />,
      onClick: () => onOpenTeamPage(),
    })
  }

  return (
    <span className="chat-panel-title-group team-breadcrumb-group">
      {isLeadView ? (
        <HoverHint
          label={rootTitle + (lead.cwd ? ` · ${lead.cwd}` : '')}
          side="bottom"
          align="start"
        >
          <span
            className="team-breadcrumb-root"
            onDoubleClick={(e) => {
              e.stopPropagation()
              onRenameLead?.()
            }}
          >
            {rootTitle}
          </span>
        </HoverHint>
      ) : (
        <HoverHint label={`${t('team.backToLead')} · ${rootTitle}`} side="bottom" align="start">
          <button
            type="button"
            className="team-breadcrumb-root is-link"
            disabled={!onSelectSession}
            onPointerDown={stop}
            onMouseDown={stop}
            onDoubleClick={stop}
            onClick={(e) => {
              e.stopPropagation()
              onSelectSession?.(lead.id)
            }}
          >
            {rootTitle}
          </button>
        </HoverHint>
      )}
      {titleActions}
      <span className="team-breadcrumb-sep" aria-hidden="true">/</span>
      <button
        ref={triggerRef}
        type="button"
        className="team-breadcrumb-member"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={t('team.switchMember', { name: displayName })}
        onPointerDown={stop}
        onMouseDown={stop}
        onClick={(e) => {
          e.stopPropagation()
          if (menuOpen) closeMenu()
          else openMenu()
        }}
      >
        {isLeadView ? (
          <IconUsers size={14} className="team-breadcrumb-icon" />
        ) : (
          <SessionStatusDot status={dot} className="team-breadcrumb-dot" aria-hidden="true" />
        )}
        <span className="team-breadcrumb-name">{displayName}</span>
        {pending > 0 && (
          <span
            className="session-item-perm-badge"
            aria-label={t.plural('team.pendingPermissions', pending, { count: pending })}
          >
            {pending > 9 ? '9+' : pending}
          </span>
        )}
        {menuOpen ? (
          <IconChevronUp size={12} className="team-breadcrumb-chevron" />
        ) : (
          <IconChevronDown size={12} className="team-breadcrumb-chevron" />
        )}
      </button>
      {menuOpen && (
        <ContextMenu
          x={menuPos.x}
          y={menuPos.y}
          placement="below"
          align="start"
          items={items}
          onClose={closeMenu}
          triggerRef={triggerRef}
          autoFocus
          nonPrimary="close"
        />
      )}
    </span>
  )
}
