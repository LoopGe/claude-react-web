// SessionRecoveryCoordinator ? transcript rebuild, quiesce and pending-input recovery.
//
// Owns the rebuild admission/quiesce executor, input drain-preserve-replay,
// crash-recovery pending-input re-dispatch, attachment re-resolution and the
// quiesce eligibility/blocker predicates. Explicit deps + host callbacks only;
// never imports SessionManager or the pump loop.

import type { SDKUserMessage } from '../shared/sdk-shapes/index.js'
import { isImageRefBlock } from '../shared/image-attachment.js'
import { resolveAttachmentContent, resolveImageBlocks } from './attachment-resolver.js'
import type { AgentUserMessage, AnyAgentUserMessage, ProviderContentBlock, ProviderInputContentBlock } from './agent-message.js'
import { HttpError } from './errors.js'
import { pushBounded } from './history-utils.js'
import { createLogger } from './log.js'
import type { SessionStore } from './persistence.js'
import type { ProviderSessionHandle } from './providers/types.js'
import { isTransientTerminatedReason } from './session-info-projection.js'
import { SessionExecController } from './session-exec.js'
import { SessionSubscriptionHub } from './session-subscription-hub.js'
import { SessionTaskWorkService } from './session-task-work.js'
import { SessionTranscriptCoordinator } from './session-transcript.js'
import { projectImageBlocksForSdk, SessionTurnController, userTextOf } from './session-turn.js'
import type { Session, SessionInfo } from './session-types.js'
import type { PendingInputOp, PendingInputView } from './transcript-sidecar.js'
import type { DispatchOp } from './transcript-writer.js'
import type { UploadStore } from './upload-store.js'
import type { RebuildBlocker } from './ws-protocol.js'

const log = createLogger('session')

export interface SessionRecoveryDeps {
  sessions: Map<string, Session>
  store: () => SessionStore | undefined
  uploadStore: UploadStore
  historyCap: number
  transcript: SessionTranscriptCoordinator
  turn: SessionTurnController
  exec: SessionExecController
  taskWork: SessionTaskWorkService
  subscriptionHub: SessionSubscriptionHub
  host: {
    interrupt: (id: string, opts?: { cancelQueued?: boolean; skipTeamIdleFlush?: boolean }) => Promise<number>
    unload: (id: string, opts: { terminated?: boolean; reason?: string; removeFromStore?: boolean; awaitDestroy?: boolean }) => Promise<void>
    resume: (id: string) => Promise<SessionInfo>
    transcriptHead: (id: string) => { generation: number; headSeq: number } | null
    drainInputQueue: (session: Session) => Promise<DispatchOp[]>
    recoveredProviderPayload: (id: string, payload: unknown) => Promise<unknown>
  }
}

export class SessionRecoveryCoordinator {
  private pluginInvocationProbe?: (sessionId: string) => boolean

  constructor(private readonly deps: SessionRecoveryDeps) {}

  /** Register the app-plugin invocation probe used by quiesceEligible (spec
   *  §8.1). The App Plugin host (AppPluginManager) calls this with a predicate
   *  over its in-flight invocation registry so an accepted plugin command counts
   *  as work that must complete before a rebuild quiesces the session. */
  setPluginInvocationProbe(probe: (sessionId: string) => boolean): void {
    this.pluginInvocationProbe = probe
  }

