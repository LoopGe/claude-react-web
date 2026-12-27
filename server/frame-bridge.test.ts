// Unit tests for the transport-agnostic frame bridge.
//
// Unlike server/ws.test.ts (which drives a real socket), this exercises
// SessionConnection directly against an in-memory FrameSink and a hand-rolled
// fake SessionBroadcaster. That locks the bridge's contract independently of
// any transport, and gives the desktop (IPC) path a reusable harness.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import { SessionConnection, type FrameSink } from './frame-bridge.js'
import { publishUpdateInfo, __resetUpdateInfoHubForTests } from './update-info-hub.js'
import {
  __resetAutomationHubForTests,
  publishAutomationRemoved,
  publishAutomationRunUpdated,
  publishAutomationsSnapshot,
  publishAutomationUpserted,
} from './automation-hub.js'
import type { AutomationView } from '../shared/automation.js'
import type { UpdateInfo } from '../shared/update-info.js'
import { createPushable, type Pushable } from './pushable.js'
import type { TaskOutputDelta } from '../shared/task-output.js'
import { SettingsChangeHub } from './settings-change-hub.js'
import type { SubagentTranscriptFrame } from './subagent-transcript-hub.js'
import type { SubagentTranscriptSource } from './subagent-transcript-source.js'
import type {
  DialogEvent,
  ElicitationEvent,
  ElicitationRequestUi,
  GlobalSessionEvent,
  PermissionEvent,
  PermissionRequestSnapshot,
  SessionBroadcaster,
  SessionInfo,
  UserDialogRequestUi,
} from './session-types.js'
import type { WsClientDebugRequest, WsClientFrame, WsMessageConsumed, WsMessageSteered, WsMessagesEvicted, WsMessagesWithdrawn, WsServerFrame, WsTurnChanges } from './ws-protocol.js'
import { metrics } from './metrics.js'
import type { AppPluginBroadcaster } from './app-plugins/event-bus.js'
import { SessionBadgeRegistry } from './app-plugins/session-badges.js'
import type { TaskRecordUi } from '../shared/tasks.js'
import type { TeamSnapshot } from '../shared/team.js'
import { projectTasksSnapshot, TASK_SNAPSHOT_MAX_CHARS } from '../shared/tasks.js'

const tick = () => new Promise<void>((r) => setImmediate(r))

/** Minimal async channel used to fake the SessionManager's iterables. */
interface Chan<T> {
  iterable: AsyncIterable<T>
  push: (v: T) => void
  end: () => void
}

function chan<T>(): Chan<T> {
  const q: T[] = []
  let waiter: ((r: IteratorResult<T>) => void) | null = null
  let done = false
  return {
    push(v) {
      if (done) return
      if (waiter) { const w = waiter; waiter = null; w({ value: v, done: false }) }
      else q.push(v)
    },
    end() {
      done = true
      if (waiter) { const w = waiter; waiter = null; w({ value: undefined as never, done: true }) }
    },
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<T>> {
            if (q.length) return Promise.resolve({ value: q.shift()!, done: false })
            if (done) return Promise.resolve({ value: undefined as never, done: true })
            return new Promise((r) => { waiter = r })
          },
          return(): Promise<IteratorResult<T>> {
            // Cleanup-driven return (driver stop / unsubscribe) ends THIS
            // iterator only — NOT the shared channel. A re-subscribe to the
            // same fake session must keep working (a real SessionManager
            // hands each subscriber its own channel; ending the shared one
            // here would make the next subscribe's driver exit instantly
            // and emit a spurious `closed` ack).
            return Promise.resolve({ value: undefined as never, done: true })
          },
        }
      },
    },
  }
}

/** A test-controlled per-session side channel (handed out by
 *  FakeBroadcaster.subscribeSessionCleared / subscribeCommandChanges) that
 *  counts how the bridge drives it: `next()` pulls, `return()` calls and
 *  `unsubscribe()` calls. */
interface CountedSub<T> {
  sub: { iterable: AsyncIterable<T>; unsubscribe: () => void }
  nextCalls: number
  returnCalls: number
  unsubscribes: number
}

/** Wrap a live chan so the bridge's pulls / teardown on it are counted. */
function countedSub<T>(c: Chan<T>): CountedSub<T> {
  const state: CountedSub<T> = {
    nextCalls: 0,
    returnCalls: 0,
    unsubscribes: 0,
    sub: {
      iterable: {
        [Symbol.asyncIterator]() {
          const inner = c.iterable[Symbol.asyncIterator]()
          return {
            next() { state.nextCalls++; return inner.next() },
            return() { state.returnCalls++; return inner.return!() },
          }
        },
      },
      unsubscribe: () => { state.unsubscribes++ },
    },
  }
  return state
}

/** An idle side channel whose `next()` hands back ONE never-settling native
 *  promise with an instrumented own `then`. `await` on a native promise
 *  never looks `then` up (PromiseResolve returns it as-is), while
 *  `Promise.race` invokes `then` on every input on every call — so
 *  `thenCalls` counts the reactions anything other than one awaiting loop
 *  attaches to the idle channel's pending pull. */
function idleSub(): CountedSub<never> & { thenCalls: number } {
  const pending = new Promise<IteratorResult<never>>(() => { /* never settles */ })
  const origThen = pending.then.bind(pending)
  const state: CountedSub<never> & { thenCalls: number } = {
    thenCalls: 0,
    nextCalls: 0,
    returnCalls: 0,
    unsubscribes: 0,
    sub: {
      iterable: {
        [Symbol.asyncIterator]() {
          return {
            next() { state.nextCalls++; return pending },
            return() {
              state.returnCalls++
              return Promise.resolve({ value: undefined as never, done: true as const })
            },
          }
        },
      },
      unsubscribe: () => { state.unsubscribes++ },
    },
  }
  Object.defineProperty(pending, 'then', {
    configurable: true,
    writable: true,
    value: (...args: Parameters<typeof origThen>) => { state.thenCalls++; return origThen(...args) },
  })
  return state
}

/** In-memory FrameSink: records frames, counts the shared-JSON hot path,
 *  and mirrors close() so the bridge's teardown is observable. */
class FakeSink implements FrameSink {
  frames: WsServerFrame[] = []
  rawCount = 0
  closed = false
  waitForDrain?: () => Promise<void>
  send(frame: WsServerFrame): void {
    if (!this.closed) this.frames.push(frame)
  }
  sendRaw(data: string, _kind?: string): void {
    this.rawCount++
    if (!this.closed) this.frames.push(JSON.parse(data) as WsServerFrame)
  }
  close(): void {
    this.closed = true
  }
  kinds(kind: WsServerFrame['kind']): WsServerFrame[] {
    return this.frames.filter((f) => f.kind === kind)
  }
  /** Clear the recording buffers (keeps closed state). */
  reset(): void {
    this.frames.length = 0
  }
}

interface FakeSession {
  running: boolean
  slept: boolean
  terminatedReason?: string
  error?: string
  history: SDKMessage[]
  messages: Chan<SDKMessage>
  perms: Chan<PermissionEvent>
  elicits: Chan<ElicitationEvent>
  dialogs: Chan<DialogEvent>
  msgstat: Chan<WsMessageConsumed | WsMessageSteered | WsMessagesWithdrawn | WsMessagesEvicted | WsTurnChanges>
  /** unsubscribe() calls per core channel, so teardown is observable. */
  unsubs: { msg: number; perm: number; elicit: number; dialog: number }
}

/** Hand-rolled SessionBroadcaster. Only the channels the bridge actually
 *  wires are implemented; the optional per-session channels return null,
 *  which the bridge is contractually required to tolerate. */
class FakeBroadcaster implements SessionBroadcaster {
  global = chan<GlobalSessionEvent>()
  clientDebug = chan<WsClientDebugRequest>()
  globalSnapshot: SessionInfo[] = []
  resumed: string[] = []
  globalUnsubs = 0
  private sessions = new Map<string, FakeSession>()

  addSession(
    id: string,
    opts: {
      running?: boolean
      slept?: boolean
      terminatedReason?: string
      error?: string
      history?: SDKMessage[]
    } = {},
  ): FakeSession {
    const s: FakeSession = {
      running: opts.running ?? false,
      slept: opts.slept ?? false,
      terminatedReason: opts.terminatedReason,
      error: opts.error,
      history: opts.history ?? [],
      messages: chan<SDKMessage>(),
      perms: chan<PermissionEvent>(),
      elicits: chan<ElicitationEvent>(),
      dialogs: chan<DialogEvent>(),
      msgstat: chan(),
      unsubs: { msg: 0, perm: 0, elicit: 0, dialog: 0 },
    }
    this.sessions.set(id, s)
    return s
  }

  private require(id: string): FakeSession {
    const s = this.sessions.get(id)
    if (!s) throw new Error(`session ${id} not found`)
    return s
  }

  subscribeGlobal() {
    return {
      iterable: this.global.iterable,
      snapshot: this.globalSnapshot,
      unsubscribe: () => { this.globalUnsubs++ },
    }
  }

  subscribeClientDebug() {
    return {
      iterable: this.clientDebug.iterable,
      unsubscribe: () => this.clientDebug.end(),
    }
  }

  get(id: string): SessionInfo {
    const s = this.require(id)
    return {
      running: s.running,
      slept: s.slept,
      terminatedReason: s.terminatedReason,
      error: s.error,
    } as unknown as SessionInfo
  }

  async resume(id: string): Promise<SessionInfo> {
    this.resumed.push(id)
    this.require(id).running = true
    return this.get(id)
  }

  getHistory(id: string): SDKMessage[] | null {
    return this.sessions.get(id)?.history ?? null
  }

  subscribeOpts: Array<{ sessionId: string; orderedRebase?: boolean }> = []
  subscribe(sessionId: string, opts?: { orderedRebase?: boolean }) {
    const s = this.require(sessionId)
    if (!s.running) throw new Error(`session ${sessionId} not found`)
    this.subscribeOpts.push({ sessionId, orderedRebase: opts?.orderedRebase })
    return { iterable: s.messages.iterable, history: s.history, unsubscribe: () => { s.unsubs.msg++; s.messages.end() } }
  }

  /** Sessions whose committed history contains an ordered-rebuild (spec
   *  §8.3): incapable subscribes must be refused. */
  requiresRebase = new Set<string>()
  transcriptRequiresOrderedRebase(id: string): boolean {
    return this.requiresRebase.has(id)
  }

