import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type { SessionInfo } from '../types'
import type { TeamSnapshot } from '../../shared/team'
import { TEAM_LAST_READ_SEQ_KEY } from '../constants/storageKeys'

const mocks = vi.hoisted(() => {
  type Listener = (frame: unknown) => void
  const listeners = new Set<Listener>()
  const releases: Array<ReturnType<typeof vi.fn>> = []
  const hub = {
    addListener: vi.fn((fn: Listener) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    }),
    subscribeTeam: vi.fn((_rootId: string) => {
      const release = vi.fn()
      releases.push(release)
      return release
    }),
    emit(frame: unknown) {
      for (const fn of [...listeners]) fn(frame)
    },
  }
  return { hub, releases }
})

vi.mock('../hooks/useWsHub', () => ({ useWsHub: () => mocks.hub }))

import {
  TeamAttentionProvider,
  useOptionalTeamAttentionStore,
  useTeamAttention,
  useTeamRoster,
} from './team-attention'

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

function leadSession(): SessionInfo {
  return session({
    id: 'lead-1',
    title: 'Lead',
    team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
  })
}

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

function msg(seq: number, to: string, from = 'worker') {
  return {
    seq,
    kind: 'message' as const,
    from,
    to,
    text: `m${seq}`,
    createdAt: seq,
    delivered: true,
  }
}

function Probe({ rootId }: { rootId: string }) {
  const summary = useTeamAttention(rootId)
  const store = useOptionalTeamAttentionStore()
  return (
    <div>
      <span data-testid="summary">
        {`${summary.unread}/${summary.pendingApprovals}/${summary.total}/${summary.liveMembers.join(',')}/${summary.memberCount}`}
      </span>
      <button type="button" onClick={() => store?.markRead(rootId, 5)}>mark5</button>
    </div>
  )
}

beforeEach(() => {
  localStorage.clear()
  mocks.releases.length = 0
  mocks.hub.addListener.mockClear()
  mocks.hub.subscribeTeam.mockClear()
  vi.clearAllMocks()
})