  /** Whether a live session is quiesced enough to run an ordered rebuild (spec
   *  §8.1). True when there is no executing tool/turn work, no active/waiting
   *  background task, no accepted plugin invocation, and no in-flight send.
   *
   *  Deliberately NOT `phaseOf(s) === 'idle'`: phaseOf maps a broker-blocked
   *  session (pending permission / elicitation / dialog) to 'working', but such
   *  a session IS eligible — the rebuild's first step settles the broker
   *  (denyAll/cancelAll), so a pending prompt must not block the rebuild.
   *
   *  `queuedInputs > 0` rejects ONLY while a turn/tool is actually executing:
   *  a live queued input always carries pendingTurns > 0 (the pump keeps the
   *  working state continuous across back-to-back turns via moreQueued), so the
   *  executing-turn check covers it; broker-blocked and dormant queued input is
   *  a legal drain state (the executor drains/preserves it). */
  quiesceEligible(s: Session): boolean {
    // Mid-unload window (final review #1): running flips false BEFORE the
    // session leaves the map — a torn-down provider is not a quiesce target.
    if (!s.runtime.turn.running) return false
    // Active mutation windows are not quiesced (mirror phaseOf's working maps).
    if (s.runtime.turn.clearing || s.runtime.compaction.handoffAbort) return false
    // Executing turn/tool work. turnActive is the CLI-side proof a turn started;
    // pendingTurns covers a dispatched turn awaiting its result (and the
    // moreQueued bridge between back-to-back turns).
    if (s.runtime.turn.pendingTurns > 0 || s.runtime.turn.turnActive === true) return false
    // Active/waiting background work — subagents AND shells AND workflows
    // (CLI-authoritative folded task map; see backgroundWorkCount).
    if (this.deps.taskWork.backgroundWorkCount(s) > 0) return false
    // Accepted plugin invocation — registered work that must complete first.
    if (this.pluginInvocationProbe?.(s.meta.id) === true) return false
    // In-flight send (the send lifecycle controller is set until dispatch settles).
    if (this.deps.turn.hasInFlightSend(s)) return false
    // In-flight `!`/`!!` exec (Task 5): a running shell command is executing work
    // that injects a transcript frame on completion — quiescing over it would
    // race its injection against teardown. Wait for it to settle (its completion
    // dispatches a turn whose terminal re-evaluates the scheduler).
    if (this.deps.exec.isRunning(s)) return false
    // Broker-blocked (pending permission/elicitation/dialog) is ELIGIBLE — the
    // rebuild settles it first. Deliberately not checked here.
    return true
  }

  /** The quiesce blockers currently keeping a pending rebuild from firing
   *  (spec §8.1, Task 6) — the reportable mirror of `quiesceEligible`. Each
   *  predicate maps to one RebuildBlocker; executing turn/tool/send/exec work
   *  and the clearing/handoff mutation windows all report as `turn`. */
  rebuildBlockersOf(s: Session): RebuildBlocker[] {
    const blockers: RebuildBlocker[] = []
    if (
      s.runtime.turn.clearing || s.runtime.compaction.handoffAbort
      || s.runtime.turn.pendingTurns > 0 || s.runtime.turn.turnActive === true
      || this.deps.turn.hasInFlightSend(s)
      || this.deps.exec.isRunning(s)
    ) blockers.push('turn')
    if (this.deps.taskWork.backgroundWorkCount(s) > 0) blockers.push('background-task')
    if (this.pluginInvocationProbe?.(s.meta.id) === true) blockers.push('plugin-invocation')
    if (!this.deps.subscriptionHub.allSubscribersCapable(s.meta.id)) blockers.push('client-upgrade')
    return blockers
  }

