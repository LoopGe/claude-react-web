import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, act, fireEvent } from '@testing-library/react'
import { SessionCard, type SessionCardProps } from './SessionCard'
import type { SessionInfo } from '../../types'
import { SessionBadgesContext } from '../../app-plugins/session-badges'
import { PluginRegistryContext } from '../../app-plugins/plugin-registry-context'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'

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

const baseProps: SessionCardProps = {
  session: makeSession(),
  isOpen: false,
  isFocused: false,
  isResuming: false,
  hasUnread: false,
  isDragging: false,
  isDeleting: false,
  isRenaming: false,
  renameDraft: '',
  onSelect: vi.fn(),
  onContextMenu: vi.fn(),
  onCommitRename: vi.fn(),
  onCancelRename: vi.fn(),
  onStartRename: vi.fn(),
  onRenameDraftChange: vi.fn(),
}

function statusDot(container: HTMLElement): HTMLElement | null {
  return container.querySelector('.session-status-dot')
}

/** Hover the card long enough for HoverPopover's dwell. */
function openHoverCard(container: HTMLElement): void {
  vi.useFakeTimers()
  try {
    fireEvent.pointerEnter(container.querySelector('.session-item')!)
    act(() => {
      vi.advanceTimersByTime(200)
    })
  } finally {
    vi.useRealTimers()
  }
}

