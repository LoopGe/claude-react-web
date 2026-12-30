import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, createEvent, act } from '@testing-library/react'
import { DndContext } from '@dnd-kit/core'
import { SessionNavStrip, SessionNavTabGhost, edgeFadeState, stripDndPlan } from './SessionNavStrip'
import type { SessionInfo, SidebarSection } from '../types'

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 'abc12345-xxxx',
    title: 'Test Session',
    cwd: '/home/user/project',
    running: true,
    working: false,
    terminated: false,
    error: null,
    model: 'claude-sonnet-5',
    permissionMode: 'default',
    messageCount: 5,
    subscribers: 1,
    lastActivityAt: Date.now(),
    phase: 'idle',
    ...overrides,
  } as SessionInfo
}

const groupA = { id: 'g1', name: '前端', sessionIds: ['s1', 's2'] }

function baseSections(): SidebarSection[] {
  return [
    {
      kind: 'group',
      group: groupA,
      sessions: [makeSession({ id: 's1', title: 'Alpha' }), makeSession({ id: 's2', title: 'Beta' })],
    },
    { kind: 'ungrouped', sessions: [makeSession({ id: 's3', title: 'Gamma' })] },
  ]
}

type StripOverrides = Partial<Parameters<typeof SessionNavStrip>[0]>

function stripProps(sections: SidebarSection[], overrides: StripOverrides = {}) {
  // Handler overrides are honored (the Partial<Props> type invites passing
  // them); only the unwired ones fall back to local mocks.
  return {
    sections,
    focusedId: overrides.focusedId ?? null,
    activeGroupId: overrides.activeGroupId ?? null,
    unread: overrides.unread ?? {},
    onSelect: overrides.onSelect ?? vi.fn(),
    onActivateGroup: overrides.onActivateGroup ?? vi.fn(),
    onNewSession: overrides.onNewSession ?? vi.fn(),
    onNewDefaultSession: overrides.onNewDefaultSession,
    onCreateGroup: overrides.onCreateGroup ?? vi.fn(),
    askPrompt: overrides.askPrompt ?? vi.fn(),
    onSessionContextMenu: overrides.onSessionContextMenu,
    onGroupContextMenu: overrides.onGroupContextMenu,
    resumingIds: overrides.resumingIds,
    deletingIds: overrides.deletingIds,
    onDelete: overrides.onDelete,
    exiting: overrides.exiting,
    poppedIdsRef: overrides.poppedIdsRef,
  }
}

function renderStrip(sections: SidebarSection[], overrides: StripOverrides = {}) {
  const props = stripProps(sections, overrides)
  const utils = render(<SessionNavStrip {...props} />)
  return {
    onSelect: props.onSelect,
    onActivateGroup: props.onActivateGroup,
    onNewSession: props.onNewSession,
    onNewDefaultSession: props.onNewDefaultSession,
    onCreateGroup: props.onCreateGroup,
    askPrompt: props.askPrompt,
    /** Re-render against a new sections snapshot (same override set, or a
     *  delta merged on top) — drives the exit-retention tests. */
    rerenderStrip: (next: SidebarSection[], nextOverrides: StripOverrides = {}) =>
      utils.rerender(<SessionNavStrip {...stripProps(next, { ...overrides, ...nextOverrides })} />),
    ...utils,
  }
}

describe('edgeFadeState', () => {
  it('fades neither edge when the content fits', () => {
    expect(edgeFadeState({ scrollLeft: 0, scrollWidth: 100, clientWidth: 200 })).toEqual({
      start: false,
      end: false,
    })
  })

  it('fades only the end while at the scroll origin', () => {
    expect(edgeFadeState({ scrollLeft: 0, scrollWidth: 300, clientWidth: 200 })).toEqual({
      start: false,
      end: true,
    })
  })

  it('fades both edges mid-scroll', () => {
    expect(edgeFadeState({ scrollLeft: 60, scrollWidth: 300, clientWidth: 200 })).toEqual({
      start: true,
      end: true,
    })
  })

  it('fades only the start when scrolled to the far end', () => {
    expect(edgeFadeState({ scrollLeft: 100, scrollWidth: 300, clientWidth: 200 })).toEqual({
      start: true,
      end: false,
    })
  })

  it('treats sub-pixel overflow as fitting (1px epsilon)', () => {
    expect(edgeFadeState({ scrollLeft: 0, scrollWidth: 200.5, clientWidth: 200 })).toEqual({
      start: false,
      end: false,
    })
  })
})

/** jsdom exposes scroll* as 0; shadow the instance properties so the fade
 *  wiring's geometry reads can be driven from tests. */
function mockStripGeometry(
  strip: HTMLElement,
  scrollLeft: number,
  scrollWidth: number,
  clientWidth: number,
): void {
  Object.defineProperty(strip, 'scrollLeft', { value: scrollLeft, writable: true, configurable: true })
  Object.defineProperty(strip, 'scrollWidth', { value: scrollWidth, writable: true, configurable: true })
  Object.defineProperty(strip, 'clientWidth', { value: clientWidth, writable: true, configurable: true })
}

