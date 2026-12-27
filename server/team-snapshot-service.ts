// TeamSnapshotService — snapshot builds, subscriptions, cross-host poller, wait events and stale reminders.
//
// Collaborators share TeamRuntime; side-effectful delivery goes through an
// injected callback so the snapshot service never imports SessionManager or
// the team delivery collaborator.

import { TEAM_BOARD_NAME, TEAM_LEAD_NAME, TEAM_STALE_AFTER_MS, TEAM_WAIT_RETURN_MAX, TEAM_WAIT_RING_MAX, TEAM_WAIT_TIMEOUT_DEFAULT_MS, TEAM_WAIT_TIMEOUT_MAX_MS, deriveTeamTaskStale, formatTeamStaleTasksNoticeText, isTeamMemberActiveForStale, isTeamWaitEventKind, normalizeTeamWriteScopesMode } from '../shared/team.js'
import type { TeamSnapshot, TeamStaleNoticeItem, TeamWaitEvent, TeamWaitEventKind, TeamWaitInput, TeamWaitResult } from '../shared/team.js'
import { createAsyncSubscription } from './async-subscription.js'
import type { AsyncSubscription } from './async-subscription.js'
import { diffTeamSnapshots } from './team-board.js'
import type { TeamBoardEventDraft } from './team-board.js'
import { TeamRuntime, errorMessage } from './team-core.js'
import type { TeamDeliverRecordInput, TeamDeliverRecordResult, TeamSettingsCache, TeamWaitState, TeamWaitWaiter } from './team-core.js'
import { TeamError } from './team-error.js'
import type { TeamRecord } from './team-store.js'
import { createLogger } from './log.js'

const log = createLogger('team')


export const DEFAULT_POLL_MS = 2_000
export const DEFAULT_STALE_SCAN_MS = 60_000

export interface TeamSnapshotDeps {
  deliverAndRecord: (rootId: string, input: TeamDeliverRecordInput) => Promise<TeamDeliverRecordResult>
}

export interface TeamSnapshotOptions {
  /** Cross-host snapshot poll interval in milliseconds (default 2s). Only
   *  roots with an active `team-subscribe` (or a waiting `team_wait`) are
   *  polled. */
  pollMs?: number
  /** Stale reminder scan interval in milliseconds (default 60s). */
  staleScanMs?: number
  /** Stale threshold override for tests (default 15 minutes). */
  staleAfterMs?: number
  deps: TeamSnapshotDeps
}

export class TeamSnapshotService {
  private readonly runtime: TeamRuntime
  private readonly deps: TeamSnapshotDeps
  private readonly pollMs: number
  private readonly staleScanMs: number
  private readonly staleAfterMs: number
  private readonly subs = new Map<string, Set<AsyncSubscription<TeamSnapshot>>>()
  /** Per-root wait-event rings and active waiters (Phase C-1). */
  private readonly waitStates = new Map<string, TeamWaitState>()
  /** Roots whose persisted `staleReminders` is on (drives the stale timer). */
  private readonly staleRoots = new Set<string>()
  /** Per-root dedupe keys `${taskId}:${revision}:${reason}` already reminded. */
  private readonly staleReminded = new Map<string, Set<string>>()
  private staleTimer: ReturnType<typeof setInterval> | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private pollRunning = false

  constructor(runtime: TeamRuntime, opts: TeamSnapshotOptions) {
    this.runtime = runtime
    this.deps = opts.deps
    this.pollMs = opts.pollMs ?? DEFAULT_POLL_MS
    this.staleScanMs = opts.staleScanMs ?? DEFAULT_STALE_SCAN_MS
    this.staleAfterMs = opts.staleAfterMs ?? TEAM_STALE_AFTER_MS
  }


