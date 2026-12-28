// SessionDeletionCoordinator: deletion orchestration (team cascade, op-lock
// bounded teardown, transcript/sidecar cleanup, permanent-delete rollback and
// replacement retry) extracted from SessionManager. The pure tombstone/count
// state lives in SessionDeletionRegistry.

import { resolve, sep } from 'node:path'
import { HttpError } from './errors.js'
import type { SessionOpLock } from './session-op-lock.js'
import type { ProviderRegistry } from './providers/registry.js'
import type { GlobalSessionEvent, Session, SessionInfo } from './session-types.js'
import type { SessionMeta, SessionMetaPatch } from './session-meta.js'
import type { SessionDeletionRegistry } from './session-deletion-registry.js'
import type { SessionTranscriptCoordinator } from './session-transcript.js'
import type { SessionTaskWorkService } from './session-task-work.js'
import type { SessionTerminalService } from './session-terminal.js'
import type { SnapshotService } from './snapshot/snapshot-service.js'
import type { SnapshotStore } from './snapshot/snapshot-store.js'
import type { ForkSeedStore } from './fork-seed-store.js'
import type { PromptUuidStore } from './prompt-uuid-store.js'
import type { ClientOperationStore } from './client-operation-store.js'
import type { SteeredStore } from './steered-store.js'
import type { TurnAnchorStore } from './turn-anchor-store.js'
import type { ResultFrameStore } from './result-frame-store.js'
import type { RecapManager } from './recap.js'
import type { SessionUsageCompactionCoordinator } from './session-usage-compaction.js'
import { withTimeout } from './with-timeout.js'
import { deleteTranscriptFile, deleteTranscriptFiles, findTranscriptFile, isSafeSessionId } from './history-reader.js'
import { jsonlPageCache } from './jsonl-cache.js'
import { canonicalCwd } from './cwd-equality.js'
import { removeWorktreeForSession, worktreePathOf } from './session-worktree.js'
import { createLogger } from './log.js'

const log = createLogger('session-deletion')

export interface SessionDeletionHost {
  getSession(id: string): Session | undefined
  hasSession(id: string): boolean
  getStoredMeta(id: string): SessionMeta | undefined
  hasStoredMeta(id: string): boolean
  listStoredMetas(): SessionMeta[]
  removeStoredMeta(id: string): void
  upsertStoredMeta(meta: SessionMeta): void
  getStateDir(): string | undefined
  adoptDiskSession(id: string): Promise<SessionMeta | undefined>

  cancelPendingSend(id: string, reason: 'delete'): void
  unload(id: string, opts?: {
    terminated?: boolean
    reason?: string
    removeFromStore?: boolean
    awaitDestroy?: boolean
  }): Promise<void>
  requireRunnable(id: string): Session
  patchMeta(session: Session, patch: SessionMetaPatch): void

  info(session: Session): SessionInfo
  infoFromMeta(meta: SessionMeta): SessionInfo
  broadcastGlobal(event: GlobalSessionEvent): void

  teamSessionState(id: string): { id: string; teamRootId?: string; teamName?: string } | undefined
  listTeamMembers(rootId: string): Array<{ id: string; name: string; parentId: string }>
  teamRunExclusive(rootId: string, fn: () => Promise<void>): Promise<void>
  teamRunTeardown(rootId: string, fn: () => Promise<void>): Promise<void>
  removeTeam(rootId: string): Promise<void>
  notifyTeamMemberRemoved(rootId: string, name: string, memberId: string): Promise<void>
}

export interface SessionDeletionCoordinatorDeps {
  registry: SessionDeletionRegistry
  opLock: SessionOpLock
  providers: ProviderRegistry
  getDefaultProvider: () => string
  deleteLockMaxWaitMs: number
  permanentDeleteWaitMs: number
  transcript: SessionTranscriptCoordinator
  taskWork: SessionTaskWorkService
  terminalService: SessionTerminalService
  snapshots: SnapshotService
  snapshotStore: SnapshotStore
  forkSeedStore: ForkSeedStore
  promptUuidStore: PromptUuidStore
  clientOperationStore: ClientOperationStore
  steeredStore: SteeredStore
  turnAnchorStore: TurnAnchorStore
  resultFrameStore: ResultFrameStore
  recapManager: RecapManager
  usageCompaction: SessionUsageCompactionCoordinator
  host: SessionDeletionHost
}

export class SessionDeletionCoordinator {
  constructor(private readonly deps: SessionDeletionCoordinatorDeps) {}

