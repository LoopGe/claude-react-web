// Per-session subscription + signal-broadcast plumbing: context usage,
// prompt suggestions, tasks, git status, message status, recap, slash
// command changes, hook runs, and session-cleared signals.
//
// Extracted from session-manager.ts for modularity. Every method here only
// touches a session's own Set<Pushable<T>> subscriber fields (or a small
// mirrored snapshot field like `lastContextUsage`/`recap`/`tasks`/`hookRuns`)
// — none of it depends on any other SessionManager state, so the whole
// family lifts out with a single dependency: the live sessions map.
//
// SessionEventBroadcaster owns:
//   - subscribeContextUsage / subscribePromptSuggestion / subscribeTasks /
//     subscribeGitStatus / subscribeTaskList / subscribeMessageStatus /
//     subscribeSessionRecap / subscribeCommandChanges / subscribeHookRuns /
//     subscribeSessionCleared
//   - recordHookRun / broadcastCommandsChanged / broadcastGitStatusChanged /
//     broadcastTaskListChanged / broadcastSessionCleared
//   - The shared subscribePushableSet helper backing all of the above
//
// SessionManager retains:
//   - Thin proxy methods (same names) so it keeps satisfying the
//     `SessionBroadcaster` interface (session-types.ts) structurally — `this`
//     is still handed to ws.ts / git-broadcast.ts / PumpDeps.broadcaster as
//     before, and `vi.spyOn(sm, 'broadcastGitStatusChanged')` in tests still
//     works since the method lives on the SessionManager instance.

import type { Session } from './session-types.js'
import type { SessionRecap } from './session-types.js'
import type { WsMessageConsumed, WsMessageSteered, WsMessageQueued, WsMessagesWithdrawn, WsMessagesEvicted, WsTurnChanges, WsGitSnapshot, WsTasklistSnapshot } from './ws-protocol.js'
import type { HookRunRecord, HookRuntimeEvent } from '../shared/hooks.js'
import type { SessionStats } from '../shared/session-stats.js'
import { projectTasksSnapshot, type TaskRecordUi } from '../shared/tasks.js'
import type { Pushable } from './pushable.js'
import { createPushable } from './pushable.js'
import { createLogger } from './log.js'
import { metrics } from './metrics.js'
import { getGitSnapshot, type GitSnapshotPayload } from './git.js'
import { deriveTaskListForSession, type TasklistSource } from './tasklist-state.js'

const log = createLogger('git-snapshot')
const tlog = createLogger('tasklist')

/** The three lists that make up one pushed git snapshot (defined next to
 *  its producer in git.ts; re-exported for the existing importers). */
export type { GitSnapshotPayload }

const taskSnapshotRevisions = new WeakMap<TaskRecordUi[], number>()

export function taskSnapshotRevision(snapshot: TaskRecordUi[]): number | undefined {
  return taskSnapshotRevisions.get(snapshot)
}

/** Single fan-out boundary for task rosters. Canonical records stay in the
 *  session map; subscribers only ever receive the bounded projection. */
export function broadcastTasksSnapshot(session: Session): void {
  if (session.runtime.channels.taskSubscribers.size === 0) return
  const snapshot = projectTasksSnapshot(Array.from(session.runtime.tasks.tasks.values()))
  session.runtime.tasks.revision = (session.runtime.tasks.revision ?? 0) + 1
  taskSnapshotRevisions.set(snapshot, session.runtime.tasks.revision)
  for (const sub of session.runtime.channels.taskSubscribers) {
    try { sub.push(snapshot) } catch { /* subscriber dead — skip */ }
  }
}

/** Per-repoGroup snapshot sequencing. Every compute takes `seq = ++seq`
 *  when it STARTS; its result is applied (cached + pushed) only when
 *  `seq > appliedSeq`, so a slow compute that started earlier can never
 *  overwrite a newer frame or the seed cache. Auto (debounced) computes
 *  run one at a time: a trigger while one is `inFlight` only sets `dirty`
 *  (remembering the latest trigger as `dirtyOrigin`), and the finishing
 *  compute re-triggers once — N triggers during a compute collapse into
 *  one recompute that observes all of them. */
