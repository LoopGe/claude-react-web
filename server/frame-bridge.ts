// Transport-agnostic bridge between one client connection and the
// SessionManager's fan-out iterables.
//
// This is the body that used to live inside `wss.on('connection', ...)` in
// ws.ts, extracted so a second transport (an Electron MessagePort, a Unix
// socket, …) can drive the exact same behavior. It owns:
//   - the global session-list channel + global permission/notification mirror
//   - the app-plugin channel
//   - per-session subscribe/unsubscribe: ack + attached handshake, pending
//     request re-broadcast, live drivers, teardown
//   - client-frame validation (subscribe / unsubscribe / ping)
// and it writes through a {@link FrameSink}, which owns queueing/backpressure.
//
// The SessionManager already publishes everything through its
// `subscribeGlobal / subscribe / subscribePermissions / …` iterables; this
// module is a thin fan-out bridge and never calls a SessionManager mutator.
//
// Subscribe is transactional: we fetch the pending-request snapshots, then
// the live iterable — in that order, synchronously — so there's no gap during
// which a newly-produced event could be missed. Transcript history is NOT
// served here (the seq-window protocol pages it over REST).

import type { SessionBroadcaster } from './session-types.js'
import type { SessionStats } from '../shared/session-stats.js'
import { taskSnapshotRevision } from './session-broadcaster.js'
import type { AppPluginBroadcaster } from './app-plugins/event-bus.js'
import type { ConnectorAccountBroadcaster } from './connector-accounts/registry.js'
import type { SubagentTranscriptSource } from './subagent-transcript-source.js'
import type { SettingsChangeHub } from './settings-change-hub.js'
import { createLogger } from './log.js'
import { metrics } from './metrics.js'
import { subscribeUpdateInfo } from './update-info-hub.js'
import { subscribeAutomations } from './automation-hub.js'
import { getCachedUpdateInfo } from './update-checker.js'
import { imagePayloadOfMessage } from '../shared/user-frames.js'
import { SliceBudget } from './cooperative-yield.js'
import {
  WS_CAPABILITY_STREAM_EVENTS,
  type WsClientFrame,
  type WsGitSnapshot,
  WsMessageConsumed,
  WsMessageSteered,
  WsMessageQueued,
  WsMessagesEvicted,
  WsMessagesWithdrawn,
  WsPromptSuggestion,
  WsServerFrame,
  WsSubscribeResultReason,
  WsSubagentTranscriptSubscribe,
  WsSubagentTranscriptUnsubscribe,
  WsTaskOutputSubscribe,
  WsTaskOutputUnsubscribe,
  WsTasklistSnapshot,
  WsTeamSubscribe,
  WsTeamUnsubscribe,
  WsTerminalSubscribe,
  WsTerminalUnsubscribe,
  WsTerminalCreate,
  WsTerminalInput,
  WsTerminalResize,
  WsTerminalResync,
  WsTerminalClose,
  WsAppPluginMediaSubscribe,
  WsAppPluginMediaUnsubscribe,
  WsTranscriptRebased,
  WsRebuildWaiting,
  WsTurnChanges,
  WsStreamEvents,
  WsStreamEventItem,
} from './ws-protocol.js'
import type { HookRunRecord, HookRuntimeEvent } from '../shared/hooks.js'
import { randomUUID } from 'node:crypto'
import { TASK_SNAPSHOT_MAX_CHARS, type TaskRecordUi } from '../shared/tasks.js'

// Same scope as the old ws.ts logger so log output is unchanged.
const log = createLogger('ws')

/** Write endpoint for one client connection.
 *
 *  `send` takes a frame object; `sendRaw` takes an already-serialized frame
 *  string (the hot `message` path shares one JSON string across every
 *  subscribed connection). Implementations own their own queueing,
 *  backpressure and overflow policy — the bridge only ever calls these.
 *
 *  `close` stops accepting frames and releases resources; the bridge calls it
 *  exactly once on teardown. */
export interface FrameSink {
  send(frame: WsServerFrame): void
  sendRaw(data: string, kind?: string): void
  close(): void
  /** Optional transport-level drain used by large chunked snapshots. */
  waitForDrain?(cancelled?: AbortSignal): Promise<void>
  /** Optional binary frame path (App Plugin panel media). Delivers one
   *  already-encoded binary envelope straight to the transport, bypassing the
   *  string queue (frames are latest-wins). Returns whether the transport
   *  accepted the frame; false when closed or dropped by backpressure.
   *  Optional so existing test doubles and sockets without a binary path keep
   *  compiling; the bridge falls back to reporting false. */
  sendBinary?(data: Uint8Array): boolean
}

/** Max simultaneous App Plugin panel-media subscriptions per connection. A
 *  client that asks for more gets an `error` frame and the extra subscribe is
 *  ignored. */
const MAX_PANEL_MEDIA_SUBSCRIPTIONS = 8

function panelMediaKey(pluginId: string, panelId: string, sessionId: string): string {
  return `${pluginId}\u0000${panelId}\u0000${sessionId}`
}

export interface FrameBridgeDeps {
  sm: SessionBroadcaster
  appPlugins?: AppPluginBroadcaster
  /** Connector account state snapshot + change feed (WS channel). */
  connectorAccounts?: ConnectorAccountBroadcaster
  /** Optional provider-neutral subagent transcript source. When absent, a
   *  `subagent-transcript-subscribe` frame is answered with an `error`. */
  subagentTranscripts?: SubagentTranscriptSource
  /** Shared settings-store notifications (MCP/snippets/agents/uploads/config). */
  settingsChangeHub?: SettingsChangeHub
}

function hookSnapshotEvent(run: HookRunRecord): HookRuntimeEvent {
  if (run.status === 'started') return { kind: 'started', run }
  if (run.status === 'progress') return { kind: 'progress', run }
  return { kind: 'completed', run }
}

/** Shared cache of serialized `message` frames, keyed by the SDK message
 *  object identity. The pump pushes the SAME message object reference into
 *  every subscriber's async-subscription queue (no per-subscriber clone),
 *  so every connection subscribed to a session receives an identical
 *  `{ kind: 'message', sessionId, message }` frame. Without this cache each
 *  connection's `sendRaw()` would `JSON.stringify` that frame independently
 *  — M subscribed tabs means M× serialization of the same payload on every
 *  SDK message (the hot path during streaming). A given message object
 *  belongs to exactly one session, so baking `sessionId` into the cached
 *  string is safe. Entries are GC'd automatically when the history ring
 *  evicts the message object. */
const messageFrameJsonCache = new WeakMap<object, string>()

function messageFrameJson(
  sessionId: string,
  message: object,
  seq: number | undefined,
  generation: number | undefined,
): string {
  let json = messageFrameJsonCache.get(message)
  if (json === undefined) {
    // seq + generation ride INSIDE the cached string rather than on the
    // message object: stamping a property on the SDK message would leak it
    // into the ring entry, paged-history JSON and any equality/identity checks; a
    // NON-enumerable property would not work at all (JSON.stringify only
    // serializes enumerable own properties). Seq is append-stable and
    // assigned BEFORE the pump broadcasts (recordTranscriptFor runs ahead of
    // every subscriber push), so the first serialization already sees the
    // final value — caching it per message object is safe. `generation` is
    // captured at seq-assignment time (transcriptFrameMetaOf), so a given
    // message object's generation never changes. TranscriptStore.reset() now
    // has a live caller (native in-place compact, runAutoCompact); it is safe
    // because compact WIPES the ring (s.history = []), so pre-reset message
    // objects are never re-broadcast — the new compact frames are fresh
    // objects with the new generation. Any future reset() caller that keeps
    // old objects broadcasting MUST invalidate messageFrameJsonCache.
    const imagePayload = imagePayloadOfMessage(message)
    if (imagePayload.images > 0) {
      metrics.count('ws_message_images', undefined, imagePayload.images)
      metrics.count('ws_message_image_base64_bytes', undefined, imagePayload.bytes)
    }
    json = JSON.stringify(
      seq === undefined
        ? { kind: 'message', sessionId, message }
        : { kind: 'message', sessionId, seq, generation, message },
    )
    messageFrameJsonCache.set(message, json)
  }
  return json
}

/** Send small rosters directly and split extreme metadata into bounded JSON
 *  fragments. The client joins each baseline before parsing, so no task or
 *  identity field is dropped when the aggregate exceeds one frame's budget. */
async function sendTasksSnapshot(
  sink: FrameSink,
  sessionId: string,
  tasks: TaskRecordUi[],
  capable: boolean,
  onUpgradeRequired: () => void,
  isStopped: () => boolean,
  cancelled: AbortSignal,
  isStale: () => boolean = () => false,
  cancelStaleChunks = true,
): Promise<void> {
  if (isStopped() || isStale()) return
  const data = JSON.stringify(tasks)
  const framePrefix = `{"kind":"tasks-snapshot","sessionId":${JSON.stringify(sessionId)},"tasks":`
  const frameLength = framePrefix.length + data.length + 1
  const requiresV1 = tasks.some((task) => task.resultRef?.projection === 'partial') || frameLength > TASK_SNAPSHOT_MAX_CHARS
  if (requiresV1 && !capable) {
    onUpgradeRequired()
    return
  }
  if (frameLength <= TASK_SNAPSHOT_MAX_CHARS) {
    sink.sendRaw(`${framePrefix}${data}}`, 'tasks-snapshot')
    return
  }
  const baselineId = randomUUID()
  // JSON escaping can expand one source code unit to six. Reserve the frame
  // envelope as well, so the serialized chunk—not merely `data`—stays bounded.
  const sourceChunkChars = Math.floor((TASK_SNAPSHOT_MAX_CHARS - 4_096) / 6)
  const totalChunks = Math.ceil(data.length / sourceChunkChars)
  for (let chunk = 0; chunk < totalChunks; chunk++) {
    if (isStopped() || (cancelStaleChunks && isStale())) return
    sink.send({
      kind: 'tasks-snapshot-chunk', sessionId, baselineId, chunk, totalChunks,
      data: data.slice(chunk * sourceChunkChars, (chunk + 1) * sourceChunkChars),
    })
    if (chunk + 1 === totalChunks) return
    if (isStopped()) return
    if (sink.waitForDrain) await sink.waitForDrain(cancelled)
    else {
      await new Promise<void>((resolve) => {
        const done = () => {
          cancelled.removeEventListener('abort', done)
          resolve()
        }
        if (cancelled.aborted) done()
        else {
          cancelled.addEventListener('abort', done, { once: true })
          setImmediate(done)
        }
      })
    }
  }
}

