// TeamDeliveryService — team message/notice delivery, busy-target inbox buffering and idle-boundary flushes.
//
// Lock order: deliveryOps -> SessionManager opLock (never the reverse).
// Snapshot, membership and board interactions enter through injected callbacks
// so the service never imports SessionManager or the pump loop.

import { randomBytes } from 'node:crypto'
import { TEAM_LEAD_NAME, TEAM_MAX_MESSAGES, TEAM_MESSAGE_TEXT_MAX, formatTeamApprovalNoticeText, formatTeamMessageText, formatTeamNoticeText, selectTeamDeliveryBatch } from '../shared/team.js'
import type { TeamMessage, TeamMessageKind, TeamMessageOrigin, TeamShutdownRequest, TeamSnapshot, TeamTask } from '../shared/team.js'
import { runKeyed } from './keyed-queue.js'
import { clipSummary } from './team-board.js'
import type { TeamBoardEventDraft } from './team-board.js'
import { TeamRuntime, errorMessage } from './team-core.js'
import type { PendingTeamDelivery, StoredMessageInput, TeamDeliverRecordInput, TeamDeliverRecordResult, TeamDeliveryRequest, TeamDeliveryResult, TeamFlushResult, TeamHostSessionState } from './team-core.js'
import { TeamError } from './team-error.js'
import { createLogger } from './log.js'

const log = createLogger('team')


export interface TeamDeliveryDeps {
  broadcastSnapshot: (rootId: string) => Promise<TeamSnapshot>
  pushTeamEvents: (rootId: string, drafts: readonly TeamBoardEventDraft[]) => void
  findApprovedShutdown: (
    sessionId: string,
    state: TeamHostSessionState,
  ) => Promise<{ rootId: string; request: TeamShutdownRequest } | null>
  tryCompleteApprovedShutdown: (
    sessionId: string,
    approved: { rootId: string; request: TeamShutdownRequest },
  ) => Promise<boolean>
  maybeAutoClaim: (rootId: string, preferredMemberId?: string) => Promise<TeamTask | null>
  scanStale: (rootId?: string) => Promise<void>
}

export class TeamDeliveryService {
  private readonly runtime: TeamRuntime
  private readonly deps: TeamDeliveryDeps
  private readonly pendingDeliveries = new Map<string, PendingTeamDelivery[]>()

  constructor(runtime: TeamRuntime, deps: TeamDeliveryDeps) {
    this.runtime = runtime
    this.deps = deps
  }