  /** Shared quiesce → rebuild → resume executor (spec §8.1, Task 5). Two quiesce
   *  modes over one reconcile/resume tail:
   *   - `preserveQueued:true` (auto-rebuild): drain-preserve-replay. The live
   *     queues (queued-not-published user prompts, unconsumed host-queue turns,
   *     undelivered supplements, compact hand-off control seeds) are drained to
   *     durable `drained-to-pending` rows BEFORE the turn is aborted, the waiting
   *     turn is interrupted WITHOUT withdrawing queued input, and after the
   *     rebuild + resume the preserved entries replay in dispatchOrdinal order
   *     (supplement → normal queued user turn, control → sendControlMessage
   *     before its dependent turn, user → original order). No user input is lost.
   *   - `preserveQueued:false` (explicit Retry): the visible-Stop withdrawal
   *     quiesce (interrupt cancelQueued), unchanged from the pre-Task-5 retry.
   *
   *  Capability refusal restores the old projection + provider/admission and
   *  retains the pending payload (abortRebuild 'cancelled'); a failed rebuild
   *  keeps the session fenced read-only (abortRebuild 'failed', no resume). */
  async quiesceAndRebuild(id: string, opts: { preserveQueued: boolean }): Promise<{ generation: number; headSeq: number; degraded: boolean }> {
    const wasLive = this.deps.sessions.has(id)
    // The rebuild is executing now — clear any waiting status before quiesce so
    // the banner disappears while the session tears down (spec §8.1, Task 6).
    this.deps.transcript.clearRebuildWaiting(id)
    if (wasLive) {
      // Capability pre-check BEFORE any mutation (spec §8.3): an incapable tab
      // keeps its live channel on the old generation; the user reloads it and
      // retries. Checked before quiesce so a refusal never tears the session down.
      if (!this.deps.subscriptionHub.allSubscribersCapable(id)) {
        throw new HttpError(409, 'client-upgrade-required')
      }
      if (opts.preserveQueued) {
        // Drain-preserve FIRST (spec §8.1 step 3): pull the live queues into
        // durable drained-to-pending rows while the supplements are still in
        // their queue and the host queue holds its unconsumed entries. Doing
        // this before the interrupt means the plain interrupt's steer-requeue
        // finds an empty supplement queue (nothing to requeue) and the drained
        // entries cannot slip into a post-interrupt turn. The durable
        // drained-to-pending rows (not the returned live array) drive the replay,
        // so they survive a failed rebuild + later Retry / crash restart (#1).
        await this.deps.host.drainInputQueue(this.deps.sessions.get(id)!)
        // Abort the waiting turn WITHOUT withdrawing queued input (spec §8.1
        // step 2). A failed interrupt control op must not strand the rebuild —
        // the destroy below quiesces regardless.
        try {
          await this.deps.host.interrupt(id, { skipTeamIdleFlush: true })
        } catch (err) {
          log.warn(`[session ${id}] rebuild quiesce interrupt failed: ${(err as Error).message ?? err}`)
        }
      } else {
        try {
          await this.deps.host.interrupt(id, { cancelQueued: true, skipTeamIdleFlush: true })
        } catch (err) {
          log.warn(`[session ${id}] retry quiesce interrupt failed: ${(err as Error).message ?? err}`)
        }
      }
      // Destroy the provider, await the pump, mark terminated (spec §8.1 step 4).
      // unload settles the broker (denyAll/cancelAll) so no SDK awaiter hangs and
      // no deny-then-replan can start new work against the torn-down provider.
      // Subscriber queues end here; tabs re-anchor via the attached handshake
      // after resume.
      await this.deps.host.unload(id, { terminated: true, reason: 'transcript_rebuild_required', awaitDestroy: true })
    }
    // Drop holder/reconcile/writer state and the cached reset journal (a
    // poisoned ready promise re-reads on retry; the journal FILE stays for the fence).
    this.deps.transcript.resetForRebuild(id)
    // Force the ordered rebuild for any durable pending op (spec §8.1, Task 5):
    // the executor is the path that resolves a held-back anomaly into a committed
    // generation — a passive append-only reconcile would mis-place it at the tail.
    const t = await this.deps.transcript.ensureTranscriptReconciled(id, { forcePendingRebuild: true })
    if (t.rebuildBlocked) {
      // Capability refusal (spec §8.1 abortRebuild 'cancelled'): restore the old
      // projection's admission + provider, retain the pending payload, and
      // replay any preserved inputs onto the restored session so a drain is
      // never stranded by a refusal. The pre-check above already refuses an
      // incapable tab BEFORE teardown; this covers a tab that attached mid-quiesce.
      await this.deps.transcript.abortTranscriptRebuild(id, 'cancelled')
      // resume() replays the durable drained bucket (review #1), so a drain is
      // never stranded by a refusal.
      if (wasLive) await this.deps.host.resume(id)
      throw new HttpError(409, t.rebuildBlocked)
    }
    if (t.degraded) {
      // Failed rebuild (spec §10 abortRebuild 'failed'): keep the provider stopped
      // and the mutation fence closed; the session stays transient-terminated and
      // read-only until an explicit Retry clears degraded. No resume.
      await this.deps.transcript.abortTranscriptRebuild(id, 'failed')
    } else {
      // Standard resume after a successful rebuild (spec §10): the session we
      // quiesced, or one a prior failed attempt left transient-terminated.
      // Dormant sessions stay dormant — opening them is the user's call.
      const meta = this.deps.store()?.get(id)
      const terminatedTransient = meta?.terminated === true && isTransientTerminatedReason(meta.terminatedReason)
      // resume() replays the durable drained bucket in dispatchOrdinal order onto
      // the fresh handle (spec §8.1 step 6, review #1) — for the auto-executor AND
      // a Retry recovering a prior failed attempt's preserved rows.
      if (wasLive || terminatedTransient) await this.deps.host.resume(id)
    }
    const head = this.deps.host.transcriptHead(id)
    return {
      generation: head?.generation ?? t.store.generation,
      headSeq: head?.headSeq ?? t.store.headSeq,
      degraded: t.degraded,
    }
  }