describe('TeamAttentionProvider', () => {
  it('subscribes each team root once and releases on unmount', () => {
    const lead = leadSession()
    const worker = session({
      id: 'member-1',
      title: 'worker',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const plain = session({ id: 'plain-1', title: 'Plain' })
    const { unmount } = render(
      <TeamAttentionProvider sessions={[lead, worker, plain]}>
        <div />
      </TeamAttentionProvider>,
    )
    expect(mocks.hub.subscribeTeam).toHaveBeenCalledTimes(1)
    expect(mocks.hub.subscribeTeam).toHaveBeenCalledWith('lead-1')
    const release = mocks.releases[0]
    unmount()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('computes unread messages, pending approvals and member state from snapshot + sessions', () => {
    const lead = leadSession()
    const worker = session({
      id: 'member-1',
      title: 'worker',
      running: true,
      pendingPermissionCount: 2,
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const sleeper = session({
      id: 'member-2',
      title: 'sleeper',
      running: false,
      team: { rootId: 'lead-1', name: 'sleeper', parentId: 'lead-1', role: 'member', enabled: true },
    })
    render(
      <TeamAttentionProvider sessions={[lead, worker, sleeper]}>
        <Probe rootId="lead-1" />
      </TeamAttentionProvider>,
    )
    act(() => {
      mocks.hub.emit({
        kind: 'team-snapshot',
        ...snapshot({
          rev: 2,
          messages: [msg(1, 'lead'), msg(2, 'worker', 'lead'), { ...msg(3, 'lead'), kind: 'notice', delivered: false }],
        }),
      })
    })
    // Two inbound (to lead) messages; the outbound lead→worker message is not unread.
    expect(screen.getByTestId('summary').textContent).toBe('2/2/4/worker/2')
  })

  it('marks read monotonically, persists the watermark and picks it up on reload', () => {
    const lead = leadSession()
    const first = render(
      <TeamAttentionProvider sessions={[lead]}>
        <Probe rootId="lead-1" />
      </TeamAttentionProvider>,
    )
    act(() => {
      mocks.hub.emit({ kind: 'team-snapshot', ...snapshot({ rev: 1, messages: [msg(1, 'lead'), msg(2, 'lead')] }) })
    })
    expect(screen.getByTestId('summary').textContent?.startsWith('2/')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'mark5' }))
    expect(screen.getByTestId('summary').textContent?.startsWith('0/')).toBe(true)
    expect(JSON.parse(localStorage.getItem(TEAM_LAST_READ_SEQ_KEY) ?? 'null')).toEqual({ 'lead-1': 5 })
    first.unmount()

    render(
      <TeamAttentionProvider sessions={[lead]}>
        <Probe rootId="lead-1" />
      </TeamAttentionProvider>,
    )
    act(() => {
      mocks.hub.emit({ kind: 'team-snapshot', ...snapshot({ rev: 2, messages: [msg(1, 'lead'), msg(2, 'lead'), msg(6, 'lead')] }) })
    })
    // Watermark 5 restored: only seq 6 is unread.
    expect(screen.getByTestId('summary').textContent?.startsWith('1/')).toBe(true)
  })

  it('restores a persisted watermark', () => {
    localStorage.setItem(TEAM_LAST_READ_SEQ_KEY, JSON.stringify({ 'lead-1': 2 }))
    const lead = leadSession()
    render(
      <TeamAttentionProvider sessions={[lead]}>
        <Probe rootId="lead-1" />
      </TeamAttentionProvider>,
    )
    act(() => {
      mocks.hub.emit({
        kind: 'team-snapshot',
        ...snapshot({ rev: 1, messages: [msg(1, 'lead'), msg(2, 'lead'), msg(3, 'lead')] }),
      })
    })
    expect(screen.getByTestId('summary').textContent?.startsWith('1/')).toBe(true)
  })

  it('resets the watermark on an empty rev-0 baseline or a restarted message sequence', () => {
    const lead = leadSession()
    render(
      <TeamAttentionProvider sessions={[lead]}>
        <Probe rootId="lead-1" />
      </TeamAttentionProvider>,
    )
    act(() => {
      mocks.hub.emit({ kind: 'team-snapshot', ...snapshot({ rev: 1, messages: [msg(4, 'lead'), msg(5, 'lead')] }) })
    })
    fireEvent.click(screen.getByRole('button', { name: 'mark5' }))
    expect(localStorage.getItem(TEAM_LAST_READ_SEQ_KEY)).toBe('{"lead-1":5}')
    expect(screen.getByTestId('summary').textContent?.startsWith('0/')).toBe(true)

    // Store deleted/cleared by another host: empty rev-0 snapshot resets the watermark.
    act(() => {
      mocks.hub.emit({
        kind: 'team-snapshot',
        ...snapshot({ rev: 0, enabled: false, tasks: [], messages: [] }),
      })
    })
    expect(localStorage.getItem(TEAM_LAST_READ_SEQ_KEY)).toBeNull()

    // Store recreated with a fresh sequence: new message seq 1 counts as unread.
    act(() => {
      mocks.hub.emit({ kind: 'team-snapshot', ...snapshot({ rev: 1, messages: [msg(1, 'lead')] }) })
    })
    expect(screen.getByTestId('summary').textContent?.startsWith('1/')).toBe(true)

    // Even without the empty baseline, a lower maxSeq than the watermark resets it.
    act(() => {
      mocks.hub.emit({ kind: 'team-snapshot', ...snapshot({ rev: 2, messages: [msg(2, 'lead')] }) })
    })
    fireEvent.click(screen.getByRole('button', { name: 'mark5' }))
    expect(screen.getByTestId('summary').textContent?.startsWith('0/')).toBe(true)
    act(() => {
      mocks.hub.emit({ kind: 'team-snapshot', ...snapshot({ rev: 3, messages: [msg(1, 'lead')] }) })
    })
    expect(screen.getByTestId('summary').textContent?.startsWith('1/')).toBe(true)
  })

  it('keeps watermarks before sessions hydrate and ignores failure snapshots', () => {
    localStorage.setItem(TEAM_LAST_READ_SEQ_KEY, JSON.stringify({ 'lead-1': 5 }))
    const lead = leadSession()
    const { rerender } = render(
      <TeamAttentionProvider sessions={[]} hydrated={false}>
        <Probe rootId="lead-1" />
      </TeamAttentionProvider>,
    )
    // The initial empty session list must not prune persisted watermarks.
    expect(localStorage.getItem(TEAM_LAST_READ_SEQ_KEY)).toBe('{"lead-1":5}')

    rerender(
      <TeamAttentionProvider sessions={[lead]} hydrated={true}>
        <Probe rootId="lead-1" />
      </TeamAttentionProvider>,
    )
    act(() => {
      mocks.hub.emit({
        kind: 'team-snapshot',
        ...snapshot({ rev: 2, messages: [msg(4, 'lead'), msg(5, 'lead')] }),
      })
    })
    expect(screen.getByTestId('summary').textContent?.startsWith('0/')).toBe(true)

    // A corrupt-store failure snapshot carries no messages; it must not reset
    // the read watermark.
    act(() => {
      mocks.hub.emit({
        kind: 'team-snapshot',
        ...snapshot({ rev: 0, messages: [], failure: 'corrupt' }),
      })
    })
    expect(localStorage.getItem(TEAM_LAST_READ_SEQ_KEY)).toBe('{"lead-1":5}')

    // Dropping the root after hydration prunes the watermark.
    rerender(
      <TeamAttentionProvider sessions={[]} hydrated={true}>
        <Probe rootId="lead-1" />
      </TeamAttentionProvider>,
    )
    expect(localStorage.getItem(TEAM_LAST_READ_SEQ_KEY)).toBeNull()
  })
})

function RosterProbe({ rootId, onRoster }: { rootId: string; onRoster?: (ids: string[], ref: readonly { id: string }[]) => void }) {
  const roster = useTeamRoster(rootId)
  const ids = roster.map((s) => s.id)
  onRoster?.(ids, roster as readonly { id: string }[])
  return <span data-testid="roster">{ids.join(',')}</span>
}

describe('useTeamRoster', () => {
  function member(id: string, name: string): SessionInfo {
    return session({
      id,
      title: name,
      team: { rootId: 'lead-1', name, parentId: 'lead-1', role: 'member', enabled: true },
    })
  }

  it('orders the lead first, then members sorted by team name, ignoring plain sessions', () => {
    const lead = leadSession()
    const plain = session({ id: 'plain-1', title: 'Plain' })
    const workerB = member('member-b', 'worker-b')
    const workerA = member('member-a', 'worker-a')
    render(
      <TeamAttentionProvider sessions={[lead, plain, workerB, workerA]}>
        <RosterProbe rootId="lead-1" />
      </TeamAttentionProvider>,
    )
    expect(screen.getByTestId('roster').textContent).toBe('lead-1,member-a,member-b')
  })

  it('keeps the same roster reference when only unrelated sessions change, and replaces it when a member updates', () => {
    const lead = leadSession()
    const plain = session({ id: 'plain-1', title: 'Plain' })
    const worker = member('member-1', 'worker')
    let last: readonly { id: string }[] = []
    const probe = (onRoster: (ids: string[], ref: readonly { id: string }[]) => void) => (
      <RosterProbe rootId="lead-1" onRoster={onRoster} />
    )
    const { rerender } = render(
      <TeamAttentionProvider sessions={[lead, plain, worker]}>{probe((_, ref) => { last = ref })}</TeamAttentionProvider>,
    )
    expect(screen.getByTestId('roster').textContent).toBe('lead-1,member-1')
    const firstRef = last

    // Unrelated session update (new object for plain): member objects unchanged → stable roster.
    const plainNext = { ...plain, title: 'Plain renamed' }
    rerender(
      <TeamAttentionProvider sessions={[lead, plainNext, worker]}>{probe((_, ref) => { last = ref })}</TeamAttentionProvider>,
    )
    expect(last).toBe(firstRef)

    // Member object replaced (working state change) → new roster array.
    const workerNext = { ...worker, working: true }
    rerender(
      <TeamAttentionProvider sessions={[lead, plainNext, workerNext]}>{probe((_, ref) => { last = ref })}</TeamAttentionProvider>,
    )
    expect(last).not.toBe(firstRef)
    expect(last[1]).toBe(workerNext)
  })

  it('returns an empty roster outside the provider', () => {
    render(<RosterProbe rootId="lead-1" />)
    expect(screen.getByTestId('roster').textContent).toBe('')
  })
})

function WorkingProbe({ rootId, onSummary }: { rootId: string; onSummary?: (s: { liveMembers: string[]; workingMembers: string[] }) => void }) {
  const summary = useTeamAttention(rootId)
  onSummary?.(summary)
  return (
    <span data-testid="working">
      {`${summary.liveMembers.join(',')}|${summary.workingMembers.join(',')}`}
    </span>
  )
}

describe('TeamAttentionSummary.workingMembers', () => {
  function member(id: string, name: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
    return session({
      id,
      title: name,
      team: { rootId: 'lead-1', name, parentId: 'lead-1', role: 'member', enabled: true },
      ...overrides,
    })
  }

  it('lists only live members with a turn in flight (Working), sorted', () => {
    const lead = leadSession()
    const runner = member('m-1', 'runner', { working: true })
    const idler = member('m-2', 'idler', { working: false })
    const sleeper = member('m-3', 'sleeper', { running: false, working: true })
    const ended = member('m-4', 'ended', { working: true, terminated: true })
    render(
      <TeamAttentionProvider sessions={[lead, runner, idler, sleeper, ended]}>
        <WorkingProbe rootId="lead-1" />
      </TeamAttentionProvider>,
    )
    expect(screen.getByTestId('working').textContent).toBe('idler,runner|runner')
  })

  it('updates when a member starts or ends a turn, and keeps summary identity for unrelated updates', () => {
    const lead = leadSession()
    const plain = session({ id: 'plain-1', title: 'Plain' })
    const worker = member('m-1', 'worker', { working: false })
    let last: { liveMembers: string[]; workingMembers: string[]; unread: number; pendingApprovals: number; total: number; memberCount: number; lastReadSeq: number } | null = null
    const probe = (
      <TeamAttentionProvider sessions={[lead, plain, worker]}>
        <WorkingProbe rootId="lead-1" onSummary={(s) => { last = s as never }} />
      </TeamAttentionProvider>
    )
    const { rerender } = render(probe)
    expect(screen.getByTestId('working').textContent).toBe('worker|')
    const firstRef = last

    // Unrelated session object changes keep the cached summary identity.
    rerender(
      <TeamAttentionProvider sessions={[lead, { ...plain, title: 'Plain renamed' }, worker]}>
        <WorkingProbe rootId="lead-1" onSummary={(s) => { last = s as never }} />
      </TeamAttentionProvider>,
    )
    expect(last).toBe(firstRef)

    // The member enters a turn → workingMembers updates (and the summary object changes).
    rerender(
      <TeamAttentionProvider sessions={[lead, plain, { ...worker, working: true }]}>
        <WorkingProbe rootId="lead-1" onSummary={(s) => { last = s as never }} />
      </TeamAttentionProvider>,
    )
    expect(screen.getByTestId('working').textContent).toBe('worker|worker')
    expect(last).not.toBe(firstRef)

    // The member's turn ends → workingMembers empties again.
    rerender(
      <TeamAttentionProvider sessions={[lead, plain, { ...worker, working: false }]}>
        <WorkingProbe rootId="lead-1" onSummary={(s) => { last = s as never }} />
      </TeamAttentionProvider>,
    )
    expect(screen.getByTestId('working').textContent).toBe('worker|')
  })
})
