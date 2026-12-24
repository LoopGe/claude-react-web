import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import type { SessionInfo } from '../types'
import type { TeamSnapshot } from '../../shared/team'

const mocks = vi.hoisted(() => {
  type Listener = (frame: unknown) => void
  const listeners = new Set<Listener>()
  const hub = {
    addListener: vi.fn((fn: Listener) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    }),
    subscribeTeam: vi.fn(() => vi.fn()),
    emit(frame: unknown) {
      for (const fn of [...listeners]) fn(frame)
    },
  }
  return { hub, listeners }
})

vi.mock('../hooks/useWsHub', () => ({ useWsHub: () => mocks.hub }))

import { TeamAttentionProvider } from '../team/team-attention'
import { TeamAttentionBadge } from './TeamAttentionBadge'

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

const lead = session({
  id: 'lead-1',
  title: 'Lead',
  team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
})

const worker = session({
  id: 'member-1',
  title: 'worker',
  pendingPermissionCount: 2,
  team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
})

function snapshot(overrides: Partial<TeamSnapshot> = {}): TeamSnapshot {
  return {
    rootId: 'lead-1',
    rev: 1,
    enabled: true,
    writeScopesMode: 'advisory',
    autoClaim: false,
    staleReminders: false,
    tasks: [],
    messages: [],
    ...overrides,
  }
}

beforeEach(() => {
  localStorage.clear()
  mocks.listeners.clear()
  mocks.hub.addListener.mockClear()
  mocks.hub.subscribeTeam.mockClear()
})

describe('TeamAttentionBadge', () => {
  it('renders unread + pending approvals with a breakdown label', () => {
    const { container, rerender } = render(
      <TeamAttentionProvider sessions={[lead, worker]}>
        <TeamAttentionBadge rootId="lead-1" />
      </TeamAttentionProvider>,
    )
    // Approvals alone already surface a badge before any team snapshot lands.
    expect((container.querySelector('.team-attention-badge') as HTMLElement).textContent).toBe('2')
    expect((container.querySelector('.team-attention-badge') as HTMLElement).getAttribute('title')).toBe('2 approvals pending')

    act(() => {
      mocks.hub.emit({
        kind: 'team-snapshot',
        ...snapshot({
          messages: [{
            seq: 1, kind: 'message', from: 'worker', to: 'lead', text: 'hi', createdAt: 1, delivered: true,
          }],
        }),
      })
    })
    const badge = container.querySelector('.team-attention-badge') as HTMLElement
    expect(badge).toBeTruthy()
    expect(badge.textContent).toBe('3')
    expect(badge.getAttribute('title')).toBe('1 unread team message · 2 approvals pending')
    expect(badge.getAttribute('aria-label')).toBe('1 unread team message · 2 approvals pending')

    rerender(
      <TeamAttentionProvider sessions={[lead, { ...worker, pendingPermissionCount: 0 }]}>
        <TeamAttentionBadge rootId="lead-1" />
      </TeamAttentionProvider>,
    )
    expect((container.querySelector('.team-attention-badge') as HTMLElement).textContent).toBe('1')
    expect((container.querySelector('.team-attention-badge') as HTMLElement).getAttribute('title')).toBe('1 unread team message')
  })
})