  /** Drain the live input queues into durable `drained-to-pending` rows (spec
   *  §8.1 step 3, Task 5). Collects the three homes a pending input can occupy —
   *  the writer's queued-not-published queue, the host Pushable (unconsumed user
   *  turns + compact control seeds), and undelivered steering supplements — joins
   *  each against the session dispatch ledger for its global dispatchOrdinal /
   *  kind / public payload, and persists them as ONE input batch. NOT a
   *  withdrawal: classifyPendingInputs routes drained-to-pending to the read-only
   *  drainedToPending bucket (no auto re-dispatch); only replayDrained consumes
   *  them. Returns the preserved ops in dispatchOrdinal order. */
  async drainInputQueue(s: Session): Promise<DispatchOp[]> {
    const writer = this.deps.transcript.writerFor(s.meta.id)
    const ledger = s.runtime.dispatch.dispatchLedger ?? new Map()
    const ops: DispatchOp[] = []
    // Destructively pull the three live homes, capturing each piece so a failed
    // durable commit can RESTORE them (review #3) — emptying the queues before the
    // fsync and losing the commit would otherwise drop the inputs with no durable
    // row and no live home.
    // 1. queued-not-published root prompts (never reached the host queue). The
    //    writer's DispatchOp already carries ordinal/kind/payload/providerPayload.
    const queuedOps = writer.drainQueued()
    for (const op of queuedOps) ops.push(op)
    // 2. host Pushable: unconsumed user turns + control seeds. The ledger holds
    //    the PUBLIC payload (the host queue holds the resolved form); replay
    //    re-resolves attachments from the public form (spec §10).
    const hostMsgs = s.services.handle.drainQueuedInput?.() ?? []
    for (const m of hostMsgs) {
      const uuid = (m as { uuid?: unknown }).uuid
      if (typeof uuid !== 'string') {
        // Surface loudly (review #11): a uuid-less host-queue entry cannot be
        // preserved/replayed by uuid; restore it rather than silently discard.
        log.warn(`[session ${s.meta.id}] rebuild drain: host-queue entry without a uuid restored, not preserved`)
        s.services.handle.enqueueUserMessage(m)
        continue
      }
      const entry = ledger.get(uuid)
      const kind = entry?.kind ?? ((m as { shouldQuery?: boolean }).shouldQuery === false ? 'control' : 'user')
      ops.push({
        operationId: uuid,
        dispatchOrdinal: entry?.dispatchOrdinal ?? writer.nextDispatchOrdinal(),
        kind,
        payload: (entry?.payload ?? m) as DispatchOp['payload'],
        ...(entry?.providerPayload !== undefined ? { providerPayload: entry.providerPayload } : {}),
      })
    }
    // 3. undelivered supplements → replayed as normal queued user turns.
    const supplements = (s.services.handle as ProviderSessionHandle & { drainSupplements?: () => Array<{ uuid: string }> }).drainSupplements?.() ?? []
    const suppRestores: Array<{ uuid: string; userMsg: SDKUserMessage }> = []
    for (const { uuid } of supplements) {
      const userMsg = s.runtime.dispatch.steeredInFlight.get(uuid)
      s.runtime.dispatch.steeredInFlight.delete(uuid)
      if (!userMsg) {
        log.warn(`[session ${s.meta.id}] rebuild drain: supplement ${uuid} had no in-flight payload (already delivered/withdrawn)`)
        continue
      }
      suppRestores.push({ uuid, userMsg })
      const entry = ledger.get(uuid)
      ops.push({
        operationId: uuid,
        dispatchOrdinal: entry?.dispatchOrdinal ?? writer.nextDispatchOrdinal(),
        kind: 'supplement',
        payload: (entry?.payload ?? userMsg) as DispatchOp['payload'],
      })
    }
    ops.sort((a, b) => a.dispatchOrdinal - b.dispatchOrdinal)
    try {
      await writer.drainToPending(ops)
    } catch (err) {
      // Durable preservation failed — restore every live home so no input is lost
      // (review #3, mirrors interrupt's restoreQueued). The turn is still active
      // (drain runs before the interrupt), so re-enqueue queues rather than
      // direct-hand-off consumes. Rethrow so the executor aborts the quiesce.
      writer.restoreQueued(queuedOps)
      for (const m of hostMsgs) {
        if (typeof (m as { uuid?: unknown }).uuid === 'string') s.services.handle.enqueueUserMessage(m)
      }
      for (const { uuid, userMsg } of suppRestores) {
        s.runtime.dispatch.steeredInFlight.set(uuid, userMsg)
        const enq = (s.services.handle as ProviderSessionHandle & { enqueueSupplement?: (e: { uuid: string; text: string }) => boolean }).enqueueSupplement
        enq?.call(s.services.handle, { uuid, text: userTextOf(userMsg) })
      }
      log.error(`[session ${s.meta.id}] rebuild drain commit failed; restored ${ops.length} input(s) to live queues: ${(err as Error).message ?? err}`)
      throw err
    }
    if (ops.length > 0) {
      log.info(`[session ${s.meta.id}] rebuild quiesce drained ${ops.length} input(s) to pending (preserve-replay)`)
    }
    return ops
  }