interface GitGroupState {
  seq: number
  appliedSeq: number
  inFlight: boolean
  dirty: boolean
  dirtyOrigin: string | null
}

/** Fan-out group key: spawn-captured work-tree top level, falling back to
 *  cwd string equality for non-repo sessions and pre-upgrade metas. The
 *  `?? s.id` last resort keeps cwd-less sessions in their own group. */
function gitGroupKey(s: Session): string {
  return s.meta.repoRoot ?? s.meta.cwd ?? s.meta.id
}

export class SessionEventBroadcaster {
  constructor(
    private sessions: Map<string, Session>,
    /** Current transcript generation — stamped on the withdrawal-window seed
     *  frame (spec §8.3) so a reconnecting tab can generation-guard it. */
    private transcriptGenerationOf?: (id: string) => number | undefined,
    /** Pending queued-not-published prompts as `message-queued` frames — seeded
     *  to a fresh msgstat subscriber so a tab reconnecting/reloading during the
     *  queue window recovers the pending bubble (the live frame is fired once). */
    private queuedFramesOf?: (id: string) => WsMessageQueued[],
    /** Provider transcript source for the tasklist derive (manager-resolved
     *  via AgentProvider.tasklistSource, live or dormant meta) — undefined
     *  when the provider has no such log. Keeps the live WS
     *  snapshot on the same provider-aware path as the HTTP tasklist read. */
    private tasklistSourceOf?: (id: string) => TasklistSource | undefined,
  ) {}

  /** AsyncIterable of context-usage snapshots for one session.
   *  Returns null if the session doesn't exist (caller should treat
   *  as "no context data available").
   *  Each subscriber gets its own pushable to avoid waiter overwrite
   *  when multiple tabs are connected to the same session. */
  subscribeContextUsage(id: string): { iterable: AsyncIterable<unknown>; snapshot?: import('./session-pump.js').LiteContextUsage | undefined; unsubscribe: () => void } | null {
    const s = this.sessions.get(id)
    if (!s) return null
    const sub = this.subscribePushableSet(s, s.runtime.channels.contextUsageSubscribers, 'ctx', 50)
    return { iterable: sub.iterable, snapshot: s.runtime.usage.lastContextUsage, unsubscribe: sub.unsubscribe }
  }

  /** AsyncIterable of whole-log session-statistics snapshots for one session.
   *  Mirrors subscribeContextUsage: `snapshot` is the last pushed value so a
   *  fresh subscriber paints immediately; `null` when the session is not live. */
  subscribeSessionStats(id: string): { iterable: AsyncIterable<SessionStats>; snapshot?: SessionStats | undefined; unsubscribe: () => void } | null {
    const s = this.sessions.get(id)
    if (!s) return null
    const sub = this.subscribePushableSet(s, s.runtime.channels.sessionStatsSubscribers, 'stats', 20)
    return { iterable: sub.iterable, snapshot: s.runtime.usage.lastSessionStats, unsubscribe: sub.unsubscribe }
  }

  /** AsyncIterable of prompt-suggestion batches for one session.
   *  Mirrors subscribeContextUsage. Returns null when the session is
   *  unknown. Each subscriber gets its own pushable. `snapshot` stays the
   *  FIRST candidate for older readers; `snapshotSuggestions` carries the
   *  whole batch when the fork offered more than one. */
  subscribePromptSuggestion(id: string): {
    iterable: AsyncIterable<unknown>
    snapshot?: string | null
    snapshotSuggestions?: string[] | null
    unsubscribe: () => void
  } | null {
    const s = this.sessions.get(id)
    if (!s) return null
    const sub = this.subscribePushableSet(s, s.runtime.channels.promptSuggestionSubscribers, 'psug', 10)
    return {
      iterable: sub.iterable,
      snapshot: s.runtime.transcript.lastPromptSuggestion,
      snapshotSuggestions: s.runtime.transcript.lastPromptSuggestions,
      unsubscribe: sub.unsubscribe,
    }
  }