/** Normalize one prompt-suggestion payload into the WS frame.
 *
 *  The pump pushes `{ suggestion, suggestions }`; the cached reconnect
 *  snapshot carries the same pair. A bare string is the older shape. The
 *  frame keeps `suggestion` = the first candidate and adds `suggestions` only
 *  for a batch, so a single answer is byte-identical to the pre-batch wire. */
function promptSuggestionFrameOf(sessionId: string, payload: unknown): WsPromptSuggestion | null {
  const box = typeof payload === 'object' && payload !== null
    ? (payload as { suggestion?: unknown; suggestions?: unknown })
    : { suggestion: payload }
  const batch = Array.isArray(box.suggestions)
    ? box.suggestions.filter((s): s is string => typeof s === 'string' && s.length > 0)
    : []
  const suggestion = typeof box.suggestion === 'string' && box.suggestion ? box.suggestion : batch[0]
  if (typeof suggestion !== 'string' || !suggestion) return null
  const suggestions = batch[0] === suggestion ? batch : [suggestion, ...batch.filter((s) => s !== suggestion)]
  return {
    kind: 'prompt-suggestion',
    sessionId,
    suggestion,
    ...(suggestions.length > 1 ? { suggestions } : {}),
  }
}

/** Per-session subscription state held inside one connection. The cleanup
 *  fn lets us tear the session's driver down when the connection closes or
 *  the client unsubscribes. */
interface SessionSub {
  sessionId: string
  cleanup: () => void
  taskSend: Promise<void>
  taskAbort: AbortController
}

// ── Live stream-event batching (capability `streamEventsV1`) ────────────────
// Ephemeral `stream_event` deltas are coalesced per connection/session into
// `stream-events` frames (see shared/ws-protocol.ts). One animation-frame
// window keeps first-token latency bounded while collapsing bursts; the
// count/bytes caps keep a single frame bounded. Legacy connections (no
// capability) keep the per-event `message` path untouched.

export const STREAM_EVENT_BATCH_WINDOW_MS = 16
export const STREAM_EVENT_BATCH_MAX_ITEMS = 16
export const STREAM_EVENT_BATCH_MAX_CHARS = 256 * 1024

export type StreamEventBatchFlushReason = 'window' | 'count' | 'bytes' | 'barrier' | 'teardown'

interface ExtractedStreamEvent {
  item: WsStreamEventItem
  chars: number
}

/** Extract the wire item for one SDK `stream_event` object; null = not a
 *  batchable stream event. */
function extractStreamEventItem(value: unknown): ExtractedStreamEvent | null {
  if (!value || typeof value !== 'object') return null
  const msg = value as {
    type?: unknown
    parent_tool_use_id?: unknown
    uuid?: unknown
    receivedAt?: unknown
    event?: unknown
  }
  if (msg.type !== 'stream_event' || !('event' in msg)) return null
  const item: WsStreamEventItem = {
    ...(typeof msg.parent_tool_use_id === 'string' || msg.parent_tool_use_id === null
      ? { parent_tool_use_id: msg.parent_tool_use_id }
      : {}),
    ...(typeof msg.uuid === 'string' ? { uuid: msg.uuid } : {}),
    ...(typeof msg.receivedAt === 'number' ? { receivedAt: msg.receivedAt } : {}),
    event: msg.event,
  }
  return { item, chars: estimateStreamEventChars(msg.event) }
}

/** Cheap payload-size estimate for the per-batch byte cap (avoids a
 *  JSON.stringify per event that would defeat the batch-serialization win). */
function estimateStreamEventChars(event: unknown): number {
  if (!event || typeof event !== 'object') return 64
  const ev = event as Record<string, unknown>
  let chars = 128
  const addStrings = (obj: unknown, keys: readonly string[]): void => {
    if (!obj || typeof obj !== 'object') return
    const rec = obj as Record<string, unknown>
    for (const key of keys) {
      const v = rec[key]
      if (typeof v === 'string') chars += v.length
    }
  }
  addStrings(ev.delta, ['text', 'thinking', 'partial_json', 'signature'])
  addStrings(ev.content_block, ['text', 'thinking', 'partial_json'])
  addStrings(ev.message, ['id'])
  return chars
}

export interface StreamEventBatcher {
  /** Buffer one SDK message when it is a batchable stream_event. Returns
   *  true when consumed into the batch (false = caller sends normally). */
  push(value: unknown): boolean
  /** Flush any pending batch now (no-op when empty). */
  flush(reason: StreamEventBatchFlushReason): void
  /** Drop pending items + timer without sending (teardown). */
  dispose(): void
}

export function createStreamEventBatcher(
  sessionId: string,
  sink: FrameSink,
  isStopped: () => boolean,
): StreamEventBatcher {
  let pending: WsStreamEventItem[] = []
  let pendingChars = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const flush = (reason: StreamEventBatchFlushReason): void => {
    clearTimer()
    if (pending.length === 0) return
    const items = pending
    pending = []
    pendingChars = 0
    if (reason === 'teardown' || isStopped()) return
    const started = performance.now()
    const frame: WsStreamEvents = { kind: 'stream-events', sessionId, items }
    const json = JSON.stringify(frame)
    metrics.observe('ws_stream_event_batch_serialize_ms', performance.now() - started)
    metrics.count('ws_stream_event_batches')
    metrics.count('ws_stream_event_batch_items', undefined, items.length)
    metrics.count('ws_stream_event_batch_flushes', { reason })
    metrics.observe('ws_stream_event_batch_size', items.length)
    sink.sendRaw(json, 'stream-events')
  }

  const arm = (): void => {
    if (timer !== null) return
    timer = setTimeout(() => {
      timer = null
      flush('window')
    }, STREAM_EVENT_BATCH_WINDOW_MS)
    // Never hold the process open solely to drain a batch timer.
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref()
    }
  }

  return {
    push(value) {
      const extracted = extractStreamEventItem(value)
      if (!extracted) return false
      if (isStopped()) return true
      if (pending.length === 0) arm()
      pending.push(extracted.item)
      pendingChars += extracted.chars
      if (pending.length >= STREAM_EVENT_BATCH_MAX_ITEMS) flush('count')
      else if (pendingChars >= STREAM_EVENT_BATCH_MAX_CHARS) flush('bytes')
      return true
    },
    flush,
    dispose() {
      clearTimer()
      pending = []
      pendingChars = 0
    },
  }
}

/**
 * One client connection. Construct it, wire the transport's own inbound
 * handlers, then call {@link start} to begin the always-on channels.
 */
export class SessionConnection {
  private readonly sink: FrameSink
  private taskOutputV1 = false
  private streamEventsV1 = false
  private taskResultUpgradeWarned = new Set<string>()
  private readonly sm: SessionBroadcaster
  private readonly appPlugins?: AppPluginBroadcaster
  private readonly connectorAccounts?: ConnectorAccountBroadcaster
  private readonly subagentTranscripts?: SubagentTranscriptSource
  private readonly settingsChangeHub?: SettingsChangeHub

  private readonly subs = new Map<string, SessionSub>()
  /** Live subagent-transcript subscriptions keyed by `sessionId::agentId`. */
  private readonly subagentSubs = new Map<string, { unsubscribe: () => void }>()
  /** Live task-output subscriptions keyed by `sessionId::taskId`. Independent
   *  of the message channel and of the subagent channel: the Tasks panel opens
   *  the stream for one run only. */
  private readonly taskOutputSubs = new Map<string, { unsubscribe: () => void }>()
  /** Live team-snapshot subscriptions keyed by team rootId. Independent of
   *  the per-session message channel: the Team panel subscribes without
   *  attaching the lead's transcript. */
  private readonly teamSubs = new Map<string, { unsubscribe: () => void }>()
  private readonly teamStarting = new Set<string>()
  private readonly teamCancelled = new Set<string>()
  /** A subscribe that raced a cancelled in-flight open: reopen once the first
   *  open settles instead of dropping the channel permanently. */
  private readonly teamResubscribe = new Set<string>()
  /** Live terminal-channel subscriptions keyed by sessionId. Independent of
   *  the message channel (`subs`): the terminal overlay attaches without a
   *  transcript subscribe, and the manager serves dormant sessions without
   *  waking the SDK. The stored object is the subscription itself, so the
   *  drive loop's staleness check is an identity comparison. */
  private readonly terminalSubs = new Map<string, NonNullable<ReturnType<SessionBroadcaster['subscribeTerminal']>>>()
  /** Live App Plugin panel-media subscriptions keyed by
   *  `pluginId\0panelId\0sessionId` (plugin API 2.11). Each entry tears down
   *  its media-hub subscription; capped at MAX_PANEL_MEDIA_SUBSCRIPTIONS.
   *  Binary frames go straight to `sink.sendBinary` (never the string queue). */
  private readonly mediaSubs = new Map<string, { unsubscribe: () => void }>()
  /** Sessions whose subscribe-setup is mid-flight (waiting on the
   *  auto-resume await below). Guard: a second subscribe frame for the
   *  same session must not race the first through the await — subs.has()
   *  is only set after it completes. */
  private readonly starting = new Set<string>()
  private readonly startingRetry = new Set<string>()
  private readonly startingCancelled = new Set<string>()
  /** Latest orderedRebase declaration per session — the in-flight retry
   *  path re-runs startSession with the most recent frame's capability. */
  private readonly subscribeCapability = new Map<string, boolean>()

  private globalCleanup: (() => void) | null = null
  private appPluginCleanup: (() => void) | null = null
  private sessionBadgeCleanup: (() => void) | null = null
  private connectorAccountCleanup: (() => void) | null = null
  private clientDebugCleanup: (() => void) | null = null
  private updateInfoCleanup: (() => void) | null = null
  private automationsCleanup: (() => void) | null = null
  private settingsCleanup: (() => void) | null = null
  private closed = false