describe('SessionCard single-line layout', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders the session title', () => {
    const { container } = render(<SessionCard {...baseProps} />)
    expect(container.textContent).toContain('Test Session')
  })

  it('shows a pin glyph only for pinned sessions', () => {
    const { container, unmount } = render(<SessionCard {...baseProps} />)
    expect(container.querySelector('.session-item-pin')).toBeNull()
    unmount()
    const pinned = render(
      <SessionCard {...baseProps} session={makeSession({ pinned: true })} />,
    )
    expect(pinned.container.querySelector('.session-item-pin')).toBeTruthy()
  })

  it('does not render the cwd, model, message count, or viewer count', () => {
    const { container } = render(<SessionCard {...baseProps} />)
    expect(container.textContent).not.toContain('project')
    expect(container.textContent).not.toContain('sonnet')
    expect(container.textContent).not.toContain('msgs')
    expect(container.textContent).not.toContain('viewers')
    expect(container.querySelector('.session-item-cwd')).toBeNull()
    expect(container.querySelector('.session-item-meta')).toBeNull()
  })

  it('shows the hidden metadata in the hover card', () => {
    vi.useFakeTimers()
    try {
      const { container } = render(<SessionCard {...baseProps} />)
      const card = container.querySelector('.session-item') as HTMLElement
      card.getBoundingClientRect = () => ({
        left: 100,
        top: 100,
        width: 200,
        height: 32,
        right: 300,
        bottom: 132,
        x: 100,
        y: 100,
        toJSON: () => ({}),
      } as DOMRect)
      fireEvent.pointerEnter(card)
      act(() => {
        vi.advanceTimersByTime(200)
      })
      const hover = document.querySelector<HTMLElement>('.hover-pop')
      expect(hover?.style.visibility).not.toBe('hidden')
      expect(hover?.style.left).toBe('306px')
      expect(hover?.style.top).toBe('100px')
      expect(hover?.textContent).toContain('/home/user/project')
      expect(hover?.textContent).toContain('sonnet-5')
      expect(hover?.textContent).toContain('5 msgs')
      expect(hover?.textContent).toContain('1 viewer')
      // Each meta value plus permission mode is a pill (model · messages ·
      // viewers · mode).
      expect(hover?.querySelectorAll('.hover-pop-value')).toHaveLength(4)
      expect(hover?.textContent).toContain('Live')
      // The badge hints folded into the card (no nested Tooltip bubbles).
      expect(hover?.textContent).toContain('Permission mode: Always ask')
      // The row itself no longer carries the native title.
      expect(container.querySelector('.session-item-title > span[title]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('dismisses the hover card when the focused session changes', () => {
    vi.useFakeTimers()
    try {
      const { container, rerender } = render(<SessionCard {...baseProps} focusKey="s1" />)
      fireEvent.pointerEnter(container.querySelector('.session-item')!)
      act(() => {
        vi.advanceTimersByTime(200)
      })
      expect(document.querySelector('.hover-pop')).not.toBeNull()
      rerender(<SessionCard {...baseProps} focusKey="s2" />)
      expect(document.querySelector('.hover-pop')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows pending requests in the hover card', () => {
    vi.useFakeTimers()
    try {
      const { container } = render(
        <SessionCard
          {...baseProps}
          isOpen
          session={makeSession({ pendingPermissionCount: 2 })}
        />,
      )
      fireEvent.pointerEnter(container.querySelector('.session-item')!)
      act(() => {
        vi.advanceTimersByTime(200)
      })
      const hover = document.querySelector<HTMLElement>('.hover-pop')
      expect(hover?.textContent).toContain('2 requests awaiting your response')
      expect(hover?.textContent).not.toContain('Slot')
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders no hover sleep/actions cluster, and no delete without onDelete', () => {
    const { container } = render(<SessionCard {...baseProps} />)
    expect(container.querySelector('.session-item-sleep')).toBeNull()
    expect(container.querySelector('.session-item-actions')).toBeNull()
    expect(container.querySelector('.session-item-delete')).toBeNull()
  })

  it('does not render status wording in the row', () => {
    const { container } = render(<SessionCard {...baseProps} />)
    for (const word of ['live', 'working', 'waiting', 'dormant', 'ended', 'err', 'resuming']) {
      expect(container.textContent?.toLowerCase()).not.toContain(word)
    }
    expect(container.querySelector('.session-item-status-label')).toBeNull()
  })

  it('keeps the permission mode badge', () => {
    const { container } = render(<SessionCard {...baseProps} />)
    const badge = container.querySelector('.session-item-mode-badge')
    expect(badge).not.toBeNull()
    expect(badge?.getAttribute('aria-label')).toBe('Permission mode: Always ask')
  })
})

describe('SessionCard rename title reveal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('stays static on first mount and on unrelated prop updates', () => {
    const { container, rerender } = render(<SessionCard {...baseProps} />)
    expect(container.querySelector('.session-item-title-text')!.classList)
      .not.toContain('session-item-title-reveal')
    rerender(<SessionCard {...baseProps} hasUnread />)
    expect(container.querySelector('.session-item-title-text')!.classList)
      .not.toContain('session-item-title-reveal')
  })

  it('latches the reveal class on a title change and clears it on animationend', () => {
    const { container, rerender } = render(<SessionCard {...baseProps} />)
    rerender(<SessionCard {...baseProps} session={makeSession({ title: 'Renamed' })} />)
    const title = container.querySelector<HTMLElement>('.session-item-title-text')!
    expect(title.textContent).toBe('Renamed')
    expect(title.classList).toContain('session-item-title-reveal')

    fireEvent.animationEnd(title, { animationName: 'session-item-title-reveal' })
    expect(container.querySelector('.session-item-title-text')!.classList)
      .not.toContain('session-item-title-reveal')
  })

  it('ignores animationend from an unrelated animation', () => {
    const { container, rerender } = render(<SessionCard {...baseProps} />)
    rerender(<SessionCard {...baseProps} session={makeSession({ title: 'Renamed' })} />)
    const title = container.querySelector<HTMLElement>('.session-item-title-text')!
    fireEvent.animationEnd(title, { animationName: 'something-else' })
    expect(container.querySelector('.session-item-title-text')!.classList)
      .toContain('session-item-title-reveal')
  })
})

describe('SessionCard status dot matches the header fold', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders no dot for a plain live session', () => {
    const { container } = render(<SessionCard {...baseProps} />)
    expect(statusDot(container)).toBeNull()
  })

  it('renders the working spinner for an active turn', () => {
    const { container } = render(
      <SessionCard {...baseProps} session={makeSession({ working: true })} />,
    )
    const dot = statusDot(container)
    expect(dot?.classList.contains('status-working')).toBe(true)
    expect(dot?.querySelector('.icon-loader.glyph-spin')).toBeTruthy()
  })

  it('renders the working spinner while the session compacts (working stays false)', () => {
    const { container } = render(
      <SessionCard {...baseProps} session={makeSession({ working: false, compacting: true })} />,
    )
    const dot = statusDot(container)
    expect(dot?.classList.contains('status-working')).toBe(true)
    expect(dot?.querySelector('.icon-loader.glyph-spin')).toBeTruthy()
  })

  it('renders the waiting dot when a background subagent is still running', () => {
    const { container } = render(
      <SessionCard
        {...baseProps}
        session={makeSession({ working: false, backgroundSubagentCount: 1 })}
      />,
    )
    expect(statusDot(container)?.classList.contains('status-waiting')).toBe(true)
    expect(statusDot(container)?.querySelector('.icon-loader')).toBeNull()
  })

  it('renders the err dot for a running session that errored', () => {
    const { container } = render(
      <SessionCard {...baseProps} session={makeSession({ error: 'Something failed' })} />,
    )
    expect(statusDot(container)?.classList.contains('status-err')).toBe(true)
  })

  it('renders the ended dot for a terminated session', () => {
    const { container } = render(
      <SessionCard {...baseProps} session={makeSession({ running: false, terminated: true })} />,
    )
    expect(statusDot(container)?.classList.contains('status-ended')).toBe(true)
  })

  it('renders the dormant ring for a session that is not running', () => {
    const { container } = render(
      <SessionCard {...baseProps} session={makeSession({ running: false })} />,
    )
    expect(statusDot(container)?.classList.contains('status-dormant')).toBe(true)
  })

  it('renders the working dot while a resume is in flight', () => {
    const { container } = render(
      <SessionCard {...baseProps} session={makeSession({ running: false })} isResuming />,
    )
    expect(statusDot(container)?.classList.contains('status-working')).toBe(true)
  })

})