  private async appendStoredMessage(rootId: string, input: StoredMessageInput): Promise<TeamMessage> {
    const record = await this.runtime.mutateRecord(rootId, (draft) => {
      const lastSeq = draft.messages.length > 0 ? draft.messages[draft.messages.length - 1].seq : 0
      const seq = Math.max(draft.nextMessageSeq, lastSeq + 1)
      draft.nextMessageSeq = seq + 1
      const message: TeamMessage = {
        seq,
        kind: input.kind,
        from: input.from,
        to: input.to,
        text: input.text,
        createdAt: input.createdAt,
        ...(input.delivered !== undefined ? { delivered: input.delivered } : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
      }
      draft.messages.push(message)
      if (draft.messages.length > TEAM_MAX_MESSAGES) {
        draft.messages.splice(0, draft.messages.length - TEAM_MAX_MESSAGES)
      }
      return message
    })
    return structuredClone(record)
  }

  private crossHostError(targetName: string): string {
    return `target session for "${targetName}" is live in another host instance (web or desktop); cross-host team delivery is not supported`
  }

  private async deliverDirect(input: TeamDeliveryRequest): Promise<TeamDeliveryResult> {
    try {
      return await this.runtime.host.deliverMessage(input)
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  private async recordDeliveryOutcome(
    rootId: string,
    input: {
      targetName: string
      messageText: string
      kind: TeamMessageKind
      from: string
    },
    delivery: TeamDeliveryResult,
  ): Promise<{ record: TeamMessage; ok: boolean; error?: string }> {
    const record = await this.appendStoredMessage(rootId, {
      kind: input.kind,
      from: input.from,
      to: input.targetName,
      text: input.messageText,
      createdAt: Date.now(),
      delivered: delivery.ok,
      ...(delivery.ok ? {} : { error: delivery.error ?? 'delivery failed' }),
    })
    await this.deps.broadcastSnapshot(rootId)
    return {
      record,
      ok: delivery.ok,
      ...(delivery.error !== undefined ? { error: delivery.error } : {}),
    }
  }

  /** Flip queued records to delivered:false + error. Matching is by seq and
   *  tolerant of a record already evicted by the 500-message log cap; store
   *  errors are logged instead of thrown so a flush cannot stick the lock. */
  private async markPendingFailed(items: readonly PendingTeamDelivery[], error: string): Promise<void> {
    const byRoot = new Map<string, number[]>()
    for (const item of items) {
      const seqs = byRoot.get(item.rootId) ?? []
      seqs.push(item.recordSeq)
      byRoot.set(item.rootId, seqs)
    }
    for (const [rootId, seqs] of byRoot) {
      const wanted = new Set(seqs)
      try {
        await this.runtime.mutateRecord(rootId, (draft) => {
          for (const message of draft.messages) {
            if (!wanted.has(message.seq)) continue
            message.delivered = false
            message.error = error
          }
        })
        await this.deps.broadcastSnapshot(rootId)
      } catch (err) {
        log.warn(`[team ${rootId}] marking queued delivery failed: ${errorMessage(err)}`)
      }
    }
  }

  private async flushPendingLocked(targetId: string): Promise<TeamFlushResult> {
    const pending = this.pendingDeliveries.get(targetId)
    if (!pending || pending.length === 0) return { status: 'empty' }
    const failAll = async (reason: string): Promise<TeamFlushResult> => {
      this.pendingDeliveries.delete(targetId)
      await this.markPendingFailed(pending, reason)
      return { status: 'failed', error: reason }
    }
    const state = this.runtime.host.sessionState(targetId)
    if (!state || state.terminated || state.slept || !state.running) {
      return failAll('target session is unavailable')
    }
    if (state.turnInFlight === true) return { status: 'busy' }
    const epoch = this.runtime.deliveryEpochs.get(targetId) ?? 0
    const token = randomBytes(4).toString('hex')
    const selected = selectTeamDeliveryBatch(pending, token)
    const count = selected.items.length
    // Detach the selected prefix before awaiting delivery so a concurrent
    // discard() only handles what is still queued and new arrivals wait for
    // the next idle boundary.
    const batch = pending.slice(0, count)
    const rest = pending.slice(count)
    if (rest.length > 0) this.pendingDeliveries.set(targetId, rest)
    else this.pendingDeliveries.delete(targetId)
    const first = batch[0]!
    const origin: TeamMessageOrigin = {
      kind: first.kind === 'notice' ? 'team-notice' : 'team-message',
      from: first.from,
    }
    const delivery = await this.deliverDirect({
      sessionId: targetId,
      text: selected.text,
      origin,
    })
    if (delivery.ok) return { status: 'delivered' }
    const error = delivery.error ?? 'delivery failed'
    // A failed flush cannot wait for another settle: fail the batch and
    // whatever is still queued for this target in one store update (unless a
    // discard already took the remainder).
    const toFail = [...batch]
    if ((this.runtime.deliveryEpochs.get(targetId) ?? 0) === epoch) {
      const remaining = this.pendingDeliveries.get(targetId)
      if (remaining && remaining.length > 0) {
        this.pendingDeliveries.delete(targetId)
        toFail.push(...remaining)
      }
    }
    await this.markPendingFailed(toFail, error)
    return { status: 'failed', error }
  }

  private flushPendingDeliveries(targetId: string): Promise<TeamFlushResult> {
    return runKeyed(this.runtime.deliveryOps, targetId, () => this.flushPendingLocked(targetId))
  }

  async deliverAndRecord(
    rootId: string,
    input: TeamDeliverRecordInput,
  ): Promise<TeamDeliverRecordResult> {
    // Refuse before any side effect when the store is unreadable/corrupt: a
    // message must not be injected into a session and then fail to be logged.
    await this.runtime.readRecord(rootId)
    // Per-target serialization covers the buffer-vs-direct decision and any
    // flush it triggers; an idle target can never observe two concurrent
    // direct deliveries that each start a turn.
    return runKeyed(this.runtime.deliveryOps, input.targetId, async () => {
      const targetState = this.runtime.host.sessionState(input.targetId)
      // Cross-host ownership guardrail (both directions: lead→member and
      // member→lead notices). A target whose live handle belongs to another
      // host must not be resumed here; record the explicit failure instead.
      // Real cross-host forwarding is deferred to the RPC channel.
      if (targetState?.hostedElsewhere) {
        return this.recordDeliveryOutcome(rootId, input, {
          ok: false,
          error: this.crossHostError(input.targetName),
        })
      }
      const origin: TeamMessageOrigin = {
        kind: input.kind === 'notice' ? 'team-notice' : 'team-message',
        from: input.from,
      }
      const pending = this.pendingDeliveries.get(input.targetId)
      const shouldBuffer = input.steer !== true
        && (targetState?.turnInFlight === true || (pending !== undefined && pending.length > 0))
      if (!shouldBuffer) {
        const delivery = await this.deliverDirect({
          sessionId: input.targetId,
          text: input.text,
          origin,
          ...(input.steer === true ? { steer: true } : {}),
        })
        return this.recordDeliveryOutcome(rootId, input, delivery)
      }
      // Busy target: record the message as accepted (`delivered: true`) and
      // hold it in the inbox for the next idle-boundary batch.
      const epoch = this.runtime.deliveryEpochs.get(input.targetId) ?? 0
      const rootEpoch = this.runtime.rootEpochs.get(rootId) ?? 0
      const record = await this.appendStoredMessage(rootId, {
        kind: input.kind,
        from: input.from,
        to: input.targetName,
        text: input.messageText,
        createdAt: Date.now(),
        delivered: true,
      })
      await this.deps.broadcastSnapshot(rootId)
      const item: PendingTeamDelivery = {
        rootId,
        targetId: input.targetId,
        targetName: input.targetName,
        kind: input.kind,
        from: input.from,
        text: input.messageText,
        recordSeq: record.seq,
        createdAt: record.createdAt,
      }
      const failBuffered = async (error: string) => {
        await this.markPendingFailed([item], error)
        return { record: { ...record, delivered: false, error }, ok: false, error }
      }
      // A discard() / removeTeam() / dispose() may have run while the record
      // was being appended.
      if (this.runtime.disposed
        || (this.runtime.deliveryEpochs.get(input.targetId) ?? 0) !== epoch
        || (this.runtime.rootEpochs.get(rootId) ?? 0) !== rootEpoch) {
        return failBuffered('target session is unavailable')
      }
      const nowState = this.runtime.host.sessionState(input.targetId)
      if (!nowState || nowState.terminated || nowState.slept || !nowState.running) {
        return failBuffered('target session is unavailable')
      }
      const queued = this.pendingDeliveries.get(input.targetId) ?? []
      queued.push(item)
      this.pendingDeliveries.set(input.targetId, queued)
      if (nowState.turnInFlight !== true) {
        // Target went idle while the record was appended; flush immediately
        // and propagate a failed flush to the caller.
        const flushed = await this.flushPendingLocked(input.targetId)
        if (flushed.status === 'failed') {
          return { record: { ...record, delivered: false, error: flushed.error }, ok: false, error: flushed.error }
        }
      }
      return { record, ok: true }
    })
  }

  /** Send a team message to another member (or the lead). The message is
   *  delivered as a normal user turn with a sender prefix; when the target is
   *  unavailable the failure is still recorded in the team log. */
  async sendMessage(callerId: string, input: { to: string; text: string; steer?: boolean }): Promise<TeamMessage> {
    const actor = this.runtime.requireEnabledActor(callerId)
    const text = typeof input.text === 'string' ? input.text.trim() : ''
    if (!text) throw new TeamError('TEAM_MESSAGE_EMPTY', 'message text must not be empty', 400)
    if (text.length > TEAM_MESSAGE_TEXT_MAX) {
      throw new TeamError('TEAM_MESSAGE_TOO_LONG', `message exceeds ${TEAM_MESSAGE_TEXT_MAX} characters`, 400)
    }
    const target = this.runtime.resolveTarget(actor, input.to)
    const result = await this.deliverAndRecord(actor.rootId, {
      targetId: target.sessionId,
      targetName: target.name,
      text: formatTeamMessageText(actor.name, text),
      messageText: text,
      kind: 'message',
      from: actor.name,
      steer: input.steer === true,
    })
    if (!result.ok) {
      throw new TeamError(
        'TEAM_TARGET_UNAVAILABLE',
        `teammate "${target.name}" is unavailable: ${result.error ?? 'delivery failed'}`,
        409,
      )
    }
    if (actor.role === 'member' && target.name === TEAM_LEAD_NAME) {
      // The lead already received this turn's report; suppress the duplicate
      // completion notice when the turn settles.
      this.runtime.memberReportedToLead.set(actor.sessionId, actor.rootId)
    }
    return result.record
  }

  /** Resolve the lead notice target for a member session: the member must belong
   *  to an enabled team whose root is live and not terminated. */
  private memberNoticeTarget(sessionId: string): { rootId: string; name: string } | null {
    const state = this.runtime.host.sessionState(sessionId)
    if (!state || !state.teamRootId || state.teamRootId === state.id) return null
    const rootId = state.teamRootId
    if (!this.runtime.host.isTeamEnabled(rootId)) return null
    const root = this.runtime.host.sessionState(rootId)
    if (!root || root.terminated) return null
    const name = state.teamName ?? ''
    if (!name) return null
    return { rootId, name }
  }

  /** Called by the host when a session's assistant turn settles. Delivers the
   *  member completion notice for the settled turn (using the summary captured
   *  at settle time, before any queued batch can start a new turn), then
   *  flushes queued team deliveries for the session on the idle boundary.
   *  A member that already sent a team message to the lead in this turn gets
   *  no duplicate notice. A member with an approved graceful-shutdown request
   *  is slept here instead (shutdown notice to the lead, generic completion
   *  notice suppressed, queued deliveries left unflushed).
   *
   *  `opts.skipDelivery` marks a settle that ended because the lead stopped
   *  the member: no completion notice is sent and queued team deliveries stay
   *  pending (they deliver on a later genuine idle boundary or new message)
   *  instead of immediately starting a new turn. */
  async onTurnSettled(
    sessionId: string,
    settled?: { summary?: string },
    opts?: { skipDelivery?: boolean },
  ): Promise<void> {
    const state = this.runtime.host.sessionState(sessionId)
    if (!state) return
    const reported = this.runtime.memberReportedToLead.delete(sessionId)
    if (!state.terminated && state.teamRootId && state.teamRootId !== state.id && state.teamName) {
      const summary = clipSummary(settled?.summary ?? state.lastTurnSummary ?? '')
      this.deps.pushTeamEvents(state.teamRootId, [{
        kind: 'member',
        member: state.teamName,
        summary: `teammate "${state.teamName}" finished a turn${summary ? `: ${summary}` : ''}`,
      }])
    }
    if (state.terminated || state.slept) {
      await this.discardPendingForSession(
        sessionId,
        state.terminated ? 'target session is terminated' : 'target session is asleep',
      )
      return
    }
    if (opts?.skipDelivery === true) return
    // Approved graceful shutdown owns this idle boundary: sleep the member and
    // notify the lead with the shutdown-specific notice instead of the generic
    // completion notice, and leave queued deliveries unflushed. While the
    // member still has queued work (turnInFlight) or sleeping fails (background
    // subagent / terminal), keep the request approved for a later boundary and
    // suppress the generic notice anyway.
    const approved = await this.deps.findApprovedShutdown(sessionId, state)
    if (approved) {
      if (state.turnInFlight === true) return
      await this.deps.tryCompleteApprovedShutdown(sessionId, approved)
      return
    }
    try {
      if (state.turnInFlight !== true && !reported) {
        const target = this.memberNoticeTarget(sessionId)
        if (target) {
          const summary = settled?.summary ?? state.lastTurnSummary
          const text = formatTeamNoticeText(target.name, summary)
          await this.deliverAndRecord(target.rootId, {
            targetId: target.rootId,
            targetName: TEAM_LEAD_NAME,
            text,
            messageText: text,
            kind: 'notice',
            from: target.name,
          })
        }
      }
    } catch (err) {
      log.warn(`[team] completion notice for ${sessionId} failed: ${errorMessage(err)}`)
    }
    // flushPendingLocked re-reads the host state and returns 'busy' when
    // another turn took the session, so no stale entry-state guard is needed.
    const flushed = await this.flushPendingQuietly(sessionId)
    await this.afterIdleBoundary(sessionId, flushed)
  }

  /** Called by the host when a session becomes idle without a settled turn
   *  (e.g. interrupt cleanup). Attempts an approved graceful shutdown first,
   *  then flushes queued team deliveries for the idle session and clears any
   *  per-turn report flag; never sends a completion notice. A call while the
   *  session is still busy is a no-op so the flag survives for the turn that is
   *  actually settled. */
  async onSessionIdle(sessionId: string): Promise<void> {
    const state = this.runtime.host.sessionState(sessionId)
    if (!state) return
    if (state.terminated || state.slept || state.turnInFlight === true) return
    this.runtime.memberReportedToLead.delete(sessionId)
    const approved = await this.deps.findApprovedShutdown(sessionId, state)
    if (approved) {
      // Mirror onTurnSettled: an approved shutdown owns this idle boundary —
      // never flush queued deliveries into a new turn, even when the sleep is
      // deferred (background subagent / terminal).
      await this.deps.tryCompleteApprovedShutdown(sessionId, approved)
      return
    }
    const flushed = await this.flushPendingQuietly(sessionId)
    await this.afterIdleBoundary(sessionId, flushed)
  }

  /** Flush one target's queued deliveries, logging failures instead of
   *  throwing (settle and idle hooks are fire-and-forget). Returns the flush
   *  outcome so the idle boundary can tell whether a queued batch started a
   *  new turn (delivered -> skip auto-claim). */
  private async flushPendingQuietly(sessionId: string): Promise<TeamFlushResult | null> {
    try {
      return await this.flushPendingDeliveries(sessionId)
    } catch (err) {
      log.warn(`[team] flushing queued deliveries for ${sessionId} failed: ${errorMessage(err)}`)
      return null
    }
  }

  /** Member idle-boundary tail (Phase C-1): after queued deliveries were
   *  flushed without starting a new turn, offer ready board work to this idle
   *  member (auto-claim) and run a stale scan when reminders are on. */
  private async afterIdleBoundary(sessionId: string, flushed: TeamFlushResult | null): Promise<void> {
    const target = this.memberNoticeTarget(sessionId)
    if (!target) return
    if (flushed?.status !== 'delivered') {
      const state = this.runtime.host.sessionState(sessionId)
      if (
        state
        && !state.terminated
        && !state.slept
        && state.running === true
        && state.turnInFlight !== true
        && state.phase !== 'working'
      ) {
        await this.deps.maybeAutoClaim(target.rootId, sessionId)
      }
    }
    if (this.runtime.settingsOf(target.rootId).staleReminders) {
      void this.deps.scanStale(target.rootId).catch((err) => {
        log.warn(`[team ${target.rootId}] stale scan after idle failed: ${errorMessage(err)}`)
      })
    }
  }

  /** Fail and drop queued team deliveries for a session (delete / sleep /
   *  unload / pump exit). Deliberately does NOT take deliveryOps: callers may
   *  hold the session opLock, so the inbox is mutated synchronously (epoch
   *  bump + delete) before any awaited store write. */
  async discardPendingForSession(sessionId: string, reason: string): Promise<void> {
    this.runtime.deliveryEpochs.set(sessionId, (this.runtime.deliveryEpochs.get(sessionId) ?? 0) + 1)
    this.runtime.memberReportedToLead.delete(sessionId)
    const pending = this.pendingDeliveries.get(sessionId)
    if (!pending || pending.length === 0) return
    this.pendingDeliveries.delete(sessionId)
    await this.markPendingFailed(pending, reason)
  }

  dropPendingForRoot(rootId: string, reason: string): void {
    this.runtime.rootEpochs.set(rootId, (this.runtime.rootEpochs.get(rootId) ?? 0) + 1)
    for (const [targetId, items] of [...this.pendingDeliveries]) {
      const kept = items.filter((item) => item.rootId !== rootId)
      if (kept.length === items.length) continue
      this.runtime.deliveryEpochs.set(targetId, (this.runtime.deliveryEpochs.get(targetId) ?? 0) + 1)
      if (kept.length > 0) this.pendingDeliveries.set(targetId, kept)
      else this.pendingDeliveries.delete(targetId)
      log.warn(`[team ${rootId}] dropped ${items.length - kept.length} queued team delivery item(s): ${reason}`)
    }
    for (const [sessionId, root] of [...this.runtime.memberReportedToLead]) {
      if (root === rootId) this.runtime.memberReportedToLead.delete(sessionId)
    }
  }

  /** Called by the host when a member's first pending approval of a wait burst
   *  appears. Records/delivers one notice to the lead; the lead model cannot
   *  approve requests (the user answers them on the Team page). */
  async onMemberWaitingApproval(sessionId: string, requestLabel: string): Promise<void> {
    const target = this.memberNoticeTarget(sessionId)
    if (!target) return
    this.deps.pushTeamEvents(target.rootId, [{
      kind: 'approval',
      member: target.name,
      summary: `teammate "${target.name}" is waiting for approval: ${clipSummary(requestLabel, 120)}`,
    }])
    const text = formatTeamApprovalNoticeText(target.name, requestLabel)
    await this.deliverAndRecord(target.rootId, {
      targetId: target.rootId,
      targetName: TEAM_LEAD_NAME,
      text,
      messageText: text,
      kind: 'notice',
      from: target.name,
    })
  }

  transferRoot(oldRootId: string, newRootId: string): Promise<void> {
    return this.transferRootLocked(oldRootId, newRootId)
  }

  private async transferRootLocked(oldRootId: string, newRootId: string): Promise<void> {
    if (oldRootId === newRootId) return
    // Bump the old root epoch so in-flight appends for the old root cannot
    // resurrect afterwards; then re-key pending inboxes.
    this.runtime.rootEpochs.set(oldRootId, (this.runtime.rootEpochs.get(oldRootId) ?? 0) + 1)
    for (const [targetId, items] of [...this.pendingDeliveries]) {
      if (!items.some((item) => item.rootId === oldRootId)) continue
      const rewritten = items.map((item) => (
        item.rootId === oldRootId ? { ...item, rootId: newRootId } : item
      ))
      if (targetId === oldRootId) {
        // Deliveries queued for the old lead session cannot be delivered after
        // it is detached; drop them from the inbox and mark their records
        // failed on the migrated store.
        const migrated = rewritten.filter((item) => item.rootId === newRootId)
        const others = rewritten.filter((item) => item.rootId !== newRootId)
        this.runtime.deliveryEpochs.set(targetId, (this.runtime.deliveryEpochs.get(targetId) ?? 0) + 1)
        if (others.length > 0) this.pendingDeliveries.set(targetId, others)
        else this.pendingDeliveries.delete(targetId)
        if (migrated.length > 0) {
          try {
            await this.markPendingFailed(migrated, 'team root migrated')
          } catch (err) {
            log.warn(`[team ${newRootId}] failing queued deliveries for the old lead failed: ${errorMessage(err)}`)
          }
        }
      } else {
        this.pendingDeliveries.set(targetId, rewritten)
      }
    }
    for (const [sessionId, root] of [...this.runtime.memberReportedToLead]) {
      if (root === oldRootId) this.runtime.memberReportedToLead.set(sessionId, newRootId)
    }
  }

  /** True when this target has queued deliveries waiting for an idle boundary. */
  hasPendingDeliveries(targetId: string): boolean {
    return (this.pendingDeliveries.get(targetId)?.length ?? 0) > 0
  }

  dispose(): void {
    if (this.pendingDeliveries.size > 0) {
      const count = [...this.pendingDeliveries.values()].reduce((sum, items) => sum + items.length, 0)
      log.warn(`[team] dispose dropped ${count} queued delivery item(s) from ${this.pendingDeliveries.size} inbox(es)`)
    }
    this.pendingDeliveries.clear()
    // Keep the epochs monotonic and mark the service disposed: an in-flight
    // buffered append must still fail its epoch/disposed check after dispose
    // rather than resurrecting an inbox.
    this.runtime.disposed = true
    this.runtime.memberReportedToLead.clear()
  }

}

