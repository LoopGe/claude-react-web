// server/providers/native/session-log/format.ts
//
// Public entry point for the on-disk native session log format: one session/header
// line followed by seq-numbered events. This file owns the legacy v1/v2 line
// parser, serialization and the stable public re-exports; pure data shapes live
// in format-model.ts, shared validation in format-validate.ts, legacy event
// validators in format-legacy-events.ts, the neutral v3 parser in format-v3.ts
// and neutral-to-legacy projection in format-legacy-projection.ts. No I/O.

import { NativeSessionStorageError } from './errors.js'
import type { NativeSessionEvent, NativeTurnEndReason } from '../vocabulary/session-event.js'
import {
  NATIVE_SESSION_LOG_VERSION,
  NATIVE_SESSION_LOG_V2,
  NATIVE_SESSION_LOG_V3,
  TURN_END_REASONS,
  isSidechainEvent,
  isValidNativeMaxTurns,
  type NativeAssistantEvent,
  type NativeAttachmentCatalogEvent,
  type NativeCompactEvent,
  type NativeContextEvent,
  type NativeEventInput,
  type NativeLogEvent,
  type NativeSeedEndEvent,
  type NativeSessionHeader,
  type NativeSkillInvocationEvent,
  type NativeSubagentDescriptorEvent,
  type NativeSupplementEvent,
  type NativeTurnEndEvent,
  type NativeUsage,
  type NativeUserEvent,
} from './format-model.js'
import {
  corrupt,
  isObject,
  requireKnownKeys,
  requireMessage,
  requireNonEmptyString,
  requireParentToolUseId,
  requireString,
} from './format-validate.js'
import {
  SKILL_INVOCATION_KEYS,
  parseAgentSelection,
  parseAttachmentCatalog,
  parseSubagentDescriptor,
  parseUserContent,
} from './format-legacy-events.js'

export {
  NATIVE_SESSION_LOG_VERSION,
  NATIVE_SESSION_LOG_V2,
  NATIVE_SESSION_LOG_V3,
  isValidNativeMaxTurns,
  isSidechainEvent,
  type NativeSessionHeader,
  type NativeUsage,
  type NativeAttachmentCatalogEvent,
  type NativeUserEvent,
  type NativeAssistantEvent,
  type NativeContextEvent,
  type NativeTurnEndEvent,
  type NativeSeedEndEvent,
  type NativeCompactEvent,
  type NativeSupplementEvent,
  type NativeSkillInvocationEvent,
  type NativeSubagentDescriptorEvent,
  type NativeLogEvent,
  type NativeEventInput,
  type NativeTurnEndReason,
}
export type { NativeFileAttachment, NativeFileBlock } from '../../attachment-types.js'
export type { NativeSessionHeader as NativeSessionHeaderV3 } from '../vocabulary/session-event.js'
export { parseEventLineV3, eventRequiresV3 } from './format-v3.js'
export { projectNeutralEventToLegacy } from './format-legacy-projection.js'

const SUPPORTED_NATIVE_SESSION_LOG_VERSIONS = [
  NATIVE_SESSION_LOG_VERSION,
  NATIVE_SESSION_LOG_V2,
  NATIVE_SESSION_LOG_V3,
] as const

export function parseHeaderLine(
  raw: unknown,
  sessionId: string,
  path: string,
  acceptedVersions: readonly number[] = SUPPORTED_NATIVE_SESSION_LOG_VERSIONS,
): NativeSessionHeader {
  if (!isObject(raw)) corrupt(sessionId, path, 'session header must be an object')
  if (raw.type !== 'session/header') corrupt(sessionId, path, `expected session/header, got '${String(raw.type)}'`)
  if (typeof raw.v !== 'number') corrupt(sessionId, path, 'session header v must be a number')
  if (!acceptedVersions.includes(raw.v)) {
    throw new NativeSessionStorageError(
      'unsupported-version',
      `unsupported session log version ${raw.v} (expected ${acceptedVersions.join(' or ')})`,
      sessionId,
      path,
    )
  }
  if (typeof raw.id !== 'string') corrupt(sessionId, path, 'session header id must be a string')
  if (typeof raw.cwd !== 'string') corrupt(sessionId, path, 'session header cwd must be a string')
  if (typeof raw.createdAt !== 'number') corrupt(sessionId, path, 'session header createdAt must be a number')
  if (typeof raw.isSeeded !== 'boolean') corrupt(sessionId, path, 'session header isSeeded must be a boolean')
  if (typeof raw.inheritedEventCount !== 'number') {
    corrupt(sessionId, path, 'session header inheritedEventCount must be a number')
  }
  return {
    type: 'session/header',
    v: raw.v,
    id: raw.id,
    cwd: raw.cwd,
    createdAt: raw.createdAt,
    isSeeded: raw.isSeeded,
    inheritedEventCount: raw.inheritedEventCount,
  }
}

