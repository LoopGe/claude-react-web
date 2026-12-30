// Neutral v3 durable event parser and v3-only-fact detector.
// v3 stores the vocabulary's NativeSessionEvent envelope; the strict field
// rules reuse the identical legacy validators for shared event shapes.

import type {
  AssistantStreamRecord,
  AssistantTiming,
  NativeSessionEvent,
  SessionEventMap,
  ToolResultTiming,
} from '../vocabulary/session-event.js'
import type { TokenUsage } from '../vocabulary/types.js'
import type { AssistantMessage, ToolResultMessage, UserMessage } from '../vocabulary/message.js'
import { NATIVE_SESSION_LOG_V2, TURN_END_REASONS, type NativeTurnEndReason } from './format-model.js'
import { corrupt, isObject, requireKnownKeys, type JsonObject } from './format-validate.js'
import { parseAgentSelection, parseAttachmentCatalog, parseSubagentDescriptor } from './format-legacy-events.js'

// ── v3: the neutral durable event language ──────────────────────────────────
// v3 stores the vocabulary's NativeSessionEvent (envelope: seq/time/data, plus
// the sidechain parentToolUseId axis and an optional ignorable flag). The
// SessionEventMap keys are the durable counterparts of the v1/v2 union plus
// the log-only `session/title` and `session/media-offload`, with tool results split into a first-class
// `tool/result` event. Live-only frames (init / api_retry / informational /
// task_* / result / stream_event) are NOT durable and never appear here
// (design R6).

/** Envelope keys every v3 event may carry. Anything else is corruption. */
const V3_ENVELOPE_KEYS = new Set(['seq', 'type', 'time', 'data', 'ignorable', 'parentToolUseId'])
/** Message events MUST carry parentToolUseId (null = main thread, string =
 *  sidechain). A missing field is corruption, not "null" — the same contract
 *  requireParentToolUseId enforces for v1/v2 (T5 carried pointer). */
const V3_MESSAGE_TYPES = new Set<keyof SessionEventMap>(['user/message', 'assistant/message', 'tool/result'])
const V3_EVENT_TYPES = new Set<keyof SessionEventMap>([
  'user/message', 'assistant/message', 'tool/result', 'session/context', 'turn/end',
  'session/end-seed', 'session/compact', 'session/supplement', 'session/skill',
  'subagent/descriptor', 'session/attachments', 'session/agent', 'session/title',
  'session/media-offload',
])
const V3_TITLE_DATA_KEYS = new Set(['title'])
const V3_MEDIA_OFFLOAD_DATA_KEYS = new Set(['occurrences', 'timestamp'])
const V3_MEDIA_OFFLOAD_OCCURRENCE_KEYS = new Set(['messageId', 'blockIndex'])

function parseV3MediaOffloadOccurrence(
  raw: unknown,
  sessionId: string,
  path: string,
): { messageId: string; blockIndex: number } {
  if (!isObject(raw)) corrupt(sessionId, path, 'session/media-offload occurrence must be an object')
  requireKnownKeys(raw, V3_MEDIA_OFFLOAD_OCCURRENCE_KEYS, 'session/media-offload occurrence', sessionId, path)
  if (typeof raw.messageId !== 'string' || raw.messageId.length === 0) {
    corrupt(sessionId, path, 'session/media-offload occurrence messageId must be a non-empty string')
  }
  if (typeof raw.blockIndex !== 'number' || !Number.isInteger(raw.blockIndex) || raw.blockIndex < 0) {
    corrupt(sessionId, path, 'session/media-offload occurrence blockIndex must be an integer >= 0')
  }
  return { messageId: raw.messageId, blockIndex: raw.blockIndex }
}

function requireV3Parent(raw: JsonObject, type: keyof SessionEventMap, sessionId: string, path: string): string | null | undefined {
  const value = raw.parentToolUseId
  if (value === undefined) {
    if (V3_MESSAGE_TYPES.has(type)) {
      corrupt(sessionId, path, `${type} event parentToolUseId is required (null or a string)`)
    }
    return undefined
  }
  if (value === null) return null
  if (typeof value !== 'string') corrupt(sessionId, path, `${type} event parentToolUseId must be a string or null`)
  return value
}

function requireV3String(data: JsonObject, field: string, type: string, sessionId: string, path: string): string {
  const value = data[field]
  if (typeof value !== 'string') corrupt(sessionId, path, `${type} data.${field} must be a string`)
  return value
}