  /** Resume replay of drained-to-pending inputs (spec §8.1 step 6, Task 5).
   *  Iterates the preserved entries in dispatchOrdinal order: a control seed
   *  re-dispatches via sendControlMessage (before its dependent turn), a
   *  supplement becomes a normal queued user turn, and a user turn keeps its
   *  original order. An entry whose prompt was never published (queued-not-
   *  published origin) is materialized first (seq + ring + broadcast) so its
   *  prompt precedes its assistant reply; an already-published entry dispatches
   *  without re-materializing. Each dispatched entry advances past
   *  drained-to-pending (enqueue-attempted) so a crash mid-replay surfaces it for
   *  manual recovery rather than stranding it. */
  async replayDrained(id: string): Promise<void> {
    const view = this.deps.transcript.pendingRecoveryOf(id)
    const drained = view?.drainedToPending ?? []
    if (drained.length === 0) return
    const s = this.deps.sessions.get(id)
    if (!s || !s.runtime.turn.running) return
    const writer = this.deps.transcript.writerFor(id)
    // RF5 (final review #3): seed the dispatch-ordinal floor past every replayed
    // entry (drained is non-empty here) so a later new send allocates ABOVE them
    // — a SECOND drain while a replayed entry is still unconsumed must keep the
    // original user-turn order, not sort the new send before the older replay.
    writer.seedDispatchOrdinal(Math.max(...drained.map((o) => o.dispatchOrdinal)))
    const dispatched = new Set<string>()
    // Entries are sorted by dispatchOrdinal (classifyPendingInputs). Advance each
    // entry's durable state to enqueue-attempted BEFORE its own provider call
    // (spec §8.1, review #2): a crash mid-loop then leaves already-dispatched
    // entries as dispatch-unknown (manual recovery), never drained-to-pending —
    // so the durable-bucket replay (#1) cannot double-dispatch them.
    const advance = async (op: PendingInputOp): Promise<boolean> => {
      try {
        await writer.markDrainedDispatched([{ operationId: op.operationId, dispatchOrdinal: op.dispatchOrdinal, kind: op.kind ?? 'user', payload: op.payload }])
        return true
      } catch (err) {
        log.warn(`[session ${id}] drained-replay state commit failed for ${op.operationId} (tail stays pending): ${(err as Error).message ?? err}`)
        return false
      }
    }
    // Re-register the dispatch ledger for every replayed entry (final review
    // #3): a subsequent drainInputQueue joins the live queues against this
    // ledger, so an unconsumed replayed entry keeps its ORIGINAL ordinal/kind/
    // PUBLIC payload (never the resolved forSdk form — the drain re-resolves
    // attachments at replay, exactly as the send sites store the public form).
    // Registered BEFORE the provider call so a synchronous consume (native
    // direct hand-off) drops it again — the ledger holds only the unconsumed
    // set (onInputConsumed owns the drop, unchanged).
    const registerLedger = (op: PendingInputOp): void => {
      ;(s.runtime.dispatch.dispatchLedger ??= new Map()).set(op.operationId, {
        kind: op.kind ?? 'user',
        dispatchOrdinal: op.dispatchOrdinal,
        payload: op.payload as SDKUserMessage,
      })
    }
    for (const op of drained) {
      const kind = op.kind ?? 'user'
      if (kind === 'control') {
        if (!(await advance(op))) break
        registerLedger(op)
        const control = s.services.handle.sendControlMessage
        if (typeof control === 'function') control.call(s.services.handle, op.payload as AgentUserMessage)
        else s.services.handle.enqueueUserMessage(op.payload as AgentUserMessage)
      } else {
        // Re-resolve attachment file blocks from the public payload (spec §10).
        // On failure STRAND the unresolved tail (review #4, mirrors
        // recoverPendingInputs): dispatching the public form would durably corrupt
        // the provider log with path-less file handles. The tail keeps its durable
        // drained-to-pending state + deletion guard for a later resume.
        let providerPayload: unknown
        try {
          providerPayload = await this.deps.host.recoveredProviderPayload(id, op.payload)
        } catch (err) {
          log.warn(
            `[session ${id}] drained-input attachment re-resolution failed for ${op.operationId} ` +
            `(${drained.length - dispatched.size} input(s) stay pending): ${(err as Error).message ?? err}`,
          )
          break
        }
        const forSdk = (providerPayload ?? op.payload) as AgentUserMessage
        const published = this.deps.transcript.cachedTranscriptSeqOfUuid(id, op.operationId) !== undefined
        if (!published) {
          // Materialize: allocate seq + fsync + broadcast BEFORE the provider
          // enqueue, then ring + lifecycle bookkeeping (durable-before-publish).
          await writer.appendDurable(op.payload)
          pushBounded(s.runtime.transcript.history, op.payload as SDKUserMessage, this.deps.historyCap)
          this.deps.turn.afterUserMessagePublished(s)
        }
        // Backfill the promptUuids ledger for EVERY replayed user/supplement turn
        // (review #5) so a later Stop cancelQueued can withdraw it and the heal
        // probe sees it. Guard against duplicating an existing unconsumed entry
        // (the same-process auto path already recorded it at send time); the
        // crash-restart path lacks it (recordPromptUuid persists only at echo).
        if (!(s.runtime.dispatch.promptUuids ?? []).some((e) => e.u === op.operationId && e.c == null)) {
          this.deps.turn.recordPromptUuid(s, op.payload as AnyAgentUserMessage)
        }
        if (!(await advance(op))) break
        registerLedger(op)
        s.services.handle.enqueueUserMessage(forSdk)
      }
      dispatched.add(op.operationId)
    }
    // Consume only the dispatched prefix from the recovery view; the stranded tail
    // keeps its durable state + deletion guard. A re-reconcile resolves dispatched
    // entries via their materialized row / consumed lifecycle.
    if (view) {
      this.deps.transcript.replacePendingRecovery(id, { ...view, drainedToPending: view.drainedToPending.filter((o) => !dispatched.has(o.operationId)) })
    }
    if (dispatched.size > 0) log.info(`[session ${id}] replayed ${dispatched.size} drained input(s) after rebuild`)
    if (dispatched.size < drained.length) {
      log.warn(`[session ${id}] ${drained.length - dispatched.size} drained input(s) stranded for a later resume (resolution/commit failure)`)
    }
  }