  /** Keep stale-reminder timer state in sync with the runtime settings cache. */
  applySettingsTracking(rootId: string, next: TeamSettingsCache): void {
    if (next.staleReminders) {
      this.staleRoots.add(rootId)
      this.ensureStaleTimer()
    } else {
      this.staleRoots.delete(rootId)
      // Turning reminders off resets the in-process dedupe so a later re-enable
      // reminds again about still-stale tasks.
      this.staleReminded.delete(rootId)
      this.stopStaleTimerIfIdle()
    }
  }
  private ensureStaleTimer(): void {
    if (this.runtime.disposed || this.staleTimer || this.staleRoots.size === 0) return
    this.staleTimer = setInterval(() => {
      void this.scanStale().catch((err) => {
        log.warn(`[team] stale scan failed: ${errorMessage(err)}`)
      })
    }, this.staleScanMs)
    this.staleTimer.unref?.()
  }

  private stopStaleTimerIfIdle(): void {
    if (this.staleTimer && this.staleRoots.size === 0) {
      clearInterval(this.staleTimer)
      this.staleTimer = null
    }
  }

  /** Stop stale scanning for a root (disabled team / unreadable store) until a
   *  later successful read re-notes the settings; the dedupe set is kept so a
   *  transient error cannot produce a duplicate reminder. */
  private untrackStaleRoot(rootId: string): void {
    this.staleRoots.delete(rootId)
    this.stopStaleTimerIfIdle()
  }

  // ── snapshots / subscriptions ────────────────────────────────────

  private emptySnapshot(rootId: string, enabled: boolean, failure?: string): TeamSnapshot {
    return {
      rootId,
      rev: 0,
      enabled,
      writeScopesMode: 'advisory',
      autoClaim: false,
      staleReminders: false,
      tasks: [],
      messages: [],
      ...(failure !== undefined ? { failure } : {}),
    }
  }

  async buildSnapshot(rootId: string): Promise<TeamSnapshot> {
    const enabled = this.runtime.host.isTeamEnabled(rootId)
    try {
      const record = await this.runtime.store.read(rootId)
      this.runtime.noteSettings(rootId, record)
      if (!record) return this.emptySnapshot(rootId, enabled)
      return {
        rootId,
        rev: record.rev,
        enabled,
        writeScopesMode: normalizeTeamWriteScopesMode(record.writeScopesMode),
        autoClaim: record.autoClaim === true,
        staleReminders: record.staleReminders === true,
        tasks: record.tasks.filter((t) => t.deletedAt === undefined),
        messages: record.messages,
        ...(record.shutdownRequests && record.shutdownRequests.length > 0
          ? { shutdownRequests: record.shutdownRequests }
          : {}),
        ...(record.permissionRequests && record.permissionRequests.length > 0
          ? { permissionRequests: record.permissionRequests }
          : {}),
      }
    } catch (err) {
      const message = this.runtime.mapStoreError(err).message
      return this.emptySnapshot(rootId, enabled, message)
    }
  }

  /** Snapshot addressed by any session id in the team (lead or member). A
   *  plain session without a team binding yields an empty, disabled snapshot
   *  addressed by its own id. */
  async snapshotForSession(sessionId: string): Promise<TeamSnapshot> {
    const state = this.runtime.host.sessionState(sessionId)
    if (!state) throw new TeamError('TEAM_SESSION_NOT_FOUND', `session ${sessionId} not found`, 404)
    const rootId = state.teamRootId ?? state.id
    return this.buildSnapshot(rootId)
  }

  async broadcastSnapshot(rootId: string): Promise<TeamSnapshot> {
    const snapshot = await this.buildSnapshot(rootId)
    this.pushSnapshot(rootId, snapshot)
    return snapshot
  }

  private pushSnapshot(rootId: string, snapshot: TeamSnapshot): void {
    // Derive wait events for every snapshot change even when this host has no
    // WS subscriber for the root: team_wait may be waiting without a Team page.
    this.recordSnapshotEvents(rootId, snapshot)
    const subs = this.subs.get(rootId)
    if (!subs) return
    for (const sub of [...subs]) {
      if (sub.closed) {
        subs.delete(sub)
        continue
      }
      sub.push(snapshot)
    }
    if (subs.size === 0) {
      this.subs.delete(rootId)
      this.stopPollerIfIdle()
    }
  }