function requireV3NonEmptyString(data: JsonObject, field: string, type: string, sessionId: string, path: string): string {
  const value = requireV3String(data, field, type, sessionId, path)
  if (value.length === 0) corrupt(sessionId, path, `${type} data.${field} must be a non-empty string`)
  return value
}

function requireV3Message(data: JsonObject, role: string, type: string, sessionId: string, path: string): void {
  if (data.role !== role) corrupt(sessionId, path, `${type} data.role must be '${role}'`)
  requireV3String(data, 'id', type, sessionId, path)
  if (!Array.isArray(data.content)) corrupt(sessionId, path, `${type} data.content must be an array`)
  if (!isObject(data.source)) corrupt(sessionId, path, `${type} data.source must be an object`)
}

function requireV3Usage(value: unknown, type: string, sessionId: string, path: string): TokenUsage {
  if (!isObject(value)) corrupt(sessionId, path, `${type} data.usage must be an object`)
  if (typeof value.inputTokens !== 'number' || typeof value.outputTokens !== 'number') {
    corrupt(sessionId, path, `${type} data.usage must have numeric inputTokens and outputTokens`)
  }
  return value as unknown as TokenUsage
}

/** Validate the optional model-round wall-clock block on `assistant/message`.
 *  Absent on logs written before the field existed; malformed values are
 *  corruption like any other v3 field. */
function requireV3AssistantTiming(value: unknown, sessionId: string, path: string): AssistantTiming {
  if (!isObject(value)) corrupt(sessionId, path, 'assistant/message data.timing must be an object')
  if (typeof value.requestStartedAt !== 'number' || !Number.isFinite(value.requestStartedAt)) {
    corrupt(sessionId, path, 'assistant/message data.timing.requestStartedAt must be a finite number')
  }
  if (value.firstTokenAt !== null && (typeof value.firstTokenAt !== 'number' || !Number.isFinite(value.firstTokenAt))) {
    corrupt(sessionId, path, 'assistant/message data.timing.firstTokenAt must be a finite number or null')
  }
  return { requestStartedAt: value.requestStartedAt, firstTokenAt: value.firstTokenAt }
}

/** Validate the optional tool execution wall-clock block on `tool/result`. */
function requireV3ToolTiming(value: unknown, sessionId: string, path: string): ToolResultTiming {
  if (!isObject(value)) corrupt(sessionId, path, 'tool/result data.timing must be an object')
  if (typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt)) {
    corrupt(sessionId, path, 'tool/result data.timing.startedAt must be a finite number')
  }
  if (typeof value.completedAt !== 'number' || !Number.isFinite(value.completedAt)) {
    corrupt(sessionId, path, 'tool/result data.timing.completedAt must be a finite number')
  }
  return { startedAt: value.startedAt, completedAt: value.completedAt }
}

/** Validate one packed AssistantStreamRecord. Run records honor the inter-arrival
 *  convention dt[0] === 0 (chunk i lands at time0 + sum(dt[0..i])); texts/args
 *  align 1:1 with dt. The single-chunk `chunk` variant carries a StreamChunk
 *  verbatim at its absolute time. */
function requireV3StreamRecord(raw: unknown, sessionId: string, path: string): AssistantStreamRecord {
  if (!isObject(raw)) corrupt(sessionId, path, 'assistant stream record must be an object')
  const type = raw.type
  if (type === 'chunk') {
    if (typeof raw.time !== 'number') corrupt(sessionId, path, 'stream chunk record time must be a number')
    if (!isObject(raw.chunk) || typeof raw.chunk.type !== 'string') {
      corrupt(sessionId, path, 'stream chunk record chunk must be a StreamChunk object')
    }
    return raw as unknown as AssistantStreamRecord
  }
  if (type !== 'text-chunks' && type !== 'reasoning-chunks' && type !== 'tool-call-chunks') {
    corrupt(sessionId, path, `unknown assistant stream record type '${String(type)}'`)
  }
  if (typeof raw.time0 !== 'number') corrupt(sessionId, path, `${type} record time0 must be a number`)
  if (typeof raw.index !== 'number') corrupt(sessionId, path, `${type} record index must be a number`)
  if (!Array.isArray(raw.dt) || raw.dt.length === 0 || raw.dt.some((d) => typeof d !== 'number')) {
    corrupt(sessionId, path, `${type} record dt must be a non-empty array of numbers`)
  }
  if (raw.dt[0] !== 0) corrupt(sessionId, path, `${type} record dt[0] must be 0 (inter-arrival convention)`)
  const items = type === 'tool-call-chunks' ? raw.args : raw.texts
  if (!Array.isArray(items) || items.length !== raw.dt.length || items.some((t) => typeof t !== 'string')) {
    corrupt(sessionId, path, `${type} record ${type === 'tool-call-chunks' ? 'args' : 'texts'} must align 1:1 with dt`)
  }
  if (type === 'tool-call-chunks') {
    requireV3String(raw, 'id', type, sessionId, path)
    if (raw.name !== undefined && typeof raw.name !== 'string') {
      corrupt(sessionId, path, 'tool-call-chunks record name must be a string')
    }
  }
  return raw as unknown as AssistantStreamRecord
}