  /** Re-materialize + re-dispatch crash-recovered prompts (spec §7.2, T7b Task 6).
   *  Called on resume after the projection reconciles and a live handle exists.
   *  `queued`/`notAttempted` ops materialize at the prior turn terminal (seq +
   *  ring + broadcast) and dispatch exactly once — the materialized live row is
   *  the durable evidence that resolves them on any later restart. `dispatchUnknown`
   *  ops (enqueue-attempted, no evidence the provider took them) are surfaced for
   *  manual recovery and NEVER auto re-dispatched (§7.2). */
  async recoverPendingInputs(id: string): Promise<void> {
    const view = this.deps.transcript.pendingRecoveryOf(id)
    if (!view) return
    const s = this.deps.sessions.get(id)
    if (!s || !s.runtime.turn.running) return
    const recovered = [...view.queued, ...view.notAttempted]
      .sort((a, b) => a.dispatchOrdinal - b.dispatchOrdinal)
    if (recovered.length > 0) {
      const writer = this.deps.transcript.writerFor(id)
      // Re-resolve attachment file blocks per op (spec §10): the durable input
      // row stores only the PUBLIC payload (publicAttachmentContent strips
      // path/modelForm), so the provider payload must be rebuilt through the
      // same resolver sendContent uses — dispatching the public form would
      // durably corrupt the log with path-less file handles. Enqueue per op so
      // a resolution failure strands only the unresolved tail (its durable
      // state + deletion guard stay intact for a later resume), never the
      // already-resolved prefix.
      const handed = new Set<string>()
      for (const op of recovered) {
        let providerPayload: unknown
        try {
          providerPayload = await this.deps.host.recoveredProviderPayload(id, op.payload)
        } catch (err) {
          log.warn(
            `[session ${id}] pending-input attachment re-resolution failed for ${op.operationId} ` +
            `(${recovered.length - handed.size} prompt(s) stay pending): ${(err as Error).message ?? err}`,
          )
          break
        }
        writer.enqueueRecovered([{
          operationId: op.operationId,
          dispatchOrdinal: op.dispatchOrdinal,
          kind: 'user' as const,
          payload: op.payload,
          ...(providerPayload !== undefined ? { providerPayload } : {}),
        }])
        handed.add(op.operationId)
      }
      if (handed.size > 0) {
        try {
          await writer.materializeQueued()
          log.info(`[session ${id}] recovered ${handed.size} pending prompt(s) after restart`)
        } catch (err) {
          log.warn(`[session ${id}] pending-input recovery failed: ${(err as Error).message ?? err}`)
        }
      }
      // Consume only the ops handed to the writer: the materialized live rows
      // (or the writer's in-memory queue on a failed materialize) own them now,
      // so a re-reconcile cannot re-dispatch them. An unresolved tail keeps its
      // durable state + deletion guard for a later resume.
      this.deps.transcript.replacePendingRecovery(id, {
        ...view,
        queued: view.queued.filter((op) => !handed.has(op.operationId)),
        notAttempted: view.notAttempted.filter((op) => !handed.has(op.operationId)),
      })
    }
    if (view.dispatchUnknown.length > 0) {
      log.warn(
        `[session ${id}] ${view.dispatchUnknown.length} dispatch-unknown prompt(s) await manual recovery ` +
        `(enqueue-attempted with no provider evidence; not auto re-dispatched)`,
      )
    }
  }