  /** Roots that need the cross-host poller: any live WS subscription or any
   *  pending team_wait. */
  private hasPollingRoots(): boolean {
    if (this.subs.size > 0) return true
    for (const state of this.waitStates.values()) {
      if (state.waiters.size > 0) return true
    }
    return false
  }

  /** Start the cross-host poller once there is at least one subscription or
   *  active team_wait waiter. */
  private ensurePoller(): void {
    if (this.pollTimer || this.runtime.disposed || !this.hasPollingRoots()) return
    this.pollTimer = setInterval(() => {
      void this.pollOnce().catch((err) => {
        log.warn(`[team] cross-host snapshot poll failed: ${errorMessage(err)}`)
      })
    }, this.pollMs)
    this.pollTimer.unref?.()
  }

  private stopPollerIfIdle(): void {
    if (this.pollTimer && !this.hasPollingRoots()) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  /** Poll the subscribed / waiting roots once: when another host changed or
   *  deleted the on-disk team file, invalidate the store cache and push a
   *  fresh complete snapshot. Local mutations already update the cache
   *  revision, so their broadcasts are not duplicated here. Public for tests
   *  and host shutdown seams. */
  async pollOnce(): Promise<void> {
    if (this.pollRunning) return
    this.pollRunning = true
    try {
      const roots = new Set<string>(this.subs.keys())
      for (const [rootId, state] of this.waitStates) {
        if (state.waiters.size > 0) roots.add(rootId)
      }
      const stillWatched = (rootId: string): boolean =>
        this.subs.has(rootId) || (this.waitStates.get(rootId)?.waiters.size ?? 0) > 0
      for (const rootId of roots) {
        if (!stillWatched(rootId)) continue
        let probe: { changed: boolean; exists: boolean }
        try {
          probe = await this.runtime.store.refreshIfStale(rootId)
        } catch {
          // A stat/read probe failure still deserves a visible snapshot: let
          // buildSnapshot surface the failure/corrupt state below.
          probe = { changed: true, exists: true }
        }
        if (!probe.changed) continue
        if (!stillWatched(rootId)) continue
        if (!probe.exists) {
          // The team file was deleted by another host (root deletion).
          // Broadcast an empty snapshot and reset the cached mode to advisory;
          // a later recreated file re-seeds both.
          this.runtime.noteSettings(rootId, null)
          this.pushSnapshot(rootId, this.emptySnapshot(rootId, false))
          continue
        }
        // refreshIfStale already dropped the stale cache entry; buildSnapshot
        // now reloads from disk under the lock.
        const snapshot = await this.buildSnapshot(rootId)
        this.pushSnapshot(rootId, snapshot)
      }
    } finally {
      this.pollRunning = false
    }
  }

  // ── wait events / team_wait (Phase C-1) ──────────────────────────

  /** Record snapshot diffs into the root's wait ring. The first snapshot for a
   *  root only establishes the baseline (no events). */
  private recordSnapshotEvents(rootId: string, next: TeamSnapshot): void {
    const state = this.waitStates.get(rootId)
    if (!state) return
    if (state.lastSnapshot) {
      const drafts = diffTeamSnapshots(state.lastSnapshot, next, state.lastMessageSeq)
      if (drafts.length > 0) this.pushTeamEvents(rootId, drafts)
    }
    state.lastSnapshot = { ...next, messages: [] }
    state.lastMessageSeq = next.messages.reduce((max, message) => Math.max(max, message.seq), 0)
  }

  /** Append events to the root's bounded ring (seq starts at 1) and resolve
   *  every matching waiter with the newly appended slice. */
  pushTeamEvents(rootId: string, drafts: readonly TeamBoardEventDraft[]): void {
    if (drafts.length === 0) return
    const state = this.waitStates.get(rootId)
    if (!state) return
    const at = Date.now()
    const appended: TeamWaitEvent[] = drafts.map((draft) => ({ ...draft, seq: ++state.seq, at }))
    state.events.push(...appended)
    if (state.events.length > TEAM_WAIT_RING_MAX) {
      state.events.splice(0, state.events.length - TEAM_WAIT_RING_MAX)
    }
    for (const waiter of [...state.waiters]) {
      if (waiter.settled) continue
      const matched = appended.filter((event) => this.waitFilterMatches(waiter, event))
      if (matched.length === 0) continue
      waiter.matched.push(...matched)
      this.finishWaiter(waiter, state, 'event')
    }
  }

  private waitFilterMatches(
    filter: { kinds?: Set<TeamWaitEventKind>; taskId?: string },
    event: TeamWaitEvent,
  ): boolean {
    if (filter.kinds && !filter.kinds.has(event.kind)) return false
    if (filter.taskId !== undefined && event.taskId !== filter.taskId) return false
    return true
  }

  private finishWaiter(waiter: TeamWaitWaiter, state: TeamWaitState, status: 'event' | 'timeout' | 'aborted'): void {
    if (waiter.settled) return
    waiter.settled = true
    if (waiter.timer) clearTimeout(waiter.timer)
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort)
    state.waiters.delete(waiter)
    const elapsedMs = Math.max(0, Date.now() - waiter.startedAt)
    if (status === 'event') {
      const slice = waiter.matched.slice(0, TEAM_WAIT_RETURN_MAX)
      const last = slice[slice.length - 1]!
      waiter.resolve({
        status: 'event',
        elapsedMs,
        seq: last.seq,
        events: slice,
        truncated: waiter.evicted || waiter.matched.length > slice.length,
      })
    } else {
      waiter.resolve({ status, elapsedMs, seq: state.seq, events: [], truncated: waiter.evicted })
    }
    if (state.waiters.size === 0) this.stopPollerIfIdle()
  }

