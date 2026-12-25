import { describe, expect, it, vi } from 'vitest'
import { makeTestSession } from './__test-utils__/session.js'
import {
  SessionUsageCompactionCoordinator,
  type SessionUsageCompactionHost,
} from './session-usage-compaction.js'
import type { SessionTranscriptCoordinator } from './session-transcript.js'
import type { UploadStore } from './upload-store.js'
import type { ProviderCapabilities } from './providers/types.js'
import { HttpError } from './errors.js'
import type { Session } from './session-types.js'

interface CoordinatorTestInternals {
  auxUsage: {
    snapshot(id: string): Record<string, unknown>
  }
  precomputedSummaries: WeakMap<Session, unknown>
  precomputeOperations: WeakMap<Session, { controller: AbortController }>
  autoCompactOperations: WeakMap<Session, { promise: Promise<void>; hasLanded: () => boolean }>
}

function setup() {
  const session = makeTestSession({ meta: { id: 's1', provider: 'p' } })
  session.runtime.turn.running = true
  const handle = session.services.handle as unknown as Record<string, unknown>
  const transcript = {
    isDegradedSync: vi.fn(() => false),
    recordTranscriptFor: vi.fn(),
    writerFor: vi.fn(() => ({
      nextDispatchOrdinal: () => 1,
      enqueueDispatch: vi.fn(async () => {}),
      recordDispatchAttempt: vi.fn(async () => {}),
    })),
    evictTranscriptAndBroadcast: vi.fn(),
    transcriptHead: vi.fn(() => ({ generation: 0, headSeq: 0 })),
    pendingRecoveryOf: vi.fn(),
    replacePendingRecovery: vi.fn(),
  } as unknown as SessionTranscriptCoordinator

  const host: SessionUsageCompactionHost & {
    requireLive: ReturnType<typeof vi.fn>
    phaseOf: ReturnType<typeof vi.fn>
    clear: ReturnType<typeof vi.fn>
    assertSendCurrent: ReturnType<typeof vi.fn>
    broadcastSessionUpdate: ReturnType<typeof vi.fn>
    touchMeta: ReturnType<typeof vi.fn>
  } = {
    getSession: (id) => (id === 's1' ? session : undefined),
    isCurrentSession: (s) => s === session,
    requireSession: (id) => {
      if (id !== 's1') throw new HttpError(404, `session ${id} not found`)
      return session
    },
    requireLive: vi.fn((id) => {
      if (id !== 's1') throw new HttpError(404, `session ${id} not found`)
      return session
    }),
    phaseOf: vi.fn(() => 'idle' as const),
    clear: vi.fn(async () => {
      throw new Error('clear not stubbed')
    }),
    capsOf: () => ({ hostDrivenAutoCompact: true } as unknown as ProviderCapabilities),
    requireHandleMethod: ((s: Session, method: keyof typeof handle) => {
      const fn = (s.services.handle as unknown as Record<string, unknown>)[method as string]
      if (typeof fn !== 'function') throw new HttpError(501, `unsupported ${String(method)}`)
      return (...args: unknown[]) => fn.apply(s.services.handle, args)
    }) as SessionUsageCompactionHost['requireHandleMethod'],
    async timeSdkControl<T>(_id: string, _label: string, fn: () => Promise<T>): Promise<T> {
      return fn()
    },
    mergedHistory: () => [],
    assertSendCurrent: vi.fn(),
    broadcastSessionUpdate: vi.fn(),
    touchMeta: vi.fn(),
  }

  const coordinator = new SessionUsageCompactionCoordinator({
    historyCap: 500,
    getTranscript: () => transcript,
    getUploadStore: () => ({}) as unknown as UploadStore,
    getStateDir: () => undefined,
    auxTargetFor: () => ({ model: 'm', protocol: 'anthropic', baseUrl: 'https://example.invalid', authToken: 't' }) as never,
    host,
  })

  return {
    session,
    handle,
    transcript,
    host,
    coordinator,
    internals: coordinator as unknown as CoordinatorTestInternals,
  }
}

