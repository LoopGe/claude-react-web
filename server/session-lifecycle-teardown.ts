// SessionTeardownService — unload/pump-exit/auto-resume/shutdown lifecycle for SessionLifecycleCoordinator.
// Explicit deps + host callbacks only; never imports SessionManager or the pump loop.

import { HttpError } from './errors.js'
import { createLogger } from './log.js'
import { metrics } from './metrics.js'
import { isTransientTerminatedReason } from './session-info-projection.js'
import { raceWithFallback } from './with-timeout.js'
import { completeAutomationTurn } from './automation-turn-events.js'
import { endAllSubscribers } from './session-types.js'
import type { Session } from './session-types.js'
import type { Options } from '../shared/sdk-shapes/index.js'
import type { ProviderSessionHandle } from './providers/types.js'
import type { SessionLifecycleDeps } from './session-lifecycle-shared.js'
import { describeUserMessage, MAX_AUTO_RESUME } from './session-lifecycle-shared.js'

const log = createLogger('session')

export class SessionTeardownService {
  private autoResumeCounts = new WeakMap<Session, number>()

  constructor(protected readonly deps: SessionLifecycleDeps) {}

  /** Reset the consecutive auto-resume counter for a freshly-started turn. */
  resetAutoResume(session: Session): void {
    this.autoResumeCounts.delete(session)
  }