  private normalizeWaitInput(input: TeamWaitInput): {
    timeoutMs: number
    sinceSeq?: number
    kinds?: Set<TeamWaitEventKind>
    taskId?: string
  } {
    const raw = (input ?? {}) as TeamWaitInput
    let timeoutMs = TEAM_WAIT_TIMEOUT_DEFAULT_MS
    if (raw.timeoutMs !== undefined) {
      if (
        typeof raw.timeoutMs !== 'number'
        || !Number.isInteger(raw.timeoutMs)
        || raw.timeoutMs < 0
        || raw.timeoutMs > TEAM_WAIT_TIMEOUT_MAX_MS
      ) {
        throw new TeamError(
          'TEAM_WAIT_INVALID',
          `timeoutMs must be an integer between 0 and ${TEAM_WAIT_TIMEOUT_MAX_MS}`,
          400,
        )
      }
      timeoutMs = raw.timeoutMs
    }
    let sinceSeq: number | undefined
    if (raw.sinceSeq !== undefined) {
      if (typeof raw.sinceSeq !== 'number' || !Number.isInteger(raw.sinceSeq) || raw.sinceSeq < 0) {
        throw new TeamError('TEAM_WAIT_INVALID', 'sinceSeq must be a non-negative integer', 400)
      }
      sinceSeq = raw.sinceSeq
    }
    let kinds: Set<TeamWaitEventKind> | undefined
    if (raw.kinds !== undefined) {
      if (!Array.isArray(raw.kinds) || raw.kinds.some((kind) => !isTeamWaitEventKind(kind))) {
        throw new TeamError('TEAM_WAIT_INVALID', 'kinds contains an unknown team wait event kind', 400)
      }
      kinds = new Set(raw.kinds)
    }
    let taskId: string | undefined
    if (raw.taskId !== undefined) {
      if (typeof raw.taskId !== 'string' || !raw.taskId.trim()) {
        throw new TeamError('TEAM_WAIT_INVALID', 'taskId must be a non-empty string', 400)
      }
      taskId = raw.taskId.trim()
    }
    return {
      timeoutMs,
      ...(sinceSeq !== undefined ? { sinceSeq } : {}),
      ...(kinds ? { kinds } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
    }
  }

  /** Lead-only: wait for the next team event (task change, message, shutdown
   *  response, member settle, approval, stale reminder, settings) or timeout.
   *  Reads the store once up front to surface corrupt/busy, then never holds
   *  a lock while waiting. */
  async waitForTeam(callerId: string, input: TeamWaitInput, signal?: AbortSignal): Promise<TeamWaitResult> {
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
    const normalized = this.normalizeWaitInput(input)
    const startedAt = Date.now()
    const record = await this.runtime.readRecord(actor.rootId)
    let state = this.waitStates.get(actor.rootId)
    if (!state) {
      state = { seq: 0, events: [], waiters: new Set(), lastMessageSeq: 0 }
      this.waitStates.set(actor.rootId, state)
      const baseline = await this.buildSnapshot(actor.rootId)
      state.lastSnapshot = { ...baseline, messages: [] }
      state.lastMessageSeq = baseline.messages.reduce((max, message) => Math.max(max, message.seq), 0)
    }
    const oldestSeq = state.events.length > 0 ? state.events[0]!.seq : state.seq + 1
    const evicted = normalized.sinceSeq !== undefined && normalized.sinceSeq < oldestSeq - 1
    if (!record) {
      // No team file yet: nothing can be produced; return the empty timeout
      // shape immediately instead of hanging.
      return { status: 'timeout', elapsedMs: Date.now() - startedAt, seq: state.seq, events: [], truncated: evicted }
    }
    if (normalized.sinceSeq !== undefined) {
      const since = normalized.sinceSeq > state.seq ? state.seq : normalized.sinceSeq
      const matches = state.events.filter(
        (event) => event.seq > since && this.waitFilterMatches(normalized, event),
      )
      if (matches.length > 0) {
        const slice = matches.slice(0, TEAM_WAIT_RETURN_MAX)
        return {
          status: 'event',
          elapsedMs: Date.now() - startedAt,
          seq: slice[slice.length - 1]!.seq,
          events: slice,
          truncated: evicted || matches.length > slice.length,
        }
      }
    }
    if (signal?.aborted) {
      return { status: 'aborted', elapsedMs: Date.now() - startedAt, seq: state.seq, events: [], truncated: evicted }
    }
    if (normalized.timeoutMs === 0) {
      return { status: 'timeout', elapsedMs: Date.now() - startedAt, seq: state.seq, events: [], truncated: evicted }
    }
    const waitState = state
    return new Promise<TeamWaitResult>((resolve) => {
      const waiter: TeamWaitWaiter = {
        ...(normalized.kinds ? { kinds: normalized.kinds } : {}),
        ...(normalized.taskId !== undefined ? { taskId: normalized.taskId } : {}),
        matched: [],
        startedAt,
        resolve,
        settled: false,
        evicted,
      }
      waitState.waiters.add(waiter)
      this.ensurePoller()
      if (signal) {
        waiter.signal = signal
        waiter.onAbort = () => this.finishWaiter(waiter, waitState, 'aborted')
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      waiter.timer = setTimeout(() => this.finishWaiter(waiter, waitState, 'timeout'), normalized.timeoutMs)
      waiter.timer.unref?.()
    })
  }

  // ── stale scan / reminders (Phase C-1) ───────────────────────────

  /** Scan one root (or every root with staleReminders on): derive stale tasks,
   *  send ONE deduped board notice per newly-stale episode and push stale
   *  wait events. Never throws. */
  async scanStale(rootId?: string): Promise<void> {
    const roots = rootId !== undefined ? [rootId] : [...this.staleRoots]
    for (const root of roots) {
      try {
        if (!this.runtime.host.isTeamEnabled(root)) {
          // Disabled teams are paused/archived: stop tracking until a later
          // successful read re-notes the settings (no idle timer spin). The
          // dedupe set survives so re-enabling does not re-remind the same
          // revision.
          this.untrackStaleRoot(root)
          continue
        }
        let record: TeamRecord | null
        try {
          record = await this.runtime.readRecord(root)
        } catch (err) {
          log.warn(`[team ${root}] stale scan skipped (store error): ${errorMessage(err)}`)
          // Drop tracking until a later successful read re-notes the settings
          // (a corrupt/removed file must not keep the timer spinning), keeping
          // the dedupe set so a transient read error cannot re-notify.
          this.untrackStaleRoot(root)
          continue
        }
        if (!record || record.staleReminders !== true) continue
        const members = this.runtime.host.listMembers(root)
        const activeByMemberId = new Map<string, boolean>()
        for (const member of members) {
          const state = this.runtime.host.sessionState(member.id)
          activeByMemberId.set(member.id, state ? isTeamMemberActiveForStale(state) : false)
        }
        const membersByName = new Map(members.map((member) => [member.name, member] as const))
        const now = Date.now()
        const previous = this.staleReminded.get(root) ?? new Set<string>()
        const nextKeys = new Set<string>()
        const newlyStale: TeamStaleNoticeItem[] = []
        for (const task of record.tasks) {
          if (task.deletedAt !== undefined) continue
          let ownerActive = false
          if (task.owner !== undefined && task.owner !== TEAM_LEAD_NAME) {
            const member = membersByName.get(task.owner)
            ownerActive = member ? (activeByMemberId.get(member.id) ?? false) : false
          }
          const stale = deriveTeamTaskStale(task, ownerActive, now, this.staleAfterMs)
          if (!stale) continue
          const key = `${task.id}:${task.revision}:${stale.reason}`
          nextKeys.add(key)
          if (!previous.has(key)) newlyStale.push({ task, stale })
        }
        // Rebuild the dedupe set: keys for no-longer-stale tasks drop out and
        // a task revision change naturally yields a fresh key. Only tasks the
        // lead actually received a reminder for are recorded, so a transient
        // non-delivery retries on the next scan.
        const stillReminded = new Set<string>()
        for (const key of nextKeys) if (previous.has(key)) stillReminded.add(key)
        if (newlyStale.length === 0) {
          this.staleReminded.set(root, stillReminded)
          continue
        }
        const leadState = this.runtime.host.sessionState(root)
        const leadCanReceive = leadState !== undefined
          && leadState.terminated !== true
          && leadState.slept !== true
          && leadState.hostedElsewhere !== true
        if (!leadCanReceive) {
          // No reminder can reach the lead right now (asleep / ended / held by
          // another host): keep the tasks unnotified and retry on a later scan.
          this.staleReminded.set(root, stillReminded)
          continue
        }
        const text = formatTeamStaleTasksNoticeText(newlyStale)
        let delivered = false
        try {
          const result = await this.deps.deliverAndRecord(root, {
            targetId: root,
            targetName: TEAM_LEAD_NAME,
            kind: 'notice',
            from: TEAM_BOARD_NAME,
            text,
            messageText: text,
          })
          delivered = result.ok
        } catch (err) {
          log.warn(`[team ${root}] stale reminder delivery failed: ${errorMessage(err)}`)
        }
        if (delivered) {
          for (const key of nextKeys) {
            if (!previous.has(key)) stillReminded.add(key)
          }
          this.pushTeamEvents(
            root,
            newlyStale.map(({ task, stale }) => ({
              kind: 'stale' as const,
              taskId: task.id,
              summary: `task "${task.subject}" (${task.id}) is stale (${stale.reason})`,
            })),
          )
        }
        this.staleReminded.set(root, stillReminded)
      } catch (err) {
        log.warn(`[team ${root}] stale scan failed: ${errorMessage(err)}`)
      }
    }
  }

  private dropSub(rootId: string, set: Set<AsyncSubscription<TeamSnapshot>>, sub: AsyncSubscription<TeamSnapshot>): void {
    set.delete(sub)
    if (set.size === 0 && this.subs.get(rootId) === set) this.subs.delete(rootId)
    this.stopPollerIfIdle()
  }

  /** Subscribe a WS connection to one team's snapshot stream. The returned
   *  iterable carries every subsequent complete snapshot; the initial
   *  snapshot is returned alongside so the caller seeds it before pumping. */
  async subscribe(rootId: string): Promise<{
    iterable: AsyncIterable<TeamSnapshot>
    snapshot: TeamSnapshot
    unsubscribe: () => void
  }> {
    let subs = this.subs.get(rootId)
    if (!subs) {
      subs = new Set()
      this.subs.set(rootId, subs)
    }
    const set = subs
    const sub: AsyncSubscription<TeamSnapshot> = createAsyncSubscription<TeamSnapshot>(() => {
      this.dropSub(rootId, set, sub)
    })
    set.add(sub)
    const snapshot = await this.buildSnapshot(rootId)
    if (set.size > 0) this.ensurePoller()
    return {
      iterable: sub.iterable,
      snapshot,
      unsubscribe: () => {
        sub.end()
        this.dropSub(rootId, set, sub)
      },
    }
  }

  // ── lifecycle / root transfer helpers ──────────────────────────

  /** Narrow test seams for existing TeamService private-field assertions. */
  get waitStatesForTest(): Map<string, TeamWaitState> {
    return this.waitStates
  }

  get pollTimerForTest(): ReturnType<typeof setInterval> | null {
    return this.pollTimer
  }

  get staleTimerForTest(): ReturnType<typeof setInterval> | null {
    return this.staleTimer
  }

  get staleRootsForTest(): Set<string> {
    return this.staleRoots
  }

  /** Drop every snapshot-owned resource for a root (root deletion). */
  dropRoot(rootId: string): void {
    const subs = this.subs.get(rootId)
    if (subs) {
      this.subs.delete(rootId)
      for (const sub of subs) sub.end()
    }
    this.stopPollerIfIdle()
    const waitState = this.waitStates.get(rootId)
    if (waitState) {
      for (const waiter of [...waitState.waiters]) this.finishWaiter(waiter, waitState, 'aborted')
      this.waitStates.delete(rootId)
    }
    this.staleRoots.delete(rootId)
    this.staleReminded.delete(rootId)
    this.stopStaleTimerIfIdle()
  }

  /** Move snapshot-owned in-memory state during a lead /clear migration. */
  transferRoot(oldRootId: string, newRootId: string): void {
    if (oldRootId === newRootId) return
    // End the old root's subscriptions; the new root has none yet and seeds on
    // subscribe.
    const subs = this.subs.get(oldRootId)
    if (subs) {
      this.subs.delete(oldRootId)
      for (const sub of subs) sub.end()
    }
    this.stopPollerIfIdle()
    if (this.staleRoots.delete(oldRootId)) this.staleRoots.add(newRootId)
    const reminded = this.staleReminded.get(oldRootId)
    this.staleReminded.delete(oldRootId)
    if (reminded !== undefined) this.staleReminded.set(newRootId, reminded)
    this.stopStaleTimerIfIdle()
    this.ensureStaleTimer()
    // Wait-event ring follows the team; waiters for the old lead session are
    // aborted (its binding is being detached) and the new root starts with the
    // migrated seq/events so `sinceSeq` continues seamlessly.
    const waitState = this.waitStates.get(oldRootId)
    if (waitState) {
      for (const waiter of [...waitState.waiters]) this.finishWaiter(waiter, waitState, 'aborted')
      this.waitStates.delete(oldRootId)
      waitState.lastSnapshot = undefined
      this.waitStates.set(newRootId, waitState)
    }
  }

  /** Stop the cross-host poller and end every live subscription. Called from
   *  SessionManager.shutdown(); subscriptions end so their async iterators
   *  resolve instead of hanging during teardown. */
  dispose(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.staleTimer) {
      clearInterval(this.staleTimer)
      this.staleTimer = null
    }
    for (const subs of this.subs.values()) {
      for (const sub of subs) sub.end()
    }
    this.subs.clear()
    for (const [rootId, state] of [...this.waitStates]) {
      for (const waiter of [...state.waiters]) this.finishWaiter(waiter, state, 'aborted')
      this.waitStates.delete(rootId)
    }
    this.staleRoots.clear()
    this.staleReminded.clear()
  }

}