describe('SessionCard unread and status precedence', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows the unread dot instead of the live state', () => {
    const { container } = render(<SessionCard {...baseProps} hasUnread />)
    expect(statusDot(container)?.classList.contains('status-unread')).toBe(true)
  })

  it('lets working win over unread', () => {
    const { container } = render(
      <SessionCard {...baseProps} hasUnread session={makeSession({ working: true })} />,
    )
    expect(statusDot(container)?.classList.contains('status-working')).toBe(true)
    expect(statusDot(container)?.classList.contains('status-unread')).toBe(false)
  })

  it('shows the unread dot instead of a dormant ring', () => {
    const { container } = render(
      <SessionCard {...baseProps} hasUnread session={makeSession({ running: false })} />,
    )
    expect(statusDot(container)?.classList.contains('status-unread')).toBe(true)
    expect(statusDot(container)?.classList.contains('status-dormant')).toBe(false)
  })
})

describe('SessionCard status tooltip', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('carries the error text in the hover card instead of a row', () => {
    const { container } = render(
      <SessionCard {...baseProps} session={makeSession({ error: 'Something failed' })} />,
    )
    expect(container.textContent).not.toContain('Something failed')
    openHoverCard(container)
    // The error IS the status here (a running errored session), so it lives on
    // the status line; the separate error line is only for the outranked case.
    expect(document.querySelector('.hover-pop-status')?.textContent).toContain('Something failed')
  })

  it('keeps the error reachable when waiting takes the dot', () => {
    const { container } = render(
      <SessionCard
        {...baseProps}
        session={makeSession({ working: false, backgroundSubagentCount: 1, error: 'Something failed' })}
      />,
    )
    expect(statusDot(container)?.classList.contains('status-waiting')).toBe(true)
    openHoverCard(container)
    expect(document.querySelector('.hover-pop-status')?.textContent).toContain('background subagent')
    expect(document.querySelector('.hover-pop-error')?.textContent).toContain('Something failed')
  })

  it('explains the dormant state and its stale error in the hover card', () => {
    const { container } = render(
      <SessionCard
        {...baseProps}
        session={makeSession({ running: false, error: 'spawn failed' })}
      />,
    )
    expect(statusDot(container)?.classList.contains('status-dormant')).toBe(true)
    openHoverCard(container)
    const status = document.querySelector('.hover-pop-status')?.textContent ?? ''
    expect(status).toContain('Resume failed')
    expect(status).toContain('spawn failed')
    // The status text already carries the error, so no duplicate error line.
    expect(document.querySelector('.hover-pop-error')).toBeNull()
  })

  it('names unread alongside the state', () => {
    const { container } = render(<SessionCard {...baseProps} hasUnread />)
    expect(statusDot(container)?.getAttribute('aria-label')).toBe('Unread, Live')
  })

  it('says resuming while a resume is in flight', () => {
    const { container } = render(
      <SessionCard {...baseProps} session={makeSession({ running: false })} isResuming />,
    )
    expect(statusDot(container)?.getAttribute('aria-label')).toBe('Resuming…')
  })

  it('keeps the resuming wording in the hover card', () => {
    const { container } = render(
      <SessionCard {...baseProps} session={makeSession({ running: false })} isResuming />,
    )
    openHoverCard(container)
    const status = document.querySelector('.hover-pop-status')?.textContent ?? ''
    expect(status.startsWith('Resuming…')).toBe(true)
    expect(status).not.toContain('Dormant')
  })
})

