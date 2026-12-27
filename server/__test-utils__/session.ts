// Shared Session fixture helpers for server tests.

import { createSessionRuntime, type Session } from '../session-types.js'
import type { SessionMeta, SessionMetaLive } from '../session-meta.js'
import type { SessionManager } from '../session-manager.js'
import { SessionExecController } from '../session-exec.js'
import type { TeamService } from '../team-service.js'
import type { TeamToolPort } from '../providers/team-port.js'
import type { ProviderSessionHandle } from '../providers/types.js'
import type { AuxUsageTracker } from '../aux-usage.js'
import type { SendLifecycleState } from '../session-turn.js'
import type { TaskOutputStore } from '../task-output-store.js'
import type { SessionSpawnOptions } from '../session-spawn-options.js'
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

/** Test-side view of the private usage/compaction coordinator behind the facade. */
export interface UsageCompactionTestView {
  auxUsage: AuxUsageTracker
  auxUsageTracker: AuxUsageTracker
  autoCompactOperations: WeakMap<Session, { promise: Promise<void>; hasLanded: () => boolean }>
  precomputedSummaries: WeakMap<Session, unknown>
  precomputeOperations: WeakMap<Session, unknown>
  precomputeFailures: WeakMap<Session, number>
  maybeAutoCompact(session: Session, pressure?: unknown): Promise<boolean>
  maybePrecomputeCompact(session: Session, pressure?: unknown): void
  runManualCompact(session: Session): Promise<void>
  runInPlaceCompact(
    session: Session,
    compactInPlace: NonNullable<ProviderSessionHandle['compactInPlace']>,
    preTokens: number,
    trigger: 'auto' | 'manual',
    threshold?: number,
    focusInstructions?: string,
    opts?: { mode?: 'idle' | 'turn'; signal?: AbortSignal },
  ): Promise<boolean>
  compactDuringTurn(id: string, req: unknown): Promise<boolean>
  reconcileContextUsage(session: Session, timeoutMs?: number): void
  seedCompactSummary(
    sessionId: string,
    summary: string,
    handoff: boolean,
    attachments?: unknown,
  ): Promise<void>
  cancelPrecomputed(session: Session): void
}

/** Narrow access to SessionManager's usage/compaction coordinator (tests only). */
export function usageCompactionOf(sm: SessionManager): UsageCompactionTestView {
  return (sm as unknown as { usageCompaction: UsageCompactionTestView }).usageCompaction
}

/** Test-side view of the private turn controller behind the manager facade. */
export interface TurnTestView {
  sendStates: WeakMap<Session, SendLifecycleState>
  attachmentSendLeases: Map<string, Map<string, Set<string>>>
  sendState(s: Session): SendLifecycleState
  endSend(s: Session, lifecycle: SendLifecycleState & { controller: AbortController }): void
  cancelPendingSend(id: string, reason: 'interrupt' | 'clear' | 'delete'): void
  drainAndRequeueSteered(s: Session, settlesTurn: boolean): void
  onInputConsumed(id: string, msg: unknown): void
}

/** Test-side view of the private task-work service behind the manager facade. */
export interface TaskWorkTestView {
  taskOutputStore: TaskOutputStore
  hydrate(id: string, session: Session): void
  persist(session: Session): void
  recordSnapshot(sessionId: string): void
}

/** Narrow access to SessionManager's task-work service (tests only). */
export function taskWorkOf(sm: SessionManager): TaskWorkTestView {
  return (sm as unknown as { taskWork: TaskWorkTestView }).taskWork
}

/** Narrow access to SessionManager's spawn-options builder (tests only). */
export function spawnOptionsOf(sm: SessionManager): SessionSpawnOptions {
  return (sm as unknown as { spawnOptions: SessionSpawnOptions }).spawnOptions
}

/** Test-side view of the private deletion registry behind the manager facade. */
export interface DeletionRegistryTestView {
  pendingTitleWrites: Map<string, Promise<void>>
  ordinaryDeleted: Set<string>
  activeDeletes: Set<string>
  isTombstoned(id: string): boolean
  isPermanentlyDeleted(id: string): boolean
  hasActiveDeletion(id: string): boolean
  isOrdinaryTombstoned(id: string): boolean
  beginDeletion(id: string): void
  failDeletion(id: string, allowResume: boolean): void
  finishPermanentDeletion(id: string): void
  finishOrdinaryDeletion(id: string): void
  allowExplicitAdoption(id: string): void
  clearOrdinaryTombstone(id: string): void
  replacementForPermanentClear(id: string): string | undefined
  setPermanentClearReplacement(id: string, replacementId: string): void
  clearPermanentClearReplacement(id: string): void
  trackTitleWrite(id: string, write: () => Promise<void>): void
  waitForTitleWrites(id: string): Promise<void>
}

/** Narrow access to SessionManager's deletion registry (tests only). */
export function deletionOf(sm: SessionManager): DeletionRegistryTestView {
  return (sm as unknown as { deletion: DeletionRegistryTestView }).deletion
}

/** Test-side view of the private deletion coordinator behind the manager facade. */
export interface DeletionCoordinatorTestView {
  deleteProviderTranscript(providerName: string, id: string, opts: { single: boolean }): Promise<boolean>
  hasSurvivingWorktreeConsumer(id: string, meta: SessionMeta): Promise<boolean>
  deleteSourceForPermanentClear(id: string, replacementId: string): Promise<void>
  deleteLocked(id: string, opts: { deleteTranscript: boolean; cleanupWorktree: boolean }): Promise<void>
}

/** Narrow access to SessionManager's deletion coordinator (tests only). */
export function deletionCoordinatorOf(sm: SessionManager): DeletionCoordinatorTestView {
  return (sm as unknown as { deletionCoordinator: DeletionCoordinatorTestView }).deletionCoordinator
}

/** Narrow access to SessionManager's turn controller (tests only). */
export function turnOf(sm: SessionManager): TurnTestView {
  return (sm as unknown as { turn: TurnTestView }).turn
}

/** Narrow access to SessionManager's team host adapter (tests only). */
export function teamHostOf(sm: SessionManager): {
  service: TeamService
  toolPort: TeamToolPort
} {
  return (sm as unknown as { teamHost: { service: TeamService; toolPort: TeamToolPort } }).teamHost
}

/** Narrow access to SessionManager's team service (tests only). */
export function teamServiceOf(sm: SessionManager): TeamService {
  return teamHostOf(sm).service
}

/** Narrow access to SessionManager's team tool port (tests only). */
export function teamToolPortOf(sm: SessionManager): TeamToolPort {
  return teamHostOf(sm).toolPort
}

/** Test-side view of the private exec controller behind the manager facade. */
export interface ExecTestView {
  park(session: Session): void
  clear(session: Session): void
  isRunning(session: Session): boolean
}

/** Narrow access to SessionManager's exec controller (tests only). */
export function execOf(sm: SessionManager): ExecTestView {
  const exec = (sm as unknown as { exec: SessionExecController }).exec
  return {
    park: (session) => { exec.parkForTest(session) },
    clear: (session) => { exec.clearForTest(session) },
    isRunning: (session) => exec.isRunning(session),
  }
}