  private get host(): SessionDeletionHost {
    return this.deps.host
  }

  private get registry(): SessionDeletionRegistry {
    return this.deps.registry
  }

  /** Delete a session for good: close its Query AND erase its persistence
   *  entry. The SDK transcript stays on disk unless deleteTranscript is true. */
  async delete(id: string, opts?: { deleteTranscript?: boolean }): Promise<void> {
    if (!isSafeSessionId(id)) throw new HttpError(400, `Invalid session id: ${id}`)
    const before = this.host.teamSessionState(id)
    const teamRootId = before?.teamRootId
    const isTeamRoot = teamRootId === id
    const isMember = teamRootId !== undefined && teamRootId !== id
    // Deleting the lead cascades to every teammate first; the root-wide
    // exclusive op serializes with in-flight teammate spawns / initial-task
    // deliveries so none can land an orphan member after removeTeam.
    if (isTeamRoot) {
      await this.host.teamRunExclusive(id, () => this.host.teamRunTeardown(id, async () => {
        if (!this.host.hasSession(id) && !this.host.hasStoredMeta(id)) {
          await this.host.removeTeam(id)
          return
        }
        for (const member of this.host.listTeamMembers(id)) {
          await this.delete(member.id, opts)
        }
        await this.deleteSessionCore(id, opts)
        await this.host.removeTeam(id)
      }))
      return
    }
    await this.deleteSessionCore(id, opts)
    if (isMember && teamRootId && before?.teamName) {
      await this.host.notifyTeamMemberRemoved(teamRootId, before.teamName, before.id).catch((err) => {
        log.warn(`[team ${teamRootId}] releasing tasks for deleted member ${before.teamName} failed:`, err)
      })
    }
  }

  /** Cancel in-flight sends and remove the session under its op lock. */
  private async deleteSessionCore(id: string, opts?: { deleteTranscript?: boolean }): Promise<void> {
    this.host.cancelPendingSend(id, 'delete')
    // Locked. unload({ terminated }) awaits the pump from inside the lock;
    // that's safe because the pump's teardown only reaches unlocked methods
    // (see the deadlock rule at opLock) and the await is capped at 1 s.
    // The queueing is bounded too (deleteLockMaxWaitMs): a setter wedged on
    // an SDK control request that never answers holds the lock forever, and
    // delete must still work then — it already tolerates running alongside
    // other work (unload is idempotent; the health monitor calls it unlocked).
    await this.deps.opLock.run(
      id,
      () => this.deleteLocked(id, {
        deleteTranscript: opts?.deleteTranscript === true,
        cleanupWorktree: true,
      }),
      { maxWaitMs: this.deps.deleteLockMaxWaitMs },
    )
  }

  /** Remove a session's provider-side transcript. Providers that own their
   *  storage (the native log directory) expose `deleteTranscript`; a provider
   *  without it falls back to the legacy CLI JSONL helpers, and the caller
   *  keeps invalidating the JSONL page cache. `single` selects
   *  deleteTranscriptFile vs deleteTranscriptFiles on the fallback. */
  async deleteProviderTranscript(providerName: string, id: string, opts: { single: boolean }): Promise<boolean> {
    const provider = this.deps.providers.get(providerName)
    if (provider.deleteTranscript) return provider.deleteTranscript(id)
    return opts.single ? deleteTranscriptFile(id) : deleteTranscriptFiles(id)
  }

  private async hasSurvivingWorktreeConsumer(id: string, meta: SessionMeta): Promise<boolean> {
    const stateDir = this.host.getStateDir()
    if (!stateDir || !meta.worktree) return false
    const target = resolve(await canonicalCwd(worktreePathOf(stateDir, id, meta.worktree, meta.cwd)))
    for (const other of this.host.listStoredMetas()) {
      if (other.id === id) continue
      const otherPath = other.worktree
        ? worktreePathOf(stateDir, other.id, other.worktree, other.cwd)
        : other.cwd
      if (!otherPath) continue
      const candidate = resolve(await canonicalCwd(otherPath))
      if (candidate === target || candidate.startsWith(target + sep)) return true
    }
    return false
  }