  /** Close the Query and drop the in-memory session, but keep metadata on
   *  disk so the user can resume it later. Used for explicit deletion and
   *  during graceful shutdown.
   *
   *  `terminated`: when true, the session is marked terminated in the
   *  persistence store (prevents future resume) — used on explicit delete
   *  and when the Query itself has ended. Default false.
   *
   *  `removeFromStore`: when true, drop the session's persisted meta AND
   *  broadcast `removed` (instead of a dormant `update` + writeStore). The
   *  on-disk transcript is NOT touched, so the session stays resumable via
   *  `adoptDiskSession` — only the sidebar/sessions.json entry is dropped.
   *  Used by `clear()` so a cleared session doesn't linger as a dormant
   *  sidebar entry. Default false. */
  async unload(id: string, opts: { terminated?: boolean; reason?: string; removeFromStore?: boolean; awaitDestroy?: boolean } = {}): Promise<void> {
    const s = this.deps.sessions.get(id)
    if (!s) return
    this.deps.usageCompaction.cancelPrecomputed(s)
    if (opts.terminated) {
      this.deps.host.patchMeta(s, {
        terminated: true,
        ...(opts.reason ? { terminatedReason: opts.reason } : {}),
      })
    }
    s.runtime.turn.running = false
    // A lead stop suppression only applies to the live turn it interrupted; a
    // teardown (sleep/delete/rebuild) has its own pending-delivery discard, so
    // no later genuine settle can be swallowed by a leftover token.
    this.deps.teamHost.clearTeamStopSuppression(id)
    // Queued team deliveries for this session cannot survive the teardown:
    // fail them now (the inbox mutation is synchronous) so they don't linger
    // in the Team log as delivered. Pick the most specific reason the caller
    // stamped before unloading (sleep sets slept, delete sets terminated). A
    // transient termination (transcript rebuild) is reported as unavailable —
    // the session is coming back, not permanently gone.
    const teamDiscardReason = opts.terminated
      ? isTransientTerminatedReason(s.meta.terminatedReason)
        ? 'target session is unavailable'
        : 'target session is terminated'
      : s.meta.slept
        ? 'target session is asleep'
        : 'target session is unavailable'
    void this.deps.teamHost.discardPendingForSession(id, teamDiscardReason).catch((err) => {
      log.warn(`[session ${id}] discarding queued team deliveries failed: ${(err as Error).message ?? err}`)
    })
    // Abort any in-flight `!`/`!!` exec so its child process doesn't outlive
    // the session. execInSession's finally still clears the controller, but
    // this fires the SIGKILL promptly rather than letting the orphan run to
    // its timeout / natural completion.
    this.deps.exec.abortFor(s)
    // Embedded terminal: same lifecycle bound — kill the shell tree, but
    // KEEP the persisted screen (unload is reversible; a later create
    // restores it). Delete removes the file separately (deleteLocked).
    this.deps.terminalService.dispose(id)
    // Abort an in-flight /handoff summarize on the same lifecycle bound: its
    // aux call must not keep burning tokens against a session being torn down
    // (the compact tail would 404 anyway once the store entry is gone).
    s.runtime.compaction.handoffAbort?.abort(new HttpError(409, 'session closed'))
    // Stop polling any background subagents' transcripts — a late completion
    // must not broadcast into a session being torn down.
    this.deps.taskWork.stopWatchers(id)
    if (opts.awaitDestroy) await this.deps.host.destroyProviderHandle(s.services.handle, opts.reason ?? 'unload')
    else void this.deps.host.destroyProviderHandle(s.services.handle, opts.reason ?? 'unload').catch((err) => {
      log.warn(`[session ${id}] provider destroy failed:`, err)
    })
    // Native destroy withdraws pending durable input synchronously, before its
    // first await. Only then may their deletion leases be released.
    this.deps.turn.releaseAllAttachmentLeases(id)
    // When terminating (explicit delete or graceful shutdown), await the
    // pump so the SDK subprocess has time to exit cleanly.
    if (opts.terminated) {
      try {
        await raceWithFallback(s.runtime.turn.pumpTask ?? Promise.resolve(), 1000, undefined)
      } catch { /* pump swallows errors internally */ }
    }
    this.deps.permBroker.denyAll(s)
    this.deps.elicitBroker.cancelAll(s)
    this.deps.dialogBroker.cancelAll(s)
    // Cancel any pending git-status broadcast — without this, a timer
    // scheduled by the last mutating tool_use could still fire after the
    // session is removed (the broadcast itself is a no-op then, but the
    // timer is dead code that should be released up front).
    this.deps.host.cancelGitBroadcast(id)
    endAllSubscribers(s)
    // Broadcast the running=false / terminated state BEFORE removing
    // from the map. Without this, the client's copy stays stale at
    // `running: true` — handleSelect then skips resume, and the user
    // hits a 409 on their next send. The session is still in the live
    // map at this point so info(s) works correctly.
    // `removeFromStore` suppresses the dormant `update` — `removed` is
    // broadcast at the tail instead (after the map delete), so the
    // client drops X from the sidebar rather than dimming it dormant.
    if (!opts.terminated && !opts.removeFromStore) {
      this.deps.host.broadcastGlobal({ kind: 'update', session: this.deps.host.info(s) })
    }
    this.deps.sessions.delete(id)
    // Synchronous state cleanup FIRST, before any await: fire-and-forget unload
    // callers (e.g. setCwd's `void unload()`) read the persisted meta / live map
    // immediately after the call returns, so the map removal, broadcasts and meta
    // persist must all land synchronously. The transcript HOLDER is deliberately
    // kept alive past this point — the in-flight durable work drained below
    // resolves it dynamically (eviction chains via ensureTranscriptReconciled; the
    // writer's appendBatch dep via holder() → getOrCreateTranscript, see writerFor).
    // Dropping the holder before that work settles would lose a tombstone append
    // still awaiting its reconcile (resurrecting an already-withdrawn prompt on the
    // next rebuild) and let a pending writer commit re-create a fresh sidecar out
    // from under the drain. (recoverTail no longer truncates the landed v1 suffix —
    // it keeps every complete line — so the drain is about ordering, not clipping.)
    metrics.gauge('sessions_active', this.deps.sessions.size)
    // Clear the recap state. The session is no longer in the manager's map so
    // getPhase will return 'unknown' from inside the manager — we still call
    // invalidate() to end any subscribers and clear the legacy in-flight slot.
    // Recap is in-memory only, so dropping the session here is the end of the line.
    this.deps.recapManager.invalidate(id)
    this.deps.recapManager.cleanup(id)
    // Delete / clear / permanent discard drop the session entirely; an
    // ordinary hibernate keeps the counters for the resumed session.
    if (opts.removeFromStore || opts.terminated) this.deps.usageCompaction.clearAuxUsage(id)
    this.deps.permBroker.removeDenialTracker(id)
    if (opts.removeFromStore) {
      // clear(): drop X from sessions.json so it leaves the sidebar, but
      // LEAVE the transcript file on disk — resume(X) re-adopts it via
      // adoptDiskSession and recovers the pre-clear conversation. Broadcast
      // `removed` (not dormant `update`) so the sidebar drops X entirely.
      // Not terminated, no pump await — X is a normal resumable session,
      // just hidden from the sidebar.
      this.deps.store()?.remove(id)
      this.deps.host.broadcastGlobal({ kind: 'removed', id })
    } else if (!this.deps.deletion.isPermanentlyDeleted(id)) {
      this.deps.host.writeStore(s)
    }
    // Drain in-flight durable work against the still-live holder before the
    // coordinator fences/drops the writer and closes the sidecar (file kept).
    // Conditional await keeps an idle unload synchronous past this point.
    const pendingQuiesce = this.deps.transcript.quiesceForUnload(id)
    if (pendingQuiesce) await pendingQuiesce
  }

