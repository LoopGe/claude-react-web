import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REBUILD_REQUIRED, type RebuildBlocker, type WsRebuildWaiting } from './ws-protocol.js'
import { makeTestSession } from './__test-utils__/session.js'
import type { Subscriber } from './session-types.js'
import {
  SessionTranscriptCoordinator,
  type SessionTranscriptHost,
} from './session-transcript.js'
import {
  TranscriptSidecar,
  makeCommitV2,
  makeRebuildPendingRow,
  type PendingInputView,
  type TranscriptHolder,
} from './transcript-sidecar.js'
import type { PendingOperation } from './transcript-reconcile.js'

interface CoordinatorInternals {
  transcriptStores: Map<string, TranscriptHolder>
  pendingRebuildRuns: Set<string>
  rebuildDeferred: Set<string>
  rebuildWaitingEmitted: Set<string>
}

/** Attach a primary-channel subscriber that records pushed frames (the
 *  scheduler's rebuild-waiting status rides that channel). */
function attachSubscriber(session: ReturnType<typeof makeTestSession>): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = []
  const sub: Subscriber = {
    id: 'tab-1',
    push: (frame) => { frames.push(frame as unknown as Record<string, unknown>) },
    end: () => {},
    closed: false,
  }
  session.runtime.channels.subscribers.set(sub.id, sub)
  return frames
}

function waitingFrames(frames: Record<string, unknown>[]): WsRebuildWaiting[] {
  return frames.filter((f) => f.kind === 'rebuild-waiting') as unknown as WsRebuildWaiting[]
}

function makeHost(overrides: Partial<SessionTranscriptHost> = {}): SessionTranscriptHost {
  return {
    getSession: vi.fn(() => undefined),
    getMeta: vi.fn(() => undefined),
    hasSession: vi.fn(() => false),
    isDeleteTombstoned: vi.fn(() => false),
    allSubscribersCapable: vi.fn(() => true),
    pushMessageStatus: vi.fn(),
    quiesceEligible: vi.fn(() => true),
    rebuildBlockersOf: vi.fn(() => []),
    requireKnownSession: vi.fn(),
    afterUserMessagePublished: vi.fn(),
    syncPendingInputReferences: vi.fn(),
    schedulePendingRebuilds: vi.fn(),
    runQuiesceAndRebuild: vi.fn(async () => ({ generation: 0, headSeq: 0, degraded: false })),
    isSessionHeldElsewhere: vi.fn(() => false),
    ...overrides,
  }
}

function makeCoordinator(opts: { dir?: string; host?: Partial<SessionTranscriptHost> } = {}) {
  const host = makeHost(opts.host)
  const coordinator = new SessionTranscriptCoordinator({
    historyCap: 500,
    getStateDir: () => opts.dir,
    providers: { get: () => undefined } as never,
    defaultProvider: 'test',
    promptUuidStore: { load: async () => [], save: async () => {} } as never,
    resultFrameStore: { load: async () => [] } as never,
    forkSeedStore: {
      load: async () => null,
      save: async () => {},
      markTargetLogObserved: async () => {},
    } as never,
    host,
  })
  const internals = coordinator as unknown as CoordinatorInternals
  return { coordinator, internals, host }
}

const userMsg = (uuid: string) => ({
  type: 'user',
  uuid,
  parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'text', text: uuid }] },
})

const pendingOp = (operationId: string, uuid: string): PendingOperation => ({
  operationId,
  entry: {
    occurrenceId: `occ-${uuid}`,
    msg: {
      type: 'assistant',
      uuid,
      parent_tool_use_id: null,
      message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    },
    source: 'provider',
    aliases: [],
    evicted: false,
  },
})

const emptyPendingView = (): PendingInputView => ({
  queued: [],
  notAttempted: [],
  dispatchUnknown: [],
  drainedToPending: [],
  withdrawn: [],
})

let dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
  dirs = []
})
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'transcript-coordinator-'))
  dirs.push(dir)
  return dir
}

