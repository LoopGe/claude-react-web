import { describe, it, expect, vi } from 'vitest'
import { render, fireEvent, screen, act } from '@testing-library/react'
import { DesktopTitlebarTabs } from './DesktopTitlebarTabs'
import type { SessionInfo } from '../types'

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 'abc12345-xxxx',
    title: 'Test Session',
    cwd: '/home/user/project',
    running: true,
    working: false,
    terminated: false,
    error: null,
    model: 'claude-sonnet-4-20250514',
    permissionMode: 'default',
    messageCount: 5,
    subscribers: 1,
    lastActivityAt: Date.now(),
    phase: 'idle',
    ...overrides,
  } as SessionInfo
}

function setup(sessions: SessionInfo[] = [], focusedId: string | null = null, onNewDefaultSession?: () => void) {
  const onNewSession = vi.fn()
  const onCreateGroup = vi.fn()
  const askPrompt = vi.fn() as ReturnType<typeof vi.fn>
  const utils = render(
    <DesktopTitlebarTabs
      sessions={sessions}
      focusedId={focusedId}
      onSelect={vi.fn()}
      onClose={vi.fn()}
      onNewSession={onNewSession}
      onNewDefaultSession={onNewDefaultSession}
      onCreateGroup={onCreateGroup}
      askPrompt={askPrompt}
      maxOpen={3}
    />,
  )
  return { onNewSession, onNewDefaultSession, onCreateGroup, askPrompt, ...utils }
}

