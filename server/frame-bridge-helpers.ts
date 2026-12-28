// Pure frame-bridge helpers: sink contract, message-frame serialization cache,
// task-snapshot chunking and prompt-suggestion frame projection.
// Extracted from frame-bridge.ts so wire framing details are unit-testable and
// independent of connection state.

import { randomUUID } from 'node:crypto'
import { imagePayloadOfMessage } from '../shared/user-frames.js'
import { TASK_SNAPSHOT_MAX_CHARS, type TaskRecordUi } from '../shared/tasks.js'
import type { WsPromptSuggestion, WsServerFrame } from './ws-protocol.js'
import type { HookRunRecord, HookRuntimeEvent } from '../shared/hooks.js'
import { metrics } from './metrics.js'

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
export const MAX_PANEL_MEDIA_SUBSCRIPTIONS = 8

export function panelMediaKey(pluginId: string, panelId: string, sessionId: string): string {
  return `${pluginId}\u0000${panelId}\u0000${sessionId}`
}

export function hookSnapshotEvent(run: HookRunRecord): HookRuntimeEvent {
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

export function messageFrameJson(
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
export async function sendTasksSnapshot(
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
export function promptSuggestionFrameOf(sessionId: string, payload: unknown): WsPromptSuggestion | null {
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