  /** When non-null, whenTranscriptReconciled hands back this promise — lets a
   *  test hold a subscribe across an in-flight reconcile (the capability-gate
   *  race window). */
  reconcileGate: Promise<void> | null = null
  whenTranscriptReconciled(_id: string): Promise<void> {
    return this.reconcileGate ?? Promise.resolve()
  }

  subscribePermissions(sessionId: string) {
    const s = this.require(sessionId)
    return { iterable: s.perms.iterable, snapshot: this.pendingPerms, unsubscribe: () => { s.unsubs.perm++; s.perms.end() } }
  }

  subscribeElicitation(sessionId: string) {
    const s = this.require(sessionId)
    return { iterable: s.elicits.iterable, snapshot: this.pendingElicitations, unsubscribe: () => { s.unsubs.elicit++; s.elicits.end() } }
  }

  subscribeDialog(sessionId: string) {
    const s = this.require(sessionId)
    return { iterable: s.dialogs.iterable, snapshot: this.pendingDialogs, unsubscribe: () => { s.unsubs.dialog++; s.dialogs.end() } }
  }

  pendingPerms: PermissionRequestSnapshot[] = []
  pendingElicitations: ElicitationRequestUi[] = []
  pendingDialogs: UserDialogRequestUi[] = []
  listPending() { return this.pendingPerms }
  listPendingElicitation() { return this.pendingElicitations }
  listPendingDialogs() { return this.pendingDialogs }

  subscribeContextUsage() { return this.ctxUsageSub }
  subscribeSessionStats() { return this.statsSub }
  /** When non-null, subscribeSessionStats hands this to the connection. */
  statsSub: {
    iterable: AsyncIterable<import('../shared/session-stats.js').SessionStats>
    snapshot?: import('../shared/session-stats.js').SessionStats
    unsubscribe: () => void
  } | null = null
  /** When non-null, subscribeContextUsage hands this to the connection (the
   *  cached-snapshot seeding path); null = no context channel at all. */
  ctxUsageSub: {
    iterable: AsyncIterable<never>
    snapshot?: import('./session-pump.js').LiteContextUsage
    unsubscribe: () => void
  } | null = null
  ensureContextUsageSeeds: string[] = []
  ensureContextUsageSeed(sessionId: string) { this.ensureContextUsageSeeds.push(sessionId) }
  subscribePromptSuggestion() { return null }
  subscribeTasks(): { iterable: AsyncIterable<TaskRecordUi[]>; snapshot: TaskRecordUi[]; unsubscribe: () => void } | null { return null }
  subscribeGitStatus() { return null }
  /** When non-null, handed out as the session's tasklist channel. */
  tasklistSub: CountedSub<never> | null = null
  subscribeTaskList() { return this.tasklistSub?.sub ?? null }
  /** Seq-space fixtures for the attached / seq-stamping tests. Empty by
   *  default = "no seq store", which the bridge must tolerate. */
  heads = new Map<string, { generation: number; headSeq: number }>()
  transcriptHead(id: string): { generation: number; headSeq: number } | null {
    return this.heads.get(id) ?? null
  }
  epochs = new Map<string, { tombstoneEpoch: number; rebaseEpoch: number; clearEpoch: number; lastFullResetGeneration?: number }>()
  transcriptEpochs(id: string) {
    return this.epochs.get(id) ?? { tombstoneEpoch: 0, rebaseEpoch: 0, clearEpoch: 0 }
  }
  seqs = new WeakMap<object, number>()
  transcriptSeqOf(_sessionId: string, message: object): number | undefined {
    return this.seqs.get(message)
  }
  subscribeMessageStatus(sessionId: string) {
    const s = this.sessions.get(sessionId)
    if (!s) return null
    return { iterable: s.msgstat.iterable, unsubscribe: () => s.msgstat.end() }
  }
  /** When non-null, handed out as the session's command-changes channel. */
  cmdSub: CountedSub<unknown> | null = null
  subscribeCommandChanges() { return this.cmdSub?.sub ?? null }
  subscribeHookRuns() { return null }
  subscribeSessionRecap() { return null }
  /** When non-null, handed out as the session's session-cleared channel. */
  clearedSub: CountedSub<unknown> | null = null
  subscribeSessionCleared() { return this.clearedSub?.sub ?? null }
  broadcastGitStatusChanged() { /* noop */ }
  broadcastTaskListChanged() { /* noop */ }
  gitGroupKeyOf() { return null }
  gitGroupLivePeer() { return null }
  broadcastSessionCleared() { /* noop */ }
  // Terminal channel: not wired in this fixture — focused coverage lives in
  // frame-bridge.terminal.test.ts. subscribeTerminal reports "no channel";
  // a control op reaching this fake is a wiring bug and fails loudly.
  subscribeTerminal() { return null }
  /** Task-output streaming is a native-provider concern; this fake reports
   *  "no live run record" by default. Its wiring is covered by the channel
   *  tests that opt in with a pushable. */
  subscribeTaskOutput() { return { kind: 'unavailable' as const, reason: 'task-not-live' as const } }
  subscribeTeam(rootId: string) {
    return Promise.resolve({
      iterable: chan<TeamSnapshot>().iterable,
      snapshot: { rootId, rev: 0, enabled: false, writeScopesMode: 'advisory' as const, autoClaim: false, staleReminders: false, tasks: [], messages: [] },
      unsubscribe: () => {},
    })
  }
  terminalCreate(): never { throw new Error('terminal ops not wired in FakeBroadcaster') }
  terminalInput(): never { throw new Error('terminal ops not wired in FakeBroadcaster') }
  terminalResize(): never { throw new Error('terminal ops not wired in FakeBroadcaster') }
  terminalClose(): never { throw new Error('terminal ops not wired in FakeBroadcaster') }
  terminalSnapshot(): never { throw new Error('terminal ops not wired in FakeBroadcaster') }
}