  constructor(deps: FrameBridgeDeps, sink: FrameSink) {
    this.sm = deps.sm
    this.appPlugins = deps.appPlugins
    this.connectorAccounts = deps.connectorAccounts
    this.subagentTranscripts = deps.subagentTranscripts
    this.settingsChangeHub = deps.settingsChangeHub
    this.sink = sink
  }

  /** Begin the always-on channels (global session list + app plugins +
   *  client-debug). Call once after the transport's inbound listeners are
   *  wired, so no client frame can race channel setup. */
  start(): void {
    this.startGlobal()
    this.startAppPlugins()
    this.startConnectorAccounts()
    this.startSessionBadges()
    this.startClientDebug()
    this.startUpdateInfo()
    this.startAutomations()
    this.startSettingsChanges()
  }

  /** --- connector-account channel (snapshot + per-account changes) --- */
  private startConnectorAccounts(): void {
    if (!this.connectorAccounts) return
    const sub = this.connectorAccounts.subscribeConnectorAccounts()
    this.connectorAccountCleanup = () => sub.unsubscribe()
    void (async () => {
      try {
        for await (const ev of sub.iterable) {
          if (this.closed) return
          if (ev.kind === 'snapshot') {
            this.sink.send({ kind: 'connector-accounts-snapshot', accounts: ev.accounts })
          } else {
            this.sink.send({ kind: 'connector-account-changed', account: ev.account })
          }
        }
      } catch (err) {
        if (!this.closed) {
          this.sink.send({ kind: 'error', message: `connector-accounts channel: ${(err as Error).message}` })
        }
      }
    })()
  }

  /** --- session-badge channel (snapshot + per-badge membership changes) --- */
  private startSessionBadges(): void {
    if (!this.appPlugins?.subscribeSessionBadges) return
    const sub = this.appPlugins.subscribeSessionBadges()
    this.sessionBadgeCleanup = () => sub.unsubscribe()
    void (async () => {
      try {
        for await (const ev of sub.iterable) {
          if (this.closed) return
          if (ev.kind === 'snapshot') {
            this.sink.send({ kind: 'session-badges-snapshot', badges: ev.badges })
          } else {
            this.sink.send({ kind: 'session-badge-changed', badge: ev.badge, present: ev.present })
          }
        }
      } catch (err) {
        if (!this.closed) {
          this.sink.send({ kind: 'error', message: `session-badges channel: ${(err as Error).message}` })
        }
      }
    })()
  }

  /** Forward another host's durable settings-store changes to this client so
   *  open panels can refetch. The frame carries only the store tag. */
  private startSettingsChanges(): void {
    if (!this.settingsChangeHub) return
    this.settingsCleanup = this.settingsChangeHub.subscribe((store) => {
      if (!this.closed) this.sink.send({ kind: 'settings-changed', store })
    })
  }

  // --- global channel: sessions list + global permission mirror ----
  private startGlobal(): void {
    const global = this.sm.subscribeGlobal()
    this.globalCleanup = () => global.unsubscribe()
    this.sink.send({ kind: 'sessions-snapshot', sessions: global.snapshot })
    void (async () => {
      try {
        for await (const ev of global.iterable) {
          if (this.closed) return
          if (ev.kind === 'update') this.sink.send({ kind: 'session-update', session: ev.session })
          else if (ev.kind === 'created') this.sink.send({ kind: 'session-created', session: ev.session, joinGroupOf: ev.joinGroupOf, evictingSource: ev.evictingSource, replacesSource: ev.replacesSource })
          else if (ev.kind === 'removed') this.sink.send({ kind: 'session-removed', id: ev.id })
          else if (ev.kind === 'permission_request') {
            this.sink.send({
              kind: 'global-permission-request',
              sessionId: ev.sessionId,
              request: ev.request,
            })
          } else if (ev.kind === 'cli_notification') {
            this.sink.send({
              kind: 'cli-notification',
              sessionId: ev.sessionId,
              notification: ev.notification,
            })
          }
        }
      } catch (err) {
        if (!this.closed) {
          this.sink.send({ kind: 'error', message: `global channel: ${(err as Error).message}` })
        }
      }
    })()
  }

  // --- update-info channel (always-on, seeded per connection) ---------
  // The hub owns change detection; this channel only seeds + forwards. A
  // reconnecting tab is seeded the latest snapshot, so it heals without a
  // refetch even if every meaningful change happened while it was away.
  private startUpdateInfo(): void {
    const sub = subscribeUpdateInfo()
    this.updateInfoCleanup = () => sub.unsubscribe()
    this.sink.send({ kind: 'update-info', info: sub.snapshot ?? getCachedUpdateInfo() })
    void (async () => {
      try {
        for await (const info of sub.iterable) {
          if (this.closed) return
          this.sink.send({ kind: 'update-info', info })
        }
      } catch (err) {
        if (!this.closed) {
          this.sink.send({ kind: 'error', message: `update-info channel: ${(err as Error).message}` })
        }
      }
    })()
  }

  // --- automations channel (always-on snapshot + change events) --------
  private startAutomations(): void {
    const sub = subscribeAutomations()
    this.automationsCleanup = () => sub.unsubscribe()
    const initial = sub.snapshot ?? { automations: [], now: Date.now() }
    this.sink.send({ kind: 'automations-snapshot', automations: initial.automations, now: initial.now })
    void (async () => {
      try {
        for await (const ev of sub.iterable) {
          if (this.closed) return
          if (ev.kind === 'snapshot') {
            this.sink.send({ kind: 'automations-snapshot', automations: ev.snapshot.automations, now: ev.snapshot.now })
          } else if (ev.kind === 'run-updated') {
            this.sink.send({
              kind: 'automation-run-updated',
              automationId: ev.automationId,
              run: ev.run,
              now: ev.now,
            })
          } else {
            this.sink.send({
              kind: 'automation-changed',
              action: ev.action,
              id: ev.id,
              ...(ev.automation !== undefined ? { automation: ev.automation } : {}),
              now: ev.now,
            })
          }
        }
      } catch (err) {
        if (!this.closed) {
          this.sink.send({ kind: 'error', message: `automations channel: ${(err as Error).message}` })
        }
      }
    })()
  }

  // --- app-plugin channel (snapshot + state/contributions updates) ---
  // Only started when an AppPluginManager was wired in. Mirrors the global
  // channel: subscribe once per connection, fan every event into a frame.
  private startAppPlugins(): void {
    if (!this.appPlugins) return
    const sub = this.appPlugins.subscribeAppPlugins()
    this.appPluginCleanup = () => sub.unsubscribe()
    void (async () => {
      try {
        for await (const ev of sub.iterable) {
          if (this.closed) return
          if (ev.kind === 'snapshot') this.sink.send({ kind: 'app-plugins-snapshot', plugins: ev.plugins, widgetPayloads: ev.widgetPayloads })
          else if (ev.kind === 'state-changed') this.sink.send({ kind: 'app-plugin-state-changed', plugin: ev.plugin })
          else if (ev.kind === 'contributions-changed') {
            this.sink.send({
              kind: 'app-plugin-contributions-changed',
              pluginId: ev.pluginId,
              contributions: ev.contributions,
            })
          }
          else if (ev.kind === 'plugin-event') {
            this.sink.send({ kind: 'app-plugin-event', pluginId: ev.pluginId, widgetId: ev.widgetId, payload: ev.payload })
          }
          else if (ev.kind === 'panel-state') {
            this.sink.send({
              kind: 'app-plugin-panel-state',
              pluginId: ev.pluginId,
              panelId: ev.panelId,
              sessionId: ev.sessionId,
              revision: ev.revision,
              state: ev.state,
            })
          }
        }
      } catch (err) {
        if (!this.closed) {
          this.sink.send({ kind: 'error', message: `app-plugins channel: ${(err as Error).message}` })
        }
      }
    })()
  }

  // --- client-debug channel (dev-only client-debug-request frames) ---
  // Subscribed unconditionally: only a dev-mode SessionManager ever
  // broadcasts here, and SessionBroadcaster guarantees the method. Frames
  // are forwarded verbatim — no per-session routing, no replay.
  private startClientDebug(): void {
    const sub = this.sm.subscribeClientDebug()
    this.clientDebugCleanup = () => sub.unsubscribe()
    void (async () => {
      try {
        for await (const frame of sub.iterable) {
          if (this.closed) return
          this.sink.send(frame)
        }
      } catch (err) {
        if (!this.closed) {
          this.sink.send({ kind: 'error', message: `client-debug channel: ${(err as Error).message}` })
        }
      }
    })()
  }

