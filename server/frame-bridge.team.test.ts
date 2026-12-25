import { describe, expect, it, vi } from 'vitest'
import { SessionConnection, type FrameSink } from './frame-bridge.js'
import type { SessionBroadcaster } from './session-types.js'
import { createAsyncSubscription } from './async-subscription.js'
import type { TeamSnapshot } from '../shared/team.js'
import type { WsServerFrame } from './ws-protocol.js'

class FakeSink implements FrameSink {
  readonly frames: WsServerFrame[] = []
  closed = false
  send(frame: WsServerFrame): void {
    this.frames.push(frame)
  }
  sendRaw(data: string): void {
    this.frames.push(JSON.parse(data) as WsServerFrame)
  }
  close(): void {
    this.closed = true
  }
}

async function waitFor(pred: () => boolean, timeoutMs = 500): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > end) throw new Error('timed out waiting for team frame')
    await new Promise((r) => setTimeout(r, 5))
  }
}

function initial(rootId: string): TeamSnapshot {
  return { rootId, rev: 0, enabled: false, writeScopesMode: 'advisory', autoClaim: false, staleReminders: false, tasks: [], messages: [] }
}

describe('frame bridge team channel', () => {
  it('seeds team-snapshot, forwards live snapshots, and unsubscribes', async () => {
    const sub = createAsyncSubscription<TeamSnapshot>()
    const unsubscribe = vi.fn(() => sub.end())
    const subscribeTeam = vi.fn(async (rootId: string) => ({
      iterable: sub.iterable,
      snapshot: initial(rootId),
      unsubscribe,
    }))
    const sm = { subscribeTeam } as unknown as SessionBroadcaster
    const sink = new FakeSink()
    const conn = new SessionConnection({ sm }, sink)

    conn.handleClientFrame({ kind: 'team-subscribe', rootId: 'root-1' })
    await waitFor(() => sink.frames.length === 1)
    expect(subscribeTeam).toHaveBeenCalledWith('root-1')
    expect(sink.frames[0]).toEqual({ kind: 'team-snapshot', ...initial('root-1') })

    // A duplicate subscribe while live is ignored (no second manager call).
    conn.handleClientFrame({ kind: 'team-subscribe', rootId: 'root-1' })
    expect(subscribeTeam).toHaveBeenCalledTimes(1)

    const updated: TeamSnapshot = {
      rootId: 'root-1', rev: 1, enabled: true, writeScopesMode: 'enforced', autoClaim: false, staleReminders: false,
      tasks: [{
        id: 'task-1', subject: 'live', description: '', status: 'pending', createdBy: 'lead',
        blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
      }],
      messages: [],
    }
    sub.push(updated)
    await waitFor(() => sink.frames.length === 2)
    expect(sink.frames[1]).toEqual({ kind: 'team-snapshot', ...updated })

    conn.handleClientFrame({ kind: 'team-unsubscribe', rootId: 'root-1' })
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect((await sub.iterable[Symbol.asyncIterator]().next()).done).toBe(true)
  })

  it('reports an error when rootId is missing', async () => {
    const sink = new FakeSink()
    const sm = { subscribeTeam: vi.fn() } as unknown as SessionBroadcaster
    const conn = new SessionConnection({ sm }, sink)
    conn.handleClientFrame({ kind: 'team-subscribe' } as never)
    expect(sink.frames.at(-1)).toEqual({ kind: 'error', message: 'team-subscribe: rootId required' })
  })

  it('reopens the channel when a subscribe races a cancelled in-flight open', async () => {
    type OpenedTeam = Awaited<ReturnType<SessionBroadcaster['subscribeTeam']>>
    const pending: Array<(value: OpenedTeam) => void> = []
    const subscribeTeam = vi.fn((_rootId: string) => new Promise<OpenedTeam>((resolve) => { pending.push(resolve) }))
    const sm = { subscribeTeam } as unknown as SessionBroadcaster
    const sink = new FakeSink()
    const conn = new SessionConnection({ sm }, sink)

    conn.handleClientFrame({ kind: 'team-subscribe', rootId: 'root-1' })
    conn.handleClientFrame({ kind: 'team-unsubscribe', rootId: 'root-1' })
    conn.handleClientFrame({ kind: 'team-subscribe', rootId: 'root-1' })
    expect(subscribeTeam).toHaveBeenCalledTimes(1)

    const firstSub = createAsyncSubscription<TeamSnapshot>()
    const firstUnsub = vi.fn(() => firstSub.end())
    pending[0]({ iterable: firstSub.iterable, snapshot: initial('root-1'), unsubscribe: firstUnsub })
    await waitFor(() => subscribeTeam.mock.calls.length === 2)
    expect(firstUnsub).toHaveBeenCalledTimes(1)

    const secondSub = createAsyncSubscription<TeamSnapshot>()
    pending[1]({
      iterable: secondSub.iterable,
      snapshot: { ...initial('root-1'), rev: 1, enabled: true },
      unsubscribe: () => secondSub.end(),
    })
    await waitFor(() => sink.frames.some((f) => f.kind === 'team-snapshot' && f.rev === 1))
  })

  it('cleans up team subscriptions on connection close', async () => {
    const sub = createAsyncSubscription<TeamSnapshot>()
    const unsubscribe = vi.fn(() => sub.end())
    const subscribeTeam = vi.fn(async (rootId: string) => ({
      iterable: sub.iterable,
      snapshot: initial(rootId),
      unsubscribe,
    }))
    const sm = { subscribeTeam } as unknown as SessionBroadcaster
    const sink = new FakeSink()
    const conn = new SessionConnection({ sm }, sink)
    conn.handleClientFrame({ kind: 'team-subscribe', rootId: 'root-1' })
    await waitFor(() => sink.frames.length === 1)
    conn.close()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })
})