/** Poll `sink.frames` until `pred` matches, or fail after a timeout. */
async function waitForFrame(
  sink: FakeSink,
  pred: (f: WsServerFrame) => boolean,
  timeoutMs = 500,
): Promise<WsServerFrame> {
  const start = Date.now()
  for (;;) {
    const hit = sink.frames.find(pred)
    if (hit) return hit
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out; frames=${JSON.stringify(sink.frames.map((f) => f.kind))}`)
    }
    await new Promise<void>((r) => setTimeout(r, 5))
  }
}

function setup(sm = new FakeBroadcaster()) {
  const sink = new FakeSink()
  const conn = new SessionConnection({ sm }, sink)
  return { sm, sink, conn }
}

const assistant = (text: string, uuid?: string): SDKMessage =>
  ({ type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'text', text }] } }) as unknown as SDKMessage

const send = (conn: SessionConnection, frame: WsClientFrame) => conn.handleClientFrame(frame)

describe('SessionConnection (in-memory sink)', () => {
  it('forwards settings-store changes to the client and detaches on close', async () => {
    const sm = new FakeBroadcaster()
    const hub = new SettingsChangeHub()
    const sink = new FakeSink()
    const conn = new SessionConnection({ sm, settingsChangeHub: hub }, sink)
    conn.start()

    hub.publish('mcp')
    await tick()
    expect(sink.kinds('settings-changed')).toEqual([{ kind: 'settings-changed', store: 'mcp' }])

    conn.close()
    hub.publish('config')
    expect(sink.kinds('settings-changed')).toHaveLength(1)
  })

  it('seeds the automations snapshot and forwards automation-changed events until close', async () => {
    __resetAutomationHubForTests()
    const automation: AutomationView = {
      id: 'aut_1',
      name: 'Daily',
      createdAt: 1,
      updatedAt: 1,
      cwd: '/repo',
      trigger: { type: 'every', every: '10 minutes' },
      tz: 'UTC',
      action: { type: 'prompt', prompt: 'check', target: { kind: 'session', sessionId: 's1' } },
      status: 'active',
      nextDueAt: 1000,
      runCount: 0,
    }
    publishAutomationsSnapshot([], 10)
    const { sink, conn } = setup()
    conn.start()
    await tick()
    expect(sink.kinds('automations-snapshot')).toEqual([
      { kind: 'automations-snapshot', automations: [], now: 10 },
    ])

    publishAutomationUpserted(automation, 20)
    const upsert = await waitForFrame(sink, (f) => f.kind === 'automation-changed' && f.action === 'upsert')
    expect(upsert).toEqual({
      kind: 'automation-changed',
      action: 'upsert',
      id: 'aut_1',
      automation,
      now: 20,
    })

    publishAutomationRunUpdated('aut_1', 2, 25)
    const runUpdated = await waitForFrame(sink, (f) => f.kind === 'automation-run-updated')
    expect(runUpdated).toEqual({
      kind: 'automation-run-updated',
      automationId: 'aut_1',
      run: 2,
      now: 25,
    })

    publishAutomationRemoved('aut_1', 30)
    const removed = await waitForFrame(sink, (f) => f.kind === 'automation-changed' && f.action === 'removed')
    expect(removed).toEqual({ kind: 'automation-changed', action: 'removed', id: 'aut_1', now: 30 })

    conn.close()
    publishAutomationsSnapshot([], 40)
    await tick()
    expect(sink.frames.filter((f) => f.kind === 'automations-snapshot')).toHaveLength(1)
    __resetAutomationHubForTests()
  })

  it('projects bounded results on both initial and live tasks snapshots', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const channel = chan<TaskRecordUi[]>()
    const canonical: TaskRecordUi = {
      taskId: 't1', description: 'large', status: 'completed', updatedAt: 1,
      result: 'x'.repeat(100_000),
    }
    sm.subscribeTasks = () => ({
      iterable: channel.iterable,
      snapshot: projectTasksSnapshot([canonical]),
      unsubscribe: () => channel.end(),
    })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'hello', capabilities: ['taskOutputV1'] })
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    const initial = await waitForFrame(sink, (f) => f.kind === 'tasks-snapshot')
    if (initial.kind !== 'tasks-snapshot') throw new Error('narrowing')
    const record = initial.tasks[0]!
    expect(record.resultRef).toMatchObject({ projection: 'partial', totalChars: 100_000 })
    expect(record.result).toBeUndefined()

    channel.push(projectTasksSnapshot([{ ...canonical, updatedAt: 2 }]))
    await waitForFrame(sink, (f) => f.kind === 'tasks-snapshot' && f.tasks[0].updatedAt === 2)
    const frames = sink.kinds('tasks-snapshot')
    expect(frames).toHaveLength(2)
    expect(canonical.result).toHaveLength(100_000)
    expect(canonical.resultRef).toBeUndefined()
    conn.close()
  })

  it('chunks an extreme roster without dropping any task identity', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const channel = chan<TaskRecordUi[]>()
    const tasks = Array.from({ length: 100 }, (_, i) => ({
      taskId: `t${i}`, description: '"\\'.repeat(2_048), status: 'running' as const, updatedAt: 1,
    }))
    sm.subscribeTasks = () => ({
      iterable: channel.iterable,
      snapshot: tasks,
      unsubscribe: () => channel.end(),
    })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'hello', capabilities: ['taskOutputV1'] })
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await waitForFrame(sink, (f) => f.kind === 'tasks-snapshot-chunk' && f.chunk === f.totalChunks - 1)
    const chunks = sink.frames.filter((frame): frame is Extract<WsServerFrame, { kind: 'tasks-snapshot-chunk' }> => frame.kind === 'tasks-snapshot-chunk')
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.every((frame) => frame.data.length <= TASK_SNAPSHOT_MAX_CHARS)).toBe(true)
    expect(chunks.every((frame) => JSON.stringify(frame).length <= TASK_SNAPSHOT_MAX_CHARS)).toBe(true)
    expect(JSON.parse(chunks.map((frame) => frame.data).join(''))).toEqual(tasks)
    conn.close()
  })

  it('finishes the initial baseline before attaching, then forwards the current roster', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const channel = chan<TaskRecordUi[]>()
    let revision = 0
    const stale = Array.from({ length: 100 }, (_, i) => ({
      taskId: `stale-${i}`, description: 'd'.repeat(4_096), status: 'running' as const, updatedAt: 1,
    }))
    sm.subscribeTasks = () => ({
      iterable: channel.iterable, snapshot: stale, revision,
      currentRevision: () => revision, unsubscribe: () => channel.end(),
    })
    sm.getHistory = () => []
    sm.heads.set('s1', { generation: 0, headSeq: 0 })
    const { sink, conn } = setup(sm)
    let releaseDrain!: () => void
    let drainCalls = 0
    sink.waitForDrain = () => {
      drainCalls += 1
      return drainCalls === 1 ? new Promise<void>((resolve) => { releaseDrain = resolve }) : Promise.resolve()
    }
    conn.start()
    send(conn, { kind: 'hello', capabilities: ['taskOutputV1'] })
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    const first = await waitForFrame(sink, (f) => f.kind === 'tasks-snapshot-chunk' && f.chunk === 0)
    revision = 1
    channel.push([{ taskId: 'current', description: 'current', status: 'completed', result: 'new', updatedAt: 2 }])
    releaseDrain()
    await waitForFrame(sink, (f) => f.kind === 'tasks-snapshot' && f.tasks[0]?.taskId === 'current')
    expect(sink.kinds('tasks-snapshot-chunk')).toHaveLength(first.kind === 'tasks-snapshot-chunk' ? first.totalChunks : 0)
    const attached = sink.kinds('attached')[0]
    const lastChunk = sink.kinds('tasks-snapshot-chunk').at(-1)
    expect(sink.frames.indexOf(attached!)).toBeGreaterThan(sink.frames.indexOf(lastChunk!))
    conn.close()
  })

  it('checks teardown after backpressure before sending the next roster chunk', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const channel = chan<TaskRecordUi[]>()
    const tasks = Array.from({ length: 100 }, (_, i) => ({
      taskId: `t${i}`, description: 'd'.repeat(4_096), status: 'running' as const, updatedAt: 1,
    }))
    sm.subscribeTasks = () => ({ iterable: channel.iterable, snapshot: tasks, unsubscribe: () => channel.end() })
    const { sink, conn } = setup(sm)
    let releaseDrain!: () => void
    sink.waitForDrain = () => new Promise<void>((resolve) => { releaseDrain = resolve })
    let sendCalls = 0
    const sendFrame = sink.send.bind(sink)
    sink.send = (frame) => { sendCalls++; sendFrame(frame) }
    conn.start()
    send(conn, { kind: 'hello', capabilities: ['taskOutputV1'] })
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await waitForFrame(sink, (f) => f.kind === 'tasks-snapshot-chunk' && f.chunk === 0)
    const beforeClose = sendCalls
    conn.close()
    releaseDrain()
    await tick()
    expect(sendCalls).toBe(beforeClose)
  })

  it('re-serves the task roster on an already-live subscribe', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const tasks: TaskRecordUi[] = [{ taskId: 't1', description: 'done', status: 'completed', result: 'ok', updatedAt: 1 }]
    sm.subscribeTasks = () => ({ iterable: chan<TaskRecordUi[]>().iterable, snapshot: tasks, unsubscribe: () => {} })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'hello', capabilities: ['taskOutputV1'] })
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await waitForFrame(sink, (f) => f.kind === 'tasks-snapshot')
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.reason === 'already-live')
    expect(sink.kinds('tasks-snapshot')).toHaveLength(2)
    conn.close()
  })

  it('retries a resubscribe that arrives while a cancelled start is draining', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const tasks = Array.from({ length: 100 }, (_, i) => ({
      taskId: `t${i}`, description: 'd'.repeat(4_096), status: 'running' as const, updatedAt: 1,
    }))
    sm.subscribeTasks = () => ({ iterable: chan<TaskRecordUi[]>().iterable, snapshot: tasks, unsubscribe: () => {} })
    sm.subscribe = () => ({ iterable: chan<SDKMessage>().iterable, history: [], unsubscribe: () => {} })
    const { sink, conn } = setup(sm)
    let drainCalls = 0
    sink.waitForDrain = () => {
      drainCalls += 1
      return drainCalls === 1 ? new Promise<void>(() => {}) : Promise.resolve()
    }
    conn.start()
    send(conn, { kind: 'hello', capabilities: ['taskOutputV1'] })
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await waitForFrame(sink, (f) => f.kind === 'tasks-snapshot-chunk' && f.chunk === 0)
    send(conn, { kind: 'unsubscribe', sessionId: 's1' })
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.ok && f.reason === 'served')
    expect(sink.kinds('subscribe-result').some((frame) => frame.kind === 'subscribe-result' && frame.ok && frame.reason === 'served')).toBe(true)
    conn.close()
  })

  it('does not recreate a channel when the last starting subscriber unsubscribes', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const tasks = Array.from({ length: 100 }, (_, i) => ({
      taskId: `t${i}`, description: 'd'.repeat(4_096), status: 'running' as const, updatedAt: 1,
    }))
    sm.subscribeTasks = () => ({ iterable: chan<TaskRecordUi[]>().iterable, snapshot: tasks, unsubscribe: () => {} })
    const { sink, conn } = setup(sm)
    sink.waitForDrain = () => new Promise<void>(() => {})
    conn.start()
    send(conn, { kind: 'hello', capabilities: ['taskOutputV1'] })
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await waitForFrame(sink, (f) => f.kind === 'tasks-snapshot-chunk' && f.chunk === 0)
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    const servedBefore = sink.kinds('subscribe-result').filter((frame) => frame.kind === 'subscribe-result' && frame.ok).length
    send(conn, { kind: 'unsubscribe', sessionId: 's1' })
    for (let i = 0; i < 5; i++) await tick()
    expect(sink.kinds('tasks-snapshot-chunk')).toHaveLength(1)
    expect(sink.kinds('subscribe-result').filter((frame) => frame.kind === 'subscribe-result' && frame.ok)).toHaveLength(servedBefore)
    conn.close()
  })

  it('sends upgrade-required instead of partial results to legacy connections', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const channel = chan<TaskRecordUi[]>()
    sm.subscribeTasks = () => ({
      iterable: channel.iterable,
      snapshot: projectTasksSnapshot([{ taskId: 't1', description: 'large', status: 'completed', updatedAt: 1, result: 'x'.repeat(100_000) }]),
      unsubscribe: () => channel.end(),
    })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await waitForFrame(sink, (f) => f.kind === 'error' && f.message.includes('Client upgrade required'))
    expect(sink.kinds('tasks-snapshot')).toHaveLength(0)
    expect(sink.kinds('tasks-snapshot-chunk')).toHaveLength(0)
    conn.close()
  })

  it('emits the global sessions-snapshot on start', () => {
    const sm = new FakeBroadcaster()
    sm.globalSnapshot = [{ id: 'a' }, { id: 'b' }] as unknown as SessionInfo[]
    const { sink, conn } = setup(sm)
    conn.start()
    const snap = sink.kinds('sessions-snapshot')[0]
    expect(snap).toMatchObject({ kind: 'sessions-snapshot' })
    if (snap?.kind !== 'sessions-snapshot') throw new Error('narrowing')
    expect(snap.sessions).toHaveLength(2)
  })

  it('fans global update/created/removed events out as frames', async () => {
    const { sm, sink, conn } = setup()
    conn.start()
    sm.global.push({ kind: 'created', session: { id: 'x' } as unknown as SessionInfo })
    sm.global.push({ kind: 'removed', id: 'x' })
    await tick()
    expect(sink.kinds('session-created')).toHaveLength(1)
    expect(sink.kinds('session-removed')).toHaveLength(1)
  })

  it('fans a client-debug-request from the dedicated channel out verbatim', async () => {
    const { sm, sink, conn } = setup()
    conn.start()
    sm.clientDebug.push({
      kind: 'client-debug-request', id: 'req-1', op: 'dom_query', params: { selector: 'h1' },
    })
    await tick()
    const frame = await waitForFrame(sink, (f) => f.kind === 'client-debug-request')
    expect(frame).toMatchObject({ kind: 'client-debug-request', id: 'req-1', op: 'dom_query', params: { selector: 'h1' } })
  })

  it('yields to the event loop between burst message frames', async () => {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    for (let i = 0; i < 200; i++) {
      sess.messages.push({
        type: 'stream_event', uuid: `se-${i}`, parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } },
      } as unknown as SDKMessage)
    }
    let deliveredAtFirstMacrotask = -1
    setImmediate(() => { deliveredAtFirstMacrotask = sink.kinds('message').length })
    await waitForFrame(sink, () => sink.kinds('message').length === 200)
    expect(deliveredAtFirstMacrotask).toBeGreaterThan(0)
    expect(deliveredAtFirstMacrotask).toBeLessThan(200)
    conn.close()
  })

  it('serves ack + pending-request re-broadcast on subscribe, then streams live messages via sendRaw', async () => {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true, history: [assistant('old', 'u1')] })
    sm.pendingPerms = [{ id: 'p1' } as unknown as PermissionRequestSnapshot]
    const { sink, conn } = setup(sm)
    conn.start()

    send(conn, { kind: 'subscribe', sessionId: 's1' })
    // The running path has no await before it finishes, so frames are queued
    // synchronously; a tick makes that deterministic regardless.
    await tick()

    // No transcript history is served on subscribe (seq-window protocol:
    // history pages over REST) — only the pending-request re-broadcast.
    expect(
      sink.frames.some((f) => {
        const kind = (f as { kind: string }).kind
        return kind === 'replay' || kind === 'replay-done'
      }),
    ).toBe(false)
    const permReq = await waitForFrame(sink, (f) => f.kind === 'permission-request')
    expect(permReq).toMatchObject({ kind: 'permission-request', sessionId: 's1' })
    expect(sink.kinds('subscribe-result')[0]).toMatchObject({ ok: true, reason: 'served' })

    const rawBefore = sink.rawCount
    sess.messages.push(assistant('live', 'u2'))
    const live = await waitForFrame(sink, (f) => f.kind === 'message' && f.sessionId === 's1')
    if (live.kind !== 'message') throw new Error('narrowing')
    expect((live.message as { uuid?: string }).uuid).toBe('u2')
    expect(sink.rawCount).toBeGreaterThan(rawBefore)
  })

  it('counts image payloads once per unique live message frame', async () => {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    metrics.reset()
    const image = {
      type: 'assistant',
      uuid: 'img1',
      message: { role: 'assistant', content: [{ type: 'image', source: { type: 'base64', data: 'AAAA' } }] },
    } as unknown as SDKMessage
    // The same message object twice: the per-message serialization cache
    // makes the second frame a hit, so the payload is counted once.
    sess.messages.push(image)
    sess.messages.push(image)
    await waitForFrame(sink, (f) => f.kind === 'message' && f.sessionId === 's1')
    await new Promise<void>((r) => setTimeout(r, 20))
    const snap = metrics.snapshot()
    expect(snap.counters['ws_message_images']).toBe(1)
    expect(snap.counters['ws_message_image_base64_bytes']).toBe(4)
  })

  it('re-broadcasts pending requests with already-live on a duplicate subscribe', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true, history: [assistant('old', 'u1')] })
    sm.pendingPerms = [{ id: 'p1' } as unknown as PermissionRequestSnapshot]
    const { sink, conn } = setup(sm)
    conn.start()

    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    sink.frames.length = 0
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()

    expect(sink.kinds('subscribe-result')[0]).toMatchObject({ ok: true, reason: 'already-live' })
    const permReq = await waitForFrame(sink, (f) => f.kind === 'permission-request')
    expect(permReq).toMatchObject({ kind: 'permission-request', sessionId: 's1' })
  })

  it('subscribe with no cached context snapshot requests a zero-turn seed', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    conn.start()

    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()

    expect(sm.ensureContextUsageSeeds).toEqual(['s1'])
    // No snapshot existed, so no context-usage frame was served either.
    expect(sink.kinds('context-usage')).toHaveLength(0)
  })

  it('subscribe with a cached context snapshot serves it and skips the seed', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    sm.ctxUsageSub = {
      iterable: (async function* () { /* no live frames */ })(),
      snapshot: { totalTokens: 62000, maxTokens: 200000, rawMaxTokens: 200000, percentage: 31, model: 'claude-sonnet-4-5' },
      unsubscribe: () => {},
    }
    const { sink, conn } = setup(sm)
    conn.start()

    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()

    const frame = sink.kinds('context-usage')[0]
    expect(frame).toMatchObject({ kind: 'context-usage', sessionId: 's1' })
    expect(sm.ensureContextUsageSeeds).toEqual([])
  })

  it('subscribe serves the cached session-stats snapshot when one exists', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const snapshot = {
      turns: 1, steps: 1, llmMs: 3000, toolMs: 0, ttftMs: 2700, ttftSteps: 1, decodeMs: 1000, decodeTokens: 190,
      usage: { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 90, cacheWriteTokens: 0 },
    }
    sm.statsSub = { iterable: (async function* () { /* no live pushes */ })(), snapshot, unsubscribe: () => {} }
    const { sink, conn } = setup(sm)
    conn.start()

    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()

    expect(sink.kinds('session-stats')[0]).toMatchObject({ kind: 'session-stats', sessionId: 's1', stats: snapshot })
  })

  it('forwards live session-stats pushes from the session channel', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const pushed = {
      turns: 2, steps: 3, llmMs: 4000, toolMs: 100, ttftMs: 500, ttftSteps: 2, decodeMs: 2000, decodeTokens: 80,
      usage: { uncachedInputTokens: 20, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 0 },
    }
    sm.statsSub = { iterable: (async function* () { yield pushed })(), unsubscribe: () => {} }
    const { sink, conn } = setup(sm)
    conn.start()

    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()

    expect(sink.kinds('session-stats')[0]).toMatchObject({ kind: 'session-stats', sessionId: 's1', stats: pushed })
  })

  it('replies to ping with pong echoing the nonce', () => {
    const { sink, conn } = setup()
    send(conn, { kind: 'ping', nonce: 7 })
    const pong = sink.kinds('pong')[0]
    if (pong?.kind !== 'pong') throw new Error('narrowing')
    expect(pong.nonce).toBe(7)
  })

  it('answers a malformed JSON string with an error and stays usable', () => {
    const { sink, conn } = setup()
    conn.handleClientFrame('{not json')
    expect(sink.kinds('error')[0]).toMatchObject({ message: expect.stringMatching(/invalid json/i) })
    // Still alive: a ping is answered.
    send(conn, { kind: 'ping', nonce: 1 })
    expect(sink.kinds('pong')).toHaveLength(1)
  })

  it('rejects a frame with no kind', () => {
    const { sink, conn } = setup()
    conn.handleClientFrame({} as WsClientFrame)
    expect(sink.kinds('error')[0]).toMatchObject({ message: 'frame missing kind' })
  })

  it('rejects an unknown client frame kind', () => {
    const { sink, conn } = setup()
    conn.handleClientFrame({ kind: 'nope' } as unknown as WsClientFrame)
    expect(sink.kinds('error')[0]).toMatchObject({ message: 'unknown kind: nope' })
  })

  it('answers an unknown session with error + refused (no throw)', async () => {
    const { sink, conn } = setup()
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 'ghost' })
    await tick()
    expect(sink.kinds('error')[0]).toMatchObject({ message: expect.stringMatching(/not found/i) })
    expect(sink.kinds('subscribe-result')[0]).toMatchObject({ ok: false, reason: 'refused' })
  })

  it('auto-resumes a known-but-dormant session on subscribe', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: false, history: [assistant('old', 'u1')] })
    const { sink, conn } = setup(sm)
    conn.start()

    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result')
    expect(sm.resumed).toEqual(['s1'])
    expect(sink.kinds('error')).toHaveLength(0)
    expect(sink.kinds('subscribe-result')[0]).toMatchObject({ ok: true, reason: 'served' })
  })

  it('cancels a pending auto-resume subscribe when its last holder leaves', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: false })
    let finishResume!: () => void
    const resume = sm.resume.bind(sm)
    sm.resume = async (id) => {
      await new Promise<void>((resolve) => { finishResume = resolve })
      return resume(id)
    }
    let subscriptions = 0
    const subscribe = sm.subscribe.bind(sm)
    sm.subscribe = (id) => { subscriptions++; return subscribe(id) }
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    send(conn, { kind: 'unsubscribe', sessionId: 's1' })
    finishResume()
    for (let i = 0; i < 3; i++) await tick()
    expect(subscriptions).toBe(0)
    expect(sink.kinds('subscribe-result').some((frame) => frame.kind === 'subscribe-result' && frame.ok)).toBe(false)
    conn.close()
  })

  it('does NOT resume a slept session — it is refused', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: false, slept: true })
    const { sink, conn } = setup(sm)
    conn.start()

    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    expect(sm.resumed).toEqual([])
    expect(sink.kinds('subscribe-result')[0]).toMatchObject({ ok: false, reason: 'refused' })
  })

  it('REPRO: a slept session is refused with an "asleep" message, NOT "not found"', async () => {
    // Log evidence 2026-10-26: a slept session still listed in a sidebar
    // group reported `session X not found` on every subscribe —
    //   at SessionManager.require → subscribe → frame-bridge.startSession:530
    // get() found it in the store; slept=true correctly skipped auto-resume;
    // then subscribe()→require() (live-map only) threw the generic 404.
    // The session EXISTS. Telling the user "not found" is the bug — it must
    // say the session is asleep and needs an explicit resume.
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: false, slept: true })
    const { sink, conn } = setup(sm)
    conn.start()

    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    expect(sm.resumed).toEqual([]) // still must not auto-wake
    const err = sink.kinds('error')[0] as { message?: string } | undefined
    expect(err?.message).toBeDefined()
    // FAILS today: the message is the same generic "not found" as an unknown id.
    expect(err?.message).not.toMatch(/not found/i)
    expect(err?.message).toMatch(/asleep|sleep|resume/i)
  })

  it('does NOT auto-resume a spawn_failed session — subscribe must not storm-respawn it', async () => {
    // Every WS subscribe used to sm.resume() a dormant session. Combined
    // with unloadSpawnFailed (which returns it to dormant), a permanently
    // failing spawn produced hundreds of ENOENT spawns per open tab. Only
    // an explicit POST /resume may retry a spawn_failed session.
    const sm = new FakeBroadcaster()
    sm.addSession('s1', {
      running: false,
      terminatedReason: 'spawn_failed',
      error: 'Working directory not found: /gone',
      history: [assistant('old', 'u1')],
    })
    const { sink, conn } = setup(sm)
    conn.start()

    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    expect(sm.resumed).toEqual([])
    // The recorded spawn error is what the user needs to see — not a
    // generic "not found" for a session sitting in their sidebar.
    expect(sink.kinds('error')[0]).toMatchObject({
      message: expect.stringMatching(/Working directory not found/),
    })
    expect(sink.kinds('subscribe-result')[0]).toMatchObject({ ok: false, reason: 'refused' })
  })

  it('stops the per-session stream on client unsubscribe without a closed ack', async () => {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    sink.frames.length = 0

    send(conn, { kind: 'unsubscribe', sessionId: 's1' })
    await tick()

    expect(sink.frames.filter((f) => f.kind === 'subscribe-result')).toHaveLength(0)
    const before = sink.frames.length
    sess.messages.push(assistant('after', 'u3'))
    await tick()
    expect(sink.frames.slice(before).filter((f) => f.kind === 'message')).toHaveLength(0)
  })

  it('close() unsubscribes the global channel and the sink, and is idempotent', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    conn.start()

    conn.close()
    expect(sink.closed).toBe(true)
    expect(sm.globalUnsubs).toBe(1)
    // Second close is a no-op — no double unsubscribe.
    conn.close()
    expect(sm.globalUnsubs).toBe(1)
  })
})


describe('transcript seq handshake (attached / seq / evicted)', () => {
  it('sends the attached handshake after a successful subscribe-result when a seq store exists', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true, history: [assistant('old', 'u1')] })
    sm.heads.set('s1', { generation: 2, headSeq: 41 })
    const { sink, conn } = setup(sm)
    conn.start()

    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()

    const results = sink.kinds('subscribe-result')
    const attached = sink.kinds('attached')
    expect(attached).toHaveLength(1)
    expect(attached[0]).toMatchObject({ kind: 'attached', sessionId: 's1', generation: 2, headSeq: 41 })
    // The handshake lands AFTER the ack, per the brief's ordering.
    expect(sink.frames.indexOf(attached[0])).toBeGreaterThan(sink.frames.indexOf(results[0]))
  })

  it('sends attached again on an already-live re-subscribe', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true, history: [assistant('old', 'u1')] })
    sm.heads.set('s1', { generation: 0, headSeq: 7 })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    expect(sink.kinds('attached')).toHaveLength(2)
  })

  it('omits attached when the session has no seq store', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true, history: [assistant('old', 'u1')] })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    expect(sink.kinds('subscribe-result')).toHaveLength(1)
    expect(sink.kinds('attached')).toHaveLength(0)
  })

  it('stamps the transcript seq onto live message frames', async () => {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    sink.reset()

    const withSeq = assistant('seq’d', 'u-seq')
    sm.seqs.set(withSeq, 17)
    const noSeq = assistant('plain', 'u-plain')
    sess.messages.push(withSeq)
    sess.messages.push(noSeq)

    const f1 = await waitForFrame(sink, (f) => f.kind === 'message' && (f.message as { uuid?: string }).uuid === 'u-seq')
    expect(f1.kind === 'message' && f1.seq).toBe(17)
    const f2 = await waitForFrame(sink, (f) => f.kind === 'message' && (f.message as { uuid?: string }).uuid === 'u-plain')
    expect(f2.kind === 'message' && (f2 as { seq?: number }).seq).toBeUndefined()
    expect(f2.kind === 'message' && (f2 as { generation?: number }).generation).toBeUndefined()
  })

  it('stamps generation onto seq-carrying live message frames (client WINDOW_LIVE needs both)', async () => {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    sm.heads.set('s1', { generation: 3, headSeq: 18 })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    sink.reset()

    const withSeq = assistant('seq’d', 'u-seq')
    sm.seqs.set(withSeq, 17)
    sess.messages.push(withSeq)

    const f1 = await waitForFrame(sink, (f) => f.kind === 'message' && (f.message as { uuid?: string }).uuid === 'u-seq')
    // { seq, generation } both present — without generation the client's
    // seq guard falls to the legacy append.
    expect(f1.kind === 'message' && f1.seq).toBe(17)
    expect(f1.kind === 'message' && f1.generation).toBe(3)
  })

  it('forwards a turn-changes frame from the message-status channel', async () => {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()

    const summary = { resultUuid: 'r1', assistantUuid: 'a1', files: [], total: 0, added: 0, deleted: 0 }
    sess.msgstat.push({ kind: 'turn-changes', sessionId: 's1', summary })
    const frame = await waitForFrame(sink, (f) => f.kind === 'turn-changes')
    expect(frame).toMatchObject({ kind: 'turn-changes', sessionId: 's1', summary })
    // The frame must not fall through to the message-consumed branch with
    // undefined uuid/timestamp.
    expect(sink.frames.some((f) => f.kind === 'message-consumed')).toBe(false)
  })

  it('forwards a messages-evicted frame from the message-status channel', async () => {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()

    sess.msgstat.push({ kind: 'messages-evicted', sessionId: 's1', seqs: [3, 5, 9], generation: 1 })
    const frame = await waitForFrame(sink, (f) => f.kind === 'messages-evicted')
    expect(frame).toMatchObject({ kind: 'messages-evicted', sessionId: 's1', seqs: [3, 5, 9], generation: 1 })
  })
})

describe('per-session channel drivers', () => {
  /** Wait until `pred()` holds, failing after `timeoutMs`. */
  async function until(pred: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
    const start = Date.now()
    while (!pred()) {
      if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`)
      await tick()
    }
  }

  it('does not accumulate reactions on an idle channel across 10_000 message frames', async () => {
    const N = 10_000
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    const idle = idleSub()
    sm.cmdSub = idle
    sm.clearedSub = countedSub(chan<unknown>())
    const { sink, conn } = setup(sm)
    conn.start()

    // Count `then` calls per receiver promise. A Promise.race over the
    // channels' pending pulls calls `then` on each idle pull once per
    // iteration (one reaction retained per message frame); an awaiting loop
    // never calls it. Restored in `finally` so nothing outside this test sees
    // the patch.
    const perReceiver = new WeakMap<object, number>()
    let maxPerReceiver = 0
    const origThen = Promise.prototype.then
    Promise.prototype.then = function patchedThen(this: Promise<unknown>, ...args: unknown[]) {
      const n = (perReceiver.get(this) ?? 0) + 1
      perReceiver.set(this, n)
      if (n > maxPerReceiver) maxPerReceiver = n
      return (origThen as (...a: unknown[]) => Promise<unknown>).apply(this, args)
    } as typeof Promise.prototype.then
    try {
      send(conn, { kind: 'subscribe', sessionId: 's1' })
      await tick()
      for (let i = 0; i < N; i++) sess.messages.push(assistant(`m${i}`, `u${i}`))
      await until(() => sink.kinds('message').length >= N, `${N} message frames`)
    } finally {
      Promise.prototype.then = origThen
    }

    expect(sink.kinds('message')).toHaveLength(N)
    expect(idle.nextCalls).toBe(1)
    expect(idle.thenCalls).toBeLessThanOrEqual(2)
    // Old Promise.race driver: ~N here (every idle channel's pull promise is
    // raced once per message frame).
    expect(maxPerReceiver).toBeLessThanOrEqual(2)
    conn.close()
  })

  it('keeps per-channel order when message and permission pushes interleave', async () => {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()

    for (let i = 0; i < 20; i++) {
      sess.messages.push(assistant(`m${i}`, `u${i}`))
      sess.perms.push({ kind: 'resolved', pid: `p${i}`, decision: { behavior: 'allow' } } as unknown as PermissionEvent)
      if (i % 3 === 0) await tick()
    }
    await until(
      () => sink.kinds('message').length === 20 && sink.kinds('permission-resolved').length === 20,
      'all interleaved frames',
    )

    expect(sink.kinds('message').map((f) => (f as { message: { uuid?: string } }).message.uuid))
      .toEqual(Array.from({ length: 20 }, (_, i) => `u${i}`))
    expect(sink.kinds('permission-resolved').map((f) => (f as { id: string }).id))
      .toEqual(Array.from({ length: 20 }, (_, i) => `p${i}`))
    conn.close()
  })

  /** Subscribe s1 with one live + two idle side channels (cmd, tasklist)
   *  wired. */
  async function subscribeWithSideChannels() {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    const clearedChan = chan<unknown>()
    const cleared = countedSub(clearedChan)
    const idle = idleSub()
    const tasklist = idleSub()
    sm.clearedSub = cleared
    sm.cmdSub = idle
    sm.tasklistSub = tasklist
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    // Every side loop is parked on its first pull.
    expect(cleared.nextCalls).toBe(1)
    expect(idle.nextCalls).toBe(1)
    expect(tasklist.nextCalls).toBe(1)
    return { sm, sess, clearedChan, cleared, idle, tasklist, sink, conn }
  }

  function expectFullyTornDown(
    sess: FakeSession,
    cleared: CountedSub<unknown>,
    idle: CountedSub<never>,
    tasklist: CountedSub<never>,
  ): void {
    expect(sess.unsubs).toEqual({ msg: 1, perm: 1, elicit: 1, dialog: 1 })
    expect(cleared.unsubscribes).toBe(1)
    expect(idle.unsubscribes).toBe(1)
    expect(tasklist.unsubscribes).toBe(1)
    expect(cleared.returnCalls).toBe(1)
    expect(idle.returnCalls).toBe(1)
    expect(tasklist.returnCalls).toBe(1)
  }

  it('client unsubscribe tears every channel down, emits nothing afterwards, and sends no closed ack', async () => {
    const { sess, clearedChan, cleared, idle, tasklist, sink, conn } = await subscribeWithSideChannels()
    sink.reset()

    send(conn, { kind: 'unsubscribe', sessionId: 's1' })
    await tick()
    expectFullyTornDown(sess, cleared, idle, tasklist)

    sess.messages.push(assistant('after', 'u-after'))
    sess.perms.push({ kind: 'resolved', pid: 'p-after', decision: { behavior: 'allow' } } as unknown as PermissionEvent)
    // Wakes the cleared loop's parked pull: it must see the stop and exit.
    clearedChan.push({})
    for (let i = 0; i < 5; i++) await tick()

    expect(sink.frames).toEqual([])
    // The woken loop exited instead of pulling again.
    expect(cleared.nextCalls).toBe(1)
  })

  it('conn.close() tears every channel down and emits nothing afterwards', async () => {
    const { sess, clearedChan, cleared, idle, tasklist, sink, conn } = await subscribeWithSideChannels()
    sink.reset()

    conn.close()
    await tick()
    expectFullyTornDown(sess, cleared, idle, tasklist)

    clearedChan.push({})
    for (let i = 0; i < 5; i++) await tick()
    expect(sink.frames).toEqual([])
    expect(cleared.nextCalls).toBe(1)
  })

  it('a side channel ending on its own leaves the session channel live', async () => {
    const { sess, clearedChan, cleared, sink } = await subscribeWithSideChannels()
    sink.reset()

    clearedChan.end()
    for (let i = 0; i < 3; i++) await tick()
    expect(cleared.unsubscribes).toBe(0)
    expect(sess.unsubs.msg).toBe(0)

    sess.messages.push(assistant('still-live', 'u-live'))
    await waitForFrame(sink, (f) => f.kind === 'message')
    expect(sink.kinds('subscribe-result')).toHaveLength(0)
  })

  it('the message channel ending tears everything down with exactly one closed ack', async () => {
    const { sess, cleared, idle, tasklist, sink } = await subscribeWithSideChannels()
    sink.reset()

    // The overflow path: async-subscription ends the subscriber's queue.
    sess.messages.end()
    await until(() => sink.kinds('subscribe-result').length > 0, 'closed ack')
    for (let i = 0; i < 5; i++) await tick()

    expectFullyTornDown(sess, cleared, idle, tasklist)
    expect(sink.kinds('subscribe-result')).toEqual([
      { kind: 'subscribe-result', sessionId: 's1', ok: false, reason: 'closed' },
    ])
  })

  it('a throwing side channel sends one subscription error and tears the session down', async () => {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    let fail: (err: Error) => void = () => {}
    sm.cmdSub = {
      nextCalls: 0,
      returnCalls: 0,
      unsubscribes: 0,
      sub: {
        iterable: {
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise<IteratorResult<unknown>>((_, reject) => { fail = reject }),
              return: () => Promise.resolve({ value: undefined, done: true as const }),
            }
          },
        },
        unsubscribe: () => {},
      },
    }
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    sink.reset()

    fail(new Error('boom'))
    await until(() => sink.kinds('subscribe-result').length > 0, 'closed ack')
    for (let i = 0; i < 3; i++) await tick()

    expect(sink.kinds('error')).toEqual([{ kind: 'error', sessionId: 's1', message: 'subscription: boom' }])
    expect(sink.kinds('subscribe-result')).toEqual([
      { kind: 'subscribe-result', sessionId: 's1', ok: false, reason: 'closed' },
    ])
    expect(sess.unsubs).toEqual({ msg: 1, perm: 1, elicit: 1, dialog: 1 })
  })

  it('a subscribe that fails after the tasklist channel is wired unsubscribes it', async () => {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    const tasklist = idleSub()
    sm.tasklistSub = tasklist
    // Throws after every channel (tasklist last) has been subscribed, but
    // before the loops start.
    sm.ensureContextUsageSeed = () => { throw new Error('seed boom') }
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()

    expect(tasklist.unsubscribes).toBe(1)
    expect(tasklist.nextCalls).toBe(0)
    expect(sess.unsubs).toEqual({ msg: 1, perm: 1, elicit: 1, dialog: 1 })
    expect(sink.kinds('error')).toEqual([{ kind: 'error', sessionId: 's1', message: 'seed boom' }])
    expect(sink.kinds('subscribe-result')).toEqual([
      { kind: 'subscribe-result', sessionId: 's1', ok: false, reason: 'refused' },
    ])
  })
})

