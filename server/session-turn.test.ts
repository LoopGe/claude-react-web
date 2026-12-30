import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTestSession } from './__test-utils__/session.js'
import { SessionOpLock } from './session-op-lock.js'
import {
  SessionTurnController,
  type SessionTurnHost,
} from './session-turn.js'
import type { SessionTranscriptCoordinator } from './session-transcript.js'
import type { SessionUsageCompactionCoordinator } from './session-usage-compaction.js'
import type { PromptUuidStore } from './prompt-uuid-store.js'
import type { ClientOperationStore } from './client-operation-store.js'
import type { SteeredStore } from './steered-store.js'
import type { SnapshotService } from './snapshot/snapshot-service.js'
import type { UploadStore } from './upload-store.js'
import type { Session } from './session-types.js'
import { HttpError } from './errors.js'

function makeWriter(session: Session) {
  const queue: Array<{ operationId: string; dispatchOrdinal: number; kind: 'user'; payload: unknown }> = []
  const writer = {
    queue,
    nextDispatchOrdinal: vi.fn(() => 1),
    enqueueDispatch: vi.fn(async () => {}),
    recordDispatchAttempt: vi.fn(async () => {}),
    runSerialized: vi.fn(<T>(fn: () => T) => fn()),
    queuedOps: [] as Array<{ operationId: string; dispatchOrdinal: number; kind: 'user'; payload: unknown }>,
    get queuedCount() {
      return queue.length
    },
    takeQueued: vi.fn((uuid: string) => {
      const idx = writer.queuedOps.findIndex((op) => (op.payload as { uuid?: string }).uuid === uuid)
      if (idx < 0) return null
      return writer.queuedOps.splice(idx, 1)[0]
    }),
    restoreQueuedAt: vi.fn((op: (typeof queue)[number], index: number) => {
      writer.queuedOps.splice(index, 0, op)
    }),
    materializeQueued: vi.fn(async () => 0),
    pendingRebuilds: [] as unknown[],
    history: session.runtime.transcript.history,
  }
  return writer
}

function setup() {
  const session = makeTestSession({
    meta: { id: 's1', provider: 'p' },
  })
  session.runtime.turn.running = true
  session.runtime.turn.pendingTurns = 0
  const handle = session.services.handle as unknown as Record<string, unknown>
  const writer = makeWriter(session)
  const transcript = {
    assertTranscriptMutable: vi.fn(),
    assertRebuildAdmission: vi.fn(),
    isDegradedSync: vi.fn(() => false),
    writerFor: vi.fn(() => writer),
    recordTranscriptFor: vi.fn(),
    transcriptHead: vi.fn(() => ({ generation: 0, headSeq: 0 })),
    pendingRecoveryOf: vi.fn(),
    replacePendingRecovery: vi.fn(),
    evictTranscriptAndBroadcast: vi.fn(),
  } as unknown as SessionTranscriptCoordinator

  const usageCompaction = {
    autoCompactBeforeSend: vi.fn(async () => {}),
    runManualCompact: vi.fn(async () => {}),
    maybeAutoCompact: vi.fn(async () => false),
    maybePrecomputeCompact: vi.fn(),
  } as unknown as SessionUsageCompactionCoordinator

  const promptUuidStore = { save: vi.fn(async () => {}) } as unknown as PromptUuidStore
  const operations = new Map<string, { clientOperationId: string; promptUuid: string; receivedAt: number }>()
  const clientOperationStore = {
    get: vi.fn(async (_id: string, key: string) => operations.get(key) ?? null),
    record: vi.fn(async (_id: string, value: { clientOperationId: string; promptUuid: string; receivedAt: number }) => {
      operations.set(value.clientOperationId, value)
    }),
  } as unknown as ClientOperationStore
  const steeredStore = {
    record: vi.fn(async () => {}),
    markInjected: vi.fn(async () => {}),
    markRequeued: vi.fn(async () => {}),
    markWithdrawn: vi.fn(async () => {}),
  } as unknown as SteeredStore
  const snapshots = {
    capture: vi.fn(async () => null),
    recordAnchor: vi.fn(async () => {}),
  } as unknown as SnapshotService
  const uploadStore = {
    getById: vi.fn(() => undefined),
    attachmentReferences: { acquireLease: vi.fn(), releaseLease: vi.fn() },
  } as unknown as UploadStore

  const host: SessionTurnHost = {
    getSession: (id) => (id === 's1' ? session : undefined),
    isCurrentSession: (s) => s === session,
    hasSession: (id) => id === 's1',
    requireLive: (id) => {
      if (id !== 's1') throw new HttpError(404, 'missing')
      return session
    },
    requireSendable: (id) => {
      if (id !== 's1') throw new HttpError(404, 'missing')
      return session
    },
    phaseOf: () => 'idle',
    capsOf: () => ({ hostDrivenAutoCompact: false, persistentAttachmentRefs: false, supportsInterrupt: true }),
    requireHandleMethod: ((s: Session, method: keyof typeof handle) => {
      const fn = (s.services.handle as unknown as Record<string, unknown>)[method as string]
      if (typeof fn !== 'function') throw new HttpError(501, `unsupported ${String(method)}`)
      return (...args: unknown[]) => fn.apply(s.services.handle, args)
    }) as SessionTurnHost['requireHandleMethod'],
    pendingPermissionCount: () => 0,
    touchMeta: vi.fn(),
    persist: vi.fn(),
    recordMessageMetadata: vi.fn(),
    invalidateRecap: vi.fn(),
    resetAutoResume: vi.fn(),
    schedulePendingRebuilds: vi.fn(),
    consumeTeamStopSuppression: vi.fn(() => false),
    isTeamStopSuppressed: vi.fn(() => false),
    onTeamTurnSettled: vi.fn(),
    onTeamNonSettleIdle: vi.fn(),
    onTeamIdle: vi.fn(),
    onSlashInvocation: vi.fn(async () => {}),
  }

  const controller = new SessionTurnController({
    historyCap: 500,
    opLock: new SessionOpLock(),
    uploadStore,
    getStateDir: () => undefined,
    transcript,
    usageCompaction,
    promptUuidStore,
    clientOperationStore,
    steeredStore,
    snapshots,
    host,
  })

  return {
    session,
    handle,
    writer,
    transcript,
    usageCompaction,
    promptUuidStore,
    clientOperationStore,
    steeredStore,
    snapshots,
    host,
    controller,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

const userMessage = (uuid: string, text = uuid) => ({
  type: 'user',
  uuid,
  parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'text', text }] },
})