  /** Register the file attachments referenced by a session's durable pending
   *  dispatch states with the upload reference index (spec §10), so a deletion
   *  cannot remove a file a crash recovery is about to re-dispatch. The live
   *  send lease covers the in-flight window; this covers the post-crash window
   *  where the in-memory lease is gone and the prompt is not yet in the log. */
  registerPendingInputReferences(id: string, view: PendingInputView): void {
    const ids = new Set<string>()
    // drainedToPending included (review #4): during the drain→rebuild→resume
    // window the in-memory send lease is gone, so a preserved file attachment
    // needs the durable pending-input reference to block a concurrent upload
    // deletion until the replay re-dispatches it.
    for (const op of [...view.queued, ...view.notAttempted, ...view.dispatchUnknown, ...view.drainedToPending]) {
      const content = (op.payload as { message?: { content?: unknown } })?.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        const b = block as { type?: unknown; attachment?: { id?: unknown } }
        if (b.type === 'file' && typeof b.attachment?.id === 'string') ids.add(b.attachment.id)
      }
    }
    this.deps.uploadStore.attachmentReferences.setPendingInputReferences(id, ids)
  }

  /** Rebuild the resolved provider payload for a crash-recovered prompt. The
   *  durable input row stores only the public wire payload (file blocks stripped
   *  of path/modelForm, image blocks kept as refs by publicAttachmentContent),
   *  so recovery re-runs the send-path resolvers before dispatch (spec §10).
   *  Returns undefined when the payload carries no file blocks or image refs —
   *  text/legacy-base64 sends dispatch the public form unchanged, exactly as
   *  sendContent does. */
  async recoveredProviderPayload(id: string, payload: unknown): Promise<unknown> {
    const msg = payload as { message?: { content?: unknown } }
    const content = msg?.message?.content
    if (!Array.isArray(content)) return undefined
    const hasFiles = content.some((b) => (b as { type?: unknown }).type === 'file')
    const hasImageRefs = content.some((b) => isImageRefBlock(b))
    if (!hasFiles && !hasImageRefs) return undefined
    const fileResolved: ProviderContentBlock[] = hasFiles
      ? await resolveAttachmentContent(content as ProviderInputContentBlock[], {
          sessionId: id,
          signal: new AbortController().signal,
          uploadStore: this.deps.uploadStore,
          stateDir: this.deps.store()!.getDir(),
        })
      : content as ProviderContentBlock[]
    const resolved = hasImageRefs
      ? await resolveImageBlocks(fileResolved, {
          signal: new AbortController().signal,
          stateDir: this.deps.store()!.getDir(),
        })
      : fileResolved
    // The live path projects images in dispatchUserMessage; recovery enqueues
    // providerPayload verbatim (writer dispatchUser), so project here too.
    // File blocks pass through — each provider owns its file projection.
    const projected = projectImageBlocksForSdk(resolved)
    return { ...(payload as object), message: { ...(msg.message as object), content: projected } }
  }
}
