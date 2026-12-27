import { describe, expect, it, vi } from 'vitest'
import { SessionOpLock } from './session-op-lock.js'
import { SessionDeletionRegistry } from './session-deletion-registry.js'
import {
  SessionDeletionCoordinator,
  type SessionDeletionHost,
} from './session-deletion-coordinator.js'
import type { ProviderRegistry } from './providers/registry.js'
import type { SessionMeta } from './session-meta.js'

function makeCoordinator(overrides: Partial<SessionDeletionHost> = {}, provider = { deleteTranscript: vi.fn(async () => true) }) {
  const registry = new SessionDeletionRegistry()
  const host: SessionDeletionHost = {
    getSession: vi.fn(() => undefined),
    hasSession: vi.fn(() => false),
    getStoredMeta: vi.fn(() => undefined),
    hasStoredMeta: vi.fn(() => false),
    listStoredMetas: vi.fn(() => []),
    removeStoredMeta: vi.fn(),
    upsertStoredMeta: vi.fn(),
    getStateDir: vi.fn(() => undefined),
    adoptDiskSession: vi.fn(async () => undefined),
    cancelPendingSend: vi.fn(),
    unload: vi.fn(async () => {}),
    requireRunnable: vi.fn(),
    patchMeta: vi.fn(),
    info: vi.fn(() => ({ id: 's1' }) as never),
    infoFromMeta: vi.fn((meta) => ({ id: meta.id }) as never),
    broadcastGlobal: vi.fn(),
    teamSessionState: vi.fn(() => undefined),
    listTeamMembers: vi.fn(() => []),
    teamRunExclusive: vi.fn(async (_rootId, fn) => { await fn() }),
    teamRunTeardown: vi.fn(async (_rootId, fn) => { await fn() }),
    removeTeam: vi.fn(async () => {}),
    notifyTeamMemberRemoved: vi.fn(async () => {}),
    ...overrides,
  }
  const providers = {
    get: vi.fn(() => provider),
  } as unknown as ProviderRegistry
  const coordinator = new SessionDeletionCoordinator({
    registry,
    opLock: new SessionOpLock(),
    providers,
    getDefaultProvider: () => 'test',
    deleteLockMaxWaitMs: 0,
    permanentDeleteWaitMs: 20,
    transcript: {
      sidecarOf: vi.fn(),
      removeTranscriptState: vi.fn(async () => {}),
      removeResetJournal: vi.fn(async () => {}),
    } as never,
    taskWork: { remove: vi.fn(async () => {}) } as never,
    terminalService: { delete: vi.fn() } as never,
    snapshots: { delete: vi.fn(async () => {}), revive: vi.fn() } as never,
    snapshotStore: { remove: vi.fn(async () => {}), revive: vi.fn() } as never,
    forkSeedStore: { remove: vi.fn(async () => {}) } as never,
    promptUuidStore: { remove: vi.fn(async () => {}) } as never,
    clientOperationStore: { remove: vi.fn(async () => {}) } as never,
    steeredStore: { remove: vi.fn(async () => {}) } as never,
    turnAnchorStore: { remove: vi.fn(async () => {}) } as never,
    resultFrameStore: { remove: vi.fn(async () => {}) } as never,
    recapManager: { invalidate: vi.fn() } as never,
    usageCompaction: { clearAuxUsage: vi.fn() } as never,
    host,
  })
  return { coordinator, registry, host, providers }
}