describe('SessionConnection: subagent-transcript channel', () => {
  it('wires the hub, forwards snapshot + increments, tears down on unsubscribe', async () => {
    const pushed: Array<Pushable<SubagentTranscriptFrame>> = []
    const stubHub = {
      subscribeSubagentTranscript: (_sessionId: string, _agentId: string) => {
        const p = createPushable<SubagentTranscriptFrame>()
        pushed.push(p)
        return { iterable: p.iterable, unsubscribe: () => p.end() }
      },
    }
    const sink = new FakeSink()
    const conn = new SessionConnection(
      { sm: new FakeBroadcaster(), subagentTranscripts: stubHub as never },
      sink,
    )
    send(conn, { kind: 'subagent-transcript-subscribe', sessionId: 's1', agentId: 'a1' })
    await waitForFrame(sink, (_f) => false, 50).catch(() => {}) // give the pump a tick
    expect(pushed).toHaveLength(1)

    pushed[0].push({ sessionId: 's1', agentId: 'a1', reset: true, frames: [{ uuid: 'u1' }] })
    const snap = await waitForFrame(sink, (f) => f.kind === 'subagent-transcript' && f.reset === true)
    expect(snap).toMatchObject({ kind: 'subagent-transcript', sessionId: 's1', agentId: 'a1' })

    pushed[0].push({ sessionId: 's1', agentId: 'a1', reset: false, frames: [{ uuid: 'a2' }] })
    await waitForFrame(sink, (f) => f.kind === 'subagent-transcript' && f.reset === false)

    // Duplicate subscribe: no second hub subscription.
    send(conn, { kind: 'subagent-transcript-subscribe', sessionId: 's1', agentId: 'a1' })
    expect(pushed).toHaveLength(1)

    // Unsubscribe stops the pump.
    send(conn, { kind: 'subagent-transcript-unsubscribe', sessionId: 's1', agentId: 'a1' })
    const before = sink.frames.length
    pushed[0].push({ sessionId: 's1', agentId: 'a1', reset: false, frames: [{ uuid: 'x' }] })
    await waitForFrame(sink, (_f) => false, 50).catch(() => {})
    expect(sink.frames.length).toBe(before)
  })

  it('surfaces provider capability errors without registering a subscription', async () => {
    const source: SubagentTranscriptSource = {
      subscribeSubagentTranscript: () => {
        throw new Error('provider native does not support subagent transcripts')
      },
    }
    const sink = new FakeSink()
    const conn = new SessionConnection(
      { sm: new FakeBroadcaster(), subagentTranscripts: source },
      sink,
    )

    send(conn, { kind: 'subagent-transcript-subscribe', sessionId: 'native-1', agentId: 'a1' })

    await waitForFrame(sink, (f) =>
      f.kind === 'error' && String(f.message).includes('provider native does not support subagent transcripts'))
    send(conn, { kind: 'subagent-transcript-unsubscribe', sessionId: 'native-1', agentId: 'a1' })
  })

  it('answers subscribe with an error frame when no hub is wired', async () => {
    const { sink, conn } = setup()
    send(conn, { kind: 'subagent-transcript-subscribe', sessionId: 's1', agentId: 'a1' })
    // Narrowed by message: a generic "unknown kind" error from the default
    // branch must NOT satisfy this — the no-hub guard is what's under test.
    await waitForFrame(sink, (f) => f.kind === 'error' && String(f.message).includes('streaming unavailable'))
  })

  it('rejects malformed subscribe frames', async () => {
    const { sink, conn } = setup()
    send(conn, { kind: 'subagent-transcript-subscribe', sessionId: '', agentId: 'a1' })
    // Narrowed by message: pins the malformed-input guard, not the
    // default "unknown kind" fallback.
    await waitForFrame(sink, (f) => f.kind === 'error' && String(f.message).includes('sessionId/agentId required'))
  })
})