  // --- inbound client frames ---------------------------------------
  /** Handle one client frame. `input` is a raw JSON string (WebSocket) or an
   *  already-decoded object (structured-clone transports like MessagePort). */
  handleClientFrame(input: string | object): void {
    let frame: WsClientFrame
    if (typeof input === 'string') {
      try {
        frame = JSON.parse(input) as WsClientFrame
      } catch {
        this.sink.send({ kind: 'error', message: 'invalid JSON frame' })
        return
      }
    } else {
      frame = input as WsClientFrame
    }
    if (!frame || typeof frame !== 'object' || typeof frame.kind !== 'string') {
      this.sink.send({ kind: 'error', message: 'frame missing kind' })
      return
    }
    switch (frame.kind) {
      case 'hello': {
        const capabilities = Array.isArray(frame.capabilities) ? frame.capabilities : []
        this.taskOutputV1 = capabilities.includes('taskOutputV1')
        this.streamEventsV1 = capabilities.includes(WS_CAPABILITY_STREAM_EVENTS)
        return
      }
      case 'subscribe':
        if (typeof frame.sessionId === 'string' && frame.sessionId) {
          // Remember the latest declaration: a subscribe that lands while
          // another is in flight queues a retry (startingRetry), which must
          // re-run with THIS frame's capability, not the first frame's.
          this.subscribeCapability.set(frame.sessionId, frame.orderedRebase === true)
          void this.startSession(frame.sessionId, frame.orderedRebase === true)
        }
        break
      case 'unsubscribe':
        if (typeof frame.sessionId === 'string' && frame.sessionId) {
          this.startingRetry.delete(frame.sessionId)
          this.subscribeCapability.delete(frame.sessionId)
          if (this.starting.has(frame.sessionId) && !this.subs.has(frame.sessionId)) {
            this.startingCancelled.add(frame.sessionId)
          }
          this.stopSession(frame.sessionId)
        }
        break
      case 'ping':
        this.sink.send({ kind: 'pong', nonce: frame.nonce })
        break
      case 'subagent-transcript-subscribe': {
        const f = frame as WsSubagentTranscriptSubscribe
        if (typeof f.sessionId !== 'string' || typeof f.agentId !== 'string' || !f.sessionId || !f.agentId) {
          this.sink.send({ kind: 'error', message: 'subagent-transcript-subscribe: sessionId/agentId required' })
          return
        }
        if (!this.subagentTranscripts) {
          this.sink.send({ kind: 'error', message: 'subagent transcript streaming unavailable' })
          return
        }
        const key = `${f.sessionId}::${f.agentId}`
        if (this.subagentSubs.has(key)) return // duplicate subscribe — snapshot already streaming
        let sub: ReturnType<SubagentTranscriptSource['subscribeSubagentTranscript']>
        try {
          sub = this.subagentTranscripts.subscribeSubagentTranscript(f.sessionId, f.agentId)
        } catch (err) {
          this.sink.send({
            kind: 'error',
            sessionId: f.sessionId,
            message: `subagent-transcript subscribe: ${(err as Error).message}`,
          })
          return
        }
        this.subagentSubs.set(key, sub)
        void (async () => {
          try {
            for await (const ev of sub.iterable) {
              if (this.closed) return
              this.sink.send({ kind: 'subagent-transcript', sessionId: ev.sessionId, agentId: ev.agentId, reset: ev.reset, frames: ev.frames })
            }
          } catch (err) {
            if (!this.closed) this.sink.send({ kind: 'error', message: `subagent-transcript channel: ${(err as Error).message}` })
          }
        })()
        return
      }
      case 'task-output-subscribe': {
        const f = frame as WsTaskOutputSubscribe
        if (typeof f.sessionId !== 'string' || typeof f.taskId !== 'string' || !f.sessionId || !f.taskId) {
          this.sink.send({ kind: 'error', message: 'task-output-subscribe: sessionId/taskId required' })
          return
        }
        const key = `${f.sessionId}::${f.taskId}`
        if (this.taskOutputSubs.has(key)) return // duplicate subscribe — already streaming
        let out: ReturnType<SessionBroadcaster['subscribeTaskOutput']>
        try {
          out = this.sm.subscribeTaskOutput(f.sessionId, f.taskId)
        } catch (err) {
          this.sink.send({
            kind: 'error',
            sessionId: f.sessionId,
            taskId: f.taskId,
            message: `task-output subscribe: ${(err as Error).message}`,
          })
          return
        }
        if (out.kind === 'unavailable') {
          // The cause rides the frame: the pane explains it in the user's
          // language and falls back to the spool / capped result instead of
          // showing one session-blaming sentence for every miss.
          this.sink.send({
            kind: 'error',
            sessionId: f.sessionId,
            taskId: f.taskId,
            reason: out.reason,
            message: `task output streaming unavailable (${out.reason})`,
          })
          return
        }
        this.taskOutputSubs.set(key, out)
        // Bind the narrowed variant: a `let` narrowing does not survive into
        // the async closure below.
        const sub = out
        void (async () => {
          try {
            for await (const delta of sub.iterable) {
              if (this.closed) return
              this.sink.send({ kind: 'task-output', sessionId: f.sessionId, taskId: f.taskId, ...delta })
            }
          } catch (err) {
            if (!this.closed) {
              this.sink.send({
                kind: 'error',
                sessionId: f.sessionId,
                taskId: f.taskId,
                message: `task-output channel: ${(err as Error).message}`,
              })
            }
          }
        })()
        return
      }
      case 'task-output-unsubscribe': {
        const f = frame as WsTaskOutputUnsubscribe
        const key = `${f.sessionId}::${f.taskId}`
        const sub = this.taskOutputSubs.get(key)
        if (sub) {
          sub.unsubscribe()
          this.taskOutputSubs.delete(key)
        }
        return
      }
      case 'subagent-transcript-unsubscribe': {
        const f = frame as WsSubagentTranscriptUnsubscribe
        const key = `${f.sessionId}::${f.agentId}`
        const sub = this.subagentSubs.get(key)
        if (sub) {
          sub.unsubscribe()
          this.subagentSubs.delete(key)
        }
        return
      }
      case 'team-subscribe': {
        const f = frame as WsTeamSubscribe
        if (typeof f.rootId !== 'string' || !f.rootId) {
          this.sink.send({ kind: 'error', message: 'team-subscribe: rootId required' })
          return
        }
        if (this.teamSubs.has(f.rootId)) return
        if (this.teamStarting.has(f.rootId)) {
          // A subscribe racing a cancelled in-flight open (unsubscribe+resubscribe
          // before the manager resolves) must reopen once that open settles.
          if (this.teamCancelled.has(f.rootId)) this.teamResubscribe.add(f.rootId)
          return
        }
        this.teamResubscribe.delete(f.rootId)
        this.openTeamChannel(f.rootId)
        return
      }
      case 'team-unsubscribe': {
        const f = frame as WsTeamUnsubscribe
        if (typeof f.rootId !== 'string' || !f.rootId) return
        this.teamResubscribe.delete(f.rootId)
        if (this.teamStarting.has(f.rootId)) this.teamCancelled.add(f.rootId)
        const sub = this.teamSubs.get(f.rootId)
        if (sub) {
          this.teamSubs.delete(f.rootId)
          sub.unsubscribe()
        }
        return
      }
      case 'terminal-subscribe': {
        const f = frame as WsTerminalSubscribe
        if (typeof f.sessionId !== 'string' || !f.sessionId) {
          this.sink.send({ kind: 'error', message: 'terminal-subscribe: sessionId required' })
          return
        }
        this.openTerminalChannel(f.sessionId, true)
        return
      }
      case 'terminal-unsubscribe': {
        const f = frame as WsTerminalUnsubscribe
        const sub = this.terminalSubs.get(f.sessionId)
        if (sub) {
          this.terminalSubs.delete(f.sessionId)
          sub.unsubscribe()
        }
        return
      }
      case 'app-plugin-media-subscribe': {
        const f = frame as WsAppPluginMediaSubscribe
        if (
          typeof f.pluginId !== 'string' || !f.pluginId
          || typeof f.panelId !== 'string' || !f.panelId
          || typeof f.sessionId !== 'string' || !f.sessionId
        ) {
          this.sink.send({ kind: 'error', message: 'app-plugin-media-subscribe: pluginId/panelId/sessionId required' })
          return
        }
        const subscribePanelMedia = this.appPlugins?.subscribePanelMedia
        if (!subscribePanelMedia) {
          this.sink.send({ kind: 'error', message: 'panel media unavailable' })
          return
        }
        const key = panelMediaKey(f.pluginId, f.panelId, f.sessionId)
        // Duplicate subscribe for the same key replaces the previous callback
        // (no leak); a NEW key beyond the cap is refused.
        const existing = this.mediaSubs.get(key)
        if (existing) {
          this.mediaSubs.delete(key)
          existing.unsubscribe()
        } else if (this.mediaSubs.size >= MAX_PANEL_MEDIA_SUBSCRIPTIONS) {
          this.sink.send({ kind: 'error', message: 'panel media subscription limit reached' })
          return
        }
        const sink = this.sink
        let unsubscribe: () => void
        try {
          unsubscribe = subscribePanelMedia.call(this.appPlugins, f.pluginId, f.panelId, f.sessionId, (data) =>
            sink.sendBinary ? sink.sendBinary(data) : false,
          )
        } catch (err) {
          this.sink.send({ kind: 'error', message: `panel media subscribe: ${(err as Error).message}` })
          return
        }
        this.mediaSubs.set(key, { unsubscribe })
        return
      }
      case 'app-plugin-media-unsubscribe': {
        const f = frame as WsAppPluginMediaUnsubscribe
        if (typeof f.pluginId !== 'string' || typeof f.panelId !== 'string' || typeof f.sessionId !== 'string') return
        const key = panelMediaKey(f.pluginId, f.panelId, f.sessionId)
        const sub = this.mediaSubs.get(key)
        if (sub) {
          this.mediaSubs.delete(key)
          sub.unsubscribe()
        }
        return
      }
      case 'terminal-create': {
        const f = frame as WsTerminalCreate
        if (typeof f.sessionId !== 'string' || !f.sessionId || typeof f.cols !== 'number' || typeof f.rows !== 'number') {
          this.sink.send({ kind: 'error', message: 'terminal-create: sessionId/cols/rows required' })
          return
        }
        // A create after a server-side channel end (sleep / GC dispose ended
        // the pushable and released the entry) revives the channel: the
        // creator expects to see the shell it just spawned. Failures stay
        // quiet here — the create op itself surfaces them.
        if (!this.terminalSubs.has(f.sessionId)) this.openTerminalChannel(f.sessionId, false)
        this.runTerminalOp(f.kind, f.sessionId, () => {
          const snapshot = this.sm.terminalCreate(f.sessionId, f.cols, f.rows)
          this.sink.send({ kind: 'terminal-snapshot', sessionId: f.sessionId, snapshot })
        })
        return
      }
      case 'terminal-input': {
        const f = frame as WsTerminalInput
        if (typeof f.sessionId !== 'string' || !f.sessionId || typeof f.terminalId !== 'string' || !f.terminalId || typeof f.data !== 'string') {
          this.sink.send({ kind: 'error', message: 'terminal-input: sessionId/terminalId/data required' })
          return
        }
        this.runTerminalOp(f.kind, f.sessionId, () => {
          this.sm.terminalInput(f.sessionId, f.terminalId, f.data)
        })
        return
      }
      case 'terminal-resize': {
        const f = frame as WsTerminalResize
        if (typeof f.sessionId !== 'string' || !f.sessionId || typeof f.terminalId !== 'string' || !f.terminalId || typeof f.cols !== 'number' || typeof f.rows !== 'number') {
          this.sink.send({ kind: 'error', message: 'terminal-resize: sessionId/terminalId/cols/rows required' })
          return
        }
        this.runTerminalOp(f.kind, f.sessionId, () => {
          this.sm.terminalResize(f.sessionId, f.terminalId, f.cols, f.rows)
        })
        return
      }
      case 'terminal-resync': {
        const f = frame as WsTerminalResync
        if (typeof f.sessionId !== 'string' || !f.sessionId || typeof f.terminalId !== 'string' || !f.terminalId) {
          this.sink.send({ kind: 'error', message: 'terminal-resync: sessionId/terminalId required' })
          return
        }
        // Seq-gap recovery: answer the CURRENT snapshot (the manager's
        // terminalId/seq/screen), never a replay of raw output.
        this.runTerminalOp(f.kind, f.sessionId, () => {
          this.sink.send({ kind: 'terminal-snapshot', sessionId: f.sessionId, snapshot: this.sm.terminalSnapshot(f.sessionId) })
        })
        return
      }
      case 'terminal-close': {
        const f = frame as WsTerminalClose
        if (typeof f.sessionId !== 'string' || !f.sessionId) {
          this.sink.send({ kind: 'error', message: 'terminal-close: sessionId required' })
          return
        }
        this.runTerminalOp(f.kind, f.sessionId, () => {
          this.sm.terminalClose(f.sessionId)
        })
        return
      }
      default:
        // Exhaustiveness check — a new client-side kind we don't know.
        this.sink.send({ kind: 'error', message: `unknown kind: ${(frame as { kind: string }).kind}` })
    }
  }