  /** AsyncIterable of full task-list snapshots for one session. Mirrors
   *  subscribeContextUsage. The snapshot is ALWAYS present (empty array
   *  when no tasks) so a freshly subscribed tab can initialize its
   *  TasksPanel unconditionally. Returns null when the session is
   *  unknown. */
  subscribeTasks(id: string): { iterable: AsyncIterable<unknown>; snapshot: import('../shared/tasks.js').TaskRecordUi[]; revision: number; currentRevision: () => number; unsubscribe: () => void } | null {
    const s = this.sessions.get(id)
    if (!s) return null
    const sub = this.subscribePushableSet(s, s.runtime.channels.taskSubscribers, 'tasks', 1)
    const snapshot = projectTasksSnapshot(Array.from(s.runtime.tasks.tasks.values()))
    const revision = s.runtime.tasks.revision ?? 0
    taskSnapshotRevisions.set(snapshot, revision)
    return {
      iterable: sub.iterable, snapshot, revision,
      currentRevision: () => s.runtime.tasks.revision ?? 0, unsubscribe: sub.unsubscribe,
    }
  }

  /** AsyncIterable of full `git-snapshot` frames for one session. A fresh
   *  subscriber is seeded with the group's most recent frame (when one
   *  exists) before live frames flow — a newly opened tab paints instantly
   *  without an HTTP round-trip. maxDepth 5: frames are fat but idempotent
   *  and droppable — a dropped frame self-heals on the next mutation, and
   *  the shallow queue keeps memory bounded. Returns null when the session
   *  is unknown. */
  subscribeGitStatus(id: string): { iterable: AsyncIterable<WsGitSnapshot>; unsubscribe: () => void } | null {
    const s = this.sessions.get(id)
    if (!s) return null
    const cached = this.gitSnapshots.get(gitGroupKey(s))
    this.pruneGitSnapshots()
    return this.subscribePushableSet<WsGitSnapshot>(s, s.runtime.channels.gitStatusSubscribers as Set<Pushable<WsGitSnapshot>>, 'git', 5, () =>
      cached ? [cached] : [],
    )
  }

  /** AsyncIterable of `message-consumed` / `messages-withdrawn` /
   *  `messages-evicted` signal frames for one session. Mirrors
   *  subscribeGitStatus. A `message-consumed` frame carries the uuid +
   *  consumedAt of a user message the SDK has just read off the input queue,
   *  so the client can flip its bubble from "queued" to "consumed"; a
   *  `messages-withdrawn` frame lists the queued turns an interrupt with
   *  cancelQueued removed; a `messages-evicted` frame lists the transcript
   *  seqs tombstoned by a retraction (refusal fallback / resolved dialog).
   *  A small maxDepth is fine for consumed frames: the durable truth lives
   *  on the message object's `consumedAt` (replayed on reconnect), so a
   *  dropped live frame self-heals on the next replay. Withdrawals have no
   *  such replay mirror — the messages are GONE from the ring — so every
   *  new subscriber is seeded with the recorded withdrawal window instead.
   *  Evictions persist as sidecar tombstone rows, so a dropped evicted
   *  frame self-heals on any future cold rehydrate; live tabs rely on the
   *  frame (or the uuid-based refusal/dialog eviction) for the session. */
  subscribeMessageStatus(id: string): {
    iterable: AsyncIterable<WsMessageConsumed | WsMessageSteered | WsMessageQueued | WsMessagesWithdrawn | WsMessagesEvicted | WsTurnChanges>
    unsubscribe: () => void
  } | null {
    const s = this.sessions.get(id)
    if (!s) return null
    return this.subscribePushableSet(s, s.runtime.channels.messageStatusSubscribers, 'msgstat', 50, () => {
      // Queued-not-published prompts first (a reconnecting tab recovers its
      // pending bubbles), then the withdrawal window. Both have no replay
      // mirror — the queued prompt is unpublished, the withdrawn ones are gone.
      const queued = this.queuedFramesOf?.(id) ?? []
      const withdrawn = s.runtime.dispatch.withdrawnUuids.length > 0
        ? [{ kind: 'messages-withdrawn' as const, sessionId: id, uuids: [...s.runtime.dispatch.withdrawnUuids], generation: this.transcriptGenerationOf?.(id) ?? 0 }]
        : []
      return [...queued, ...withdrawn]
    })
  }

