// Native session log data model: version constants, durable event shapes,
// validation limits and shared predicates. Pure data/type declarations.

import type { NativeAgentProfile, NativeAgentSelectionEvent } from '../agent-profile.js'
import type { NativeFileAttachment } from '../../attachment-types.js'
import type { NativeTurnEndReason } from '../vocabulary/session-event.js'

export const NATIVE_SESSION_LOG_VERSION = 1
export const NATIVE_SESSION_LOG_V2 = 2
export const NATIVE_SESSION_LOG_V3 = 3

/** Execution values shared by descriptor persistence and Agent admission:
 *  only a positive integer can bound a nested run. */
export function isValidNativeMaxTurns(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

export interface NativeSessionHeader {
  type: 'session/header'
  v: number
  id: string
  cwd: string
  createdAt: number
  isSeeded: boolean
  inheritedEventCount: number
}

/** Consolidated in the neutral vocabulary (T11): the v1/v2 log and the v3
 *  neutral events share ONE definition. Re-exported here so existing
 *  `session-log/format.js` importers keep resolving the same type. */
export type { NativeTurnEndReason } from '../vocabulary/session-event.js'

export interface NativeUsage {
  input_tokens: number
  output_tokens: number
  /** Cache buckets are preserved verbatim when present so v1/v2→v3 migration
   *  carries the full turn-end usage (the disjoint neutral TokenUsage keeps
   *  them separate). Readers that only sum the counter pair ignore these. */
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

export type { NativeFileAttachment, NativeFileBlock } from '../../attachment-types.js'

/** Hidden authorization catalog. It never enters model history, renderable
 *  transcript lines, search, or the transcript seq backfill. */
export interface NativeAttachmentCatalogEvent {
  seq: number
  type: 'session/attachments'
  attachments: NativeFileAttachment[]
  timestamp: string
}

export interface NativeUserEvent {
  seq: number
  type: 'user'
  uuid: string
  session_id: string
  /** Null for main-thread frames; the spawning `tool_use` id for a sidechain
   *  (nested runner) frame. Sidechain frames are persisted and paged for the
   *  transcript UI but never replayed into the MAIN model history. */
  parent_tool_use_id: string | null
  timestamp: string
  message: { role: 'user'; content: unknown[] }
  isCompactSummary?: true
  /** Agent Team / automation provenance projected from the neutral v3 source. */
  origin?:
    | { kind: 'team-message' | 'team-notice'; from: string }
    | { kind: 'automation'; automationId: string; name: string; run: number }
}

export interface NativeAssistantEvent {
  seq: number
  type: 'assistant'
  uuid: string
  session_id: string
  /** See NativeUserEvent.parent_tool_use_id. */
  parent_tool_use_id: string | null
  timestamp: string
  message: {
    role: 'assistant'
    content: unknown[]
    id?: string
    model?: string
    stop_reason?: string | null
    usage?: unknown
  }
}

export interface NativeContextEvent {
  seq: number
  type: 'session/context'
  text: string
}

export interface NativeTurnEndEvent {
  seq: number
  type: 'turn/end'
  reason: NativeTurnEndReason
  usage?: NativeUsage
}

export interface NativeSeedEndEvent {
  seq: number
  type: 'session/end-seed'
}

/** Append-only compaction boundary: everything before it is superseded by
 *  `text` (the summary the model continues from). `context` is the
 *  system-reminder snapshot captured at compaction time, kept separate from
 *  the summary so replay can seed the model history with the same opening
 *  context a fresh session gets. */
export interface NativeCompactEvent {
  seq: number
  type: 'session/compact'
  text: string
  context: string
  /** Model-visible `<recent-context>` block kept verbatim beside the summary. */
  recent?: string
  uuid: string
  timestamp: string
}

/** A mid-run steering supplement, persisted at the moment it is delivered to
 *  the model. `text` is the WRAPPED guidance (what the model saw), so replay
 *  can reconstruct the same history without re-wrapping. The event is not a
 *  renderable transcript line: the steered bubble lives in the sidecar. */
export interface NativeSupplementEvent {
  seq: number
  type: 'session/supplement'
  uuid: string
  text: string
  timestamp: string
}

export interface NativeSkillInvocationEvent {
  seq: number
  type: 'session/skill'
  name: string
  body: string
  timestamp: string
}

/** Durable catalog identity for one delegated run. This is metadata only: it
 *  never enters model history or the ordinary transcript stream. */
export interface NativeSubagentDescriptorEvent {
  seq: number
  type: 'subagent/descriptor'
  toolUseId: string
  parentToolUseId: string | null
  kind: 'agent' | 'skill'
  toolName: 'Agent' | 'Task' | 'Explore'
  label: string
  depth: number
  profile: NativeAgentProfile | null
  timestamp: string
}

export type NativeLogEvent =
  | NativeUserEvent
  | NativeAssistantEvent
  | NativeContextEvent
  | NativeTurnEndEvent
  | NativeSeedEndEvent
  | NativeCompactEvent
  | NativeSupplementEvent
  | NativeSkillInvocationEvent
  | NativeSubagentDescriptorEvent
  | NativeAttachmentCatalogEvent
  | NativeAgentSelectionEvent

export type NativeEventInput =
  | Omit<NativeUserEvent, 'seq'>
  | Omit<NativeAssistantEvent, 'seq'>
  | Omit<NativeContextEvent, 'seq'>
  | Omit<NativeTurnEndEvent, 'seq'>
  | Omit<NativeSeedEndEvent, 'seq'>
  | Omit<NativeCompactEvent, 'seq'>
  | Omit<NativeSupplementEvent, 'seq'>
  | Omit<NativeSkillInvocationEvent, 'seq'>
  | Omit<NativeSubagentDescriptorEvent, 'seq'>
  | Omit<NativeAttachmentCatalogEvent, 'seq'>
  | Omit<NativeAgentSelectionEvent, 'seq'>

/** True for a sidechain (nested-runner) user/assistant frame — one carrying a
 *  non-null `parent_tool_use_id`. Works for both persisted log events and raw
 *  transcript lines. Sidechain frames are persisted and paged for the
 *  transcript UI but excluded from the main model history, the transcript seq
 *  backfill and search. */
export function isSidechainEvent(event: { type?: unknown; parent_tool_use_id?: unknown }): boolean {
  return (event.type === 'assistant' || event.type === 'user') && event.parent_tool_use_id != null
}

export const TURN_END_REASONS: readonly NativeTurnEndReason[] = [
  'completed',
  'interrupted',
  'error',
  'forked',
  'max-tokens',
]