function parseV3AssistantMessage(data: JsonObject, sessionId: string, path: string): SessionEventMap['assistant/message'] {
  if (!isObject(data.message)) corrupt(sessionId, path, 'assistant/message data.message must be an object')
  requireV3Message(data.message, 'assistant', 'assistant/message', sessionId, path)
  if (!Array.isArray(data.stream)) corrupt(sessionId, path, 'assistant/message data.stream must be an array')
  const stream = data.stream.map((record) => requireV3StreamRecord(record, sessionId, path))
  const out: SessionEventMap['assistant/message'] = {
    message: data.message as unknown as AssistantMessage,
    stream,
  }
  if (data.usage !== undefined) out.usage = requireV3Usage(data.usage, 'assistant/message', sessionId, path)
  if (data.timing !== undefined) out.timing = requireV3AssistantTiming(data.timing, sessionId, path)
  if (data.interrupted !== undefined) {
    if (data.interrupted !== true) corrupt(sessionId, path, 'assistant/message data.interrupted must be true')
    out.interrupted = true
  }
  if (data.rawStopReason !== undefined) {
    if (typeof data.rawStopReason !== 'string') corrupt(sessionId, path, 'assistant/message data.rawStopReason must be a string')
    out.rawStopReason = data.rawStopReason
  }
  if (data.meta !== undefined) out.meta = data.meta as SessionEventMap['assistant/message']['meta']
  return out
}

function parseV3ToolResult(data: JsonObject, sessionId: string, path: string): SessionEventMap['tool/result'] {
  if (!isObject(data.message)) corrupt(sessionId, path, 'tool/result data.message must be an object')
  requireV3Message(data.message, 'tool', 'tool/result', sessionId, path)
  requireV3String(data.message, 'toolCallId', 'tool/result', sessionId, path)
  const out: SessionEventMap['tool/result'] = { message: data.message as unknown as ToolResultMessage }
  if (data.timing !== undefined) out.timing = requireV3ToolTiming(data.timing, sessionId, path)
  if (data.error !== undefined) {
    if (!isObject(data.error)) corrupt(sessionId, path, 'tool/result data.error must be an object')
    requireV3String(data.error, 'name', 'tool/result error', sessionId, path)
    requireV3String(data.error, 'code', 'tool/result error', sessionId, path)
    if (data.error.reason !== undefined && typeof data.error.reason !== 'string') {
      corrupt(sessionId, path, 'tool/result data.error.reason must be a string')
    }
    out.error = data.error as { name: string; code: string; reason?: string }
  }
  if (data.meta !== undefined) out.meta = data.meta as SessionEventMap['tool/result']['meta']
  return out
}

/** Parse one v3 line into the canonical neutral NativeSessionEvent. Enforces
 *  contiguous seq, the parent null-vs-string contract on message events, and
 *  rejects unknown event types / envelope keys as corruption. */