  /** Open (or re-open) this connection's terminal channel for a session:
   *  subscribe at the manager, seed the snapshot FIRST (it anchors
   *  terminalId + seq before any live frame), and drive the pushable until
   *  it ends. Idempotent — a live entry is left alone. `reportErrors` is
   *  false on the create-path revival, where the create op surfaces any
   *  failure itself. */
  private openTerminalChannel(sessionId: string, reportErrors: boolean): void {
    if (this.terminalSubs.has(sessionId)) return // duplicate subscribe — channel already streaming
    const fail = (message: string) => {
      if (reportErrors) this.sink.send({ kind: 'terminal-error', sessionId, message })
    }
    let sub: ReturnType<SessionBroadcaster['subscribeTerminal']>
    try {
      sub = this.sm.subscribeTerminal(sessionId)
    } catch (err) {
      fail(`terminal subscribe: ${(err as Error).message}`)
      return
    }
    if (!sub) {
      fail(`terminal subscribe: session ${sessionId} not found`)
      return
    }
    this.terminalSubs.set(sessionId, sub)
    if (sub.snapshot) {
      this.sink.send({ kind: 'terminal-snapshot', sessionId, snapshot: sub.snapshot })
    }
    // A dead channel must not latch the duplicate-subscribe guard: when
    // the loop ends (manager teardown ended the pushable) or throws,
    // release the entry — but only if it is still OUR subscription (a
    // re-subscribe that replaced it must survive).
    const release = () => {
      if (this.terminalSubs.get(sessionId) === sub) {
        this.terminalSubs.delete(sessionId)
        sub.unsubscribe()
      }
    }
    // The channel carries complete wire frames (kind + sessionId stamped
    // by the manager) — forward verbatim, like git-snapshot / tasklist.
    void this.driveChannel(
      sub.iterable[Symbol.asyncIterator](),
      (value) => { this.sink.send(value) },
      () => this.closed || this.terminalSubs.get(sessionId) !== sub,
    ).then(release, (err) => {
      release()
      if (!this.closed) {
        this.sink.send({ kind: 'terminal-error', sessionId, message: `terminal channel: ${(err as Error).message}` })
      }
    })
  }

  /** Delegate one terminal control operation to the manager. HttpErrors
   *  (unsupported 400 / stale generation 409 / unknown session 404) surface
   *  as `terminal-error` frames addressed to the session — terminal-local
   *  notices, NOT the prose `error` frame the session synchronizer renders
   *  as the persistent chat error bar. The terminal channel, if subscribed,
   *  stays live. */
  private runTerminalOp(kind: string, sessionId: string, op: () => void): void {
    try {
      op()
    } catch (err) {
      this.sink.send({ kind: 'terminal-error', sessionId, message: `${kind}: ${(err as Error).message}` })
    }
  }