describe('SessionUsageCompactionCoordinator', () => {
  it('contextUsage returns the provider payload and folds SDK auto-compact facts', async () => {
    const { coordinator, handle, session } = setup()
    handle.getContextUsage = vi.fn(async () => ({
      totalTokens: 1200,
      maxTokens: 10000,
      model: 'm',
      autoCompactThreshold: 8000,
      isAutoCompactEnabled: true,
    }))

    const raw = await coordinator.contextUsage('s1') as Record<string, unknown>
    expect(raw).toMatchObject({ totalTokens: 1200, autoCompactEnabled: true })
    expect(session.runtime.usage.lastSdkAutoCompact).toMatchObject({
      model: 'm',
      threshold: 8000,
      enabled: true,
    })
  })

  it('records and clears auxiliary usage per session', async () => {
    const { coordinator, handle, internals } = setup()
    handle.getUsage = vi.fn(async () => ({ model_usage: {} }))
    coordinator.recordAuxUsage('s1', 'recap', { inputTokens: 12, outputTokens: 3 }, 'm')

    const out = await coordinator.usage('s1') as { auxiliary?: Record<string, unknown> }
    expect(out.auxiliary).toMatchObject({
      recap: { calls: 1, inputTokens: 12, outputTokens: 3, models: ['m'] },
    })
    expect(internals.auxUsage.snapshot('s1')).toMatchObject({ recap: { calls: 1 } })

    coordinator.clearAuxUsage('s1')
    expect(internals.auxUsage.snapshot('s1')).toEqual({})
  })

  it('clears the in-flight context probe flag when the handle hangs past the timeout', async () => {
    const { coordinator, handle, session } = setup()
    handle.getContextUsage = vi.fn(() => new Promise(() => {}))
    coordinator.reconcileContextUsage(session, 10)
    expect(session.runtime.usage.contextUsageProbeInFlight).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(session.runtime.usage.contextUsageProbeInFlight).toBe(false)
  })

  it('compactDuringTurn joins a landed in-flight operation instead of summarizing again', async () => {
    const { coordinator, handle, internals, session } = setup()
    const compactInPlace = vi.fn(async () => {})
    handle.compactInPlace = compactInPlace
    handle.getCompactionInputRevision = vi.fn(() => 1)
    handle.getLiveCompactionInput = vi.fn(() => [])
    session.runtime.compaction.autoCompacting = true
    internals.autoCompactOperations.set(session, {
      promise: Promise.resolve(),
      hasLanded: () => true,
    })

    const result = await coordinator.compactDuringTurn('s1', {
      trigger: 'pressure',
      signal: new AbortController().signal,
      pressure: { totalTokens: 900, maxTokens: 1000, threshold: 800, model: 'm' },
    })

    expect(result).toBe(true)
    expect(compactInPlace).not.toHaveBeenCalled()
    expect(session.runtime.compaction.compacting).toBeUndefined()
  })

  it('cancelPrecomputed drops held and in-flight summaries and aborts the controller', () => {
    const { coordinator, internals, session } = setup()
    const controller = new AbortController()
    internals.precomputedSummaries.set(session, { summary: 'held' })
    internals.precomputeOperations.set(session, { controller })

    coordinator.cancelPrecomputed(session)

    expect(controller.signal.aborted).toBe(true)
    expect(internals.precomputedSummaries.has(session)).toBe(false)
    expect(internals.precomputeOperations.has(session)).toBe(false)
  })

  it('requestManualCompact records instructions and cancelHandoff aborts the active window', () => {
    const { coordinator, session } = setup()
    coordinator.requestManualCompact('s1', 'focus on the API')
    expect(session.runtime.compaction.manualCompactRequest).toEqual({ instructions: 'focus on the API' })

    const ctrl = new AbortController()
    session.runtime.compaction.handoffAbort = ctrl
    expect(coordinator.cancelHandoff('s1')).toBe(true)
    expect(ctrl.signal.aborted).toBe(true)
    session.runtime.compaction.handoffAbort = undefined
    expect(coordinator.cancelHandoff('s1')).toBe(false)
  })
})