export function parseEventLineV3(
  raw: unknown,
  expectedSeq: number,
  sessionId: string,
  path: string,
): NativeSessionEvent {
  if (!isObject(raw)) corrupt(sessionId, path, 'event must be an object')
  if (typeof raw.seq !== 'number') corrupt(sessionId, path, 'event seq must be a number')
  if (raw.seq !== expectedSeq) corrupt(sessionId, path, `event seq mismatch: expected ${expectedSeq}, got ${raw.seq}`)
  if (typeof raw.type !== 'string' || !V3_EVENT_TYPES.has(raw.type as keyof SessionEventMap)) {
    corrupt(sessionId, path, `unknown event type '${String(raw.type)}'`)
  }
  const type = raw.type as keyof SessionEventMap
  if (typeof raw.time !== 'number' || !Number.isFinite(raw.time)) {
    corrupt(sessionId, path, `${type} event time must be a finite number`)
  }
  if (!isObject(raw.data)) corrupt(sessionId, path, `${type} event data must be an object`)
  for (const key of Object.keys(raw)) {
    if (!V3_ENVELOPE_KEYS.has(key)) corrupt(sessionId, path, `${type} event has unknown field '${key}'`)
  }
  if (raw.ignorable !== undefined && raw.ignorable !== true) {
    corrupt(sessionId, path, `${type} event ignorable must be true`)
  }
  const parentToolUseId = requireV3Parent(raw, type, sessionId, path)
  const data = raw.data
  const envelope = {
    seq: raw.seq,
    time: raw.time,
    ...(raw.ignorable === true ? { ignorable: true as const } : {}),
    ...(parentToolUseId === undefined ? {} : { parentToolUseId }),
  }

  switch (type) {
    case 'user/message':
      requireV3Message(data, 'user', type, sessionId, path)
      return { type, ...envelope, data: data as unknown as UserMessage } as NativeSessionEvent
    case 'assistant/message':
      return { type, ...envelope, data: parseV3AssistantMessage(data, sessionId, path) } as NativeSessionEvent
    case 'tool/result':
      return { type, ...envelope, data: parseV3ToolResult(data, sessionId, path) } as NativeSessionEvent
    case 'session/context':
      requireV3String(data, 'text', type, sessionId, path)
      return { type, ...envelope, data: { text: data.text as string } } as NativeSessionEvent
    case 'turn/end': {
      if (!TURN_END_REASONS.includes(data.reason as NativeTurnEndReason)) {
        corrupt(sessionId, path, `turn/end data.reason must be one of ${TURN_END_REASONS.join(', ')}`)
      }
      const payload: SessionEventMap['turn/end'] = { reason: data.reason as NativeTurnEndReason }
      if (data.usage !== undefined) payload.usage = requireV3Usage(data.usage, type, sessionId, path)
      if (data.repaired !== undefined) {
        if (data.repaired !== true) corrupt(sessionId, path, 'turn/end data.repaired must be true')
        if (typeof data.resultUuid !== 'string' || data.resultUuid === '') {
          corrupt(sessionId, path, 'turn/end data.resultUuid must be a non-empty string when repaired is set')
        }
        payload.repaired = true
        payload.resultUuid = data.resultUuid
      } else if (data.resultUuid !== undefined) {
        corrupt(sessionId, path, 'turn/end data.resultUuid requires data.repaired')
      }
      return { type, ...envelope, data: payload } as NativeSessionEvent
    }
    case 'session/end-seed': {
      const payload: SessionEventMap['session/end-seed'] = {}
      if (data.inherited !== undefined) {
        if (data.inherited !== true) corrupt(sessionId, path, 'session/end-seed data.inherited must be true')
        payload.inherited = true
      }
      return { type, ...envelope, data: payload } as NativeSessionEvent
    }
    case 'session/compact':
      return {
        type, ...envelope,
        data: {
          text: requireV3NonEmptyString(data, 'text', type, sessionId, path),
          context: requireV3NonEmptyString(data, 'context', type, sessionId, path),
          uuid: requireV3NonEmptyString(data, 'uuid', type, sessionId, path),
          timestamp: requireV3NonEmptyString(data, 'timestamp', type, sessionId, path),
          ...(data.retainHistory === true ? { retainHistory: true } : {}),
          ...(typeof data.summaryUuid === 'string' && data.summaryUuid !== '' ? { summaryUuid: data.summaryUuid } : {}),
          ...(data.recent !== undefined ? { recent: requireV3NonEmptyString(data, 'recent', type, sessionId, path) } : {}),
        },
      } as NativeSessionEvent
    case 'session/supplement':
      return {
        type, ...envelope,
        data: {
          uuid: requireV3NonEmptyString(data, 'uuid', type, sessionId, path),
          text: requireV3NonEmptyString(data, 'text', type, sessionId, path),
          timestamp: requireV3NonEmptyString(data, 'timestamp', type, sessionId, path),
        },
      } as NativeSessionEvent
    case 'session/skill':
      return {
        type, ...envelope,
        data: {
          name: requireV3String(data, 'name', type, sessionId, path),
          body: requireV3NonEmptyString(data, 'body', type, sessionId, path),
          timestamp: requireV3String(data, 'timestamp', type, sessionId, path),
        },
      } as NativeSessionEvent
    case 'subagent/descriptor': {
      // Reuse the strict v1/v2 descriptor validator (identical field rules).
      const legacy = parseSubagentDescriptor({ ...data, seq: raw.seq, type }, raw.seq, sessionId, path)
      return {
        type, ...envelope,
        data: {
          toolUseId: legacy.toolUseId, parentToolUseId: legacy.parentToolUseId, kind: legacy.kind,
          toolName: legacy.toolName, label: legacy.label, depth: legacy.depth,
          profile: legacy.profile, timestamp: legacy.timestamp,
        },
      } as NativeSessionEvent
    }
    case 'session/attachments': {
      const legacy = parseAttachmentCatalog({ ...data, seq: raw.seq, type }, raw.seq, NATIVE_SESSION_LOG_V2, sessionId, path)
      return { type, ...envelope, data: { attachments: legacy.attachments, timestamp: legacy.timestamp } } as NativeSessionEvent
    }
    case 'session/agent': {
      const legacy = parseAgentSelection({ ...data, seq: raw.seq, type }, raw.seq, sessionId, path)
      return {
        type, ...envelope,
        data: {
          name: legacy.name,
          ...(legacy.definition === undefined ? {} : { definition: legacy.definition }),
          base: legacy.base,
          ...(legacy.droppedAgent === undefined ? {} : { droppedAgent: legacy.droppedAgent }),
          timestamp: legacy.timestamp,
        },
      } as NativeSessionEvent
    }
    case 'session/title':
      requireKnownKeys(data, V3_TITLE_DATA_KEYS, 'session/title data', sessionId, path)
      return { type, ...envelope, data: { title: requireV3NonEmptyString(data, 'title', type, sessionId, path) } } as NativeSessionEvent
    case 'session/media-offload': {
      requireKnownKeys(data, V3_MEDIA_OFFLOAD_DATA_KEYS, 'session/media-offload data', sessionId, path)
      if (!Array.isArray(data.occurrences) || data.occurrences.length === 0) {
        corrupt(sessionId, path, 'session/media-offload data.occurrences must be a non-empty array')
      }
      return {
        type, ...envelope,
        data: {
          occurrences: data.occurrences.map((occurrence) => parseV3MediaOffloadOccurrence(occurrence, sessionId, path)),
          timestamp: requireV3NonEmptyString(data, 'timestamp', type, sessionId, path),
        },
      } as NativeSessionEvent
    }
    default:
      return corrupt(sessionId, path, `unknown event type '${String(type)}'`)
  }
}

