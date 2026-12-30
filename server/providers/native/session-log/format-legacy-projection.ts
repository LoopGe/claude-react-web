// Neutral v3 to legacy v1/v2 projection (write compat + SDK-line shape).
// Pure timestamp/field shape translation; no validation or log reads here.

import type { AssistantStreamRecord, NativeSessionEvent } from '../vocabulary/session-event.js'
import { parseToolInput, type ContentBlock, type TokenUsage } from '../vocabulary/types.js'
import type { NativeUsage, NativeAssistantEvent, NativeSubagentDescriptorEvent, NativeLogEvent } from './format-model.js'

// ── neutral → legacy projection (v1/v2 write compat + the SDK-line shape) ───
// A neutral event appended to a not-yet-migrated v1/v2 log is projected to the
// legacy event shape here (the session-log layer owns version compat — the CORE
// no longer projects). v3-only facts (stream records, tool error/meta) are
// dropped by this projection; the assistant stop_reason is reconstructed from
// the verbatim rawStopReason (or the packed finish record) so the legacy
// turn-boundary signal survives. This is also the lossless inverse the host
// adapter's history-read seam (projectNativeEventToSdkLine) reuses to project
// the three durable message events to SDK RawLines, and the migration
// round-trip pin's inverse. The core read consumers (usage / agent selection /
// attachment index / subagent catalog) read the canonical NEUTRAL events, not
// a projected legacy view (T6 read-side shrink).

function sdkUsageOf(usage: TokenUsage): NativeUsage & { cache_read_input_tokens?: number; cache_creation_input_tokens?: number } {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    ...(usage.cacheReadTokens !== undefined ? { cache_read_input_tokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens !== undefined ? { cache_creation_input_tokens: usage.cacheWriteTokens } : {}),
  }
}

function neutralAssistantBlockToSdk(block: ContentBlock): Record<string, unknown> {
  switch (block.type) {
    case 'text': return { type: 'text', text: block.text }
    case 'reasoning':
      if (block.redacted === true) return { type: 'redacted_thinking', data: block.data }
      return {
        type: 'thinking',
        thinking: block.text,
        ...(typeof block.signature === 'string' && block.signature !== '' ? { signature: block.signature } : {}),
      }
    case 'tool-call': return { type: 'tool_use', id: block.id, name: block.name, input: parseToolInput(block.arguments) }
    default: throw new Error(`native v3 compat: block kind "${(block as { type: string }).type}" is not an assistant emission`)
  }
}

function neutralInputBlockToSdk(block: ContentBlock): Record<string, unknown> {
  switch (block.type) {
    case 'text': return { type: 'text', text: block.text }
    case 'image': return 'attachment' in block ? { type: 'image', attachment: block.attachment } : { type: 'image', source: block.source }
    case 'file': return { type: 'file', attachment: block.attachment }
    default: throw new Error(`native v3 compat: block kind "${(block as { type: string }).type}" is not input content`)
  }
}

/** Reconstruct the legacy assistant stop_reason from the packed finish record.
 *  The neutral durable event carries the finish reason as a stream `chunk`
 *  (FinishReason), not a raw string; the common API reasons round-trip exactly
 *  (end_turn / tool_use / max_tokens). No finish record = an interrupted turn
 *  (null), matching the live AssistantFrame.stopReason. */
function stopReasonOfStream(stream: readonly AssistantStreamRecord[]): string | null {
  for (const record of stream) {
    if (record.type !== 'chunk') continue
    const chunk = record.chunk as { type?: unknown; reason?: { kind?: unknown } }
    if (chunk.type !== 'finish') continue
    switch (chunk.reason?.kind) {
      case 'tool-calls': return 'tool_use'
      case 'max-tokens': return 'max_tokens'
      case 'stop': return 'end_turn'
      default: return null
    }
  }
  return null
}

/** Project a neutral v3 event to the legacy v1/v2 NativeLogEvent shape. Used
 *  to write neutral appends into a not-yet-migrated v1/v2 log (the writer's
 *  v1/v2 write-compat), as the migration round-trip pin's inverse, and (for the
 *  three message events) by the host adapter's history-read seam as the SDK
 *  RawLine shape. It is NOT a live read view: core consumers read the canonical
 *  neutral events (T6 read-side shrink). `sessionId` stamps the legacy
 *  event-level session_id. */