  async deleteSourceForPermanentClear(id: string, replacementId: string): Promise<void> {
    // Never destroy the recoverable source when its replacement is already
    // dead. The same preflight covers initial clear and command-driven retry.
    this.host.requireRunnable(replacementId)
    try {
      await this.deleteLocked(id, { deleteTranscript: true, cleanupWorktree: false })
    } catch (err) {
      // Y already exists. Make its latest state visible in X's slot without
      // hiding the failed deletion or resurrecting a deleted replacement.
      const liveY = this.host.getSession(replacementId)
      const metaY = this.host.getStoredMeta(replacementId)
      const latestY = liveY ? this.host.info(liveY) : metaY ? this.host.infoFromMeta(metaY) : undefined
      if (latestY) {
        this.host.broadcastGlobal({ kind: 'created', session: latestY, joinGroupOf: id, replacesSource: true })
      }
      const message = err instanceof Error ? err.message : String(err)
      throw new HttpError(500, `Created replacement session ${replacementId}, but permanent deletion of session ${id} failed: ${message}`)
    }
  }

  /** Delete while the caller owns the session op lock. clear-permanent uses
   *  the same lifecycle but retains the worktree inherited by its replacement. */
  async deleteLocked(
    id: string,
    opts: { deleteTranscript: boolean; cleanupWorktree: boolean },
  ): Promise<void> {
    this.registry.beginDeletion(id)
    // Read the meta BEFORE store.remove drops the entry — the worktree
    // info must survive long enough to drive the cleanup below.
    const meta = this.host.getStoredMeta(id)
    if (opts?.deleteTranscript) {
      // Resolve the provider only on the permanent-delete path: an ordinary
      // delete must not touch the registry after beginDeletion (a
      // throw there would leave the id tombstoned).
      const provider = this.deps.providers.get(meta?.provider ?? this.deps.getDefaultProvider())
      // A provider that owns its transcript storage (native) deletes it via
      // its own method below, so the claude-specific findTranscriptFile
      // probe must not run for it.
      if (!provider.deleteTranscript) {
        try {
          await findTranscriptFile(id, { strict: true })
        } catch (err) {
          this.registry.failDeletion(id, true)
          throw err
        }
      }
    }
    const transcriptSidecar = opts?.deleteTranscript ? this.deps.transcript.sidecarOf(id) : undefined
    if (opts?.deleteTranscript) {
      try {
        await withTimeout(this.registry.waitForTitleWrites(id), this.deps.permanentDeleteWaitMs)
      } catch (err) {
        this.registry.failDeletion(id, true)
        throw err
      }
    }
    const live = this.host.getSession(id)
    const previousLifecycle = live
      ? { terminated: live.meta.terminated, terminatedReason: live.meta.terminatedReason, running: live.runtime.turn.running }
      : undefined
    try {
      await this.host.unload(id, { terminated: true, reason: 'deleted', awaitDestroy: opts?.deleteTranscript === true })
    } catch (err) {
      this.registry.failDeletion(id, true)
      if (live && previousLifecycle) {
        this.host.patchMeta(live, {
          terminated: previousLifecycle.terminated,
          terminatedReason: previousLifecycle.terminatedReason,
        })
        live.runtime.turn.running = previousLifecycle.running
        this.host.broadcastGlobal({ kind: 'update', session: this.host.info(live) })
      }
      throw err
    }
    if (opts?.deleteTranscript) {
      const providerName = meta?.provider ?? this.deps.getDefaultProvider()
      const provider = this.deps.providers.get(providerName)
      const deletesViaProvider = Boolean(provider.deleteTranscript)
      let deletedTranscript = false
      try {
        await this.deps.snapshots.delete(id)
        // Delete the CLI transcript before any app-owned data. If this fails,
        // the retained sidecars still support a meaningful rollback/retry.
        deletedTranscript = await this.deleteProviderTranscript(providerName, id, { single: false })
        if (!deletesViaProvider) jsonlPageCache.invalidate(id)
        // Permanent deletion must not leave app sidecars behind or hide their
        // filesystem failures behind best-effort logging.
        const removals = await Promise.allSettled([
          this.deps.promptUuidStore.remove(id, { strict: true }),
          this.deps.clientOperationStore.remove(id, { strict: true }),
          this.deps.steeredStore.remove(id, { strict: true }),
          this.deps.turnAnchorStore.remove(id, { strict: true }),
          this.deps.resultFrameStore.remove(id, { strict: true }),
          this.deps.taskWork.remove(id, { strict: true }),
          this.deps.snapshotStore.remove(id, { strict: true }),
          this.deps.transcript.removeTranscriptState(id, { strict: true, sidecar: transcriptSidecar }),
          // The fork-seed snapshot holds the FULL inherited transcript and
          // the reset journal holds reset markers — permanent deletion must
          // remove both (remove() propagates non-ENOENT, matching strict).
          this.deps.forkSeedStore.remove(id),
          this.deps.transcript.removeResetJournal(id),
        ])
        const failed = removals.find((r) => r.status === 'rejected')
        if (failed) throw failed.reason
      } catch (err) {
        this.registry.failDeletion(id, true)
        let canRestore = !this.registry.isPermanentlyDeleted(id)
        if (canRestore && deletedTranscript) {
          try {
            canRestore = meta && provider.hasTranscript
              ? await provider.hasTranscript(meta)
              : Boolean(await findTranscriptFile(id, { strict: true }))
          } catch {
            canRestore = false
          }
        }
        if (canRestore) {
          // A failed permanent upgrade re-adopts the transcript retained by
          // an earlier ordinary delete; its completed tombstone must not
          // block that rollback once no permanent delete remains active.
          if (!this.registry.hasActiveDeletion(id)) this.registry.clearOrdinaryTombstone(id)
          // Roll back to a resumable pre-delete session instead of leaving a
          // hard-terminated card. If an ordinary delete already removed the
          // index entry, re-adopt the still-present main transcript so a
          // queued permanent upgrade gets the same recovery/retry affordance.
          const needsCreate = !this.host.hasStoredMeta(id)
          let restored = meta
          if (!restored) {
            try {
              restored = await this.host.adoptDiskSession(id) ?? undefined
            } catch (adoptErr) {
              log.warn(`[session ${id}] permanent-delete rollback adopt failed:`, adoptErr)
            }
          }
          if (restored && !this.registry.isPermanentlyDeleted(id)) {
            if (!this.registry.hasActiveDeletion(id)) {
              this.deps.snapshots.revive(id)
              this.deps.snapshotStore.revive(id)
            }
            this.host.upsertStoredMeta(restored)
            // A session removed by an already-completed ordinary delete must
            // be re-created in every tab; update-only reducers ignore unknown ids.
            if (needsCreate) this.host.broadcastGlobal({ kind: 'created', session: this.host.infoFromMeta(restored) })
            else this.host.broadcastGlobal({ kind: 'update', session: this.host.infoFromMeta(restored) })
          }
        }
        // A failure must not remove the persistence entry or emit `removed`.
        throw err
      }
    }
    // Best-effort worktree teardown (dir removed, branch kept). A failure
    // only warns — deletion must not be blocked by it.
    if (opts.cleanupWorktree && meta?.worktree && !(await this.hasSurvivingWorktreeConsumer(id, meta))) {
      const stateDir = this.host.getStateDir()
      if (stateDir) await removeWorktreeForSession(stateDir, id, meta.worktree, log, meta.cwd)
    }
    this.host.removeStoredMeta(id)
    // Terminal delete semantics: kill the tree AND remove the persisted
    // screen (close), unlike unload's keep-file dispose. Runs HERE — the
    // point where the session's durable identity ends — not earlier: the
    // failure/rollback paths above must leave a resumable session's
    // terminal intact, and the meta removal + this teardown are one
    // synchronous block, so no terminal op can re-materialize a slot for
    // the deleted id afterwards (terminalSlot then 404s on the missing
    // meta). A live session's slot was already disposed by unload(); a
    // DORMANT session's slot (terminal ops never wake the SDK, so unload
    // never saw it) is closed here, and a bare persisted file with no slot
    // is removed directly. Every call is idempotent when its target is
    // absent.
    this.deps.terminalService.delete(id)
    this.registry.clearPermanentClearReplacement(id)
    if (!opts?.deleteTranscript) {
      void this.deps.promptUuidStore.remove(id)
      void this.deps.steeredStore.remove(id)
      void this.deps.turnAnchorStore.remove(id)
      void this.deps.resultFrameStore.remove(id)
      void this.deps.taskWork.remove(id)
      void this.deps.snapshotStore.remove(id)
      void this.deps.transcript.removeTranscriptState(id)
      void this.deps.transcript.removeResetJournal(id)
      void this.deps.forkSeedStore.remove(id)
    }
    // Drop any stored recap — otherwise a new session that happens to
    // reuse this id (rare, but possible under --state-dir swaps) would
    // see the old summary. unload() already calls invalidate() but we
    // do it again here as a safety net for delete-without-unload paths.
    this.deps.recapManager.invalidate(id)
    // Same reuse hazard for auxiliary usage counters.
    this.deps.usageCompaction.clearAuxUsage(id)
    if (opts?.deleteTranscript) this.registry.finishPermanentDeletion(id)
    else this.registry.finishOrdinaryDeletion(id)
    this.host.broadcastGlobal({ kind: 'removed', id })
  }
}