  /** Re-spawn a session's Query after a clean exit (idle timeout).
   *  Returns true if the session was successfully re-spawned. */
  async autoResume(session: Session): Promise<boolean> {
    // Guard: session must still be live and not explicitly stopped
    if (!this.deps.sessions.has(session.meta.id)) return false
    if (session.meta.terminated) return false
    // Degraded fence (spec §10): never auto-resume a degraded holder into a
    // live pump; recovery is an explicit Retry, not an idle ladder step.
    if (this.deps.transcript.isDegradedSync(session.meta.id)) return false
    // Guard: SessionManager.clear() is mid-flight and drives its own
    // respawn path. Returning false here lets handlePumpExit skip its
    // terminate tail (the `clearing` branch above) and clear() do the
    // fresh spawn without racing against an idle resume.
    if (session.runtime.turn.clearing) return false

    // Guard: the SDK only writes session data to disk after the first
    // `result` message. If no turn was completed, resume would fail
    // with "No conversation found with session ID: <uuid>".
    if (!session.meta.lastTurnAt) {
      log.warn(`[session ${session.meta.id}] auto-resume skipped — no completed turns (no disk data)`)
      return false
    }

    // Track consecutive resumes to avoid infinite loops
    const resumeCount = this.autoResumeCounts.get(session) ?? 0
    if (resumeCount >= MAX_AUTO_RESUME) {
      log.warn(`[session ${session.meta.id}] auto-resume limit reached (${resumeCount}/${MAX_AUTO_RESUME}), giving up`)
      return false
    }
    if (resumeCount >= MAX_AUTO_RESUME * 0.75) {
      log.warn(`[session ${session.meta.id}] auto-resume count approaching limit (${resumeCount}/${MAX_AUTO_RESUME})`)
    }

    log.info(`[session ${session.meta.id}] auto-resuming (attempt ${resumeCount + 1}/${MAX_AUTO_RESUME})`)

    // Keep the old handle (and its input queue) OPEN while buildResumeOpts
    // runs async (e.g. MCP OAuth refresh). A user turn sent during this
    // resume window lands in the still-open queue; respawnInPlace then
    // drains it (drainQueuedInput) and re-enqueues onto the fresh handle, so
    // the turn survives as the new Query's next input instead of being
    // dropped against an ended Pushable. Sends are rejected only once the
    // handle is actually closed.
    let resumeOpts: Options
    try {
      resumeOpts = await this.deps.spawnOptions.buildResumeOptions(session)
    } catch (err) {
      // No re-spawn will happen (the throw propagates to handlePumpExit,
      // which terminates the session). Surface any user turns that arrived during
      // the resume window but can't be carried over: we kept the old handle's
      // queue open precisely so a window send would queue, and a plain
      // destroy() would abandon them silently. Drain and report each as an
      // ephemeral notice (NOT history — the session is terminating anyway),
      // then destroy the old handle so its Pushable and lifecycle callbacks
      // are cleaned up exactly as the pre-window destroy used to, instead of
      // lingering on a terminated session.
      const stranded = session.services.handle.drainQueuedInput?.() ?? []
      this.deps.turn.releaseAttachmentLeasesForMessages(session.meta.id, stranded)
      for (const msg of stranded) {
        this.deps.host.broadcastSystemNotice(session, `自动恢复失败，消息未送达：${describeUserMessage(msg)}`)
      }
      await this.deps.host.destroyProviderHandle(session.services.handle, 'auto-resume-failed')
      throw err
    }
    // Re-check liveness after the async buildResumeOpts — a concurrent
    // unload() (Delete / shutdown) may have removed the session, and clear()
    // may have set `clearing` to drive its own respawn. Returning true makes
    // cleanupPump skip its termination tail in both cases (the session is
    // either gone or being taken over by clear()).
    if (!this.deps.sessions.has(session.meta.id) || session.meta.terminated || session.runtime.turn.clearing) return true
    await this.deps.host.respawnInPlace(session, resumeOpts, 'auto-resume')
    this.autoResumeCounts.set(session, resumeCount + 1)
    return true
  }