describe('SessionTranscriptCoordinator', () => {
  it('assigns seqs through recordTranscriptFor and exposes head/seq/meta accessors', async () => {
    const dir = await tempDir()
    const { coordinator } = makeCoordinator({ dir })
    const first = userMsg('u1')
    const second = userMsg('u2')

    coordinator.recordTranscriptFor('s1', first as never)
    coordinator.recordTranscriptFor('s1', second as never)

    expect(coordinator.transcriptHead('s1')).toEqual({ generation: 0, headSeq: 2 })
    expect(coordinator.cachedTranscriptSeqOfUuid('s1', 'u1')).toBe(0)
    expect(coordinator.cachedTranscriptSeqOfUuid('s1', 'u2')).toBe(1)
    expect(coordinator.transcriptSeqOf('s1', first)).toBe(0)
    expect(coordinator.transcriptFrameMetaOf('s1', second)).toEqual({ seq: 1, generation: 0 })
  })

  it('updates the recovery view and delegates upload-reference sync to the host', async () => {
    const dir = await tempDir()
    const { coordinator, host } = makeCoordinator({ dir })
    coordinator.recordTranscriptFor('s1', userMsg('u1') as never)
    const view = emptyPendingView()

    expect(coordinator.pendingRecoveryOf('s1')).toBeUndefined()
    coordinator.replacePendingRecovery('s1', view)

    expect(coordinator.pendingRecoveryOf('s1')).toBe(view)
    expect(host.syncPendingInputReferences).toHaveBeenCalledWith('s1', view)
  })

  it('serves queued status frames from the writer and delegates live queued status push', async () => {
    const dir = await tempDir()
    const session = makeTestSession({ meta: { id: 's1' } })
    session.runtime.turn.pendingTurns = 1
    const { coordinator, host } = makeCoordinator({
      dir,
      host: { getSession: () => session },
    })
    const payload = userMsg('u1')
    const writer = coordinator.writerFor('s1')
    expect(coordinator.queuedStatusFrames('s1')).toEqual([])

    const pending = writer.enqueueDispatch({
      operationId: 'u1',
      dispatchOrdinal: 1,
      kind: 'user',
      payload: payload as never,
    })
    expect(coordinator.queuedStatusFrames('s1')).toEqual([{
      kind: 'message-queued',
      sessionId: 's1',
      uuid: 'u1',
      message: payload,
      generation: 0,
    }])
    await pending
    expect(host.pushMessageStatus).toHaveBeenCalledWith('s1', expect.objectContaining({
      kind: 'message-queued',
      sessionId: 's1',
      uuid: 'u1',
    }))
  })

  it('broadcasts evicted seqs through the host push channel', async () => {
    const dir = await tempDir()
    const { coordinator, internals, host } = makeCoordinator({
      dir,
      host: { hasSession: () => true },
    })
    coordinator.recordTranscriptFor('s1', userMsg('u1') as never)
    coordinator.recordTranscriptFor('s1', userMsg('u2') as never)
    internals.transcriptStores.get('s1')!.reconciled = true

    expect(await coordinator.evictTranscript('s1', ['u1'])).toEqual([0])
    coordinator.evictTranscriptAndBroadcast('s1', ['u2'])
    await vi.waitFor(() => expect(host.pushMessageStatus).toHaveBeenCalledWith('s1', expect.objectContaining({
      kind: 'messages-evicted',
      sessionId: 's1',
      seqs: [1],
    })))
  })

  it('quiesceForUnload stays synchronous when idle and releases state when work exists', async () => {
    const dir = await tempDir()
    const { coordinator } = makeCoordinator({ dir })
    expect(coordinator.quiesceForUnload('missing')).toBeUndefined()

    coordinator.recordTranscriptFor('s1', userMsg('u1') as never)
    const pending = coordinator.quiesceForUnload('s1')
    expect(pending).toBeInstanceOf(Promise)
    await pending
    expect(coordinator.transcriptHead('s1')).toBeNull()
  })

  it('retryTranscriptReconcile holds single-flight admission across the host executor', async () => {
    const dir = await tempDir()
    let release!: () => void
    const gate = new Promise<{ generation: number; headSeq: number; degraded: boolean }>((resolve) => {
      release = () => resolve({ generation: 2, headSeq: 5, degraded: false })
    })
    const runQuiesceAndRebuild = vi.fn(() => gate)
    const { coordinator, host } = makeCoordinator({
      dir,
      host: { runQuiesceAndRebuild },
    })

    const retry = coordinator.retryTranscriptReconcile('s1')
    expect(runQuiesceAndRebuild).toHaveBeenCalledWith('s1', { preserveQueued: false })
    await expect(coordinator.deferRebuild('s1')).rejects.toMatchObject({
      status: 409,
      message: REBUILD_REQUIRED,
    })
    expect(coordinator.isRebuildPending('s1')).toBe(true)
    expect(host.requireKnownSession).toHaveBeenCalledWith('s1')

    release()
    await expect(retry).resolves.toEqual({ generation: 2, headSeq: 5, degraded: false })
    expect(coordinator.isRebuildPending('s1')).toBe(false)
  })

  it('durable admission gate reads unsuperseded rebuild-pending rows for a dormant session', async () => {
    const dir = await tempDir()
    const { coordinator } = makeCoordinator({ dir })
    const op = pendingOp('op-1', 'a1')
    const batchId = 'recovery-1'
    const row = makeRebuildPendingRow(op, batchId, 1)
    const commit = makeCommitV2({
      batchId,
      batchType: 'recovery',
      generation: 0,
      reason: 'initial',
      contentPolicy: 'preserve',
      rows: [row],
    })
    await new TranscriptSidecar(dir, 's1').appendBatch([row], commit)

    await expect(coordinator.assertRebuildAdmissionDurable('s1')).rejects.toMatchObject({
      status: 409,
      message: REBUILD_REQUIRED,
    })
    await expect(coordinator.assertRebuildAdmissionDurable('other')).resolves.toBeUndefined()
  })

  it('fences mutations while a rebuild is armed and restores them on cancelled abort', async () => {
    const dir = await tempDir()
    const { coordinator } = makeCoordinator({ dir })

    await coordinator.beginTranscriptRebuild('s1', pendingOp('op-1', 'a1'))
    expect(() => coordinator.assertTranscriptMutable('s1')).not.toThrow()
    expect(() => coordinator.assertRebuildAdmission('s1')).toThrow(expect.objectContaining({
      status: 409,
      message: REBUILD_REQUIRED,
    }))
    expect(coordinator.isRebuildPending('s1')).toBe(true)

    await coordinator.abortTranscriptRebuild('s1', 'cancelled')
    expect(() => coordinator.assertRebuildAdmission('s1')).not.toThrow()
    expect(coordinator.isRebuildPending('s1')).toBe(false)
  })

  it('auto-fires a quiesced eligible pending rebuild once and gates single-flight while in flight', async () => {
    const dir = await tempDir()
    const session = makeTestSession({ meta: { id: 's1' } })
    let release!: () => void
    const gate = new Promise<{ generation: number; headSeq: number; degraded: boolean }>((resolve) => {
      release = () => resolve({ generation: 3, headSeq: 4, degraded: false })
    })
    const runQuiesceAndRebuild = vi.fn(() => gate)
    const { coordinator, internals } = makeCoordinator({
      dir,
      host: {
        getSession: () => session,
        quiesceEligible: () => true,
        allSubscribersCapable: () => true,
        runQuiesceAndRebuild,
      },
    })
    await coordinator.beginTranscriptRebuild('s1', pendingOp('op-1', 'a1'))

    coordinator.schedulePendingRebuilds('s1')
    await vi.waitFor(() => expect(runQuiesceAndRebuild).toHaveBeenCalledTimes(1))
    expect(runQuiesceAndRebuild).toHaveBeenCalledWith('s1', { preserveQueued: true })
    expect(internals.pendingRebuildRuns.has('s1')).toBe(true)

    coordinator.schedulePendingRebuilds('s1')
    expect(runQuiesceAndRebuild).toHaveBeenCalledTimes(1)

    release()
    await vi.waitFor(() => expect(internals.pendingRebuildRuns.has('s1')).toBe(false))
  })

  it('emits rebuild-waiting with blockers and pending count while blocked, and clears it once', async () => {
    const dir = await tempDir()
    const session = makeTestSession({ meta: { id: 's1' } })
    const frames = attachSubscriber(session)
    const blockers: RebuildBlocker[] = ['background-task']
    const runQuiesceAndRebuild = vi.fn(async () => ({ generation: 0, headSeq: 0, degraded: false }))
    const { coordinator } = makeCoordinator({
      dir,
      host: {
        getSession: () => session,
        quiesceEligible: () => false,
        rebuildBlockersOf: () => blockers,
        allSubscribersCapable: () => true,
        runQuiesceAndRebuild,
      },
    })
    await coordinator.beginTranscriptRebuild('s1', pendingOp('op-1', 'a1'))

    coordinator.schedulePendingRebuilds('s1')
    expect(runQuiesceAndRebuild).not.toHaveBeenCalled()
    expect(waitingFrames(frames).at(-1)).toMatchObject({
      kind: 'rebuild-waiting',
      sessionId: 's1',
      blockers: ['background-task'],
      pendingOperationCount: 1,
    })

    coordinator.clearRebuildWaiting('s1')
    expect(waitingFrames(frames).at(-1)).toMatchObject({
      kind: 'rebuild-waiting',
      sessionId: 's1',
      blockers: [],
      pendingOperationCount: 0,
    })
    const count = frames.length
    coordinator.clearRebuildWaiting('s1')
    expect(frames).toHaveLength(count)
  })

  it('deferRebuild restores admission and pauses auto-fire; a fresh op resumes scheduling', async () => {
    const dir = await tempDir()
    const session = makeTestSession({ meta: { id: 's1' } })
    const runQuiesceAndRebuild = vi.fn(async () => ({ generation: 0, headSeq: 0, degraded: false }))
    const { coordinator, internals, host } = makeCoordinator({
      dir,
      host: {
        getSession: () => session,
        quiesceEligible: () => true,
        allSubscribersCapable: () => true,
        runQuiesceAndRebuild,
      },
    })
    await coordinator.beginTranscriptRebuild('s1', pendingOp('op-1', 'a1'))

    expect(await coordinator.deferRebuild('s1')).toEqual({ deferred: true, pendingOperationCount: 1 })
    expect(host.requireKnownSession).toHaveBeenCalledWith('s1')
    expect(() => coordinator.assertRebuildAdmission('s1')).not.toThrow()
    expect(coordinator.isRebuildPending('s1')).toBe(true)
    expect(internals.rebuildDeferred.has('s1')).toBe(true)

    coordinator.schedulePendingRebuilds('s1')
    expect(runQuiesceAndRebuild).not.toHaveBeenCalled()
    expect(internals.pendingRebuildRuns.has('s1')).toBe(false)

    await coordinator.beginTranscriptRebuild('s1', pendingOp('op-2', 'a2'))
    expect(internals.rebuildDeferred.has('s1')).toBe(false)
    coordinator.schedulePendingRebuilds('s1')
    await vi.waitFor(() => expect(runQuiesceAndRebuild).toHaveBeenCalledTimes(1))
  })

  it('explicit retry clears the defer pause and routes through the host executor', async () => {
    const dir = await tempDir()
    const runQuiesceAndRebuild = vi.fn(async () => ({ generation: 2, headSeq: 5, degraded: false }))
    const { coordinator, internals, host } = makeCoordinator({
      dir,
      host: { runQuiesceAndRebuild },
    })
    await coordinator.beginTranscriptRebuild('s1', pendingOp('op-1', 'a1'))
    await coordinator.deferRebuild('s1')
    expect(internals.rebuildDeferred.has('s1')).toBe(true)

    await expect(coordinator.retryTranscriptReconcile('s1')).resolves.toEqual({ generation: 2, headSeq: 5, degraded: false })
    expect(host.runQuiesceAndRebuild).toHaveBeenCalledWith('s1', { preserveQueued: false })
    expect(internals.rebuildDeferred.has('s1')).toBe(false)
  })

  it('does not auto-fire on the in-memory flag alone when the sidecar has no pending operation', async () => {
    const dir = await tempDir()
    const session = makeTestSession({ meta: { id: 's1' } })
    const runQuiesceAndRebuild = vi.fn(async () => ({ generation: 0, headSeq: 0, degraded: false }))
    const { coordinator, internals } = makeCoordinator({
      dir,
      host: {
        getSession: () => session,
        quiesceEligible: () => true,
        allSubscribersCapable: () => true,
        runQuiesceAndRebuild,
      },
    })
    coordinator.recordTranscriptFor('s1', userMsg('u1') as never)
    const holder = internals.transcriptStores.get('s1')!
    holder.reconciled = true
    holder.rebuildAdmissionPending = true

    coordinator.schedulePendingRebuilds('s1')
    await vi.waitFor(() => expect(internals.pendingRebuildRuns.has('s1')).toBe(false))
    expect(runQuiesceAndRebuild).not.toHaveBeenCalled()
  })
})
