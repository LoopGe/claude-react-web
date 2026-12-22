// Shared Session fixture helpers for server tests.

import { createSessionRuntime, type Session } from '../session-types.js'
import type { SessionMetaLive } from '../session-meta.js'
import type { SessionManager } from '../session-manager.js'
import type { ProviderSessionHandle } from '../providers/types.js'
import type { SDKMessage } from '../../shared/sdk-shapes/index.js'
import type { TranscriptHolder } from '../transcript-sidecar.js'
import type { TranscriptWriter } from '../transcript-writer.js'
import type { ResetJournal } from '../reset-journal.js'

/** Placeholder spawn profile for tests that never read the profile facts. */
export const TEST_SPAWN_PROFILE = {
  id: 'test-profile',
  name: 'Test',
  authToken: '',
  baseUrl: 'https://example.invalid',
  modelList: [],
  recapModel: '',
} as Session['runtime']['capabilities']['spawnProfile']

/** Fresh runtime with test defaults (running: true, empty rings/maps). */
export function makeSessionRuntime(): Session['runtime'] {
  const runtime = createSessionRuntime({ spawnProfile: TEST_SPAWN_PROFILE })
  runtime.turn.running = true
  return runtime
}

/** Default persisted metadata for standalone Session fixtures. */
export function makeTestMeta(overrides: Partial<SessionMetaLive> = {}): SessionMetaLive {
  return {
    id: 'test-session',
    provider: 'test',
    createdAt: 0,
    lastActivityAt: 0,
    messageCount: 0,
    terminated: false,
    ...overrides,
  }
}

/** Minimal provider handle for fixtures that never exercise provider I/O. */
export function makeTestHandle(overrides: Partial<ProviderSessionHandle> = {}): ProviderSessionHandle {
  const messages = {
    [Symbol.asyncIterator]() {
      return {
        next: () => Promise.resolve({ value: undefined as never, done: true as const }),
        return: () => Promise.resolve({ value: undefined as never, done: true as const }),
      }
    },
  }
  return {
    provider: 'test',
    messages,
    enqueueUserMessage() {},
    sendControlMessage() {},
    clearQueuedInput: () => 0,
    queueDepth: 0,
    closed: false,
    abortSignal: new AbortController().signal,
    processExited: Promise.resolve(),
    abort() {},
    destroy() {},
    reloadSkills: async () => ({}),
    ...overrides,
  } as unknown as ProviderSessionHandle
}

/** Complete Session fixture with fresh runtime/services defaults. */
export function makeTestSession(init: {
  meta?: Partial<SessionMetaLive>
  runtime?: Session['runtime']
  capabilities?: Partial<Session['runtime']['capabilities']>
  services?: Partial<Session['services']>
} = {}): Session {
  const runtime = init.runtime ?? makeSessionRuntime()
  if (init.capabilities) {
    runtime.capabilities = { ...runtime.capabilities, ...init.capabilities }
  }
  return {
    meta: makeTestMeta(init.meta),
    runtime,
    services: {
      handle: makeTestHandle(),
      ...init.services,
    },
  }
}

/** Narrow access to SessionManager's private live-session map (tests only). */
export function liveSessionsOf(sm: SessionManager): Map<string, Session> {
  return (sm as unknown as { sessions: Map<string, Session> }).sessions
}

/** Look up a live session by id, failing loudly when the test expected one. */
export function liveSessionOf(sm: SessionManager, id: string): Session {
  const session = liveSessionsOf(sm).get(id)
  if (!session) throw new Error(`expected live session ${id}`)
  return session
}

/** Optional lookup for tests that assert absence. */
export function liveSessionMaybeOf(sm: SessionManager, id: string): Session | undefined {
  return liveSessionsOf(sm).get(id)
}

/** Test-side view of the private transcript coordinator behind the manager facade. */
export interface TranscriptCoordinatorTestView {
  transcriptStores: Map<string, TranscriptHolder>
  transcriptWriters: Map<string, TranscriptWriter>
  resetJournals: Map<string, ResetJournal>
  rebuildDeferred: Set<string>
  getOrCreateTranscript(id: string): TranscriptHolder
  occurrenceCtx(msg: unknown): { appOperationId: string }
  journalFor(id: string): ResetJournal
  ensureTranscriptReconciled(id: string, opts?: { forcePendingRebuild?: boolean }): Promise<TranscriptHolder>
  writerFor(id: string): TranscriptWriter
  recordTranscriptFor(sessionId: string, msg: SDKMessage): void
  setRebuildAdmissionPending(id: string, on: boolean): void
  canAutoFire(id: string): boolean
}

/** Narrow access to SessionManager's transcript coordinator (tests only). */
export function transcriptOf(sm: SessionManager): TranscriptCoordinatorTestView {
  return (sm as unknown as { transcript: TranscriptCoordinatorTestView }).transcript
}