describe('SessionTurnController', () => {
  it('idle send dispatches, records prompt uuid, and idempotent retry returns the original ack', async () => {
    const { controller, session, handle, transcript, host } = setup()
    const enqueue = vi.fn()
    handle.enqueueUserMessage = enqueue

    const first = await controller.send('s1', 'hello', 'op-1')
    expect(first.uuid).toBeTruthy()
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(session.runtime.dispatch.promptUuids?.map((e) => e.u)).toEqual([first.uuid])
    expect(session.runtime.transcript.history).toHaveLength(1)
    expect(transcript.recordTranscriptFor).toHaveBeenCalledWith('s1', expect.objectContaining({ uuid: first.uuid }))
    expect(host.touchMeta).toHaveBeenCalledWith(session)
    expect(host.persist).toHaveBeenCalledWith(session)
    expect(session.runtime.turn.pendingTurns).toBe(1)

    await expect(controller.send('s1', 'hello', 'op-1')).resolves.toMatchObject({
      uuid: first.uuid,
      receivedAt: (first as { receivedAt: number }).receivedAt,
    })
    expect(enqueue).toHaveBeenCalledTimes(1)
  })

  it('notifies the host of a slash invocation before dispatch, once per idempotent send', async () => {
    const { controller, session, handle, host } = setup()
    handle.enqueueUserMessage = vi.fn()

    await controller.send('s1', 'plain text', 'op-plain')
    expect(host.onSlashInvocation).not.toHaveBeenCalled()

    await controller.send('s1', '/Create-Plugin make a demo', 'op-slash')
    expect(host.onSlashInvocation).toHaveBeenCalledTimes(1)
    expect(host.onSlashInvocation).toHaveBeenCalledWith(session, 'create-plugin')

    // Retry with the same operation id returns the stored ack without re-running the hook.
    await controller.send('s1', '/Create-Plugin make a demo', 'op-slash')
    expect(host.onSlashInvocation).toHaveBeenCalledTimes(1)
  })

  it('notifies the host of a slash invocation in sendContent using the first text block', async () => {
    const { controller, session, handle, host } = setup()
    handle.enqueueUserMessage = vi.fn()

    await controller.sendContent('s1', [{ type: 'text', text: '/automation list' }])
    expect(host.onSlashInvocation).toHaveBeenCalledWith(session, 'automation')

    await controller.sendContent('s1', [{ type: 'text', text: 'just text' }])
    expect(host.onSlashInvocation).toHaveBeenCalledTimes(1)
  })

  it('still sends when the slash invocation hook fails', async () => {
    const { controller, session, handle, host } = setup()
    const enqueue = vi.fn()
    handle.enqueueUserMessage = enqueue
    ;(host.onSlashInvocation as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('hook failed'))

    const sent = await controller.send('s1', '/create-plugin demo')
    expect(sent.uuid).toBeTruthy()
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(session.runtime.transcript.history).toHaveLength(1)
  })

  it('mid-turn send queues through the durable writer without publishing a seq/ring row', async () => {
    const { controller, session, writer, transcript } = setup()
    session.runtime.turn.pendingTurns = 1
    const sent = await controller.send('s1', 'queued')
    expect(sent.uuid).toBeTruthy()
    expect(writer.enqueueDispatch).toHaveBeenCalledWith(expect.objectContaining({
      operationId: sent.uuid,
      kind: 'user',
    }))
    expect(session.runtime.transcript.history).toHaveLength(0)
    expect(transcript.recordTranscriptFor).not.toHaveBeenCalled()
    expect(session.runtime.dispatch.dispatchLedger?.get(sent.uuid!)?.kind).toBe('user')
  })

  it('steerQueuedMessage promotes a queued prompt and records supplement bookkeeping', async () => {
    const { controller, session, handle, writer, steeredStore } = setup()
    const msg = userMessage('q1', 'pivot now')
    const op = { operationId: 'q1', dispatchOrdinal: 1, kind: 'user' as const, payload: msg }
    writer.queuedOps.push(op)
    ;(handle as { enqueueSupplement?: (entry: { uuid: string; text: string }) => boolean }).enqueueSupplement = vi.fn(() => true)
    session.runtime.turn.pendingTurns = 1

    await expect(controller.steerQueuedMessage('s1', 'q1')).resolves.toBe(true)
    expect(session.runtime.dispatch.steeredInFlight.get('q1')).toBe(msg)
    expect(session.runtime.dispatch.dispatchLedger?.get('q1')).toMatchObject({ kind: 'supplement' })
    expect((msg as { steeredAt?: number }).steeredAt).toEqual(expect.any(Number))
    expect(steeredStore.record).toHaveBeenCalledWith('s1', expect.objectContaining({ u: 'q1' }))
    expect(writer.takeQueued).toHaveBeenCalledWith('q1')
  })

  it('steerQueuedMessage restores the prompt at its original position when admission fails', async () => {
    const { controller, session, handle, writer } = setup()
    const msg = userMessage('q1', 'pivot now')
    const op = { operationId: 'q1', dispatchOrdinal: 1, kind: 'user' as const, payload: msg }
    writer.queuedOps.push(op)
    session.runtime.turn.pendingTurns = 1
    session.runtime.dispatch.steeredInFlight.set('q1', msg as never)

    await expect(controller.steerQueuedMessage('s1', 'q1')).resolves.toBe(false)
    expect(writer.restoreQueuedAt).toHaveBeenCalledWith(op, 0)
    expect(session.runtime.dispatch.steeredInFlight.has('q1')).toBe(true)
    expect(handle.enqueueUserMessage).toBeDefined()
  })

  it('handleTurnSettling preserves sync callback order and deferred compaction/rebuild/team hooks', async () => {
    const { controller, session, writer, usageCompaction, host } = setup()
    const originalSetImmediate = globalThis.setImmediate
    const scheduled: Array<() => void> = []
    vi.spyOn(globalThis, 'setImmediate').mockImplementation(((fn: () => void) => {
      scheduled.push(fn)
      return 0 as unknown as NodeJS.Immediate
    }) as typeof setImmediate)
    try {
      writer.queue.push(
        { operationId: 'q1', dispatchOrdinal: 1, kind: 'user', payload: userMessage('q1') },
        { operationId: 'q2', dispatchOrdinal: 2, kind: 'user', payload: userMessage('q2') },
      )
      writer.materializeQueued.mockResolvedValue(2)
      session.runtime.turn.lastTurnSummary = 'done summary'
      host.consumeTeamStopSuppression = vi.fn(() => true)
      const drainSpy = vi.spyOn(controller, 'drainAndRequeueSteered').mockImplementation(() => {})
      const noteSettled = vi.fn()
      session.services.handle.noteHostTurnSettled = noteSettled

      const materialized = controller.handleTurnSettling(session, true)
      expect(materialized).toBe(2)
      expect(host.consumeTeamStopSuppression).toHaveBeenCalledWith('s1')
      expect(drainSpy).toHaveBeenCalledWith(session, true)
      expect(noteSettled).toHaveBeenCalledTimes(1)
      expect(scheduled).toHaveLength(3)

      scheduled[0]()
      await Promise.resolve()
      expect(usageCompaction.maybeAutoCompact).toHaveBeenCalledWith(session)
      scheduled[1]()
      expect(host.schedulePendingRebuilds).toHaveBeenCalledWith('s1')
      scheduled[2]()
      expect(host.onTeamTurnSettled).toHaveBeenCalledWith('s1', 'done summary', true)
    } finally {
      globalThis.setImmediate = originalSetImmediate
    }
  })

  it('onInputConsumed marks turnActive, backfills consumption and stamps the ring row', () => {
    const { controller, session } = setup()
    const msg = userMessage('u1')
    session.runtime.transcript.history.push(msg as never)
    session.runtime.dispatch.promptUuids = [{ u: 'u1' }]

    controller.onInputConsumed('s1', msg as never)

    expect(session.runtime.turn.turnActive).toBe(true)
    expect(session.runtime.dispatch.promptUuids).toMatchObject([{ u: 'u1', c: expect.any(Number) }])
    expect((msg as { consumedAt?: number }).consumedAt).toEqual(expect.any(Number))
  })
})