  /** Sole owner of the pump-exit decision. The pump reports "my stream
   *  ended" (PumpDeps.onPumpExit) and nothing else: supersession detection,
   *  auto-resume and the terminate tail all run here, and the decision half
   *  runs under the session's op lock so restart() / clear() / setProfile() /
   *  delete() serialize against it instead of racing it from another async
   *  context.
   *
   *  The races this closes (field-observed; previously guarded only by handle
   *  identity inside the pump's cleanup):
   *  - restart() destroys the old handle but stamps the replacement only
   *    after createSession returns. A teardown running in that window used to
   *    see its own handle as current, re-enter respawnInPlace through
   *    autoResume, destroy the handle the restart had just created, and
   *    cascade until the resume budget burned out — terminating a healthy
   *    session with 'query_ended' (the client's "session ended" dead end,
   *    observed on a profile-switch restart). Here the teardown queues on the
   *    lock and re-checks handle identity under it, after the restart stamped
   *    the replacement.
   *  - unload() stamps `terminated` BEFORE destroying the handle and (when
   *    terminated) awaits this very pumpTask. Taking the lock on that path
   *    would queue the pump exit behind a lock its own caller (delete /
   *    discard / shutdown) holds until the capped pump await lapses, so a
   *    pre-stamped session closes lock-free.
   *
   *  DEADLOCK RULE interaction: the only lock holders that await a pumpTask
   *  are unload({terminated:true}) paths, and those always stamp `terminated`
   *  first — the lock-free branch below — so a pump exit that needs the lock
   *  never waits on a context that is itself waiting on that pump. */
  async handlePumpExit(session: Session, pumpHandle: ProviderSessionHandle): Promise<void> {
    // Unloaded or same-id superseded: teardown already persisted the correct
    // state. Still release parked permits and end subscriber queues so an
    // attached client doesn't hang on a dead channel (idempotent when unload
    // already did both).
    if (this.deps.sessions.get(session.meta.id) !== session) {
      this.abandonPumpExit(session)
      return
    }
    // A replacement handle owns the lifecycle (restart / clear stamped it, or
    // clear is mid-flight with the handle untouched): neither terminate nor
    // auto-resume may run against the superseded pump, and subscribers stay
    // attached for the replacement.
    if (session.services.handle !== pumpHandle || session.runtime.turn.clearing) return
    // unload() stamped terminated before destroying the handle: it owns the
    // teardown and may be awaiting this pumpTask — close lock-free.
    if (session.meta.terminated) {
      this.closePumpExit(session)
      return
    }
    await this.deps.opLock.run(session.meta.id, async () => {
      // Re-check under the lock: a restart / clear / unload that landed after
      // the fast path shows up here before any decision runs.
      if (this.deps.sessions.get(session.meta.id) !== session) {
        this.abandonPumpExit(session)
        return
      }
      if (session.services.handle !== pumpHandle || session.runtime.turn.clearing) return
      if (session.meta.terminated) {
        this.closePumpExit(session)
        return
      }
      // Clean exit: try auto-resume first — an idle-timeout exit is not user
      // intent, and the respawn keeps the session alive transparently. A
      // throw (resume-opts build or respawn failure) falls through to the
      // terminate tail, same as a declined resume.
      if (!session.meta.error && this.deps.autoResumeEnabled) {
        try {
          const resumed = await this.autoResume(session)
          if (resumed) return
        } catch (resumeErr) {
          log.error(`[session ${session.meta.id}] auto-resume failed, falling back to termination:`, resumeErr)
        }
        // The resume attempt awaits (buildResumeOpts, respawn): re-check
        // before terminating so a concurrent unload / restart / clear that
        // landed inside it owns the outcome.
        if (this.deps.sessions.get(session.meta.id) !== session) return
        if (session.services.handle !== pumpHandle || session.runtime.turn.clearing || session.meta.terminated) return
      }
      this.closePumpExit(session)
    })
  }