  /** Open one team snapshot channel: await the manager subscription, seed
   *  the snapshot, then forward complete snapshots until unsubscribed/closed.
   *  A subscribe queued behind a cancelled open is replayed in finally. */
  private openTeamChannel(rootId: string): void {
    this.teamStarting.add(rootId)
    this.teamCancelled.delete(rootId)
    void (async () => {
      let sub: { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null = null
      try {
        const opened = await this.sm.subscribeTeam(rootId)
        sub = opened
        if (this.closed || this.teamCancelled.has(rootId)) {
          sub.unsubscribe()
          return
        }
        this.teamSubs.set(rootId, sub)
        this.sink.send({ kind: 'team-snapshot', ...opened.snapshot })
        for await (const snapshot of opened.iterable) {
          if (this.closed) return
          this.sink.send({ kind: 'team-snapshot', ...snapshot })
        }
      } catch (err) {
        if (!this.closed && !this.teamCancelled.has(rootId)) {
          this.sink.send({ kind: 'error', message: `team subscribe: ${(err as Error).message}` })
        }
      } finally {
        this.teamStarting.delete(rootId)
        this.teamCancelled.delete(rootId)
        if (sub && this.teamSubs.get(rootId) === sub) this.teamSubs.delete(rootId)
        if (!this.closed && this.teamResubscribe.delete(rootId)) this.openTeamChannel(rootId)
      }
    })()
  }

  /** Tear the connection down: stop the sink, unsubscribe every session,
   *  detach the global + app-plugin listeners. Idempotent. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.sink.close()
    for (const s of this.subs.values()) s.cleanup()
    this.subs.clear()
    this.subscribeCapability.clear()
    for (const sub of this.subagentSubs.values()) sub.unsubscribe()
    this.subagentSubs.clear()
    for (const sub of this.taskOutputSubs.values()) sub.unsubscribe()
    this.taskOutputSubs.clear()
    for (const sub of this.teamSubs.values()) sub.unsubscribe()
    this.teamSubs.clear()
    this.teamResubscribe.clear()
    for (const rootId of this.teamStarting) this.teamCancelled.add(rootId)
    for (const sub of this.terminalSubs.values()) sub.unsubscribe()
    this.terminalSubs.clear()
    for (const sub of this.mediaSubs.values()) sub.unsubscribe()
    this.mediaSubs.clear()
    this.globalCleanup?.()
    this.globalCleanup = null
    this.appPluginCleanup?.()
    this.appPluginCleanup = null
    this.sessionBadgeCleanup?.()
    this.sessionBadgeCleanup = null
    this.connectorAccountCleanup?.()
    this.connectorAccountCleanup = null
    this.clientDebugCleanup?.()
    this.clientDebugCleanup = null
    this.updateInfoCleanup?.()
    this.updateInfoCleanup = null
    this.automationsCleanup?.()
    this.automationsCleanup = null
    this.settingsCleanup?.()
    this.settingsCleanup = null
  }

  // --- per-session channel (subscribe/unsubscribe) -----------------
  /** Answer one `subscribe` frame with the state of this connection's
   *  per-session channel. See WsSubscribeResult — the client keys its
   *  "do I need to ask again?" decision on this instead of inferring it
   *  from `subscribe-result` / `error` / the global session-update feed. */
  private ackSubscribe(
    sessionId: string,
    ok: boolean,
    reason: WsSubscribeResultReason,
  ): void {
    this.sink.send({ kind: 'subscribe-result', sessionId, ok, reason })
  }

  /** Seq-space handshake (transcript seq refactor, Task 5): right after a
   *  successful subscribe-result, hand the client the session's current seq
   *  cursor ({generation, headSeq}) so it can anchor seq-window paging and
   *  hole detection. Sent on BOTH success paths ('served' and
   *  'already-live') — a re-serve re-attaches the listener just as much.
   *  Absent when the session has no seq store yet (never ingested / never
   *  read); clients treat that as "uuid semantics only". Server-side the
   *  frame has no side effects — the client (P2) starts consuming it. */
  private sendAttached(sessionId: string): void {
    const head = this.sm.transcriptHead?.(sessionId)
    if (head) {
      // Carry the durable epochs (spec §8.3) so a reconnecting client can
      // detect a missed eviction (tombstoneEpoch advance at same generation →
      // TRANSCRIPT_RESYNC) even when generation/headSeq are unchanged.
      const epochs = this.sm.transcriptEpochs?.(sessionId)
      this.sink.send({
        kind: 'attached',
        sessionId,
        generation: head.generation,
        headSeq: head.headSeq,
        tombstoneEpoch: epochs?.tombstoneEpoch,
        rebaseEpoch: epochs?.rebaseEpoch,
        clearEpoch: epochs?.clearEpoch,
        lastFullResetGeneration: epochs?.lastFullResetGeneration,
      })
    }
  }

  /** Re-broadcast the session's still-outstanding permission / elicitation /
   *  dialog requests to THIS connection as their ordinary request frames.
   *
   *  Formerly the replay burst carried these as payload snapshots; with
   *  replay retired (the seq-window protocol serves transcript history over
   *  REST) the pending-request re-broadcast is the one piece of subscribe-
   *  time state that must survive: a reconnecting tab whose panel stayed
   *  mounted has no other way to relearn a request that was broadcast before
   *  the connection dropped (the REST seeds in usePermissionChannel /
   *  useElicitationChannel / useUserDialogChannel run once per mount).
   *  Duplicate-tolerant by construction: the client-side merge keys on the
   *  request id, so a re-broadcast that races a REST seed folds into it.
   *  Shared by the establish path and the duplicate-subscribe path so the
   *  two can never drift; the re-serve path reads them FRESH from the
   *  brokers rather than reusing a cached snapshot — a stale one could
   *  resurrect an already resolved request. */
  private sendPendingRequests(
    sessionId: string,
    permissions: ReturnType<SessionBroadcaster['listPending']>,
    elicitations: ReturnType<SessionBroadcaster['listPendingElicitation']>,
    dialogs: ReturnType<SessionBroadcaster['listPendingDialogs']>,
  ): void {
    for (const req of permissions) {
      this.sink.send({ kind: 'permission-request', sessionId, payload: req })
    }
    for (const req of elicitations) {
      this.sink.send({ kind: 'elicitation-request', sessionId, payload: req })
    }
    for (const req of dialogs) {
      this.sink.send({ kind: 'dialog-request', sessionId, payload: req })
    }
  }

  private warnTaskResultUpgrade(sessionId: string): void {
    if (this.taskResultUpgradeWarned.has(sessionId)) return
    this.taskResultUpgradeWarned.add(sessionId)
    this.sink.send({
      kind: 'error', sessionId,
      message: 'Client upgrade required for paged task results and chunked task snapshots',
    })
  }

  private queueTasksSnapshot(
    entry: SessionSub,
    tasks: TaskRecordUi[],
    revision?: { value: number; current: () => number; cancelStaleChunks?: boolean },
  ): Promise<void> {
    const send = () => sendTasksSnapshot(
      this.sink, entry.sessionId, tasks, this.taskOutputV1,
      () => this.warnTaskResultUpgrade(entry.sessionId),
      () => this.closed || this.subs.get(entry.sessionId) !== entry,
      entry.taskAbort.signal,
      revision ? () => revision.current() !== revision.value : undefined,
      revision?.cancelStaleChunks,
    )
    entry.taskSend = entry.taskSend.then(send, send)
    return entry.taskSend
  }

  /** Refuse a subscribe that lacks orderedRebaseV1 on a session whose
   *  committed history contains an ordered-rebuild (spec §8.3): a legacy
   *  tab must reload before it can anchor the rebuilt seq space. */
  private refuseUpgradeRequired(sessionId: string): void {
    this.sink.send({
      kind: 'error',
      sessionId,
      message: 'client-upgrade-required: reload this tab to continue',
    })
    this.ackSubscribe(sessionId, false, 'refused')
  }

  private async startSession(sessionId: string, orderedRebase: boolean): Promise<void> {
    // A second subscribe on a connection that already holds this channel:
    // re-attach the caller's listener rather than swallowing the frame. The
    // channel is per-connection and the caller's listener may have mounted
    // after the first subscribe (panel remount, StrictMode's double mount, a
    // resume whose ack landed before <Chat> existed) — only the server can
    // know, so "I asked for this channel" always gets the handshake + the
    // pending-request re-broadcast. No session subscribers are wired here:
    // the existing channel keeps streaming.
    const existing = this.subs.get(sessionId)
    if (existing) {
      // Wrapped because this branch runs before `starting.add` and outside
      // the try below: a throw here would reject this un-awaited call
      // instead of being reported as a refusal, and nothing would answer
      // the frame.
      try {
        if (!orderedRebase && this.sm.transcriptRequiresOrderedRebase?.(sessionId)) {
          this.refuseUpgradeRequired(sessionId)
          return
        }
        if (this.sm.getHistory(sessionId)) {
          // Pending requests read FRESH, not from a cached snapshot — a
          // stale one could resurrect an already resolved request.
          this.sendPendingRequests(
            sessionId,
            this.sm.listPending(sessionId),
            this.sm.listPendingElicitation(sessionId),
            this.sm.listPendingDialogs(sessionId),
          )
          this.ackSubscribe(sessionId, true, 'already-live')
          this.taskResultUpgradeWarned.delete(sessionId)
          const taskSub = this.sm.subscribeTasks(sessionId)
          if (taskSub) {
            try {
              await this.queueTasksSnapshot(existing, taskSub.snapshot as TaskRecordUi[])
            } finally {
              taskSub.unsubscribe()
            }
          }
          if (this.closed || this.subs.get(sessionId) !== existing) return
          this.sendAttached(sessionId)
        } else {
          // The connection still lists this session but the manager no
          // longer serves it — the window between a teardown ending the
          // queues and this driver's own cleanup. Say so: acking live here
          // would latch the client's channel state on a channel that is
          // about to send it nothing (`closed` follows from the teardown).
          this.ackSubscribe(sessionId, false, 'closed')
        }
      } catch (err) {
        log.error(`re-serve for ${sessionId} failed:`, err)
        this.ackSubscribe(sessionId, false, 'refused')
      }
      return
    }
    if (this.starting.has(sessionId)) {
      this.startingCancelled.delete(sessionId)
      this.startingRetry.add(sessionId)
      // An attempt is already in flight; it will answer with the real
      // outcome. Answering anything else here would be a guess.
      log.debug(`subscribe for ${sessionId} ignored — startSession already in flight`)
      this.ackSubscribe(sessionId, false, 'starting')
      return
    }
    this.starting.add(sessionId)
    let msgSub: { unsubscribe: () => void } | null = null
    let permSub: { unsubscribe: () => void } | null = null
    let elicitSub: { unsubscribe: () => void } | null = null
    let dialogSub: { unsubscribe: () => void } | null = null
    let ctxSub: { iterable: AsyncIterable<unknown>; snapshot?: unknown; unsubscribe: () => void } | null = null
    let ctxIter: AsyncIterator<unknown> | null = null
    let statsSub: { iterable: AsyncIterable<SessionStats>; snapshot?: SessionStats | undefined; unsubscribe: () => void } | null = null
    let statsIter: AsyncIterator<SessionStats> | null = null
    let gitSub: { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null = null
    let gitIter: AsyncIterator<unknown> | null = null
    let msgStatSub: { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null = null
    let msgStatIter: AsyncIterator<unknown> | null = null
    let recapSub:
      | { iterable: AsyncIterable<unknown>; snapshot: unknown; unsubscribe: () => void }
      | null = null
    let recapIter: AsyncIterator<unknown> | null = null
    let clearedSub: { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null = null
    let clearedIter: AsyncIterator<unknown> | null = null
    let cmdSub: { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null = null
    let cmdIter: AsyncIterator<unknown> | null = null
    let hookSub: { iterable: AsyncIterable<unknown>; snapshot: unknown[]; unsubscribe: () => void } | null = null
    let hookIter: AsyncIterator<unknown> | null = null
    let psugSub: { iterable: AsyncIterable<unknown>; snapshot?: string | null; snapshotSuggestions?: string[] | null; unsubscribe: () => void } | null = null
    let psugIter: AsyncIterator<unknown> | null = null
    let taskSub: { iterable: AsyncIterable<unknown>; snapshot: unknown; revision?: number; currentRevision?: () => number; unsubscribe: () => void } | null = null
    let taskIter: AsyncIterator<unknown> | null = null
    let tasklistSub: { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null = null
    let tasklistIter: AsyncIterator<unknown> | null = null
    let step = ''
    try {
      step = 'subscribe'
      // Ensure the session is loaded before wiring subscriptions. A WS
      // subscribe can legitimately land BEFORE a dormant session's resume
      // spawn completes: opening a dormant session mounts the Chat panel,
      // which subscribes immediately, while POST /resume is still in
      // flight. For a session absent from the in-memory map, sm.subscribe()
      // throws HttpError(404, "session X not found"); relaying that as an
      // `error` frame left the client stuck — its hub only
      // re-subscribes on reconnect, so the resumed session's messages never
      // loaded (the reported white screen). Resume known-but-dormant
      // sessions first: sm.resume() is idempotent per session (concurrent
      // calls coalesce onto one promise) and a fast no-op while the session
      // is already live, so reconnect re-subscribes stay safe. Truly
      // unknown sessions (deleted, or never tracked) still throw 404 here
      // from sm.get() and fall through to the error path unchanged.
      const known = this.sm.get(sessionId)
      // A deliberately-slept session must not be woken behind the
      // user's back by a reconnecting subscriber — only an explicit
      // resume should wake it. But it must not be reported as "not
      // found" either: get() found it in the store, the user has it in
      // their sidebar, and the 404 from subscribe()→require() (live map
      // only) reads as "the session vanished". Same trap door as the
      // spawn_failed guard below: say what actually happened.
      if (known.slept && !known.running) {
        throw new Error(
          `session ${sessionId} is asleep — resume it to continue`,
        )
      }
      // A spawn_failed session is the same story, with higher stakes:
      // unloadSpawnFailed returns it to dormant, so without this guard
      // every subscribe (reconnect, panel remount, StrictMode) re-arms
      // resume() and the failed spawn loops — observed at 796 spawn
      // ENOENTs in one day. Only POST /resume may retry.
      const spawnFailed = known.terminatedReason === 'spawn_failed'
      if (spawnFailed && !known.running) {
        // Surface the recorded spawn error rather than the generic
        // "session not found" the subscribe path would produce for a
        // non-live session — the whole point of the guard is that this
        // session exists and its error is actionable.
        throw new Error(known.error || `session ${sessionId} failed to spawn`)
      }
      if (!known.running && !known.slept) {
        // Key diagnostic: this auto-resume runs BEFORE the subscribe ack.
        // A slow resume here delays the `attached` handshake, which widens
        // the client-side window before the transcript settles.
        const resumeStartedAt = Date.now()
        await this.sm.resume(sessionId)
        log.info(
          `subscribe auto-resumed dormant ${sessionId} in ${Date.now() - resumeStartedAt}ms`,
        )
      }
      // The socket may have closed while the spawn was in flight; don't
      // wire subscriptions onto a dead connection.
      if (this.closed || this.startingCancelled.has(sessionId)) return
      // Hold the subscribe across any in-flight reconcile (spec §8.1 step 3):
      // a subscribe racing an in-place rebuild's durable append must wait
      // until the rebuild commits, so the capability check below sees the
      // committed requirement instead of waving an incapable tab through the
      // gate-check→publication window.
      await this.sm.whenTranscriptReconciled?.(sessionId)
      if (this.closed || this.startingCancelled.has(sessionId)) return
      // Rebuilt sessions refuse incapable subscribes (spec §8.3). Checked
      // AFTER the auto-resume + reconcile settle so the holder is reconciled
      // and the requirement (from the sidecar's generation history) is known.
      if (!orderedRebase && this.sm.transcriptRequiresOrderedRebase?.(sessionId)) {
        this.refuseUpgradeRequired(sessionId)
        return
      }
      const msg = this.sm.subscribe(sessionId, { orderedRebase })
      msgSub = msg
      step = 'subscribePermissions'
      const perms = this.sm.subscribePermissions(sessionId)
      permSub = perms
      step = 'subscribeElicitation'
      const elicits = this.sm.subscribeElicitation(sessionId)
      elicitSub = elicits
      step = 'subscribeDialog'
      const dialogs = this.sm.subscribeDialog(sessionId)
      dialogSub = dialogs
      step = 'subscribeContextUsage'
      ctxSub = this.sm.subscribeContextUsage(sessionId)
      ctxIter = ctxSub?.iterable[Symbol.asyncIterator]() ?? null
      step = 'subscribeSessionStats'
      statsSub = this.sm.subscribeSessionStats(sessionId)
      statsIter = statsSub?.iterable[Symbol.asyncIterator]() ?? null
      step = 'subscribeGitStatus'
      gitSub = this.sm.subscribeGitStatus(sessionId)
      gitIter = gitSub?.iterable[Symbol.asyncIterator]() ?? null
      step = 'subscribeMessageStatus'
      msgStatSub = this.sm.subscribeMessageStatus(sessionId)
      msgStatIter = msgStatSub?.iterable[Symbol.asyncIterator]() ?? null
      step = 'subscribeSessionRecap'
      recapSub = this.sm.subscribeSessionRecap(sessionId)
      recapIter = recapSub?.iterable[Symbol.asyncIterator]() ?? null
      step = 'subscribeSessionCleared'
      clearedSub = this.sm.subscribeSessionCleared(sessionId)
      clearedIter = clearedSub?.iterable[Symbol.asyncIterator]() ?? null
      step = 'subscribeCommandChanges'
      cmdSub = this.sm.subscribeCommandChanges(sessionId)
      cmdIter = cmdSub?.iterable[Symbol.asyncIterator]() ?? null
      step = 'subscribeHookRuns'
      hookSub = this.sm.subscribeHookRuns(sessionId)
      hookIter = hookSub?.iterable[Symbol.asyncIterator]() ?? null
      step = 'subscribePromptSuggestion'
      psugSub = this.sm.subscribePromptSuggestion(sessionId)
      psugIter = psugSub?.iterable[Symbol.asyncIterator]() ?? null
      step = 'subscribeTasks'
      taskSub = this.sm.subscribeTasks(sessionId)
      taskIter = taskSub?.iterable[Symbol.asyncIterator]() ?? null
      step = 'subscribeTaskList'
      tasklistSub = this.sm.subscribeTaskList(sessionId)
      tasklistIter = tasklistSub?.iterable[Symbol.asyncIterator]() ?? null

      // 1) Re-broadcast still-outstanding permission / elicitation / dialog
      //    requests so a reconnecting tab relearns state that predates the
      //    connection (transcript history itself is NOT served here — the
      //    seq-window protocol pages it over REST).
      this.sendPendingRequests(sessionId, perms.snapshot, elicits.snapshot, dialogs.snapshot)

      // 2.5) Send the current recap snapshot if there is one. The
      //      live iterable picks up future transitions; the snapshot
      //      covers the "tab opens after recap was generated" case
      //      so the user doesn't see an empty card.
      if (recapSub?.snapshot) {
        this.sink.send({
          kind: 'session-recap-update',
          sessionId,
          recap: recapSub.snapshot as never,
        })
      }

      // 2.6) Send the cached context-usage snapshot if there is one, so a
      //      tab that subscribes between turns (reconnect / new panel /
      //      refresh+resume) shows the Context bar immediately instead of
      //      waiting for the next `result` to land. With NO cached snapshot
      //      (fresh spawn under a slow-init backend, or a server restart
      //      that wiped the cache) ask for a zero-turn seed instead — this
      //      is the self-heal trigger; the manager dedups/guards it.
      if (ctxSub?.snapshot) {
        this.sink.send({ kind: 'context-usage', sessionId, usage: ctxSub.snapshot })
      } else {
        this.sm.ensureContextUsageSeed?.(sessionId)
      }

      // 2.6b) Cached whole-log session statistics, when a snapshot was already
      //       pushed for this session. Fresh subscribers with no cached value
      //       hydrate over REST (`GET /sessions/:id/stats`) on mount.
      if (statsSub?.snapshot) {
        this.sink.send({ kind: 'session-stats', sessionId, stats: statsSub.snapshot })
      }

      // 2.7) Send the cached prompt-suggestion snapshot if there is one.
      if (psugSub?.snapshot) {
        const frame = promptSuggestionFrameOf(sessionId, {
          suggestion: psugSub.snapshot,
          suggestions: psugSub.snapshotSuggestions ?? undefined,
        })
        if (frame) this.sink.send(frame)
      }

      let stopped = false
      const isStopped = () => stopped
      const streamBatch = createStreamEventBatcher(sessionId, this.sink, isStopped)
      const taskAbort = new AbortController()
      const _iterCleanup: AsyncIterator<unknown>[] = [ctxIter, statsIter, gitIter, msgStatIter, recapIter, clearedIter, cmdIter, hookIter, psugIter, taskIter, tasklistIter]
        .filter((it): it is AsyncIterator<unknown> => !!it)
      const stop = () => {
        if (stopped) return
        stopped = true
        streamBatch.dispose()
        taskAbort.abort()
        this.taskResultUpgradeWarned.delete(sessionId)
        for (const sub of [msgSub, permSub, elicitSub, dialogSub, ctxSub, statsSub, gitSub, msgStatSub, recapSub, clearedSub, cmdSub, hookSub, psugSub, taskSub, tasklistSub]) sub?.unsubscribe()
        for (const iter of _iterCleanup) void iter.return?.()
      }
      const entry: SessionSub = { sessionId, cleanup: stop, taskSend: Promise.resolve(), taskAbort }
      this.subs.set(sessionId, entry)

      for (const run of hookSub?.snapshot ?? []) {
        this.sink.send({ kind: 'hook-run', sessionId, event: hookSnapshotEvent(run as HookRunRecord) as never })
      }

      // 2) Drive the live iterables: one independent pull loop per channel,
      //    all writing into this connection's sink. A single race (the old
      //    driver) over every channel's pending next() re-attached a reaction to
      //    each idle channel's long-pending promise once per frame (an
      //    unbounded leak on a busy session); a loop that awaits its own
      //    pull attaches exactly one. Each loop emits synchronously after
      //    its own await, so per-channel order is preserved.
      // Session-channel teardown. Runs once: when the MESSAGE loop ends
      // (done or throw) or when any loop throws.
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        stop()
        // Natural teardown (e.g. the session was unloaded / went
        // dormant, or the message channel ended from queue overflow):
        // the subscriber queues ended and this channel is done, but the
        // `subs` entry set below is still present. Leaving it means the
        // NEXT subscribe to this session is swallowed by the subs.has()
        // idempotency guard and never re-wires a fresh channel — so a
        // resume after dormancy keeps no live stream (and no replay) on
        // this connection. Delete the entry only if it is still OUR
        // cleanup (a newer subscribe that re-wired the channel replaced
        // it — that channel must survive).
        const entry = this.subs.get(sessionId)
        if (entry?.cleanup === stop) {
          this.subs.delete(sessionId)
          // Tell the client this connection's channel is gone: nothing
          // else on the per-connection wire says so (the global
          // session-update / session-removed frames are broadcast to
          // every tab and some teardowns send neither).
          //
          // A client-initiated `unsubscribe` never reaches here:
          // stopSession removes the entry before tearing the driver down,
          // so `entry` is undefined (a channel the client closed itself
          // needs no announcement).
          this.ackSubscribe(sessionId, false, 'closed')
        }
      }
      const onLoopError = (err: unknown) => {
        // The first failing loop reports; stop() below silences the rest.
        if (!this.closed && !stopped) {
          this.sink.send({
            kind: 'error',
            sessionId,
            message: `subscription: ${(err as Error).message}`,
          })
        }
        finish()
      }
      /** Launch one channel's loop. Only the message channel's end tears
       *  the session channel down (e.g. subscriber queue overflow → end():
       *  the client sees `closed` and re-subscribes for a fresh replay); a
       *  side channel ending alone just stops that loop. */
      const drive = <T>(iter: AsyncIterator<T> | null, emit: (v: T) => void, primary = false) => {
        if (!iter) return
        void this.driveChannel(iter, emit, isStopped).then(
          () => { if (primary) finish() },
          onLoopError,
        )
      }

      drive(msg.iterable[Symbol.asyncIterator](), (value: unknown) => {
        const controlKind = (value as { kind?: string } | null)?.kind
        // Ordered-rebase control envelope (spec §8.3): forward UNWRAPPED on
        // the primary queue — the client resets its seq window to the new
        // generation before any new-generation frame arrives.
        if (controlKind === 'transcript-rebased') {
          streamBatch.flush('barrier')
          this.sink.send(value as WsTranscriptRebased)
          return
        }
        // Actionable rebuild-waiting status (spec §8.1): forwarded UNWRAPPED on
        // the primary queue like the rebase envelope — a control frame, not a
        // transcript row, so it carries no seq/generation stamp.
        if (controlKind === 'rebuild-waiting') {
          streamBatch.flush('barrier')
          this.sink.send(value as WsRebuildWaiting)
          return
        }
        // The same message object reference is delivered to every
        // connection subscribed to this session, so serialize the
        // frame once and reuse across all of them (see
        // messageFrameJson). Falls back to send() if the value
        // isn't an object (defensive — it always is in practice).
        const msgObj = typeof value === 'object' && value !== null
          ? (value as object)
          : null
        // Seq + generation come from the ASSIGNMENT-TIME meta (spec §8.3):
        // after an ordered rebuild, an old message object still queued here
        // keeps its OLD generation so the client drops the frame instead of
        // misreading its seq in the new space. Reading transcriptHead at
        // serialization time would re-stamp it with the new generation.
        const meta = msgObj ? this.sm.transcriptFrameMetaOf?.(sessionId, msgObj) : undefined
        const seq = meta?.seq ?? (msgObj ? this.sm.transcriptSeqOf?.(sessionId, msgObj) : undefined)
        // Generation rides alongside seq (spec §4: live `message` frames
        // carry { seq, generation } — the client's WINDOW_LIVE path requires
        // BOTH non-null). Only stamped when a seq exists, matching the wire
        // contract and the frame-cache invariant in messageFrameJson.
        const generation = meta?.generation ?? (seq !== undefined
          ? this.sm.transcriptHead?.(sessionId)?.generation
          : undefined)
        // Capability-advertised stream batching: ephemeral stream_events with
        // no seq/generation buffer into one frame per window. Durable frames
        // (assistant/result/user/system/...) flush the pending batch first so
        // on-wire order stays delta* → final.
        if (
          this.streamEventsV1 &&
          seq === undefined &&
          generation === undefined &&
          msgObj !== null &&
          streamBatch.push(msgObj)
        ) {
          return
        }
        streamBatch.flush('barrier')
        this.sink.sendRaw(
          msgObj
            ? messageFrameJson(sessionId, msgObj, seq, generation)
            : JSON.stringify({ kind: 'message', sessionId, message: value as never }),
          'message',
        )
      }, true)
      drive(perms.iterable[Symbol.asyncIterator](), (value: unknown) => {
        const ev = value as
          | { kind: 'request'; payload: never }
          | { kind: 'resolved'; pid: string; decision: never }
        if (ev.kind === 'request')
          this.sink.send({ kind: 'permission-request', sessionId, payload: ev.payload })
        else
          this.sink.send({ kind: 'permission-resolved', sessionId, id: ev.pid, decision: ev.decision })
      })
      drive(elicits.iterable[Symbol.asyncIterator](), (value: unknown) => {
        const ev = value as
          | { kind: 'request'; payload: never }
          | { kind: 'resolved'; eid: string; decision: never }
        if (ev.kind === 'request')
          this.sink.send({ kind: 'elicitation-request', sessionId, payload: ev.payload })
        else
          this.sink.send({ kind: 'elicitation-resolved', sessionId, id: ev.eid, decision: ev.decision })
      })
      drive(dialogs.iterable[Symbol.asyncIterator](), (value: unknown) => {
        const ev = value as
          | { kind: 'request'; payload: never }
          | { kind: 'resolved'; did: string; decision: never; retractedMessageUuids?: string[]; generation?: number }
        if (ev.kind === 'request')
          this.sink.send({ kind: 'dialog-request', sessionId, payload: ev.payload })
        else
          this.sink.send({
            kind: 'dialog-resolved',
            sessionId,
            id: ev.did,
            decision: ev.decision,
            ...(ev.retractedMessageUuids ? { retractedMessageUuids: ev.retractedMessageUuids } : {}),
            generation: ev.generation,
          })
      })
      drive(statsIter, (value) => {
        this.sink.send({ kind: 'session-stats', sessionId, stats: value })
      })
      drive(ctxIter, (value) => {
        this.sink.send({ kind: 'context-usage', sessionId, usage: value })
      })
      drive(gitIter, (value) => {
        // The pushable carries the complete frame (broadcaster
        // constructed it with kind/cwd/repoRoot/payload); forward
        // verbatim. Seed frames for fresh subscribers ride the
        // same path.
        this.sink.send(value as WsGitSnapshot)
      })
      drive(msgStatIter, (value) => {
        // Input-queue message status: a consumed stamp (queued → consumed
        // flip), a steering delivery transition (injected/requeued), a
        // withdrawal batch (queued messages removed by an interrupt with
        // cancelQueued) or an eviction batch (seq-window tombstones).
        // The channel is typed at the source (see
        // SessionManager.subscribeMessageStatus), so this is a
        // plain discriminated-union switch, not a defensive parse.
        const v = value as WsMessageConsumed | WsMessageSteered | WsMessageQueued | WsMessagesWithdrawn | WsMessagesEvicted | WsTurnChanges
        // generation is stamped at EMISSION by the manager (spec §8.3) and
        // forwarded verbatim — re-reading transcriptHead here would re-stamp
        // a pre-rebuild frame with the new generation.
        if (v.kind === 'messages-withdrawn') {
          this.sink.send({ kind: 'messages-withdrawn', sessionId, uuids: v.uuids, generation: v.generation })
        } else if (v.kind === 'messages-evicted') {
          this.sink.send({ kind: 'messages-evicted', sessionId, seqs: v.seqs, generation: v.generation })
        } else if (v.kind === 'message-steered') {
          this.sink.send({ kind: 'message-steered', sessionId, uuid: v.uuid, state: v.state, generation: v.generation })
        } else if (v.kind === 'message-queued') {
          this.sink.send({ kind: 'message-queued', sessionId, uuid: v.uuid, message: v.message, clientOperationId: v.clientOperationId, generation: v.generation })
        } else if (v.kind === 'turn-changes') {
          this.sink.send({ kind: 'turn-changes', sessionId, summary: v.summary })
        } else {
          this.sink.send({ kind: 'message-consumed', sessionId, uuid: v.uuid, consumedAt: v.consumedAt, generation: v.generation })
        }
      })
      drive(recapIter, (value) => {
        const v = value as { recap?: unknown }
        this.sink.send({ kind: 'session-recap-update', sessionId, recap: v.recap as never })
      })
      drive(clearedIter, (value) => {
        // Order barrier: the cleared session must not let a late pending
        // stream batch reopen a live draft after the wipe lands.
        streamBatch.flush('barrier')
        // Forward the authoritative clearedGeneration (spec §8.3) — rebuilding
        // a bare frame here would drop it and force the client back to local+1.
        const v = value as { clearedGeneration?: number }
        this.sink.send({ kind: 'session-cleared', sessionId, clearedGeneration: v.clearedGeneration })
      })
      drive(cmdIter, (value) => {
        const v = value as { commands: never[] }
        this.sink.send({ kind: 'commands-changed', sessionId, commands: Array.isArray(v.commands) ? v.commands : [] })
      })
      drive(hookIter, (value) => {
        this.sink.send({ kind: 'hook-run', sessionId, event: value as never })
      })
      drive(psugIter, (value) => {
        const frame = promptSuggestionFrameOf(sessionId, value)
        if (frame) this.sink.send(frame)
      })
      drive(tasklistIter, (value) => {
        // Complete frame from the broadcaster (seed frames ride the
        // same path). Forward verbatim.
        this.sink.send(value as WsTasklistSnapshot)
      })

      this.ackSubscribe(sessionId, true, 'served')
      if (taskSub) {
        await this.queueTasksSnapshot(entry, taskSub.snapshot as TaskRecordUi[])
      }
      if (this.closed || stopped) return
      this.sendAttached(sessionId)
      drive(taskIter, async (value) => {
        const tasks = value as TaskRecordUi[]
        const revision = taskSnapshotRevision(tasks)
        await this.queueTasksSnapshot(
          entry, tasks,
          revision !== undefined && taskSub?.currentRevision
            ? { value: revision, current: taskSub.currentRevision, cancelStaleChunks: false }
            : undefined,
        )
      })
    } catch (err) {
      // SessionManager.require() throws HttpError for unknown sessions.
      // Relay that to the client rather than killing the connection;
      // the user might just have stale state after a session was
      // removed on another tab.
      log.error(`startSession(${sessionId}) failed at step "${step}":`, err)
      msgSub?.unsubscribe()
      permSub?.unsubscribe()
      elicitSub?.unsubscribe()
      dialogSub?.unsubscribe()
      ctxSub?.unsubscribe()
      statsSub?.unsubscribe()
      gitSub?.unsubscribe()
      msgStatSub?.unsubscribe()
      recapSub?.unsubscribe()
      clearedSub?.unsubscribe()
      cmdSub?.unsubscribe()
      hookSub?.unsubscribe()
      psugSub?.unsubscribe()
      taskSub?.unsubscribe()
      tasklistSub?.unsubscribe()
      this.stopSession(sessionId)
      this.sink.send({ kind: 'error', sessionId, message: (err as Error).message })
      // …and the machine-readable half: nothing was established here, so
      // the client may ask again once the session is servable (`error`
      // above is prose, and is emitted for unrelated failures too).
      this.ackSubscribe(sessionId, false, 'refused')
    } finally {
      this.starting.delete(sessionId)
      this.startingCancelled.delete(sessionId)
      const retry = this.startingRetry.delete(sessionId)
      if (retry && !this.closed) void this.startSession(sessionId, this.subscribeCapability.get(sessionId) ?? false)
    }
  }

  /** Pull one channel until it ends or its session channel stops, handing
   *  each value to `emit`. Awaiting its own `next()` keeps exactly one
   *  reaction on the pending pull however long the channel stays idle.
   *  `isStopped` is re-checked after every await so a loop woken after
   *  teardown never emits. Rejects if `next()` or `emit` throws. */
  private async driveChannel<T>(
    iter: AsyncIterator<T>,
    emit: (v: T) => void | Promise<void>,
    isStopped: () => boolean,
  ): Promise<void> {
    // A subscriber queue can already hold a whole burst (8000 stream deltas,
    // a terminal dump); iter.next() resolves from the in-memory queue without
    // yielding, so serialize + enqueue would otherwise run as one microtask
    // chain and block timers/HTTP/other sessions. Bound each slice and yield a
    // macrotask before continuing. Order within the channel is preserved.
    const sliceBudget = new SliceBudget()
    while (!isStopped()) {
      await sliceBudget.beforeWork()
      const r = await iter.next()
      if (r.done || isStopped()) return
      const pending = emit(r.value)
      if (pending) await pending
    }
  }

  private stopSession(sessionId: string): void {
    const s = this.subs.get(sessionId)
    if (!s) return
    // Drop the entry BEFORE tearing the driver down: the teardown's
    // `finally` acks `closed` only when the entry is still ours, so removing
    // it first is what tells the server not to answer a channel the client
    // is closing itself (it already knows).
    this.subs.delete(sessionId)
    s.cleanup()
  }
}