describe('SessionConnection: task-output channel', () => {
  function wireTaskOutput(sm: FakeBroadcaster) {
    const pushed: Pushable<TaskOutputDelta>[] = []
    const calls: Array<{ sessionId: string; taskId: string }> = []
    Object.assign(sm, {
      subscribeTaskOutput: (sessionId: string, taskId: string) => {
        calls.push({ sessionId, taskId })
        const p = createPushable<TaskOutputDelta>()
        pushed.push(p)
        return { kind: 'subscribed' as const, iterable: p.iterable, unsubscribe: () => p.end() }
      },
    })
    return { pushed, calls }
  }

  it('forwards the snapshot, increments and closed, then stops on unsubscribe', async () => {
    const sm = new FakeBroadcaster()
    const { pushed, calls } = wireTaskOutput(sm)
    const { sink, conn } = setup(sm)

    send(conn, { kind: 'task-output-subscribe', sessionId: 's1', taskId: 't1' })
    await tick()
    expect(calls).toEqual([{ sessionId: 's1', taskId: 't1' }])

    pushed[0].push({ reset: true, earliest: 0, total: 2, chunks: [{ at: 0, bytes: 2, channel: 'stdout', text: 'hi' }] })
    const snap = await waitForFrame(sink, (f) => f.kind === 'task-output' && f.reset === true)
    expect(snap).toMatchObject({ kind: 'task-output', sessionId: 's1', taskId: 't1' })

    pushed[0].push({ reset: false, earliest: 0, total: 3, chunks: [{ at: 2, bytes: 1, channel: 'stderr', text: '!' }] })
    await waitForFrame(sink, (f) => f.kind === 'task-output' && f.reset === false)

    pushed[0].push({ reset: false, earliest: 0, total: 3, closed: true, chunks: [] })
    await waitForFrame(sink, (f) => f.kind === 'task-output' && f.closed === true)

    // A duplicate subscribe is a no-op — one hub subscription per key.
    send(conn, { kind: 'task-output-subscribe', sessionId: 's1', taskId: 't1' })
    expect(calls).toHaveLength(1)

    send(conn, { kind: 'task-output-unsubscribe', sessionId: 's1', taskId: 't1' })
    const before = sink.frames.length
    pushed[0].push({ reset: false, earliest: 0, total: 4, chunks: [] })
    await tick()
    expect(sink.frames.length).toBe(before)
  })

  it('answers an unavailable run with an error frame carrying the task and cause', async () => {
    const { sink, conn } = setup() // FakeBroadcaster reports no live run record
    send(conn, { kind: 'task-output-subscribe', sessionId: 's1', taskId: 't1' })
    const frame = await waitForFrame(
      sink,
      (f) => f.kind === 'error' && String(f.message).includes('task output streaming unavailable'),
    )
    // The pane attributes the refusal by taskId and explains it by reason —
    // without both, every miss would read as one session-blaming sentence.
    expect(frame).toMatchObject({ sessionId: 's1', taskId: 't1', reason: 'task-not-live' })
  })

  it('surfaces a thrown subscribe error without registering a subscription', async () => {
    const sm = new FakeBroadcaster()
    Object.assign(sm, {
      subscribeTaskOutput: () => { throw new Error('session s9 not found') },
    })
    const { sink, conn } = setup(sm)
    send(conn, { kind: 'task-output-subscribe', sessionId: 's9', taskId: 't1' })
    await waitForFrame(sink, (f) => f.kind === 'error' && String(f.message).includes('session s9 not found'))
    send(conn, { kind: 'task-output-unsubscribe', sessionId: 's9', taskId: 't1' })
  })

  it('rejects malformed subscribe frames', async () => {
    const { sink, conn } = setup()
    send(conn, { kind: 'task-output-subscribe', sessionId: 's1', taskId: '' })
    await waitForFrame(sink, (f) => f.kind === 'error' && String(f.message).includes('sessionId/taskId required'))
  })

  it('tears the channel down when the connection closes', async () => {
    const sm = new FakeBroadcaster()
    const { pushed } = wireTaskOutput(sm)
    const { sink, conn } = setup(sm)
    send(conn, { kind: 'task-output-subscribe', sessionId: 's1', taskId: 't1' })
    await tick()
    const p = pushed[0]
    conn.close()
    // The queue was ended by the unsubscribe, so a late push never reaches the
    // closed sink (and the sink itself is closed anyway).
    p.push({ reset: false, earliest: 0, total: 1, chunks: [] })
    await tick()
    expect(sink.kinds('task-output')).toHaveLength(0)
  })
})