describe('SessionNavStrip', () => {
  it('renders group chips and session tabs in sidebar order', () => {
    const { container } = renderStrip(baseSections())
    const labels = Array.from(
      container.querySelectorAll<HTMLElement>('.session-nav-chip, .session-nav-tab'),
    ).map((el) => el.textContent)
    expect(labels).toEqual(['前端', 'Alpha', 'Beta', 'Gamma'])
  })

  it('selects a session on tab click', () => {
    const { onSelect } = renderStrip(baseSections())
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    expect(onSelect).toHaveBeenCalledWith('s1')
  })

  it('activates a group on chip click', () => {
    const { onActivateGroup } = renderStrip(baseSections())
    fireEvent.click(screen.getByRole('button', { name: '前端' }))
    expect(onActivateGroup).toHaveBeenCalledWith('g1')
  })

  it('routes an empty group chip through open-group and advertises the new-session action', () => {
    const sections: SidebarSection[] = [
      { kind: 'group', group: { id: 'g0', name: '空组', sessionIds: [] }, sessions: [] },
      ...baseSections(),
    ]
    const { onActivateGroup } = renderStrip(sections)
    fireEvent.click(screen.getByRole('button', { name: 'New session in group 空组' }))
    expect(onActivateGroup).toHaveBeenCalledWith('g0')
  })

  it('closes a group hover after a primary click and pointerleave', () => {
    vi.useFakeTimers()
    try {
      renderStrip(baseSections())
      const chip = screen.getByRole('button', { name: '前端' })
      fireEvent.pointerEnter(chip)
      act(() => {
        vi.advanceTimersByTime(200)
      })
      expect(document.querySelector('.hover-pop')).not.toBeNull()

      fireEvent.pointerDown(chip, { button: 0 })
      chip.focus()
      fireEvent.pointerUp(chip, { button: 0 })
      fireEvent.click(chip)
      fireEvent.pointerLeave(chip)
      act(() => {
        vi.advanceTimersByTime(150)
      })
      expect(document.querySelector('.hover-pop')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks the focused tab and active group chip as pressed', () => {
    renderStrip(baseSections(), { focusedId: 's2', activeGroupId: 'g1' })
    expect(screen.getByRole('button', { name: 'Alpha' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('button', { name: 'Beta' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: '前端' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('renders the working spinner only for working sessions', () => {
    const sections: SidebarSection[] = [
      {
        kind: 'ungrouped',
        sessions: [makeSession({ id: 's1', working: true }), makeSession({ id: 's2', working: false })],
      },
    ]
    const { container } = renderStrip(sections)
    expect(container.querySelectorAll('.session-nav-dot')).toHaveLength(1)
    expect(container.querySelector('.session-nav-dot .icon-loader.glyph-spin')).toBeTruthy()
  })

  it('marks a working session on the tab with the wash and trailing spinner', () => {
    // The whole-tab wash and the 12px spinner must both fire, matching the
    // sidebar card (statusClass folds an active turn into 'working').
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', working: true })] },
    ]
    const { container } = renderStrip(sections)
    expect(container.querySelector<HTMLElement>('.session-nav-tab')!.classList.contains('working')).toBe(true)
    expect(container.querySelectorAll('.session-nav-dot')).toHaveLength(1)
    expect(container.querySelector('.session-nav-dot .icon-loader.glyph-spin')).toBeTruthy()
  })

  it('marks a compacting session as working on its tab (working stays false)', () => {
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', working: false, compacting: true })] },
    ]
    const { container } = renderStrip(sections)
    expect(container.querySelector<HTMLElement>('.session-nav-tab')!.classList.contains('working')).toBe(true)
    expect(container.querySelectorAll('.session-nav-dot')).toHaveLength(1)
    expect(container.querySelector('.session-nav-dot .icon-loader.glyph-spin')).toBeTruthy()
  })

  it('renders the unread dot per the unread map', () => {
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1' }), makeSession({ id: 's2' })] },
    ]
    const { container } = renderStrip(sections, { unread: { s1: true, s2: false } })
    expect(container.querySelectorAll('.session-nav-unread')).toHaveLength(1)
  })

  it('suppresses the unread dot while the session is working', () => {
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', working: true })] },
    ]
    const { container } = renderStrip(sections, { unread: { s1: true } })
    expect(container.querySelectorAll('.session-nav-dot')).toHaveLength(1)
    expect(container.querySelectorAll('.session-nav-unread')).toHaveLength(0)
  })

  it('renders the dormant hollow-ring dot and marks the tab dormant', () => {
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', running: false })] },
    ]
    const { container } = renderStrip(sections)
    expect(container.querySelectorAll('.session-status-dot.status-dormant')).toHaveLength(1)
    expect(container.querySelector<HTMLElement>('.session-nav-tab')!.classList.contains('dormant')).toBe(true)
  })

  it('pulses a resuming dormant tab and sheds the dormant dim', () => {
    // A session the user just woke up must read as waking (working pulse),
    // not stay dormant-dimmed for the spawn's duration.
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', running: false })] },
    ]
    const { container } = renderStrip(sections, { resumingIds: new Set(['s1']) })
    const tab = container.querySelector<HTMLElement>('.session-nav-tab')!
    expect(tab.classList.contains('working')).toBe(true)
    expect(tab.classList.contains('dormant')).toBe(false)
    expect(container.querySelectorAll('.session-nav-dot')).toHaveLength(1)
    expect(container.querySelectorAll('.session-status-dot')).toHaveLength(0)
  })

  it('leaves a live idle tab dot-free', () => {
    const sections: SidebarSection[] = [{ kind: 'ungrouped', sessions: [makeSession({ id: 's1' })] }]
    const { container } = renderStrip(sections)
    expect(container.querySelectorAll('.session-status-dot')).toHaveLength(0)
    expect(container.querySelector<HTMLElement>('.session-nav-tab')!.classList.contains('dormant')).toBe(
      false,
    )
  })

  it('renders the ended dot for a terminated session', () => {
    const sections: SidebarSection[] = [
      {
        kind: 'ungrouped',
        sessions: [makeSession({ id: 's1', terminated: true, terminatedReason: 'process_killed' })],
      },
    ]
    const { container } = renderStrip(sections)
    expect(container.querySelectorAll('.session-status-dot.status-ended')).toHaveLength(1)
  })

  it('renders the waiting dot while background subagents are in flight', () => {
    const sections: SidebarSection[] = [
      {
        kind: 'ungrouped',
        sessions: [makeSession({ id: 's1', running: true, working: false, backgroundSubagentCount: 2 })],
      },
    ]
    const { container } = renderStrip(sections)
    expect(container.querySelectorAll('.session-status-dot.status-waiting')).toHaveLength(1)
  })

  it('renders the err dot for a running errored session', () => {
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', running: true, error: 'boom' })] },
    ]
    const { container } = renderStrip(sections)
    expect(container.querySelectorAll('.session-status-dot.status-err')).toHaveLength(1)
  })

  it('defers the status dot to the unread dot (but keeps the dormant mark)', () => {
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', running: false })] },
    ]
    const { container } = renderStrip(sections, { unread: { s1: true } })
    expect(container.querySelectorAll('.session-nav-unread')).toHaveLength(1)
    expect(container.querySelectorAll('.session-status-dot')).toHaveLength(0)
    expect(container.querySelector<HTMLElement>('.session-nav-tab')!.classList.contains('dormant')).toBe(true)
  })

  it('carries the status and hidden metadata in the hover card', () => {
    const sections: SidebarSection[] = [
      {
        kind: 'ungrouped',
        sessions: [
          makeSession({ id: 's1', title: 'Alpha', running: false }),
          makeSession({ id: 's2', title: 'Beta' }),
        ],
      },
    ]
    vi.useFakeTimers()
    try {
      renderStrip(sections)
      const alpha = screen.getByRole('button', { name: 'Alpha' })
      fireEvent.pointerEnter(alpha)
      act(() => {
        vi.advanceTimersByTime(200)
      })
      const pop = document.querySelector('.hover-pop')
      expect(pop?.textContent).toContain('Dormant')
      expect(pop?.textContent).toContain('/home/user/project')
      expect(pop?.textContent).toContain('sonnet-5 · 5 msgs · 1 viewer')
      // The tab itself no longer carries the native title.
      expect(alpha.getAttribute('title')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('dismisses the hover card when the focused session changes', () => {
    const sections = baseSections()
    vi.useFakeTimers()
    try {
      const { rerenderStrip } = renderStrip(sections, { focusedId: 's1' })
      fireEvent.pointerEnter(screen.getByRole('button', { name: 'Alpha' }))
      act(() => {
        vi.advanceTimersByTime(200)
      })
      expect(document.querySelector('.hover-pop')).not.toBeNull()
      // A keyboard switch emits no pointer event; closeKey must dismiss it.
      rerenderStrip(sections, { focusedId: 's2' })
      expect(document.querySelector('.hover-pop')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the focused tab scrolled into view when focus changes', () => {
    const sections: SidebarSection[] = [
      {
        kind: 'ungrouped',
        sessions: [
          makeSession({ id: 's1', title: 'One' }),
          makeSession({ id: 's2', title: 'Two' }),
          makeSession({ id: 's3', title: 'Three' }),
        ],
      },
    ]
    const scrollIntoView = vi.fn()
    const spy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(scrollIntoView)
    try {
      const { rerender } = renderStrip(sections)
      // Nothing focused yet → no scrolling.
      expect(scrollIntoView).not.toHaveBeenCalled()
      rerender(
        <SessionNavStrip
          sections={sections}
          focusedId="s3"
          activeGroupId={null}
          unread={{}}
          onSelect={vi.fn()}
          onActivateGroup={vi.fn()}
          onNewSession={vi.fn()}
          onCreateGroup={vi.fn()}
          askPrompt={vi.fn()}
        />,
      )
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
      // The scrolled element is the newly-focused tab.
      const calledOn = spy.mock.instances[0] as unknown as HTMLElement
      expect(calledOn.textContent).toContain('Three')
    } finally {
      spy.mockRestore()
    }
  })

  it('still offers + when there are no sessions', () => {
    // Zero sessions must keep a visible create entry point — the strip
    // renders the + alone.
    const { container, onNewSession } = renderStrip([])
    const plus = screen.getByLabelText('Create')
    expect(plus).toBeTruthy()
    expect(container.querySelectorAll('.session-nav-tab')).toHaveLength(0)
    fireEvent.click(plus)
    // + opens the menu; it must NOT create a session by itself.
    expect(onNewSession).not.toHaveBeenCalled()
    expect(screen.getByRole('menu')).toBeTruthy()
  })

  it('renders + before the tabs, outside the scroll region', () => {
    const { container } = renderStrip(baseSections())
    const strip = container.querySelector<HTMLElement>('.session-nav-strip')!
    expect(strip.firstElementChild!.classList.contains('session-nav-new')).toBe(true)
    // The + must not live inside the masked scroller — the fade would ghost
    // the primary new-session affordance once content overflows.
    const scroller = container.querySelector<HTMLElement>('.session-nav-scroll')!
    expect(scroller).toBeTruthy()
    expect(scroller.querySelector('.session-nav-new')).toBeNull()
  })

  it('opens the create menu from the + button', () => {
    const { container, onNewSession } = renderStrip(baseSections())
    fireEvent.click(container.querySelector<HTMLElement>('.session-nav-new')!)
    expect(screen.getByRole('menu')).toBeTruthy()
    const labels = Array.from(document.querySelectorAll('.ctx-menu-label')).map((e) => e.textContent)
    expect(labels).toEqual(['New session…', 'New group…'])
    expect(onNewSession).not.toHaveBeenCalled()
  })

  it('offers New Session (Default) when wired, matching the sidebar menu', () => {
    const onNewDefaultSession = vi.fn()
    const { container, onNewSession } = renderStrip(baseSections(), { onNewDefaultSession })
    fireEvent.click(container.querySelector<HTMLElement>('.session-nav-new')!)
    const labels = Array.from(document.querySelectorAll('.ctx-menu-label')).map((e) => e.textContent)
    expect(labels).toEqual(['New session…', 'New Session (Default)', 'New group…'])
    fireEvent.click(screen.getByText('New Session (Default)'))
    expect(onNewDefaultSession).toHaveBeenCalledOnce()
    expect(onNewSession).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('renders a divider between + and the scroll region when sessions exist', () => {
    const { container } = renderStrip(baseSections())
    const children = Array.from(container.querySelector<HTMLElement>('.session-nav-strip')!.children)
    expect(children[0].classList.contains('session-nav-new')).toBe(true)
    expect(children[1].classList.contains('session-nav-divider')).toBe(true)
    expect(children[2].classList.contains('session-nav-scroll')).toBe(true)
  })

  it('omits the divider when there are no sessions', () => {
    const { container } = renderStrip([])
    expect(container.querySelector('.session-nav-divider')).toBeNull()
  })

  it('falls back to the id prefix for an untitled session', () => {
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 'deadbeef-1234', title: undefined })] },
    ]
    renderStrip(sections)
    expect(screen.getByRole('button', { name: 'deadbeef' })).toBeTruthy()
  })

  it('updates the fade vars when the strip scrolls', () => {
    const sections: SidebarSection[] = [
      {
        kind: 'ungrouped',
        sessions: [makeSession({ id: 's1' }), makeSession({ id: 's2' }), makeSession({ id: 's3' })],
      },
    ]
    const { container } = renderStrip(sections)
    const scroller = container.querySelector<HTMLElement>('.session-nav-scroll')!
    const strip = container.querySelector<HTMLElement>('.session-nav-strip')!
    mockStripGeometry(scroller, 0, 300, 200)
    fireEvent.scroll(scroller)
    // At the scroll origin: only the far edge hides content.
    expect(strip.style.getPropertyValue('--fade-start-w')).toBe('0px')
    expect(strip.style.getPropertyValue('--fade-end-w')).toBe('var(--fade-width)')
    scroller.scrollLeft = 100
    fireEvent.scroll(scroller)
    // Scrolled to the far end: the ramp flips to the start edge.
    expect(strip.style.getPropertyValue('--fade-start-w')).toBe('var(--fade-width)')
    expect(strip.style.getPropertyValue('--fade-end-w')).toBe('0px')
  })

  it('keeps the fade wiring alive as content appears after an empty strip', () => {
    // Cold start: sessions=[] → the strip renders just the +. When tabs
    // appear (WS snapshot) the scroll wiring must measure and fire.
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1' }), makeSession({ id: 's2' })] },
    ]
    const { container, rerender } = render(
      <SessionNavStrip
        sections={[]}
        focusedId={null}
        activeGroupId={null}
        unread={{}}
        onSelect={vi.fn()}
        onActivateGroup={vi.fn()}
        onNewSession={vi.fn()}
        onCreateGroup={vi.fn()}
        askPrompt={vi.fn()}
      />,
    )
    expect(container.querySelector<HTMLElement>('.session-nav-new')).toBeTruthy()
    rerender(
      <SessionNavStrip
        sections={sections}
        focusedId={null}
        activeGroupId={null}
        unread={{}}
        onSelect={vi.fn()}
        onActivateGroup={vi.fn()}
        onNewSession={vi.fn()}
        onCreateGroup={vi.fn()}
        askPrompt={vi.fn()}
      />,
    )
    const scroller = container.querySelector<HTMLElement>('.session-nav-scroll')!
    const strip = container.querySelector<HTMLElement>('.session-nav-strip')!
    mockStripGeometry(scroller, 0, 300, 200)
    fireEvent.scroll(scroller)
    expect(strip.style.getPropertyValue('--fade-end-w')).toBe('var(--fade-width)')
  })
})

describe('SessionNavStrip hover delete', () => {
  it('shows a delete control on every tab when onDelete is wired', () => {
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', title: 'Alpha' }), makeSession({ id: 's2', title: 'Beta' })] },
    ]
    renderStrip(sections, { onDelete: vi.fn() })
    expect(screen.getByRole('button', { name: 'Delete Alpha' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Delete Beta' })).toBeTruthy()
  })

  it('omits the delete control when the caller does not wire onDelete', () => {
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', title: 'Alpha' })] },
    ]
    renderStrip(sections)
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull()
  })

  it('deletes without selecting the tab', () => {
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', title: 'Alpha' })] },
    ]
    const onSelect = vi.fn()
    const onDelete = vi.fn()
    renderStrip(sections, { onDelete, onSelect })
    fireEvent.click(screen.getByRole('button', { name: 'Delete Alpha' }))
    expect(onDelete).toHaveBeenCalledWith('s1')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('disables the delete control while a session is working and keeps the click from selecting', () => {
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', title: 'Alpha', working: true })] },
    ]
    const onSelect = vi.fn()
    const onDelete = vi.fn()
    renderStrip(sections, { onDelete, onSelect })
    const del = screen.getByRole('button', { name: 'Delete Alpha' })
    expect(del.getAttribute('aria-disabled')).toBe('true')
    expect(del.getAttribute('title')).toBe('Session is working on a turn — cannot delete')
    fireEvent.click(del)
    expect(onDelete).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('disables the delete control while a session is resuming', () => {
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', title: 'Alpha', running: false })] },
    ]
    const onSelect = vi.fn()
    const onDelete = vi.fn()
    renderStrip(sections, { resumingIds: new Set(['s1']), onDelete, onSelect })
    const del = screen.getByRole('button', { name: 'Delete Alpha' })
    expect(del.getAttribute('aria-disabled')).toBe('true')
    expect(del.getAttribute('title')).toBe('Session is resuming — cannot delete')
    fireEvent.click(del)
    expect(onDelete).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('keeps the status markers on deletable tabs, in the trailing slot', () => {
    const sections: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', title: 'Alpha', working: true })] },
    ]
    const { container } = renderStrip(sections, { onDelete: vi.fn() })
    expect(container.querySelectorAll('.session-nav-dot')).toHaveLength(1)
    const trail = container.querySelector('.session-nav-trail')
    expect(trail?.querySelector('.session-nav-dot')).toBeTruthy()
    // The button still carries its pressed state when the delete wraps it.
    expect(screen.getByRole('button', { name: 'Alpha' })).toBeTruthy()
  })

  it('reserves the trailing cell only for tabs that show a marker', () => {
    const sections: SidebarSection[] = [
      {
        kind: 'ungrouped',
        sessions: [
          makeSession({ id: 'plain', title: 'Plain' }),
          makeSession({ id: 'busy', title: 'Busy', working: true }),
          makeSession({ id: 'unread', title: 'Unread' }),
        ],
      },
    ]
    const { container } = renderStrip(sections, { onDelete: vi.fn(), unread: { unread: true } })
    const wraps = [...container.querySelectorAll('.session-nav-tab-wrap')]
    const wrapFor = (label: string) =>
      wraps.find((w) => w.querySelector('.session-nav-label')?.textContent === label)
    expect(wrapFor('Plain')?.classList.contains('has-marker')).toBe(false)
    expect(wrapFor('Busy')?.classList.contains('has-marker')).toBe(true)
    expect(wrapFor('Unread')?.classList.contains('has-marker')).toBe(true)
    // A plain resting tab's trail is empty, so the grid gives it no width.
    expect(wrapFor('Plain')?.querySelector('.session-nav-trail')?.childElementCount).toBe(0)
  })
})

describe('SessionNavTabGhost', () => {
  it('carries the same status dot as the live tab', () => {
    const { container } = render(<SessionNavTabGhost session={makeSession({ id: 's1', running: false })} />)
    expect(container.querySelectorAll('.session-status-dot.status-dormant')).toHaveLength(1)
  })

  it('leaves a live session ghost dot-free', () => {
    const { container } = render(<SessionNavTabGhost session={makeSession({ id: 's1' })} />)
    expect(container.querySelectorAll('.session-status-dot')).toHaveLength(0)
  })
})

describe('SessionNavStrip drag', () => {
  /** Real DndContext + sensors-free (App supplies sensors): the strip's own
   *  contract is the registration (node id / payload / extras) and click
   *  passthrough; drop routing lives in App's kind-based handlers and is
   *  exercised by the sidebar drags that share those handlers. */
  function renderDndStrip(sections: SidebarSection[], onDragStart: (e: unknown) => void) {
    return render(
      <DndContext onDragStart={onDragStart}>
        <SessionNavStrip
          sections={sections}
          focusedId={null}
          activeGroupId={null}
          unread={{}}
          onSelect={vi.fn()}
          onActivateGroup={vi.fn()}
          onNewSession={vi.fn()}
          onCreateGroup={vi.fn()}
          askPrompt={vi.fn()}
        />
      </DndContext>,
    )
  }

  it('starts a tab drag with the namespaced node and the routed payload', async () => {
    const onDragStart = vi.fn()
    renderDndStrip(baseSections(), onDragStart)
    const tab = screen.getByRole('button', { name: 'Alpha' })
    fireEvent.pointerDown(tab, {
      button: 0,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      clientX: 10,
      clientY: 10,
    })
    try {
      fireEvent.pointerMove(document.body, { pointerId: 1, clientX: 60, clientY: 10 })
      expect(onDragStart).toHaveBeenCalledTimes(1)
      const active = (
        onDragStart.mock.calls[0][0] as { active: { data: { current: Record<string, unknown> } } }
      ).active
      expect(active.data.current.crw).toEqual({ kind: 'sidebar-card', id: 's1' })
      expect(active.data.current.containerGroupId).toBe('g1')
      expect(active.data.current.origin).toBe('strip')
    } finally {
      // Release the sensor and wait out dnd-kit's teardown: while a sensor
      // was active it stopped propagation of document-level clicks (capture),
      // and detach() only removes those listeners via a 50ms timer — without
      // the wait, every subsequent test in this file loses its click events.
      fireEvent.pointerUp(document.body, { pointerId: 1, clientX: 60, clientY: 10 })
      await new Promise((resolve) => setTimeout(resolve, 60))
    }
  })

  it('starts a chip drag with the group payload and x axis', async () => {
    const onDragStart = vi.fn()
    // Two groups: a lone group's chip is drag-disabled (same rule as the
    // sidebar pills).
    const twoGroups: SidebarSection[] = [
      baseSections()[0],
      {
        kind: 'group',
        group: { id: 'g2', name: 'G2', sessionIds: ['s3'] },
        sessions: [makeSession({ id: 's3', title: 'Gamma' })],
      },
    ]
    renderDndStrip(twoGroups, onDragStart)
    const chip = screen.getByRole('button', { name: '前端' })
    fireEvent.pointerDown(chip, {
      button: 0,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      clientX: 10,
      clientY: 10,
    })
    try {
      fireEvent.pointerMove(document.body, { pointerId: 1, clientX: 90, clientY: 10 })
      expect(onDragStart).toHaveBeenCalledTimes(1)
      const active = (
        onDragStart.mock.calls[0][0] as { active: { data: { current: Record<string, unknown> } } }
      ).active
      expect(active.data.current.crw).toEqual({ kind: 'group-card', id: 'g1' })
      expect(active.data.current.axis).toBe('x')
    } finally {
      fireEvent.pointerUp(document.body, { pointerId: 1, clientX: 90, clientY: 10 })
      await new Promise((resolve) => setTimeout(resolve, 60))
    }
  })

  it('keeps click working with drag listeners attached (5px activation)', () => {
    const onSelect = vi.fn()
    render(
      <DndContext>
        <SessionNavStrip
          sections={baseSections()}
          focusedId={null}
          activeGroupId={null}
          unread={{}}
          onSelect={onSelect}
          onActivateGroup={vi.fn()}
          onNewSession={vi.fn()}
          onCreateGroup={vi.fn()}
          askPrompt={vi.fn()}
        />
      </DndContext>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    expect(onSelect).toHaveBeenCalledWith('s1')
  })
})

describe('stripDndPlan', () => {
  const dndSections: SidebarSection[] = [
    {
      kind: 'group',
      group: { id: 'g1', name: 'G1', sessionIds: ['s1', 's2'] },
      sessions: [makeSession({ id: 's1' }), makeSession({ id: 's2' })],
    },
    { kind: 'ungrouped', sessions: [makeSession({ id: 's3' })] },
  ]

  it('namespaces node ids (the collapsed sidebar stays mounted and shares the App DndContext) while payloads keep business ids', () => {
    const plan = stripDndPlan(dndSections)
    const g1 = plan.sections[0]
    expect(g1.chip!.nodeId).toBe('strip-chip-g1')
    expect(g1.tabs.map((t) => t.nodeId)).toEqual(['strip-s1', 'strip-s2'])
    expect(g1.chip!.id).toBe('g1')
    expect(g1.tabs.map((t) => t.id)).toEqual(['s1', 's2'])
  })

  it('partitions contexts: one outer chip list, one member list per section', () => {
    const plan = stripDndPlan(dndSections)
    expect(plan.chipItems).toEqual(['strip-chip-g1'])
    expect(plan.sections[0].tabItems).toEqual(['strip-s1', 'strip-s2'])
    expect(plan.sections[1].tabItems).toEqual(['strip-s3'])
    // Ungrouped sections carry no chip.
    expect(plan.sections[1].chip).toBeUndefined()
  })

  it('tags session payloads as sidebar-card with containerGroupId + strip origin, chips as group-card with x axis', () => {
    const plan = stripDndPlan(dndSections)
    const [t1] = plan.sections[0].tabs
    expect(t1.data.crw).toEqual({ kind: 'sidebar-card', id: 's1' })
    expect(t1.data.containerGroupId).toBe('g1')
    expect(t1.data.origin).toBe('strip')
    // Tabs carry axis:'x' too — App's positionFromOver reads it off the OVER
    // node; a one-row strip's identical tops would otherwise always commit
    // 'after' (leftward drags would silently no-op).
    expect(t1.data.axis).toBe('x')
    const ungrouped = plan.sections[1].tabs[0]
    expect(ungrouped.data.containerGroupId).toBeUndefined()
    expect(ungrouped.data.origin).toBe('strip')
    expect(ungrouped.data.axis).toBe('x')
    const chip = plan.sections[0].chip!
    expect(chip.data.crw).toEqual({ kind: 'group-card', id: 'g1' })
    expect(chip.data.axis).toBe('x')
    expect(chip.data.origin).toBe('strip')
  })

  it('returns an empty plan for an empty strip', () => {
    const plan = stripDndPlan([])
    expect(plan.chipItems).toEqual([])
    expect(plan.sections).toEqual([])
  })
})

describe('SessionNavStrip context menus', () => {
  it('reports a session tab right-click with the event and session id', () => {
    const onSessionContextMenu = vi.fn()
    renderStrip(baseSections(), { onSessionContextMenu })
    const tab = screen.getByRole('button', { name: 'Alpha' })
    const ev = createEvent.contextMenu(tab, { clientX: 12, clientY: 34 })
    fireEvent(tab, ev)
    expect(onSessionContextMenu).toHaveBeenCalledTimes(1)
    expect(onSessionContextMenu.mock.calls[0][1]).toBe('s1')
  })

  it('prevents the native menu only when the session callback is wired', () => {
    const sections = baseSections()
    const wired = render(
      <SessionNavStrip
        sections={sections}
        focusedId={null}
        activeGroupId={null}
        unread={{}}
        onSelect={vi.fn()}
        onActivateGroup={vi.fn()}
        onNewSession={vi.fn()}
        onCreateGroup={vi.fn()}
        askPrompt={vi.fn()}
        onSessionContextMenu={vi.fn()}
      />,
    )
    const wiredTab = wired.container.querySelector<HTMLElement>('.session-nav-tab')!
    const wiredEv = createEvent.contextMenu(wiredTab)
    fireEvent(wiredTab, wiredEv)
    expect(wiredEv.defaultPrevented).toBe(true)

    const unwired = renderStrip(sections)
    const unwiredTab = unwired.container.querySelector<HTMLElement>('.session-nav-tab')!
    const unwiredEv = createEvent.contextMenu(unwiredTab)
    fireEvent(unwiredTab, unwiredEv)
    // No handler → the browser's own menu must stay available.
    expect(unwiredEv.defaultPrevented).toBe(false)
  })

  it('right-click does not select the session', () => {
    const onSelect = vi.fn()
    renderStrip(baseSections(), { onSelect, onSessionContextMenu: vi.fn() })
    const ev = createEvent.contextMenu(screen.getByRole('button', { name: 'Alpha' }))
    fireEvent(screen.getByRole('button', { name: 'Alpha' }), ev)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('reports a group chip right-click with the event and group id', () => {
    const onGroupContextMenu = vi.fn()
    renderStrip(baseSections(), { onGroupContextMenu })
    const chip = screen.getByRole('button', { name: '前端' })
    const ev = createEvent.contextMenu(chip)
    fireEvent(chip, ev)
    expect(onGroupContextMenu).toHaveBeenCalledTimes(1)
    expect(onGroupContextMenu.mock.calls[0][1]).toBe('g1')
  })

  it('right-click does not activate the group', () => {
    const onActivateGroup = vi.fn()
    renderStrip(baseSections(), { onActivateGroup, onGroupContextMenu: vi.fn() })
    const chip = screen.getByRole('button', { name: '前端' })
    fireEvent(chip, createEvent.contextMenu(chip))
    expect(onActivateGroup).not.toHaveBeenCalled()
  })

  it('prevents the native menu only when the group callback is wired', () => {
    const sections = baseSections()
    const wired = render(
      <SessionNavStrip
        sections={sections}
        focusedId={null}
        activeGroupId={null}
        unread={{}}
        onSelect={vi.fn()}
        onActivateGroup={vi.fn()}
        onNewSession={vi.fn()}
        onCreateGroup={vi.fn()}
        askPrompt={vi.fn()}
        onGroupContextMenu={vi.fn()}
      />,
    )
    const wiredChip = wired.container.querySelector<HTMLElement>('.session-nav-chip')!
    const wiredEv = createEvent.contextMenu(wiredChip)
    fireEvent(wiredChip, wiredEv)
    expect(wiredEv.defaultPrevented).toBe(true)

    const unwired = renderStrip(sections)
    const unwiredChip = unwired.container.querySelector<HTMLElement>('.session-nav-chip')!
    const unwiredEv = createEvent.contextMenu(unwiredChip)
    fireEvent(unwiredChip, unwiredEv)
    expect(unwiredEv.defaultPrevented).toBe(false)
  })
})

describe('delete-exit, FLIP markers, and strip exit wiring', () => {
  it('marks the tab slot as deleting while the session plays its delete-exit', () => {
    const { container } = renderStrip(baseSections(), { deletingIds: new Set(['s1']) })
    expect(container.querySelector<HTMLElement>('[data-nav-item-id="s1"]')!.classList.contains('deleting')).toBe(true)
    expect(container.querySelector<HTMLElement>('[data-nav-item-id="s2"]')!.classList.contains('deleting')).toBe(false)
  })

  it('takes the deleting tab out of keyboard reach, like the exiting shell', () => {
    const { container } = renderStrip(baseSections(), { deletingIds: new Set(['s1']) })
    const deletingBtn = container
      .querySelector<HTMLElement>('[data-nav-item-id="s1"]')!
      .querySelector<HTMLElement>('.session-nav-tab')!
    expect(deletingBtn.hasAttribute('inert')).toBe(true)
    const liveBtn = container
      .querySelector<HTMLElement>('[data-nav-item-id="s2"]')!
      .querySelector<HTMLElement>('.session-nav-tab')!
    expect(liveBtn.hasAttribute('inert')).toBe(false)
  })

  it('tags tab and chip slots with data-nav-item-id for the reorder FLIP', () => {
    const { container } = renderStrip(baseSections())
    const chipSlot = container.querySelector<HTMLElement>('[data-nav-item-id="g1"]')!
    const tabSlot = container.querySelector<HTMLElement>('[data-nav-item-id="s3"]')!
    expect(chipSlot.classList.contains('session-nav-slot')).toBe(true)
    expect(tabSlot.classList.contains('session-nav-slot')).toBe(true)
  })

  it('roots the exiting class on the strip shell while the exit plays', () => {
    const { container } = renderStrip(baseSections(), { exiting: true })
    const root = container.querySelector('.session-nav-strip')!
    expect(root.classList.contains('exiting')).toBe(true)
    // The dying surface must also drop out of the tab order — pointer-events
    // alone leaves the tabs keyboard-activatable mid-exit.
    expect(root.hasAttribute('inert')).toBe(true)
    const { container: plain } = renderStrip(baseSections())
    const plainRoot = plain.querySelector('.session-nav-strip')!
    expect(plainRoot.classList.contains('exiting')).toBe(false)
    expect(plainRoot.hasAttribute('inert')).toBe(false)
  })
})

describe('exit retention on the status dots and the working wash', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const workingSections: SidebarSection[] = [
    { kind: 'ungrouped', sessions: [makeSession({ id: 's1', title: 'Alpha', working: true })] },
  ]
  const idleSections: SidebarSection[] = [
    { kind: 'ungrouped', sessions: [makeSession({ id: 's1', title: 'Alpha', working: false })] },
  ]

  it('keeps the working dot mounted as exiting after the turn ends, then drops it', () => {
    const { container, rerenderStrip } = renderStrip(workingSections)
    expect(container.querySelector<HTMLElement>('.session-nav-dot')!.classList.contains('exiting')).toBe(false)
    rerenderStrip(idleSections)
    const dot = container.querySelector<HTMLElement>('.session-nav-dot')
    expect(dot, 'working dot must stay mounted during its exit').not.toBeNull()
    expect(dot!.classList.contains('exiting')).toBe(true)
    act(() => {
      vi.advanceTimersByTime(120)
    })
    expect(container.querySelector('.session-nav-dot')).toBeNull()
  })

  it('fades the working wash out after the turn ends instead of cutting it', () => {
    const { container, rerenderStrip } = renderStrip(workingSections)
    const tab = container.querySelector<HTMLElement>('.session-nav-tab')!
    expect(tab.classList.contains('working')).toBe(true)
    expect(tab.classList.contains('exiting')).toBe(false)
    rerenderStrip(idleSections)
    const heldTab = container.querySelector<HTMLElement>('.session-nav-tab')!
    expect(heldTab.classList.contains('working')).toBe(true)
    expect(heldTab.classList.contains('exiting')).toBe(true)
    act(() => {
      vi.advanceTimersByTime(120)
    })
    const clearedTab = container.querySelector<HTMLElement>('.session-nav-tab')!
    expect(clearedTab.classList.contains('working')).toBe(false)
    expect(clearedTab.classList.contains('exiting')).toBe(false)
  })

  it('re-mounts the dot span on a kind swap so the new dot pops in', () => {
    // Same-position <span>s reconcile to one DOM node; without a key the
    // shared session-nav-dot-in name would not restart (no pop) and dropping
    // the working breath mid-cycle would snap the opacity.
    const unreadWorking: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', working: true })] },
    ]
    const unreadIdle: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1', working: false })] },
    ]
    const { container, rerenderStrip } = renderStrip(unreadWorking, { unread: { s1: true } })
    const before = container.querySelector<HTMLElement>('.session-nav-dot')!
    rerenderStrip(unreadIdle, { unread: { s1: true } })
    const after = container.querySelector<HTMLElement>('.session-nav-unread')!
    expect(after).not.toBe(before)
  })
})

describe('first-sight mount pop', () => {
  /** jsdom has no Web Animations API — record pop calls instead. */
  let popped: HTMLElement[]
  beforeEach(() => {
    popped = []
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      writable: true,
      value(this: HTMLElement) {
        popped.push(this)
        return {}
      },
    })
  })
  afterEach(() => {
    delete (HTMLElement.prototype as { animate?: unknown }).animate
  })

  it('pops a tab once on first sight, never again when a move remounts it', () => {
    const inGroup: SidebarSection[] = [
      {
        kind: 'group',
        group: { id: 'g1', name: 'G', sessionIds: ['s1'] },
        sessions: [makeSession({ id: 's1' })],
      },
    ]
    const ungrouped: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1' })] },
    ]
    const { rerenderStrip } = renderStrip(inGroup)
    // First sight: the g1 chip and the s1 tab pop.
    expect(popped).toHaveLength(2)
    // s1 moves out of the group → its tab REMOUNTS under a new parent. The
    // reorder FLIP owns that motion; a second pop would fade the tab in
    // while the FLIP slides it.
    rerenderStrip(ungrouped)
    expect(popped).toHaveLength(2)
  })

  it('pops only the genuinely-new tab when one joins an existing section', () => {
    const one: SidebarSection[] = [{ kind: 'ungrouped', sessions: [makeSession({ id: 's1' })] }]
    const two: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1' }), makeSession({ id: 's2' })] },
    ]
    const { rerenderStrip } = renderStrip(one)
    expect(popped).toHaveLength(1)
    rerenderStrip(two)
    expect(popped).toHaveLength(2)
    expect(popped[1].closest('[data-nav-item-id]')!.getAttribute('data-nav-item-id')).toBe('s2')
  })

  it('a shared first-sight set keeps a remount from re-popping known tabs', () => {
    // App owns one set for the session's lifetime; the per-instance default
    // would treat every strip remount (e.g. a viewport flip to mobile and
    // back) as first sight and pop the whole row again.
    const poppedIdsRef = { current: new Set<string>() }
    const { unmount } = renderStrip(baseSections(), { poppedIdsRef })
    expect(popped).toHaveLength(4) // g1 chip + three tabs
    unmount()
    renderStrip(baseSections(), { poppedIdsRef })
    expect(popped).toHaveLength(4)
  })

  it('records first sight even under reduced motion, so toggling motion on never pops old tabs', () => {
    let reduced = true
    // A real MediaQueryList reports `matches` live, not as a snapshot taken when
    // the object was created — the motion gate caches the MQL while subscribed,
    // so a snapshot would never observe `reduced = false`.
    vi.stubGlobal('matchMedia', () => ({
      get matches() { return reduced },
      addEventListener() {},
      removeEventListener() {},
    }))
    const one: SidebarSection[] = [{ kind: 'ungrouped', sessions: [makeSession({ id: 's1' })] }]
    const two: SidebarSection[] = [
      { kind: 'ungrouped', sessions: [makeSession({ id: 's1' }), makeSession({ id: 's2' })] },
    ]
    const { rerenderStrip } = renderStrip(one)
    expect(popped).toHaveLength(0)
    reduced = false
    rerenderStrip(two)
    expect(popped).toHaveLength(1)
    expect(popped[0].closest('[data-nav-item-id]')!.getAttribute('data-nav-item-id')).toBe('s2')
    vi.unstubAllGlobals()
  })
})