describe('SessionDeletionCoordinator orchestration seams', () => {
  it('rejects unsafe ids before touching host or locks', async () => {
    const { coordinator, host } = makeCoordinator()
    await expect(coordinator.delete('../escape')).rejects.toMatchObject({ status: 400 })
    expect(host.teamSessionState).not.toHaveBeenCalled()
    expect(host.cancelPendingSend).not.toHaveBeenCalled()
  })

  it('cascades a team root through members before deleting the root and removing the team', async () => {
    const order: string[] = []
    const { coordinator } = makeCoordinator({
      teamSessionState: (id) => id === 'root'
        ? { id: 'root', teamRootId: 'root' }
        : id === 'member'
          ? { id: 'member', teamRootId: 'root', teamName: 'worker' }
          : undefined,
      hasSession: (id) => id === 'root',
      hasStoredMeta: (id) => id === 'root',
      listTeamMembers: () => [{ id: 'member', name: 'worker', parentId: 'root' }],
      teamRunExclusive: async (_rootId, fn) => { order.push('exclusive:start'); await fn(); order.push('exclusive:end') },
      teamRunTeardown: async (_rootId, fn) => { order.push('teardown:start'); await fn(); order.push('teardown:end') },
      removeTeam: async () => { order.push('remove-team') },
      notifyTeamMemberRemoved: async (_rootId, _name, memberId) => { order.push(`member-removed:${memberId}`) },
    })
    vi.spyOn(coordinator, 'deleteLocked').mockImplementation(async (id) => { order.push(`delete:${id}`) })

    await coordinator.delete('root')
    expect(order).toEqual([
      'exclusive:start',
      'teardown:start',
      'delete:member',
      'member-removed:member',
      'delete:root',
      'remove-team',
      'teardown:end',
      'exclusive:end',
    ])
  })

  it('wraps permanent-clear failures with the replacement visibility broadcast', async () => {
    const storedY: SessionMeta = { id: 'y', provider: 'test', createdAt: 0, lastActivityAt: 0, messageCount: 0, terminated: false }
    const { coordinator, host } = makeCoordinator({
      requireRunnable: vi.fn(() => ({}) as never),
      getStoredMeta: (id) => id === 'y' ? storedY : undefined,
    })
    vi.spyOn(coordinator, 'deleteLocked').mockRejectedValueOnce(new Error('boom'))

    await expect(coordinator.deleteSourceForPermanentClear('x', 'y'))
      .rejects.toMatchObject({ status: 500, message: expect.stringContaining('Created replacement session y') })
    expect(host.broadcastGlobal).toHaveBeenCalledWith({
      kind: 'created',
      session: { id: 'y' },
      joinGroupOf: 'x',
      replacesSource: true,
    })
  })

  it('delegates provider-owned transcript deletion and propagates the provider result', async () => {
    const deleteTranscript = vi.fn(async () => false)
    const { coordinator } = makeCoordinator({}, { deleteTranscript } as never)
    await expect(coordinator.deleteProviderTranscript('native', 's1', { single: true })).resolves.toBe(false)
    expect(deleteTranscript).toHaveBeenCalledWith('s1')
  })

  it('runs the ordinary deleteLocked teardown and finishes the ordinary tombstone', async () => {
    const { coordinator, registry, host } = makeCoordinator({
      getStoredMeta: () => ({ id: 's1', provider: 'test', createdAt: 0, lastActivityAt: 0, messageCount: 0, terminated: false }),
    })
    const deps = (coordinator as unknown as {
      deps: {
        terminalService: { delete: ReturnType<typeof vi.fn> }
        taskWork: { remove: ReturnType<typeof vi.fn> }
        promptUuidStore: { remove: ReturnType<typeof vi.fn> }
        transcript: { removeTranscriptState: ReturnType<typeof vi.fn>; removeResetJournal: ReturnType<typeof vi.fn> }
      }
    }).deps
    await coordinator.deleteLocked('s1', { deleteTranscript: false, cleanupWorktree: false })
    expect(host.removeStoredMeta).toHaveBeenCalledWith('s1')
    expect(deps.terminalService.delete).toHaveBeenCalledWith('s1')
    expect(deps.taskWork.remove).toHaveBeenCalledWith('s1')
    expect(deps.promptUuidStore.remove).toHaveBeenCalledWith('s1')
    expect(deps.transcript.removeTranscriptState).toHaveBeenCalledWith('s1')
    expect(deps.transcript.removeResetJournal).toHaveBeenCalledWith('s1')
    expect(host.broadcastGlobal).toHaveBeenCalledWith({ kind: 'removed', id: 's1' })
    expect(registry.isOrdinaryTombstoned('s1')).toBe(true)
    expect(registry.hasActiveDeletion('s1')).toBe(false)
  })
})