describe('DesktopTitlebarTabs', () => {
  it('empty state: + opens the create menu instead of creating a session', () => {
    const { onNewSession } = setup([])
    const plus = screen.getByRole('button', { name: 'Create' })
    fireEvent.click(plus)
    expect(onNewSession).not.toHaveBeenCalled()
    const labels = Array.from(document.querySelectorAll('.ctx-menu-label')).map((e) => e.textContent)
    expect(labels).toEqual(['New session…', 'New group…'])
  })

  it('offers New Session (Default) when wired, matching the sidebar menu', () => {
    const onNewDefaultSession = vi.fn()
    const { onNewSession } = setup([], null, onNewDefaultSession)
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    const labels = Array.from(document.querySelectorAll('.ctx-menu-label')).map((e) => e.textContent)
    expect(labels).toEqual(['New session…', 'New Session (Default)', 'New group…'])
    fireEvent.click(screen.getByText('New Session (Default)'))
    expect(onNewDefaultSession).toHaveBeenCalledOnce()
    expect(onNewSession).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('at panel capacity both New session rows are disabled, New group… still works', () => {
    const sessions = [makeSession({ id: 's1' }), makeSession({ id: 's2' }), makeSession({ id: 's3' })]
    const { askPrompt } = setup(sessions, null, vi.fn())
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    const items = document.querySelectorAll<HTMLButtonElement>('.ctx-menu-item')
    expect(items[0].disabled).toBe(true) // New session…
    expect(items[1].disabled).toBe(true) // New Session (Default)
    expect(items[2].disabled).toBe(false) // New group…
    fireEvent.click(items[2])
    expect(askPrompt).toHaveBeenCalledOnce()
  })

  it('with tabs: + opens the same create menu', () => {
    const { onNewSession } = setup([makeSession({ id: 's1', title: 'Alpha' })])
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(onNewSession).not.toHaveBeenCalled()
    expect(screen.getByRole('menu')).toBeTruthy()
  })

  it('New session… from the menu fires onNewSession', () => {
    const { onNewSession } = setup([])
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    fireEvent.click(document.querySelectorAll('.ctx-menu-item')[0])
    expect(onNewSession).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('New group… from the menu opens the create prompt', () => {
    const { askPrompt, onCreateGroup } = setup([])
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    fireEvent.click(document.querySelectorAll('.ctx-menu-item')[1])
    expect(askPrompt).toHaveBeenCalledOnce()
    expect(askPrompt.mock.calls[0][0].title).toBe('New group')
    void askPrompt.mock.calls[0][0].onConfirm('G1')
    expect(onCreateGroup).toHaveBeenCalledWith('G1')
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('at panel capacity the + stays: New session… is disabled, New group… still works', () => {
    // New group consumes no panel slot — hiding the whole + at maxOpen would
    // make group creation unreachable from the titlebar.
    const sessions = [makeSession({ id: 's1' }), makeSession({ id: 's2' }), makeSession({ id: 's3' })]
    const { onNewSession, askPrompt } = setup(sessions)
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    const items = document.querySelectorAll<HTMLButtonElement>('.ctx-menu-item')
    expect(items[0].disabled).toBe(true)
    expect(items[1].disabled).toBe(false)
    fireEvent.click(items[1])
    expect(askPrompt).toHaveBeenCalledOnce()
    expect(onNewSession).not.toHaveBeenCalled()
  })
})

describe('DesktopTitlebarTabs status dots', () => {
  it('renders the dormant hollow-ring dot, marks the tab dormant, and explains it on hover', () => {
    vi.useFakeTimers()
    try {
      setup([makeSession({ id: 's1', title: 'Alpha', running: false })])
      expect(document.querySelectorAll('.titlebar-tab .session-status-dot.status-dormant')).toHaveLength(1)
      const tab = document.querySelector<HTMLElement>('.titlebar-tab')!
      expect(tab.classList.contains('dormant')).toBe(true)
      fireEvent.pointerEnter(tab)
      act(() => {
        vi.advanceTimersByTime(200)
      })
      const pop = document.querySelector('.hover-pop')
      expect(pop?.textContent).toContain('Dormant')
      expect(pop?.textContent).toContain('/home/user/project')
      // The tab itself no longer carries the native title.
      expect(tab.getAttribute('title')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('dismisses the hover card when the focused session changes', () => {
    vi.useFakeTimers()
    try {
      const sessions = [makeSession({ id: 's1', title: 'Alpha' })]
      const { rerender } = setup(sessions, null)
      const tab = document.querySelector<HTMLElement>('.titlebar-tab')!
      fireEvent.pointerEnter(tab)
      act(() => {
        vi.advanceTimersByTime(200)
      })
      expect(document.querySelector('.hover-pop')).not.toBeNull()
      rerender(
        <DesktopTitlebarTabs
          sessions={sessions}
          focusedId="s1"
          onSelect={vi.fn()}
          onClose={vi.fn()}
          onNewSession={vi.fn()}
          onCreateGroup={vi.fn()}
          askPrompt={vi.fn() as ReturnType<typeof vi.fn>}
          maxOpen={3}
        />,
      )
      expect(document.querySelector('.hover-pop')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves a live idle tab dot-free', () => {
    setup([makeSession({ id: 's1' })])
    expect(document.querySelectorAll('.titlebar-tab .session-status-dot')).toHaveLength(0)
    expect(document.querySelector<HTMLElement>('.titlebar-tab')!.classList.contains('dormant')).toBe(false)
  })

  it('renders the ended dot for a terminated session', () => {
    setup([makeSession({ id: 's1', terminated: true, terminatedReason: 'process_killed' })])
    expect(document.querySelectorAll('.titlebar-tab .session-status-dot.status-ended')).toHaveLength(1)
  })

  it('renders the err dot for a running errored session', () => {
    setup([makeSession({ id: 's1', error: 'boom' })])
    expect(document.querySelectorAll('.titlebar-tab .session-status-dot.status-err')).toHaveLength(1)
  })

  it('keeps the working pulse dot and renders no status dot alongside it', () => {
    setup([makeSession({ id: 's1', working: true })])
    expect(document.querySelectorAll('.titlebar-tab-dot')).toHaveLength(1)
    expect(document.querySelectorAll('.titlebar-tab .session-status-dot')).toHaveLength(0)
  })

  it('pulses a resuming dormant tab and sheds the dormant dim', () => {
    // A session the user just woke up must read as waking (working pulse),
    // not stay dormant-dimmed for the spawn's duration.
    const onNewSession = vi.fn()
    const onCreateGroup = vi.fn()
    const askPrompt = vi.fn()
    render(
      <DesktopTitlebarTabs
        sessions={[makeSession({ id: 's1', running: false })]}
        focusedId={null}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onNewSession={onNewSession}
        onCreateGroup={onCreateGroup}
        askPrompt={askPrompt}
        maxOpen={3}
        resumingIds={new Set(['s1'])}
      />,
    )
    const tab = document.querySelector<HTMLElement>('.titlebar-tab')!
    expect(tab.classList.contains('working')).toBe(true)
    expect(tab.classList.contains('dormant')).toBe(false)
    expect(document.querySelectorAll('.titlebar-tab-dot')).toHaveLength(1)
    expect(document.querySelectorAll('.titlebar-tab .session-status-dot')).toHaveLength(0)
  })
})

describe('DesktopTitlebarTabs closableIds', () => {
  it('renders × only on the tabs listed as closable (the shown session)', () => {
    const a = makeSession({ id: 'a', title: 'Alpha' })
    const b = makeSession({ id: 'b', title: 'Beta' })
    render(
      <DesktopTitlebarTabs
        sessions={[a, b]}
        focusedId="a"
        onSelect={vi.fn()}
        onClose={vi.fn()}
        closableIds={new Set(['a'])}
        onNewSession={vi.fn()}
        onCreateGroup={vi.fn()}
        askPrompt={vi.fn()}
        maxOpen={Number.POSITIVE_INFINITY}
      />,
    )
    expect(screen.getByRole('button', { name: 'Close Alpha' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Close Beta' })).toBeNull()
  })
})