describe('stream-events batching (streamEventsV1 capability)', () => {
  const streamEvent = (uuid: string, text: string, parent: string | null = null): SDKMessage =>
    ({
      type: 'stream_event',
      uuid,
      parent_tool_use_id: parent,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    }) as unknown as SDKMessage

  async function subscribeWithBatch(): Promise<{
    sm: FakeBroadcaster
    sess: FakeSession
    sink: FakeSink
    conn: SessionConnection
  }> {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'hello', capabilities: ['streamEventsV1'] })
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.sessionId === 's1')
    sink.reset()
    return { sm, sess, sink, conn }
  }

  it('batches stream_events into one ordered frame and flushes before a durable frame', async () => {
    const { sess, sink, conn } = await subscribeWithBatch()
    sess.messages.push(streamEvent('se-1', 'a'))
    sess.messages.push(streamEvent('se-2', 'b', 'toolu_sub'))
    sess.messages.push(streamEvent('se-3', 'c'))
    sess.messages.push(assistant('final', 'a-final'))
    const durable = await waitForFrame(sink, (f) => f.kind === 'message' && (f.message as { uuid?: string }).uuid === 'a-final')
    expect(durable.kind).toBe('message')
    const kinds = sink.frames.map((f) => f.kind)
    const batchIndex = kinds.indexOf('stream-events')
    const messageIndex = kinds.indexOf('message')
    expect(batchIndex).toBeGreaterThanOrEqual(0)
    expect(batchIndex).toBeLessThan(messageIndex)
    const batch = sink.kinds('stream-events')[0] as unknown as {
      kind: 'stream-events'
      sessionId: string
      items: Array<{ parent_tool_use_id?: string | null; uuid?: string; event: { delta?: { text?: string } } }>
    }
    expect(batch.sessionId).toBe('s1')
    expect(batch.items.map((item) => item.uuid)).toEqual(['se-1', 'se-2', 'se-3'])
    expect(batch.items.map((item) => item.parent_tool_use_id)).toEqual([null, 'toolu_sub', null])
    expect(batch.items.map((item) => item.event.delta?.text)).toEqual(['a', 'b', 'c'])
    expect(sink.kinds('message').filter((f) => ((f as { message?: { type?: string } }).message?.type === 'stream_event'))).toEqual([])
    conn.close()
  })

  it('keeps the legacy per-event message path when the capability is absent', async () => {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'hello', capabilities: ['taskOutputV1'] })
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.sessionId === 's1')
    sink.reset()
    sess.messages.push(streamEvent('se-1', 'a'))
    sess.messages.push(streamEvent('se-2', 'b'))
    await waitForFrame(sink, () => sink.kinds('message').length === 2)
    expect(sink.kinds('stream-events')).toHaveLength(0)
    expect(sink.kinds('message').map((f) => (f as { message: { uuid?: string } }).message.uuid)).toEqual(['se-1', 'se-2'])
    conn.close()
  })

  it('flushes a lone stream_event on the window timer', async () => {
    const { sess, sink, conn } = await subscribeWithBatch()
    sess.messages.push(streamEvent('se-1', 'only'))
    const frame = await waitForFrame(sink, (f) => f.kind === 'stream-events')
    const batch = frame as unknown as { items: Array<{ uuid?: string }> }
    expect(batch.items.map((item) => item.uuid)).toEqual(['se-1'])
    conn.close()
  })

  it('flushes at the byte cap without waiting for the window', async () => {
    const { sess, sink, conn } = await subscribeWithBatch()
    const big = 'x'.repeat(200_000)
    sess.messages.push(streamEvent('se-1', big))
    sess.messages.push(streamEvent('se-2', big))
    const frame = await waitForFrame(sink, (f) => f.kind === 'stream-events')
    const batch = frame as unknown as { items: Array<{ uuid?: string }> }
    expect(batch.items.map((item) => item.uuid)).toEqual(['se-1', 'se-2'])
    conn.close()
  })

  it('flushes at the item cap without waiting for the window', async () => {
    const { sess, sink, conn } = await subscribeWithBatch()
    for (let i = 0; i < 16; i++) sess.messages.push(streamEvent(`se-${i}`, 'x'))
    const frame = await waitForFrame(sink, (f) => f.kind === 'stream-events')
    const batch = frame as unknown as { items: Array<{ uuid?: string }> }
    expect(batch.items).toHaveLength(16)
    expect(batch.items[0]!.uuid).toBe('se-0')
    expect(batch.items[15]!.uuid).toBe('se-15')
    conn.close()
  })

  it('flushes before transcript-rebased and session-cleared barriers', async () => {
    const sm = new FakeBroadcaster()
    const sess = sm.addSession('s1', { running: true })
    const clearedChan = chan<unknown>()
    sm.clearedSub = countedSub(clearedChan)
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'hello', capabilities: ['streamEventsV1'] })
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.sessionId === 's1')
    sink.reset()
    sess.messages.push(streamEvent('se-1', 'a'))
    sess.messages.push({ kind: 'transcript-rebased', sessionId: 's1', reason: 'ordered-rebuild', generation: 2, headSeq: 0 } as unknown as SDKMessage)
    sess.messages.push(streamEvent('se-2', 'b'))
    clearedChan.push({ clearedGeneration: 9 })
    await waitForFrame(sink, (f) => f.kind === 'session-cleared')
    const kinds = sink.frames.map((f) => f.kind)
    const clearedIndex = kinds.indexOf('session-cleared')
    expect(clearedIndex).toBeGreaterThanOrEqual(0)
    expect(kinds.indexOf('stream-events')).toBeLessThan(kinds.indexOf('transcript-rebased'))
    expect(kinds.lastIndexOf('stream-events')).toBeLessThan(clearedIndex)
    conn.close()
  })

  it('drops a pending batch on unsubscribe/teardown without a late frame', async () => {
    const { sess, sink, conn } = await subscribeWithBatch()
    sess.messages.push(streamEvent('se-1', 'pending'))
    await tick()
    send(conn, { kind: 'unsubscribe', sessionId: 's1' })
    await new Promise<void>((r) => setTimeout(r, 40))
    expect(sink.kinds('stream-events')).toHaveLength(0)
    conn.close()
  })
})