export function parseEventLine(
  raw: unknown,
  expectedSeq: number,
  sessionId: string,
  path: string,
  version: number = NATIVE_SESSION_LOG_VERSION,
): NativeLogEvent {
  // v1/v2 legacy parser only. v3 lines are neutral NativeSessionEvents parsed
  // by `parseEventLineV3`; the host history read path projects them to SDK
  // lines through the adapter seam (T13 removed the transitional v3→legacy
  // dispatch that used to live here).
  if (!isObject(raw)) corrupt(sessionId, path, 'event must be an object')
  if (typeof raw.seq !== 'number') corrupt(sessionId, path, 'event seq must be a number')
  if (raw.seq !== expectedSeq) {
    corrupt(sessionId, path, `event seq mismatch: expected ${expectedSeq}, got ${raw.seq}`)
  }
  const seq = raw.seq

  switch (raw.type) {
    case 'user': {
      const parentToolUseId = requireParentToolUseId(raw, sessionId, path)
      const message = requireMessage(raw, 'user', sessionId, path)
      const event: NativeUserEvent = {
        seq,
        type: 'user',
        uuid: requireString(raw, 'uuid', sessionId, path),
        session_id: requireString(raw, 'session_id', sessionId, path),
        parent_tool_use_id: parentToolUseId,
        timestamp: requireString(raw, 'timestamp', sessionId, path),
        message: {
          ...message,
          content: parseUserContent(message.content as unknown[], version, sessionId, path),
        } as unknown as NativeUserEvent['message'],
      }
      if (raw.isCompactSummary !== undefined) {
        if (raw.isCompactSummary !== true) corrupt(sessionId, path, 'user event isCompactSummary must be true')
        event.isCompactSummary = true
      }
      return event
    }

    case 'assistant': {
      const parentToolUseId = requireParentToolUseId(raw, sessionId, path)
      const message = requireMessage(raw, 'assistant', sessionId, path)
      const event: NativeAssistantEvent = {
        seq,
        type: 'assistant',
        uuid: requireString(raw, 'uuid', sessionId, path),
        session_id: requireString(raw, 'session_id', sessionId, path),
        parent_tool_use_id: parentToolUseId,
        timestamp: requireString(raw, 'timestamp', sessionId, path),
        message: message as unknown as NativeAssistantEvent['message'],
      }
      if (message.stop_reason !== undefined && message.stop_reason !== null && typeof message.stop_reason !== 'string') {
        corrupt(sessionId, path, 'assistant event message.stop_reason must be a string or null')
      }
      return event
    }

    case 'session/context':
      return { seq, type: 'session/context', text: requireString(raw, 'text', sessionId, path) }

    case 'turn/end': {
      if (!TURN_END_REASONS.includes(raw.reason as NativeTurnEndReason)) {
        corrupt(sessionId, path, `turn/end event reason must be one of ${TURN_END_REASONS.join(', ')}`)
      }
      const event: NativeTurnEndEvent = {
        seq,
        type: 'turn/end',
        reason: raw.reason as NativeTurnEndReason,
      }
      if (raw.usage !== undefined) {
        if (!isObject(raw.usage)) corrupt(sessionId, path, 'turn/end event usage must be an object')
        if (typeof raw.usage.input_tokens !== 'number' || typeof raw.usage.output_tokens !== 'number') {
          corrupt(sessionId, path, 'turn/end event usage must have numeric input_tokens and output_tokens')
        }
        event.usage = {
          input_tokens: raw.usage.input_tokens,
          output_tokens: raw.usage.output_tokens,
          ...(typeof raw.usage.cache_read_input_tokens === 'number' ? { cache_read_input_tokens: raw.usage.cache_read_input_tokens } : {}),
          ...(typeof raw.usage.cache_creation_input_tokens === 'number' ? { cache_creation_input_tokens: raw.usage.cache_creation_input_tokens } : {}),
        }
      }
      return event
    }

    case 'session/end-seed':
      return { seq, type: 'session/end-seed' }

    case 'session/compact':
      return {
        seq,
        type: 'session/compact',
        text: requireNonEmptyString(raw, 'text', sessionId, path),
        context: requireNonEmptyString(raw, 'context', sessionId, path),
        uuid: requireNonEmptyString(raw, 'uuid', sessionId, path),
        timestamp: requireNonEmptyString(raw, 'timestamp', sessionId, path),
      }

    case 'session/supplement':
      return {
        seq,
        type: 'session/supplement',
        uuid: requireNonEmptyString(raw, 'uuid', sessionId, path),
        text: requireNonEmptyString(raw, 'text', sessionId, path),
        timestamp: requireNonEmptyString(raw, 'timestamp', sessionId, path),
      }

    case 'session/skill':
      requireKnownKeys(raw, SKILL_INVOCATION_KEYS, 'session/skill event', sessionId, path)
      return {
        seq,
        type: 'session/skill',
        name: requireString(raw, 'name', sessionId, path),
        body: requireNonEmptyString(raw, 'body', sessionId, path),
        timestamp: requireString(raw, 'timestamp', sessionId, path),
      }

    case 'session/attachments':
      return parseAttachmentCatalog(raw, seq, version, sessionId, path)

    case 'session/agent':
      return parseAgentSelection(raw, seq, sessionId, path)

    case 'subagent/descriptor':
      return parseSubagentDescriptor(raw, seq, sessionId, path)

    default:
      return corrupt(sessionId, path, `unknown event type '${String(raw.type)}'`)
  }
}

export function serializeHeader(header: NativeSessionHeader): string {
  return JSON.stringify(header)
}

/** Lossless JSONL serialization for both the legacy v1/v2 event union and the
 *  neutral v3 NativeSessionEvent. JSON.stringify preserves every field of
 *  either shape verbatim (the round-trip contract). */
export function serializeEvent(event: NativeLogEvent | NativeSessionEvent): string {
  return JSON.stringify(event)
}