  /** Terminal bookkeeping for a pump exit nobody superseded: settle stranded
   *  task records, stamp the terminal state, release parked brokers, end
   *  subscribers, persist + broadcast. Shared by the unload-owned lock-free
   *  path and the locked terminate decision. */
  private closePumpExit(session: Session): void {
    session.runtime.turn.running = false
    this.deps.host.patchMeta(session, { terminated: true })
    // Dead end for task records: the provider is gone, so no Stop hook and no
    // completion frame will ever settle what is left in the map, and a
    // `running` record would spin in the TasksPanel for the rest of the
    // session's life. Runs before endAllSubscribers so the snapshot reaches
    // live panels, and before persist so the terminating broadcast reads the
    // settled counts.
    this.deps.taskWork.settleOnProcessExit(session)
    // Only stamp a reason when none was set upstream (e.g. 'stuck' by the
    // health monitor's force-unload, or unload's own reason).
    if (!session.meta.terminatedReason) {
      this.deps.host.patchMeta(session, { terminatedReason: session.meta.error ? 'query_error' : 'query_ended' })
    }
    // Reset pending turns so the UI doesn't stay stuck in "working" when the
    // SDK merged queued messages into fewer turns than were sent, or the
    // session ended before emitting a result for every queued turn.
    session.runtime.turn.pendingTurns = 0
    session.runtime.turn.workingSince = undefined
    session.runtime.turn.turnActive = false
    completeAutomationTurn(session, 'interrupted', {
      error: session.meta.error ?? 'Session terminated before the automation turn completed',
    })
    // The provider is gone; queued team deliveries for this session can no
    // longer be flushed on an idle boundary.
    void this.deps.teamHost.discardPendingForSession(session.meta.id, 'target session is terminated').catch((err) => {
      log.warn(`[session ${session.meta.id}] discarding queued team deliveries failed: ${(err as Error).message ?? err}`)
    })
    this.abandonPumpExit(session, true)
  }

  /** Release everything parked on a dying session's channels — parked
   *  permission / elicitation / dialog awaits and live subscriber queues —
   *  and optionally persist + broadcast its state. Idempotent; safe on
   *  sessions unload() already tore down. */
  private abandonPumpExit(session: Session, persist = false): void {
    this.deps.permBroker.denyAll(session)
    this.deps.elicitBroker.cancelAll(session)
    this.deps.dialogBroker.cancelAll(session)
    endAllSubscribers(session)
    if (persist) this.deps.host.persist(session)
  }

  async shutdown(): Promise<void> {
    this.deps.healthMonitor.stop()
    // Stop the cross-host Team snapshot poller and end team subscriptions so
    // no interval survives the host and no subscriber iterator hangs.
    this.deps.teamHost.dispose()
    // Reject every parked client-debug tool call and clear its timer — an
    // armed request timer would otherwise keep the event loop alive up to
    // its full timeout after SIGINT (see ClientDebugBroker.disposeAll).
    this.deps.clientDebugBroker.disposeAll('host shutting down')
    // End all global subscribers so their iterators resolve and
    // don't hang waiting for events that will never arrive.
    for (const sub of this.deps.globalSubscribers.values()) sub.end()
    this.deps.globalSubscribers.clear()
    const ids = Array.from(this.deps.sessions.keys())
    // Collect pump tasks before unload removes sessions from the map.
    const pumpTasks: Promise<void>[] = []
    for (const id of ids) {
      const task = this.deps.sessions.get(id)?.runtime.turn.pumpTask
      if (task) pumpTasks.push(task)
    }
    // Unload without terminating: the user may have exited cleanly and
    // will want to resume on next launch. Only Query-ended sessions stay
    // terminated (that flag was already set by the pump's finally block).
    await Promise.all(ids.map((id) => this.unload(id)))
    // Terminal slots outlive the live map: a dormant session's terminal is a
    // real PTY too, and unload() only tears down live sessions. Sweep the
    // remaining slots with the same dispose + flush (keep-file) contract so
    // no shell outlives the server.
    this.deps.terminalService.disposeAll()
    // Await remaining pump tasks so SDK subprocesses exit cleanly.
    // unload() without terminate doesn't await the pump (GC speed), but
    // on shutdown we want a clean exit — give each pump up to 5 s.
    if (pumpTasks.length > 0) {
      await raceWithFallback(Promise.allSettled(pumpTasks), 5000, undefined)
    }
    await this.deps.store()?.flush()
  }
}