describe('ordered-rebase capability negotiation (spec §8.3)', () => {
  it('refuses a subscribe without orderedRebase on a rebuilt session', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    sm.requiresRebase.add('s1')
    const { sink, conn } = setup(sm)
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.sessionId === 's1')
    expect(sink.kinds('subscribe-result')).toEqual([
      { kind: 'subscribe-result', sessionId: 's1', ok: false, reason: 'refused' },
    ])
    expect(sink.kinds('error').some((f) => f.kind === 'error' && String(f.message).includes('client-upgrade-required'))).toBe(true)
    // No channel was wired: the legacy tab must not receive rebuilt frames.
    expect(sm.subscribeOpts).toEqual([])
    conn.close()
  })

  it('serves a subscribe declaring orderedRebase on a rebuilt session', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    sm.requiresRebase.add('s1')
    const { sink, conn } = setup(sm)
    send(conn, { kind: 'subscribe', sessionId: 's1', orderedRebase: true })
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.sessionId === 's1' && f.ok === true)
    expect(sm.subscribeOpts).toEqual([{ sessionId: 's1', orderedRebase: true }])
    conn.close()
  })

  it('passes the declared capability through on ordinary sessions', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    send(conn, { kind: 'subscribe', sessionId: 's1', orderedRebase: true })
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.sessionId === 's1' && f.ok === true)
    expect(sm.subscribeOpts).toEqual([{ sessionId: 's1', orderedRebase: true }])
    conn.close()
  })

  it('holds a subscribe across an in-flight reconcile, then refuses it if the rebuild committed (gate race)', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    let release!: () => void
    sm.reconcileGate = new Promise<void>((r) => { release = r })
    const { sink, conn } = setup(sm)
    // An incapable subscribe lands WHILE a reconcile is in flight (before the
    // rebuild has committed, so requiresRebase is still false). It must be
    // held — not wired onto the old generation ahead of the rebuild.
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    expect(sink.kinds('subscribe-result')).toEqual([])
    expect(sm.subscribeOpts).toEqual([])
    // The rebuild commits during the await: the session now requires rebase.
    sm.requiresRebase.add('s1')
    release()
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.sessionId === 's1')
    expect(sink.kinds('subscribe-result')).toEqual([
      { kind: 'subscribe-result', sessionId: 's1', ok: false, reason: 'refused' },
    ])
    expect(sm.subscribeOpts).toEqual([])
    conn.close()
  })

  it('a capable subscribe held across an in-flight reconcile is served after it commits', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    let release!: () => void
    sm.reconcileGate = new Promise<void>((r) => { release = r })
    const { sink, conn } = setup(sm)
    send(conn, { kind: 'subscribe', sessionId: 's1', orderedRebase: true })
    await tick()
    expect(sink.kinds('subscribe-result')).toEqual([])
    sm.requiresRebase.add('s1')
    release()
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.sessionId === 's1' && f.ok === true)
    expect(sm.subscribeOpts).toEqual([{ sessionId: 's1', orderedRebase: true }])
    conn.close()
  })

  it('refuses an incapable re-serve on a rebuilt session', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    send(conn, { kind: 'subscribe', sessionId: 's1', orderedRebase: true })
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.sessionId === 's1' && f.ok === true)
    // The session rebuilds while the channel is held; a re-subscribe that
    // no longer declares the capability is refused.
    sm.requiresRebase.add('s1')
    sink.reset()
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.sessionId === 's1')
    expect(sink.kinds('subscribe-result')).toEqual([
      { kind: 'subscribe-result', sessionId: 's1', ok: false, reason: 'refused' },
    ])
    conn.close()
  })
})