  /** AsyncIterable of recap-update events for one session. Returns the
   *  current recap snapshot alongside the iterable so a freshly-attached
   *  tab sees existing state without having to wait for the next
   *  transition. Null when the session is unknown. */
  subscribeSessionRecap(id: string): {
    iterable: AsyncIterable<unknown>
    snapshot: SessionRecap | undefined
    unsubscribe: () => void
  } | null {
    const s = this.sessions.get(id)
    if (!s) return null
    const sub = this.subscribePushableSet(s, s.runtime.channels.recapSubscribers, 'recap', 20)
    return {
      iterable: sub.iterable,
      snapshot: s.runtime.transcript.recap,
      unsubscribe: sub.unsubscribe,
    }
  }

  subscribeCommandChanges(id: string): { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null {
    const s = this.sessions.get(id)
    if (!s) return null
    return this.subscribePushableSet(s, s.runtime.channels.commandSubscribers, 'cmds', 20)
  }

  subscribeHookRuns(id: string): {
    iterable: AsyncIterable<HookRuntimeEvent>
    snapshot: HookRunRecord[]
    unsubscribe: () => void
  } | null {
    const s = this.sessions.get(id)
    if (!s) return null
    const sub = this.subscribePushableSet<HookRuntimeEvent>(s, s.runtime.channels.hookRunSubscribers, 'hooks', 100)
    return { iterable: sub.iterable, snapshot: s.runtime.transcript.hookRuns.slice(), unsubscribe: sub.unsubscribe }
  }

  recordHookRun(id: string, event: HookRuntimeEvent): void {
    const s = this.sessions.get(id)
    if (!s) return
    const idx = s.runtime.transcript.hookRuns.findIndex((run) => run.id === event.run.id)
    if (idx >= 0) s.runtime.transcript.hookRuns[idx] = event.run
    else s.runtime.transcript.hookRuns.push(event.run)
    while (s.runtime.transcript.hookRuns.length > 100) s.runtime.transcript.hookRuns.shift()
    for (const sub of s.runtime.channels.hookRunSubscribers) {
      try { sub.push(event) } catch { /* subscriber dead - skip */ }
    }
  }

  broadcastCommandsChanged(id: string, commands: unknown[]): void {
    const s = this.sessions.get(id)
    if (!s || s.runtime.channels.commandSubscribers.size === 0) return
    const payload = { commands }
    for (const sub of s.runtime.channels.commandSubscribers) {
      try { sub.push(payload) } catch { /* subscriber dead - skip */ }
    }
  }

  /** AsyncIterable of `session-cleared` signal frames for one session.
   *  Mirrors subscribeGitStatus; returns null when the session is unknown.
   *  Small maxDepth — a clear is a rare, idempotent event and the durable
   *  truth (the truncated history ring) is replayed on reconnect, so a
   *  dropped live frame self-heals. */
  subscribeSessionCleared(id: string): { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null {
    const s = this.sessions.get(id)
    if (!s) return null
    return this.subscribePushableSet(s, s.runtime.channels.sessionClearedSubscribers, 'cleared', 10)
  }

  /** Broadcast a `session-cleared` signal to every subscriber of the given
   *  session. No-op when the session is unknown or has no subscribers.
   *  Signal-only (bare sessionId) — the client resets its transcript store
   *  and drops its local cache in response. Called by the pump after a
   *  `/clear`-triggered context reset is confirmed (and the history ring
   *  has already been truncated). */
  broadcastSessionCleared(id: string, clearedGeneration?: number): void {
    // /clear restarts the CLI transcript, so the next tasklist derive
    // legitimately regresses to rev 0 — drop the cached seed or the
    // rev-regression guard in emitTasklistSnapshot would pin the
    // pre-clear checklist against it.
    this.tasklistSnapshots.delete(id)
    const s = this.sessions.get(id)
    if (!s) return
    if (s.runtime.channels.sessionClearedSubscribers.size === 0) return
    const frame = { kind: 'session-cleared' as const, sessionId: id, clearedGeneration }
    for (const sub of s.runtime.channels.sessionClearedSubscribers) {
      try { sub.push(frame) } catch { /* subscriber dead — skip */ }
    }
  }

  /** Most recent pushed snapshot per group key — seeds fresh subscribers
   *  (mirrors subscribeTasks' snapshot pattern, but via the pushable seed
   *  callback so ws.ts needs no special case). Pruned lazily: a key with
   *  no live session is dropped on the next emit or subscribe. */
  private gitSnapshots = new Map<string, WsGitSnapshot>()

  /** Compute (or adopt from opts) the group's git snapshot, cache it for
   *  subscriber seeding, and push a `git-snapshot` frame to every session
   *  sharing the trigger's group key — not just the trigger's own
   *  subscribers. Two sessions on the same repo therefore stay in sync:
   *  Claude's edits in A refresh B's chip/panel, and a commit in B's
   *  GitPanel refreshes A.
   *
   *  Fire-and-forget by design (call sites are sync): the async compute
   *  runs detached, failures log a warning and push nothing — clients
   *  keep their last known state and the next mutation retries. Write
   *  routes pass `opts.snapshot` with whatever they already computed
   *  (status for stage/commit, +branches for checkout, +stashes for
   *  stash ops); missing fields are computed here so a field is never
   *  git-spawned twice in one broadcast.
   *
   *  Ordering (see GitGroupState): a write (`opts.snapshot`) computes
   *  immediately and bumps the group's seq, so an auto compute already in
   *  flight lands stale and is dropped; auto triggers never run two
   *  computes at once for a group — extra triggers mark it dirty and the
   *  running compute re-triggers once when it finishes. */
  broadcastGitStatusChanged(id: string, opts?: { snapshot?: Partial<GitSnapshotPayload> }): void {
    const s = this.sessions.get(id)
    if (!s || !s.meta.cwd) return
    const key = gitGroupKey(s)
    const st = this.gitGroupStateFor(key)
    const onError = (err: unknown): void => {
      log.warn(`git snapshot compute failed session=${id}: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (opts?.snapshot) {
      void this.emitGitSnapshot(s, key, st, ++st.seq, opts.snapshot).catch(onError)
      return
    }
    if (st.inFlight) {
      st.dirty = true
      st.dirtyOrigin = id
      return
    }
    st.inFlight = true
    void this.emitGitSnapshot(s, key, st, ++st.seq)
      .catch(onError)
      .finally(() => {
        st.inFlight = false
        if (!st.dirty) return
        // The session that set `dirty` may have unloaded mid-compute; its
        // peers still need the recompute, so fall back to any live member
        // of the group (the same origin-yield as cancelGitBroadcast).
        const origin = this.liveGitGroupMember(key, st.dirtyOrigin ?? id)
        st.dirty = false
        st.dirtyOrigin = null
        if (origin) this.broadcastGitStatusChanged(origin)
      })
  }

  /** `preferId` when it is still a live member of group `key`, else any
   *  live member with a cwd, else null. */
  private liveGitGroupMember(key: string, preferId: string): string | null {
    const preferred = this.sessions.get(preferId)
    if (preferred?.meta.cwd && gitGroupKey(preferred) === key) return preferId
    for (const other of this.sessions.values()) {
      if (other.meta.cwd && gitGroupKey(other) === key) return other.meta.id
    }
    return null
  }

  /** Sequencing state per group key; pruned with the seed cache. */
  private gitGroupStates = new Map<string, GitGroupState>()

  private gitGroupStateFor(key: string): GitGroupState {
    let st = this.gitGroupStates.get(key)
    if (!st) {
      st = { seq: 0, appliedSeq: 0, inFlight: false, dirty: false, dirtyOrigin: null }
      this.gitGroupStates.set(key, st)
    }
    return st
  }

  private async emitGitSnapshot(
    s: Session,
    key: string,
    st: GitGroupState,
    seq: number,
    partial?: Partial<GitSnapshotPayload>,
  ): Promise<void> {
    const cwd = s.meta.cwd!
    const { status, branches, stashes } = await getGitSnapshot(cwd, partial)
    // Stale: a compute that started later already applied (or the group
    // was pruned while this one ran — its state object is no longer the
    // live one). Drop it rather than regress subscribers and the seed.
    if (this.gitGroupStates.get(key) !== st || seq <= st.appliedSeq) {
      log.debug(`drop stale git snapshot key=${key} seq=${seq} applied=${st.appliedSeq}`)
      return
    }
    st.appliedSeq = seq
    const frame: WsGitSnapshot = { kind: 'git-snapshot', sessionId: s.meta.id, cwd, repoRoot: key, status, branches, stashes }
    this.gitSnapshots.set(key, frame)
    this.pruneGitSnapshots()
    for (const other of this.sessions.values()) {
      if (gitGroupKey(other) !== key) continue
      for (const sub of other.runtime.channels.gitStatusSubscribers) {
        try { sub.push(frame) } catch { /* subscriber dead - skip */ }
      }
    }
  }

  /** Drop seed entries and sequencing state whose group no longer has a
   *  live session (an in-flight compute for such a group then lands stale
   *  and is dropped). Cheap
   *  (few keys); called after every emit and on subscribe. */
  private pruneGitSnapshots(): void {
    if (this.gitSnapshots.size === 0 && this.gitGroupStates.size === 0) return
    const live = new Set<string>()
    for (const s of this.sessions.values()) live.add(gitGroupKey(s))
    for (const k of this.gitSnapshots.keys()) {
      if (!live.has(k)) this.gitSnapshots.delete(k)
    }
    for (const k of this.gitGroupStates.keys()) {
      if (!live.has(k)) this.gitGroupStates.delete(k)
    }
  }

  /** The group key of one session, or null when unknown. Consumed by
   *  git-broadcast's per-group debounce. */
  gitGroupKeyOf(sessionId: string): string | null {
    const s = this.sessions.get(sessionId)
    return s ? gitGroupKey(s) : null
  }

  /** Another live session sharing this session's group key, or null when
   *  this is the only member. Consumed by cancelGitBroadcast: an unload
   *  must not kill a pending debounced broadcast that peers still need. */
  gitGroupLivePeer(sessionId: string): string | null {
    const s = this.sessions.get(sessionId)
    if (!s) return null
    const key = gitGroupKey(s)
    for (const other of this.sessions.values()) {
      if (other.meta.id !== sessionId && gitGroupKey(other) === key) return other.meta.id
    }
    return null
  }

  // --- tasklist snapshot channel (mirrors git-snapshot) ----------------

  /** Most recent pushed snapshot per session id — seeds fresh subscribers.
   *  Keyed by session id (no group fan-out: the fold is per-transcript).
   *  Pruned like gitSnapshots. */
  private tasklistSnapshots = new Map<string, WsTasklistSnapshot>()

  subscribeTaskList(id: string): { iterable: AsyncIterable<WsTasklistSnapshot>; unsubscribe: () => void } | null {
    const s = this.sessions.get(id)
    if (!s) return null
    const cached = this.tasklistSnapshots.get(id)
    this.pruneTasklistSnapshots()
    return this.subscribePushableSet<WsTasklistSnapshot>(
      s, s.runtime.channels.tasklistSubscribers as Set<Pushable<WsTasklistSnapshot>>, 'tasklist', 5,
      () => (cached ? [cached] : []),
    )
  }

  /** Fire-and-forget: derive from the transcript and push. Deliberately NO
   *  rev-equality skip — a genuine user message moves the stale boundary
   *  WITHOUT adding Task* events (equal rev, different flags). */
  broadcastTaskListChanged(id: string): void {
    void this.emitTasklistSnapshot(id).catch((err: unknown) => {
      tlog.warn(`tasklist snapshot derive failed session=${id}: ${err instanceof Error ? err.message : String(err)}`)
    })
  }

  private async emitTasklistSnapshot(id: string): Promise<void> {
    // Derive BEFORE the session lookup, not after: the fold is a pure
    // function of the transcript (no live session required), and a
    // broadcast whose session vanished mid-flight must still reach the
    // prune below so no stale seed outlives its session. The lookup is
    // re-done after the await so a session replaced under the same id
    // (respawn) gets the frame pushed to its own subscribers.
    const payload = await deriveTaskListForSession(id, this.tasklistSourceOf?.(id))
    metrics.count('tasklist_broadcast_total')
    const frame: WsTasklistSnapshot = { kind: 'tasklist-snapshot', sessionId: id, rev: payload.rev, tasks: payload.tasks }
    const s = this.sessions.get(id)
    // A rev-REGRESSING derive is a degraded read, not real history shrink:
    // the transcript is append-only (and /clear drops the cache itself, see
    // broadcastSessionCleared), so the only way rev goes down is the
    // tasklist fold's contained-failure contract. Overwriting the seed with
    // the degraded frame would hand every NEW subscriber the ghost state
    // this channel exists to heal; keep the last good seed instead. The
    // frame still pushes — live clients' monotone-rev guard ignores it.
    const cached = this.tasklistSnapshots.get(id)
    if (cached && frame.rev < cached.rev) {
      tlog.warn(`tasklist snapshot rev regressed session=${id} (${cached.rev} -> ${frame.rev}); degraded read, keeping last good seed`)
    } else if (s) {
      this.tasklistSnapshots.set(id, frame)
    }
    this.pruneTasklistSnapshots()
    if (!s) return
    for (const sub of s.runtime.channels.tasklistSubscribers) {
      try { sub.push(frame) } catch { /* subscriber dead — skip */ }
    }
  }

  private pruneTasklistSnapshots(): void {
    if (this.tasklistSnapshots.size === 0) return
    for (const k of this.tasklistSnapshots.keys()) {
      if (!this.sessions.has(k)) this.tasklistSnapshots.delete(k)
    }
  }

  /** Shared implementation for subscribeContextUsage / subscribeGitStatus.
   *  Creates a per-subscriber pushable, registers it in the given set, and
   *  returns the iterable + cleanup function. */
  private subscribePushableSet<T = unknown>(
    s: Session,
    set: Set<Pushable<T>>,
    label: string,
    maxSize: number,
    /** Optional catch-up seed: frames pushed into the fresh pushable before
     *  the subscriber has a chance to iterate, so state that exists only
     *  server-side (no replay mirror) still reaches a freshly-attached
     *  client. Empty = nothing. */
    seed?: () => Iterable<T>,
  ): { iterable: AsyncIterable<T>; unsubscribe: () => void } {
    const pushable = createPushable<T>(`${label}-${s.meta.id.slice(0, 8)}`, maxSize)
    if (seed) {
      for (const frame of seed()) pushable.push(frame)
    }
    set.add(pushable)
    return {
      iterable: pushable.iterable,
      unsubscribe: () => {
        set.delete(pushable)
        pushable.end()
      },
    }
  }
}
