import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { SessionInfo } from '../../types'

const mocks = vi.hoisted(() => {
  const hub = {
    addListener: vi.fn(() => () => {}),
    subscribeTeam: vi.fn(() => () => {}),
  }
  return { hub }
})

vi.mock('../../hooks/useWsHub', () => ({ useWsHub: () => mocks.hub }))

import { TeamAttentionProvider } from '../../team/team-attention'
import { SessionHoverContent } from './SessionHoverContent'

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 'lead-1',
    title: 'Lead',
    cwd: '/tmp/team',
    running: true,
    working: false,
    terminated: false,
    error: null,
    model: 'claude-sonnet-4-20250514',
    permissionMode: 'default',
    messageCount: 3,
    subscribers: 1,
    lastActivityAt: Date.now(),
    phase: 'idle',
    ...overrides,
  } as SessionInfo
}

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
})

describe('SessionHoverContent team line', () => {
  it('reports how many running teammates are inside a turn', () => {
    const lead = makeSession({
      id: 'lead-1',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const runner = makeSession({
      id: 'm-1',
      title: 'runner',
      working: true,
      team: { rootId: 'lead-1', name: 'runner', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const idler = makeSession({
      id: 'm-2',
      title: 'idler',
      team: { rootId: 'lead-1', name: 'idler', parentId: 'lead-1', role: 'member', enabled: true },
    })
    render(
      <TeamAttentionProvider sessions={[lead, runner, idler]}>
        <SessionHoverContent session={lead} />
      </TeamAttentionProvider>,
    )
    expect(
      screen.getByText('Team: 2 members · 2 running (1 working) · 0 approvals · 0 unread'),
    ).toBeTruthy()
  })

  it('keeps the plain hover line when no running teammate is inside a turn', () => {
    const lead = makeSession({
      id: 'lead-1',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const idlerA = makeSession({
      id: 'm-2',
      title: 'idler-a',
      team: { rootId: 'lead-1', name: 'idler-a', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const idlerB = makeSession({
      id: 'm-3',
      title: 'idler-b',
      team: { rootId: 'lead-1', name: 'idler-b', parentId: 'lead-1', role: 'member', enabled: true },
    })
    render(
      <TeamAttentionProvider sessions={[lead, idlerA, idlerB]}>
        <SessionHoverContent session={lead} />
      </TeamAttentionProvider>,
    )
    expect(screen.getByText('Team: 2 members · 2 running · 0 approvals · 0 unread')).toBeTruthy()
  })
})