describe('ordered-rebase in-flight subscribe retry', () => {
  it('re-runs with the latest capability declaration when a subscribe raced an in-flight one', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: false }) // dormant → auto-resume await opens the in-flight window
    sm.requiresRebase.add('s1')
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const origResume = sm.resume.bind(sm)
    sm.resume = async (id: string) => { await gate; return origResume(id) }
    const { sink, conn } = setup(sm)
    // First subscribe: incapable, parks in the auto-resume await.
    send(conn, { kind: 'subscribe', sessionId: 's1' })
    await tick()
    // Second subscribe while the first is in flight: capable, queues a retry.
    send(conn, { kind: 'subscribe', sessionId: 's1', orderedRebase: true })
    release()
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.sessionId === 's1' && f.ok === true)
    // The first attempt was refused (incapable); the retry served with the
    // SECOND frame's capability — not the first frame's.
    const results = sink.frames.filter(
      (f): f is Extract<WsServerFrame, { kind: 'subscribe-result' }> =>
        f.kind === 'subscribe-result' && f.sessionId === 's1',
    )
    expect(results.some((f) => !f.ok && f.reason === 'refused')).toBe(true)
    expect(sm.subscribeOpts).toEqual([{ sessionId: 's1', orderedRebase: true }])
    conn.close()
  })
})

describe('ordered-rebase envelope and generation passthrough (spec §8.3)', () => {
  it('forwards a transcript-rebased envelope unwrapped on the primary queue', async () => {
    const sm = new FakeBroadcaster()
    const s = sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    send(conn, { kind: 'subscribe', sessionId: 's1', orderedRebase: true })
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.sessionId === 's1' && f.ok === true)
    const envelope = { kind: 'transcript-rebased', sessionId: 's1', reason: 'ordered-rebuild', generation: 5, headSeq: 3 }
    s.messages.push(envelope as unknown as SDKMessage)
    await waitForFrame(sink, (f) => f.kind === 'transcript-rebased')
    // NOT wrapped as kind:'message' — the client routes it as a control frame.
    expect(sink.kinds('transcript-rebased')).toEqual([envelope])
    expect(sink.kinds('message')).toEqual([])
    conn.close()
  })

  it('forwards generation on msgstat frames and dialog-resolved', async () => {
    const sm = new FakeBroadcaster()
    const s = sm.addSession('s1', { running: true })
    const { sink, conn } = setup(sm)
    send(conn, { kind: 'subscribe', sessionId: 's1', orderedRebase: true })
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.sessionId === 's1' && f.ok === true)
    s.msgstat.push({ kind: 'message-consumed', sessionId: 's1', uuid: 'u1', consumedAt: 1, generation: 5 })
    s.msgstat.push({ kind: 'messages-withdrawn', sessionId: 's1', uuids: ['u2'], generation: 5 })
    s.msgstat.push({ kind: 'message-steered', sessionId: 's1', uuid: 'u3', state: 'injected', generation: 5 })
    s.dialogs.push({ kind: 'resolved', did: 'd1', decision: { behavior: 'cancelled' }, retractedMessageUuids: ['u4'], generation: 5 } as never)
    await waitForFrame(sink, (f) => f.kind === 'dialog-resolved')
    const consumed = sink.kinds('message-consumed')[0]
    const withdrawn = sink.kinds('messages-withdrawn')[0]
    const steered = sink.kinds('message-steered')[0]
    const dialog = sink.kinds('dialog-resolved')[0]
    expect(consumed).toMatchObject({ uuid: 'u1', generation: 5 })
    expect(withdrawn).toMatchObject({ uuids: ['u2'], generation: 5 })
    expect(steered).toMatchObject({ uuid: 'u3', generation: 5 })
    expect(dialog).toMatchObject({ id: 'd1', generation: 5 })
    conn.close()
  })
})

describe('session-cleared clearedGeneration forwarding (spec §8.3)', () => {
  it('forwards clearedGeneration from the channel to the sink (not a bare frame)', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    const clearedChan = chan<unknown>()
    sm.clearedSub = countedSub(clearedChan)
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1', orderedRebase: true })
    await waitForFrame(sink, (f) => f.kind === 'subscribe-result' && f.sessionId === 's1' && f.ok === true)
    clearedChan.push({ kind: 'session-cleared', sessionId: 's1', clearedGeneration: 7 })
    await waitForFrame(sink, (f) => f.kind === 'session-cleared')
    expect(sink.kinds('session-cleared')).toEqual([
      { kind: 'session-cleared', sessionId: 's1', clearedGeneration: 7 },
    ])
    conn.close()
  })
})

describe('attached epoch carriage (spec §8.3, Task 5)', () => {
  it('attached carries tombstoneEpoch/rebaseEpoch/clearEpoch from transcriptEpochs', async () => {
    const sm = new FakeBroadcaster()
    sm.addSession('s1', { running: true })
    sm.heads.set('s1', { generation: 5, headSeq: 10 })
    sm.epochs.set('s1', { tombstoneEpoch: 3, rebaseEpoch: 2, clearEpoch: 1, lastFullResetGeneration: 4 })
    const { sink, conn } = setup(sm)
    conn.start()
    send(conn, { kind: 'subscribe', sessionId: 's1', orderedRebase: true })
    await waitForFrame(sink, (f) => f.kind === 'attached' && f.sessionId === 's1')
    expect(sink.kinds('attached')).toEqual([
      { kind: 'attached', sessionId: 's1', generation: 5, headSeq: 10, tombstoneEpoch: 3, rebaseEpoch: 2, clearEpoch: 1, lastFullResetGeneration: 4 },
    ])
    conn.close()
  })
})

describe('update-info always-on channel', () => {
  const info = (over: Partial<UpdateInfo> = {}): UpdateInfo => ({
    current: '1.0.0',
    packageName: 'claude-react-web',
    installMethod: 'global',
    hasUpdate: false,
    source: 'npm',
    ...over,
  })

  beforeEach(() => {
    __resetUpdateInfoHubForTests()
  })
  afterEach(() => {
    __resetUpdateInfoHubForTests()
  })

  it('seeds the latest published snapshot on start and fans out changes', async () => {
    publishUpdateInfo(info({ latest: '1.1.0', hasUpdate: true }))
    const { sink, conn } = setup()
    conn.start()
    const seeds = sink.kinds('update-info')
    expect(seeds).toHaveLength(1)
    expect(seeds[0]).toMatchObject({ kind: 'update-info', info: expect.objectContaining({ latest: '1.1.0' }) })

    publishUpdateInfo(info({ latest: '1.2.0', hasUpdate: true }))
    await tick()
    const frames = sink.kinds('update-info')
    expect(frames).toHaveLength(2)
    expect(frames[1]).toMatchObject({ info: expect.objectContaining({ latest: '1.2.0' }) })
    conn.close()
  })

  it('a second connection started later is seeded the latest snapshot without a new probe', async () => {
    publishUpdateInfo(info({ latest: '1.1.0' }))
    const first = setup()
    first.conn.start()
    publishUpdateInfo(info({ latest: '1.2.0' }))
    await tick()

    const second = setup()
    second.conn.start()
    const seeds = second.sink.kinds('update-info')
    expect(seeds).toHaveLength(1)
    expect(seeds[0]).toMatchObject({ info: expect.objectContaining({ latest: '1.2.0' }) })
    first.conn.close()
    second.conn.close()
  })

  it('cold hub seeds the checker cache fallback', () => {
    const { sink, conn } = setup()
    conn.start()
    const seeds = sink.kinds('update-info')
    expect(seeds).toHaveLength(1)
    expect(seeds[0]).toMatchObject({
      kind: 'update-info',
      info: expect.objectContaining({ packageName: 'claude-react-web', source: 'npm' }),
    })
    conn.close()
  })
})


describe('SessionConnection — session badge channel', () => {
  it('forwards snapshot + changes and unsubscribes on close', async () => {
    const sm = new FakeBroadcaster()
    const sink = new FakeSink()
    const registry = new SessionBadgeRegistry()
    registry.set('com.acme.feishu', 'com.acme.feishu.feishu', 's1')
    const appPlugins: AppPluginBroadcaster = {
      subscribeAppPlugins: () => ({
        iterable: (async function* () {})(),
        snapshot: [],
        unsubscribe: () => {},
      }),
      subscribeSessionBadges: () => registry.subscribeSessionBadges(),
    }
    const conn = new SessionConnection({ sm, appPlugins }, sink)
    conn.start()
    await tick()
    expect(sink.kinds('session-badges-snapshot')).toEqual([
      {
        kind: 'session-badges-snapshot',
        badges: [{ pluginId: 'com.acme.feishu', badgeId: 'com.acme.feishu.feishu', sessionId: 's1' }],
      },
    ])

    registry.set('com.acme.feishu', 'com.acme.feishu.feishu', 's2')
    await tick()
    expect(sink.kinds('session-badge-changed')).toEqual([
      {
        kind: 'session-badge-changed',
        badge: { pluginId: 'com.acme.feishu', badgeId: 'com.acme.feishu.feishu', sessionId: 's2' },
        present: true,
      },
    ])

    conn.close()
    registry.set('com.acme.feishu', 'com.acme.feishu.feishu', 's3')
    await tick()
    expect(sink.kinds('session-badge-changed')).toHaveLength(1)
  })
})