/** True when a neutral event carries facts only v3 can store losslessly (packed
 *  assistant stream records, a structured tool error / opaque meta, the
 *  inherited end-seed marker, an ignorable flag, or the log-only session/title
 *  and session/media-offload). The v1/v2 compat projection drops the lossy
 *  facts and has no legacy shape for session/title or session/media-offload
 *  (it throws); T12's eager-at-open migrateToV3 uses this detector to upgrade
 *  a log before such an event is appended. */
export function eventRequiresV3(event: NativeSessionEvent): boolean {
  if (event.ignorable === true) return true
  switch (event.type) {
    // An instruction-context, skill-catalog or Agent Team user message carries
    // a v3-only typed source; a v1/v2 write-compat projection would drop it.
    case 'user/message':
      return event.data.source.kind === 'agent-instructions'
        || event.data.source.kind === 'skill-catalog'
        || event.data.source.kind === 'connector-context'
        || event.data.source.kind === 'team-message'
        || event.data.source.kind === 'team-notice'
        || event.data.source.kind === 'automation'
        || event.data.source.kind === 'compaction-checkpoint'
    case 'assistant/message': return event.data.stream.length > 0 || event.data.interrupted === true
    case 'tool/result': return event.data.error !== undefined || event.data.meta !== undefined
    case 'session/end-seed': return event.data.inherited === true
    case 'session/compact': return event.data.recent !== undefined
    case 'session/title': return true
    case 'session/media-offload': return true
    default: return false
  }
}