export function projectNeutralEventToLegacy(event: NativeSessionEvent, sessionId: string): NativeLogEvent {
  const seq = event.seq
  const timestamp = new Date(event.time).toISOString()
  const parent = event.parentToolUseId ?? null
  switch (event.type) {
    case 'user/message': {
      const source = event.data.source
      return {
        seq, type: 'user', uuid: event.data.id, session_id: sessionId,
        parent_tool_use_id: parent, timestamp,
        message: { role: 'user', content: event.data.content.map(neutralInputBlockToSdk) },
        ...(source.kind === 'team-message' || source.kind === 'team-notice'
          ? { origin: { kind: source.kind, from: source.from } }
          : source.kind === 'automation'
            ? { origin: { kind: 'automation' as const, automationId: source.automationId, name: source.name, run: source.run } }
            : {}),
        ...(event.data.isCompactSummary === true ? { isCompactSummary: true as const } : {}),
      }
    }
    case 'assistant/message': {
      const message = event.data.message
      // A migrated old log carries its ORIGINAL SDK message.id in meta — it is
      // independent of the event uuid (`msg_<M>`, M ≠ uuid). Reconstruct it
      // verbatim; a new neutral-core log (no meta) uses the `msg_<uuid>` convention.
      const legacyMessageId = (event.data.meta as { legacyMessageId?: unknown } | undefined)?.legacyMessageId
      return {
        seq, type: 'assistant', uuid: message.id, session_id: sessionId,
        parent_tool_use_id: parent, timestamp,
        message: {
          // `type` mirrors the live SDK assistant message (frames.ts / host
          // adapter) and the former core bridge, keeping the persisted line
          // byte-compatible.
          type: 'assistant',
          role: 'assistant',
          content: message.content.map(neutralAssistantBlockToSdk),
          id: typeof legacyMessageId === 'string' ? legacyMessageId : `msg_${message.id}`,
          model: message.source.model,
          // The verbatim raw stop reason wins when carried (migration preserves
          // rare API reasons the closed FinishReason union cannot express);
          // otherwise reconstruct from the packed finish record.
          stop_reason: event.data.rawStopReason ?? stopReasonOfStream(event.data.stream),
          ...(event.data.usage !== undefined ? { usage: sdkUsageOf(event.data.usage) } : {}),
        } as NativeAssistantEvent['message'],
      }
    }
    case 'tool/result': {
      const message = event.data.message
      // A migrated legacy tool_result whose content was a bare string carries
      // that verbatim form in meta (the neutral message content is block array);
      // reconstruct the string so the parsed legacy line is byte-identical.
      const legacyString = (event.data.meta as { legacyStringContent?: unknown } | undefined)?.legacyStringContent
      return {
        seq, type: 'user', uuid: message.id, session_id: sessionId,
        parent_tool_use_id: parent, timestamp,
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: message.toolCallId,
            content: typeof legacyString === 'string' ? legacyString : message.content.map(neutralInputBlockToSdk),
            is_error: message.isError ?? false,
          }],
        },
      }
    }
    case 'session/context':
      return { seq, type: 'session/context', text: event.data.text }
    case 'turn/end':
      return {
        seq, type: 'turn/end', reason: event.data.reason,
        ...(event.data.usage !== undefined ? { usage: sdkUsageOf(event.data.usage) } : {}),
      }
    case 'session/end-seed':
      return { seq, type: 'session/end-seed' }
    case 'session/compact':
      return { seq, type: 'session/compact', ...event.data }
    case 'session/supplement':
      return { seq, type: 'session/supplement', ...event.data }
    case 'session/skill':
      return { seq, type: 'session/skill', ...event.data }
    case 'subagent/descriptor':
      return {
        seq, type: 'subagent/descriptor', ...event.data,
        toolName: event.data.toolName as NativeSubagentDescriptorEvent['toolName'],
      }
    case 'session/attachments':
      return { seq, type: 'session/attachments', ...event.data }
    case 'session/agent':
      return { seq, type: 'session/agent', ...event.data }
    case 'session/media-offload':
      throw new Error('native v3 compat: session/media-offload is v3-only and has no legacy projection')
    default:
      throw new Error(`native v3 compat: unknown neutral event type '${(event as { type: string }).type}'`)
  }
}
