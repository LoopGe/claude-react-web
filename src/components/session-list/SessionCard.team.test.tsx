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
          autoClaim: false,
          staleReminders: false,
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

  function member(id: string, name: string, working: boolean): SessionInfo {
    return makeSession({
      id,
      title: name,
      working,
      team: { rootId: 'lead-1', name, parentId: 'lead-1', role: 'member', enabled: true },
    })
  }

  it('splits running vs in-turn counts in the live chip and flags the working chip', () => {
    const runner = member('m-1', 'runner', true)
    const idlers = [member('m-2', 'idler-a', false), member('m-3', 'idler-b', false), member('m-4', 'idler-c', false)]
    const { container } = render(
      <TeamAttentionProvider sessions={[lead, runner, ...idlers]}>
        <SessionCard {...cardProps(lead)} />
      </TeamAttentionProvider>,
    )
    const chip = container.querySelector('.team-chip-live') as HTMLElement
    expect(chip).toBeTruthy()
    expect(chip.className).toContain('team-chip-working')
    expect(chip.textContent).toBe('4 teammates running · 1 working')
  })

  it('names the single working member and keeps the plain label when nobody is in a turn', () => {
    const runner = member('m-1', 'runner', true)
    const first = render(
      <TeamAttentionProvider sessions={[lead, runner]}>
        <SessionCard {...cardProps(lead)} />
      </TeamAttentionProvider>,
    )
    const workingChip = first.container.querySelector('.team-chip-live') as HTMLElement
    expect(workingChip.className).toContain('team-chip-working')
    expect(workingChip.textContent).toBe('runner working')
    first.unmount()

    const idlerA = member('m-2', 'idler-a', false)
    const idlerB = member('m-3', 'idler-b', false)
    const idle = render(
      <TeamAttentionProvider sessions={[lead, idlerA, idlerB]}>
        <SessionCard {...cardProps(lead)} />
      </TeamAttentionProvider>,
    )
    const idleChip = idle.container.querySelector('.team-chip-live') as HTMLElement
    expect(idleChip.className).not.toContain('team-chip-working')
    expect(idleChip.textContent).toBe('2 teammates running')
  })

  it('counts every in-turn member when all live teammates are working', () => {
    const a = member('m-1', 'worker-a', true)
    const b = member('m-2', 'worker-b', true)
    const { container } = render(
      <TeamAttentionProvider sessions={[lead, a, b]}>
        <SessionCard {...cardProps(lead)} />
      </TeamAttentionProvider>,
    )
    const chip = container.querySelector('.team-chip-live') as HTMLElement
    expect(chip.className).toContain('team-chip-working')
    expect(chip.textContent).toBe('2 teammates running · 2 working')
  })

  it('remounts the live chip when its counts change (pop replay) and keeps it on unrelated updates', () => {
    const idle = member('m-1', 'worker', false)
    const working = member('m-1', 'worker', true)
    const plain = makeSession({ id: 'plain-1', title: 'Plain' })
    const view = (sessions: SessionInfo[]) => (
      <TeamAttentionProvider sessions={sessions}>
        <SessionCard {...cardProps(lead)} />
      </TeamAttentionProvider>
    )
    const { container, rerender } = render(view([lead, plain, idle]))
    const first = container.querySelector('.team-chip-live') as HTMLElement
    expect(first.className).not.toContain('team-chip-working')

    // Working count 0 → 1 changes the key: a fresh element replays the pop.
    rerender(view([lead, plain, working]))
    const second = container.querySelector('.team-chip-live') as HTMLElement
    expect(second).not.toBe(first)
    expect(second.className).toContain('team-chip-working')

    // An unrelated session update leaves the counts (and key) alone: same node.
    rerender(view([lead, { ...plain, title: 'Plain renamed' }, working]))
    expect(container.querySelector('.team-chip-live')).toBe(second)
  })
})
