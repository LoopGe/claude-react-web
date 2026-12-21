import { describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import type { SessionInfo } from '../types'

vi.mock('../hooks/useWsHub', () => {
  const hub = {
    addListener: () => () => {},
    subscribeTeam: () => () => {},
  }
  return { useWsHub: () => hub }
})

import { TeamAttentionProvider } from '../team/team-attention'
import { TeamTitleBreadcrumb, type TeamTitleBreadcrumbProps } from './TeamTitleBreadcrumb'

function session(overrides: Partial<SessionInfo> & { id: string }): SessionInfo {
  return {
    createdAt: 1,
    lastActivityAt: 1,
    subscribers: 0,
    messageCount: 0,
    running: true,
    terminated: false,
    working: false,
    phase: 'idle',
    ...overrides,
  } as SessionInfo
}

function lead(): SessionInfo {
  return session({
    id: 'lead-1',
    title: 'Lead plan',
    cwd: '/tmp/team',
    team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
  })
}

function worker(): SessionInfo {
  return session({
    id: 'm-1',
    title: 'worker',
    working: true,
    pendingPermissionCount: 2,
    worktree: { branch: 'crw/a' } as SessionInfo['worktree'],
    team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
  })
}

function reviewer(): SessionInfo {
  return session({
    id: 'm-2',
    title: 'reviewer',
    running: false,
    phase: 'dormant',
    team: { rootId: 'lead-1', name: 'reviewer', parentId: 'lead-1', role: 'member', enabled: true },
  })
}

function renderCrumb(sessions: SessionInfo[], props: TeamTitleBreadcrumbProps) {
  const ui = (
    <TeamAttentionProvider sessions={sessions}>
      <TeamTitleBreadcrumb {...props} />
    </TeamAttentionProvider>
  )
  return render(ui as ReactElement)
}

describe('TeamTitleBreadcrumb', () => {
  it('renders the lead title as the root, a slash, and the member suffix; double-click renames the root', () => {
    const onRenameLead = vi.fn()
    renderCrumb([lead(), worker(), reviewer()], { session: lead(), onRenameLead, onSelectSession: vi.fn() })

    const root = screen.getByText('Lead plan')
    expect(root.className).toContain('team-breadcrumb-root')
    expect(screen.getByText('/', { selector: '.team-breadcrumb-sep' })).toBeTruthy()
    const suffix = screen.getByRole('button', { name: 'Switch team member: lead' })
    expect(suffix.className).toContain('team-breadcrumb-member')

    fireEvent.doubleClick(root)
    expect(onRenameLead).toHaveBeenCalledTimes(1)
  })

  it('turns the root into a back-to-lead link on a member view and shows the member status + approvals', () => {
    const onSelectSession = vi.fn()
    const onRenameLead = vi.fn()
    renderCrumb([lead(), worker(), reviewer()], {
      session: worker(),
      onSelectSession,
      onRenameLead,
    })

    const root = screen.getByRole('button', { name: 'Lead plan' })
    expect(root.className).toContain('is-link')
    fireEvent.click(root)
    expect(onSelectSession).toHaveBeenCalledWith('lead-1')

    fireEvent.doubleClick(root)
    expect(onRenameLead).not.toHaveBeenCalled()

    const suffix = screen.getByRole('button', { name: 'Switch team member: worker' })
    expect(within(suffix).getByText('worker')).toBeTruthy()
    expect(suffix.querySelector('.session-status-dot.status-working')).toBeTruthy()
    expect(within(suffix).getByText('2')).toBeTruthy()
    expect(root.className).toContain('team-breadcrumb-root')
  })

  it('opens the member menu: rows with status/branch, current checked, switch + open-team-page callbacks', () => {
    const onSelectSession = vi.fn()
    const onOpenTeamPage = vi.fn()
    renderCrumb([lead(), worker(), reviewer()], {
      session: lead(),
      onSelectSession,
      onOpenTeamPage,
    })

    fireEvent.click(screen.getByRole('button', { name: 'Switch team member: lead' }))
    const menu = screen.getByRole('menu')
    const rows = within(menu).getAllByRole('menuitemradio')
    expect(rows).toHaveLength(3)

    // Current row (lead) is checked; clicking it closes the menu without switching.
    const leadRow = rows.find((row) => row.textContent?.includes('lead'))!
    expect(leadRow.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(leadRow)
    expect(onSelectSession).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()

    // Reopen and pick worker: description carries status + branch.
    fireEvent.click(screen.getByRole('button', { name: 'Switch team member: lead' }))
    const workerRow = within(screen.getByRole('menu'))
      .getAllByRole('menuitemradio')
      .find((row) => row.textContent?.includes('worker'))!
    expect(workerRow.textContent).toContain('Working on a turn')
    expect(workerRow.textContent).toContain('2 approvals pending')
    expect(workerRow.textContent).toContain('crw/a')
    fireEvent.click(workerRow)
    expect(onSelectSession).toHaveBeenCalledWith('m-1')
    expect(screen.queryByRole('menu')).toBeNull()

    // "Open team page" footer row calls the callback.
    fireEvent.click(screen.getByRole('button', { name: 'Switch team member: lead' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open team page' }))
    expect(onOpenTeamPage).toHaveBeenCalledTimes(1)
  })

  it('omits the open-team-page footer when no opener is supplied', () => {
    renderCrumb([lead(), worker()], { session: lead(), onSelectSession: vi.fn() })
    fireEvent.click(screen.getByRole('button', { name: 'Switch team member: lead' }))
    expect(screen.queryByRole('menuitem', { name: 'Open team page' })).toBeNull()
  })

  it('falls back to the plain title for a lead-only team', () => {
    const onRenameLead = vi.fn()
    renderCrumb([lead()], { session: lead(), onRenameLead, onSelectSession: vi.fn() })
    const title = screen.getByText('Lead plan')
    expect(title.className).toContain('chat-panel-title')
    expect(document.querySelector('.team-breadcrumb-sep')).toBeNull()
    expect(screen.queryByRole('button', { name: /Switch team member/ })).toBeNull()
    fireEvent.doubleClick(title)
    expect(onRenameLead).toHaveBeenCalledTimes(1)
  })

  it('falls back to the plain title for a non-team session', () => {
    const plain = session({ id: 'plain-1', title: 'Plain title' })
    renderCrumb([plain], { session: plain })
    expect(screen.getByText('Plain title').className).toContain('chat-panel-title')
    expect(document.querySelector('.team-breadcrumb-sep')).toBeNull()
    expect(screen.queryByRole('button', { name: /Switch team member/ })).toBeNull()
  })

  it('closes the menu when the session prop changes', () => {
    const sessions = [lead(), worker()]
    const { rerender } = renderCrumb(sessions, { session: lead(), onSelectSession: vi.fn() })
    fireEvent.click(screen.getByRole('button', { name: 'Switch team member: lead' }))
    expect(screen.getByRole('menu')).toBeTruthy()
    rerender(
      <TeamAttentionProvider sessions={sessions}>
        <TeamTitleBreadcrumb session={worker()} onSelectSession={vi.fn()} />
      </TeamAttentionProvider> as ReactElement,
    )
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('does not reopen the menu when the roster drops below two and recovers', () => {
    const sessions = [lead(), worker()]
    const { rerender } = renderCrumb(sessions, { session: lead(), onSelectSession: vi.fn() })
    fireEvent.click(screen.getByRole('button', { name: 'Switch team member: lead' }))
    expect(screen.getByRole('menu')).toBeTruthy()
    rerender(
      <TeamAttentionProvider sessions={[lead()]}>
        <TeamTitleBreadcrumb session={lead()} onSelectSession={vi.fn()} />
      </TeamAttentionProvider> as ReactElement,
    )
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('button', { name: /Switch team member/ })).toBeNull()
    rerender(
      <TeamAttentionProvider sessions={sessions}>
        <TeamTitleBreadcrumb session={lead()} onSelectSession={vi.fn()} />
      </TeamAttentionProvider> as ReactElement,
    )
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('does not reopen the menu when the session switches away and back', () => {
    const sessions = [lead(), worker()]
    const { rerender } = renderCrumb(sessions, { session: lead(), onSelectSession: vi.fn() })
    fireEvent.click(screen.getByRole('button', { name: 'Switch team member: lead' }))
    expect(screen.getByRole('menu')).toBeTruthy()
    rerender(
      <TeamAttentionProvider sessions={sessions}>
        <TeamTitleBreadcrumb session={worker()} onSelectSession={vi.fn()} />
      </TeamAttentionProvider> as ReactElement,
    )
    expect(screen.queryByRole('menu')).toBeNull()
    rerender(
      <TeamAttentionProvider sessions={sessions}>
        <TeamTitleBreadcrumb session={lead()} onSelectSession={vi.fn()} />
      </TeamAttentionProvider> as ReactElement,
    )
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('returns focus to the trigger when the menu closes with Escape', () => {
    renderCrumb([lead(), worker()], { session: lead(), onSelectSession: vi.fn() })
    const suffix = screen.getByRole('button', { name: 'Switch team member: lead' })
    fireEvent.click(suffix)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(suffix)
  })

  it('tags a live member status dot with the breadcrumb live modifier', () => {
    const liveMember = session({
      id: 'm-3',
      title: 'idle-one',
      team: { rootId: 'lead-1', name: 'idle-one', parentId: 'lead-1', role: 'member', enabled: true },
    })
    renderCrumb([lead(), liveMember], { session: liveMember, onSelectSession: vi.fn() })
    const dot = document.querySelector('.team-breadcrumb-member .session-status-dot.status-live')
    expect(dot, 'live dot rendered in suffix').toBeTruthy()
    expect(dot!.className).toContain('team-breadcrumb-dot')
    fireEvent.click(screen.getByRole('button', { name: 'Switch team member: idle-one' }))
    const rows = screen.getAllByRole('menuitemradio')
    const rowDot = rows.find((row) => row.textContent?.includes('idle-one'))?.querySelector('.session-status-dot.status-live')
    expect(rowDot?.className).toContain('team-breadcrumb-dot')
  })
})