describe('SessionCard interactions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('applies focused class when isFocused', () => {
    const { container } = render(<SessionCard {...baseProps} isFocused />)
    const card = container.querySelector('.session-item')
    expect(card?.classList.contains('focused')).toBe(true)
  })

  it('applies open class when isOpen but not focused', () => {
    const { container } = render(<SessionCard {...baseProps} isOpen isFocused={false} />)
    const card = container.querySelector('.session-item')
    expect(card?.classList.contains('open')).toBe(true)
  })

  it('calls onSelect when clicked', () => {
    const onSelect = vi.fn()
    const { container } = render(<SessionCard {...baseProps} onSelect={onSelect} />)
    const card = container.querySelector('.session-item')!
    fireEvent.click(card)
    expect(onSelect).toHaveBeenCalledWith('abc12345-xxxx')
  })

  it('does not call onSelect while resuming', () => {
    const onSelect = vi.fn()
    const { container } = render(
      <SessionCard {...baseProps} isResuming onSelect={onSelect} />,
    )
    const card = container.querySelector('.session-item')!
    fireEvent.click(card)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('opens the context menu on right click', () => {
    const onContextMenu = vi.fn()
    const { container } = render(<SessionCard {...baseProps} onContextMenu={onContextMenu} />)
    fireEvent.contextMenu(container.querySelector('.session-item')!)
    expect(onContextMenu).toHaveBeenCalled()
  })

  it('applies dragging class when isDragging', () => {
    const { container } = render(<SessionCard {...baseProps} isDragging />)
    const card = container.querySelector('.session-item')
    expect(card?.classList.contains('dragging')).toBe(true)
  })
})

describe('SessionCard pending badge', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders the count badge for an open session with pending responses', () => {
    const { container } = render(
      <SessionCard
        {...baseProps}
        isOpen
        session={makeSession({ pendingPermissionCount: 3 })}
      />,
    )
    const badge = container.querySelector('.session-item-perm-badge')
    expect(badge?.textContent).toBe('3')
    expect(badge?.getAttribute('aria-label')).toBe('3 requests awaiting your response')
  })

  it('renders the count badge for a closed session with pending responses', () => {
    const { container } = render(
      <SessionCard
        {...baseProps}
        isOpen={false}
        session={makeSession({ pendingPermissionCount: 3 })}
      />,
    )
    const badge = container.querySelector('.session-item-perm-badge')
    expect(badge?.textContent).toBe('3')
  })

  it('caps the badge at 9+', () => {
    const { container } = render(
      <SessionCard
        {...baseProps}
        session={makeSession({ pendingPermissionCount: 12 })}
      />,
    )
    expect(container.querySelector('.session-item-perm-badge')?.textContent).toBe('9+')
  })

  it('renders no badge without pending responses', () => {
    const { container } = render(<SessionCard {...baseProps} isOpen />)
    expect(container.querySelector('.session-item-perm-badge')).toBeNull()
  })
})


