import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import type { SessionInfo } from '../../types'
import type { TeamSnapshot } from '../../../shared/team'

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

vi.mock('../../hooks/useWsHub', () => ({ useWsHub: () => mocks.hub }))

import { TeamAttentionProvider } from '../../team/team-attention'
import { SessionCard, type SessionCardProps } from './SessionCard'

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

function cardProps(session: SessionInfo): SessionCardProps {
  return {
    session,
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
}

const lead = makeSession({
  id: 'lead-1',
  title: 'Team 演示',
  team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
})

const worker = makeSession({
  id: 'member-1',
  title: 'worker',
  pendingPermissionCount: 1,
  team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
})

beforeEach(() => {
  localStorage.clear()
  mocks.listeners.clear()
  mocks.hub.addListener.mockClear()
  mocks.hub.subscribeTeam.mockClear()
})

describe('SessionCard team attention line', () => {
  it('shows running / approvals / unread chips on a lead row only when there is attention', () => {
    const { container } = render(
      <TeamAttentionProvider sessions={[lead, worker]}>
        <SessionCard {...cardProps(lead)} />
      </TeamAttentionProvider>,
    )
    const status = () => container.querySelector('.session-item-team-status')
    expect(status()?.textContent).toContain('worker running')
    expect(status()?.textContent).toContain('1 approval pending')
    expect(status()?.textContent).not.toContain('unread')

    act(() => {
      mocks.hub.emit({
        kind: 'team-snapshot',
        ...({
          rootId: 'lead-1',
          rev: 1,
          enabled: true,
          writeScopesMode: 'advisory',
          tasks: [],
          messages: [{
            seq: 1, kind: 'message', from: 'worker', to: 'lead', text: 'hi', createdAt: 1, delivered: true,
          }],
        } satisfies TeamSnapshot),
      })
    })
    expect(status()?.textContent).toContain('1 unread team message')
  })

  it('keeps ordinary sessions single-line', () => {
    const plain = makeSession({ id: 'plain-1', title: 'Plain' })
    const { container } = render(
      <TeamAttentionProvider sessions={[plain]}>
        <SessionCard {...cardProps(plain)} />
      </TeamAttentionProvider>,
    )
    expect(container.querySelector('.session-item-team-status')).toBeNull()
  })
})