describe('SessionCard hover delete', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders the delete control on every card when onDelete is wired', () => {
    const { container, unmount } = render(
      <SessionCard {...baseProps} isOpen={false} onDelete={vi.fn()} />,
    )
    expect(container.querySelector('.session-item-delete')).toBeTruthy()
    expect(container.querySelector('.session-item-trail')).toBeTruthy()
    unmount()
    const open = render(<SessionCard {...baseProps} isOpen onDelete={vi.fn()} />)
    expect(open.container.querySelector('.session-item-delete')).toBeTruthy()
    expect(open.getByRole('button', { name: 'Delete Test Session' })).toBeTruthy()
  })

  it('omits the delete control when the caller does not wire onDelete', () => {
    const { container } = render(<SessionCard {...baseProps} isOpen />)
    expect(container.querySelector('.session-item-delete')).toBeNull()
  })

  it('deletes without selecting the card', () => {
    const onSelect = vi.fn()
    const onDelete = vi.fn()
    const { container } = render(
      <SessionCard {...baseProps} onSelect={onSelect} onDelete={onDelete} />,
    )
    fireEvent.click(container.querySelector('.session-item-delete')!)
    expect(onDelete).toHaveBeenCalledWith('abc12345-xxxx')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('does not select the card on Enter from the delete control', () => {
    const onSelect = vi.fn()
    const { container } = render(
      <SessionCard {...baseProps} onSelect={onSelect} onDelete={vi.fn()} />,
    )
    fireEvent.keyDown(container.querySelector('.session-item-delete')!, { key: 'Enter' })
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('disables the delete control while the session is working', () => {
    const onSelect = vi.fn()
    const onDelete = vi.fn()
    const { container } = render(
      <SessionCard
        {...baseProps}
        session={makeSession({ working: true })}
        onSelect={onSelect}
        onDelete={onDelete}
      />,
    )
    const del = container.querySelector<HTMLButtonElement>('.session-item-delete')!
    expect(del.getAttribute('aria-disabled')).toBe('true')
    expect(del.getAttribute('title')).toBe('Session is working on a turn — cannot delete')
    fireEvent.click(del)
    expect(onDelete).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('disables the delete control while the session is resuming', () => {
    const onSelect = vi.fn()
    const onDelete = vi.fn()
    const { container } = render(
      <SessionCard
        {...baseProps}
        session={makeSession({ running: false })}
        isResuming
        onSelect={onSelect}
        onDelete={onDelete}
      />,
    )
    const del = container.querySelector<HTMLButtonElement>('.session-item-delete')!
    expect(del.getAttribute('aria-disabled')).toBe('true')
    expect(del.getAttribute('title')).toBe('Session is resuming — cannot delete')
    fireEvent.click(del)
    expect(onDelete).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('keeps the status dot inside the trailing slot so the hover × swaps in place', () => {
    const { container } = render(
      <SessionCard {...baseProps} hasUnread onDelete={vi.fn()} />,
    )
    expect(container.querySelector('.session-item-trail .session-status-dot')).toBeTruthy()
  })
})

describe('SessionCard plugin badges', () => {
  const plugin = {
    id: 'feishu.bridge',
    enabled: true,
    compatible: true,
    contributions: {
      sessionBadges: [
        { id: 'feishu.bridge.feishu', title: 'Bound to Feishu', icon: 'icon.svg', order: 10 },
      ],
    },
  } as unknown as AppPluginClientInfo
  const badgeIds = ['feishu.bridge.feishu', 'ghost.badge']
  const noIds: string[] = []
  const store = {
    subscribe: () => () => {},
    getIds: (sessionId: string) => (sessionId === 'abc12345-xxxx' ? badgeIds : noIds),
  }

  it('renders declared plugin badges with aria/title between the title and the pin', () => {
    const { container } = render(
      <PluginRegistryContext.Provider value={{ plugins: [plugin], refresh: async () => {}, get: () => plugin }}>
        <SessionBadgesContext.Provider value={store}>
          <SessionCard {...baseProps} session={makeSession({ pinned: true })} />
        </SessionBadgesContext.Provider>
      </PluginRegistryContext.Provider>,
    )
    const badges = container.querySelectorAll('.session-item-plugin-badge')
    expect(badges).toHaveLength(1)
    expect(badges[0].getAttribute('aria-label')).toBe('Bound to Feishu')
    expect(badges[0].getAttribute('title')).toBe('Bound to Feishu')
    expect(badges[0].querySelector('img.session-item-plugin-badge-icon')?.getAttribute('src'))
      .toBe('/api/app-plugins/feishu.bridge/assets/icon.svg')
    const children = Array.from(container.querySelector('strong.session-item-title')?.children ?? [])
    const badgeIdx = children.findIndex((c) => c.classList.contains('session-item-plugin-badge'))
    const pinIdx = children.findIndex((c) => c.classList.contains('session-item-pin'))
    expect(badgeIdx).toBeGreaterThanOrEqual(0)
    expect(pinIdx).toBeGreaterThan(badgeIdx)
  })

  it('falls back to a dot when the badge has no icon', () => {
    const dotPlugin = {
      ...plugin,
      contributions: { sessionBadges: [{ id: 'feishu.bridge.feishu', title: 'Bound to Feishu' }] },
    } as unknown as AppPluginClientInfo
    const { container } = render(
      <PluginRegistryContext.Provider value={{ plugins: [dotPlugin], refresh: async () => {}, get: () => dotPlugin }}>
        <SessionBadgesContext.Provider value={store}>
          <SessionCard {...baseProps} />
        </SessionBadgesContext.Provider>
      </PluginRegistryContext.Provider>,
    )
    const badge = container.querySelector('.session-item-plugin-badge')
    expect(badge?.querySelector('img')).toBeNull()
    expect(badge?.querySelector('.session-item-plugin-badge-dot')).not.toBeNull()
  })
})
