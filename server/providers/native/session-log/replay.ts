// server/providers/native/session-log/replay.ts
//
// Pure NEUTRAL replay over the native session log (design R1/R3, Task 13):
// fold the durable neutral event stream (vocabulary NativeSessionEvent) into
// the NEUTRAL model history (RequestMessage[]) the turn loop sends, and repair
// a turn a crash cut short (every tool-call needs a matching first-class tool
// result, or the next request is rejected as invalid history).
//
// Ownership split vs the wire adapter (wire/wire-projection.ts): replay owns
// the EVENT-level semantics — compact floor, sidechain skip, supplement dedup,
// skill body verbatim, the thinking retention filter — and keeps tool
// results FIRST-CLASS (role-'tool' messages, ungrouped). The wire adapter owns
// the API-level semantics: grouping consecutive tool results into one user
// message, parsing raw-JSON tool-call arguments, and file/PDF projection.
//
// `repairRenderableLines` is the reader-facing twin: it operates on the
// adapter-projected SDK RawLines (the host history read path) and mints
// synthetic SDK tool_result lines, so a crashed turn renders (and pages) as
// complete without rewriting the log.
//
// No I/O and no logging here. `randomUUID` from node:crypto is the only
// non-vocabulary dependency, used to mint synthetic event identities.

import { randomUUID } from 'node:crypto'
import type { RawLine } from '../../../../shared/transcript-format.js'
import type { CompactionCheckpointPart } from '../../../../shared/context-usage.js'
import { isRetainedThinkingBlock } from '../vocabulary/types.js'
import type { TokenUsage } from '../vocabulary/types.js'
import { isSidechainEvent } from '../vocabulary/session-event.js'
import type { NativeSessionEvent, SessionEvent } from '../vocabulary/session-event.js'
import {
  createToolResultMessage,
  createUserMessage,
  freezeMessage,
  type AssistantMessage,
  type RequestMessage,
  type ToolResultMessage,
  type UserMessage,
} from '../vocabulary/message.js'
import { brandString } from '../vocabulary/brand.js'
import type { MessageSource } from '../vocabulary/source.js'
import { isSidechainEvent as isSidechainLine } from './format.js'
import { offloadedIndexesByMessage, withOffloadedBlocks } from '../media-offload.js'

/** The error text a repaired tool result carries — mirrors the live loop's
 *  synthetic abort result, worded for a crash rather than a user interrupt. */
const MISSING_TOOL_RESULT_TEXT = 'tool result missing (session interrupted)'

/** A synthetic neutral tool/result event is a log INPUT: the caller appends it
 *  and the log assigns `seq`, so it deliberately carries no seq of its own. */
export type SyntheticToolResultEvent = Omit<SessionEvent<'tool/result'>, 'seq'>

export interface RepairResult {
  synthetic: SyntheticToolResultEvent[]
  /** Present iff the main-thread stream after the last `turn/end` shows an
   *  open turn (the owning process died before it settled). The caller
   *  persists a marked `turn/end { interrupted, repaired, resultUuid }` with
   *  this identity/time; `resultUuid` is minted once here so later reads are
   *  stable. */
  close?: { resultUuid: string; time: number }
}

/** Index of the last compact boundary, or -1 when the log has none. */
function lastCompactIndex(events: readonly NativeSessionEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'session/compact') return i
  }
  return -1
}

/** Index of the last `turn/end` boundary, or -1 when the log has none. */
function lastTurnEndIndex(events: readonly NativeSessionEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'turn/end') return i
  }
  return -1
}

/** True when events after the last `turn/end` can only belong to a turn in
 *  progress: a turn-head user message, an assistant frame, a tool result or a
 *  steering supplement. Sidechain (nested-runner) events are excluded — they
 *  belong to the transcript UI, not the main turn. The compact seed
 *  (`isCompactSummary`) is appended between turns without starting one, and
 *  metadata-only events (context/title/agent/attachments/skill) never open a
 *  turn. Compaction is mid-turn, NOT a turn boundary, so this scan is not
 *  floored at the last compact. */
function hasOpenTurn(events: readonly NativeSessionEvent[]): boolean {
  for (let i = lastTurnEndIndex(events) + 1; i < events.length; i++) {
    const event = events[i]
    if (isSidechainEvent(event)) continue
    switch (event.type) {
      case 'user/message':
        if (event.data.isCompactSummary === true) continue
        return true
      case 'assistant/message':
      case 'tool/result':
      case 'session/supplement':
        return true
      default:
        continue
    }
  }
  return false
}

/** Latest positive event timestamp after the last turn/end, used as the
 *  repaired close's time (a more honest "when the process died" bound than
 *  the repair moment, which can be hours later). */
function lastEventTimeAfter(lastIndex: number, events: readonly NativeSessionEvent[]): number | null {
  for (let i = events.length - 1; i > lastIndex; i--) {
    const t = events[i].time
    if (typeof t === 'number' && Number.isFinite(t) && t > 0) return t
  }
  return null
}

/** `<system-reminder>` context line shared by fresh, resumed and forked
 *  sessions, so a session's opening context looks identical on every path. */
export function contextSnapshot(cwd: string): string {
  return `<system-reminder>Working directory: ${cwd}\nCurrent time: ${new Date().toISOString()}</system-reminder>`
}

/** One neutral user text message (compact seed, context, skill body,
 *  supplement). Identified + frozen like every published vocabulary message;
 *  the wire projection reads role/content only, never the minted id. */
function userText(text: string, source: MessageSource = { kind: 'user' }): RequestMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source })
}

/** One entry of the active (post-compact) main-thread epoch, in wire order.
 *  Shared by `historyFromEvents` (message projection) and the context-usage
 *  accounting so both apply the same floor / skip / dedupe rules. */
export type ActiveEpochEntry =
  | { kind: 'compaction'; seq: number; part: CompactionCheckpointPart; text: string }
  | { kind: 'context'; seq: number; text: string }
  | { kind: 'skill'; seq: number; name: string; text: string }
  | { kind: 'supplement'; seq: number; text: string }
  | { kind: 'user'; seq: number; message: UserMessage }
  | { kind: 'assistant'; seq: number; message: AssistantMessage; usage?: TokenUsage }
  | { kind: 'tool'; seq: number; message: ToolResultMessage }

/**
 * Fold the durable neutral event stream into the ordered active-epoch entries
 * that make up the model history (see `historyFromEvents` for the rules). This
 * is the single event-level projection: replay and context accounting both
 * consume it so the compact floor, sidechain skip, local-command skip,
 * supplement dedupe and skill-body insertion cannot drift.
 */
export function activeEpochEntries(events: readonly NativeSessionEvent[]): ActiveEpochEntry[] {
  const entries: ActiveEpochEntry[] = []
  const compactIndex = lastCompactIndex(events)
  let start = 0
  if (compactIndex !== -1) {
    const compact = events[compactIndex] as Extract<NativeSessionEvent, { type: 'session/compact' }>
    entries.push({ kind: 'compaction', seq: compact.seq, part: 'context', text: compact.data.context })
    entries.push({ kind: 'compaction', seq: compact.seq, part: 'summary', text: compact.data.text })
    if (compact.data.recent) {
      entries.push({ kind: 'compaction', seq: compact.seq, part: 'recent', text: compact.data.recent })
    }
    start = compactIndex + 1
  }

  // A supplement appended by a round whose flush then failed (or whose turn
  // was interrupted mid-flush) is persisted by the turn/end flush even though
  // the model never saw it; the requeued plain prompt carries the same uuid as
  // a main-thread user event. Drop the duplicate supplement.
  const userUuids = new Set<string>()
  for (let i = start; i < events.length; i++) {
    const event = events[i]
    if (event.type === 'user/message' && !isSidechainEvent(event)) userUuids.add(event.data.id)
  }

  for (let i = start; i < events.length; i++) {
    const event = events[i]
    switch (event.type) {
      case 'session/context':
        entries.push({ kind: 'context', seq: event.seq, text: event.data.text })
        break
      case 'assistant/message':
        if (isSidechainEvent(event)) break
        entries.push({ kind: 'assistant', seq: event.seq, message: event.data.message, usage: event.data.usage })
        break
      case 'user/message': {
        if (isSidechainEvent(event)) break
        // A local control action (the /compact control turn) is not a model
        // prompt: excluded from model history and accounting.
        if (event.data.isLocalCommand) break
        const message: UserMessage = {
          role: 'user',
          id: event.data.id,
          content: event.data.content,
          source: event.data.isCompactSummary === true
            ? { kind: 'compaction-checkpoint', part: 'summary' }
            : event.data.source,
        }
        entries.push({ kind: 'user', seq: event.seq, message })
        break
      }
      case 'tool/result':
        if (isSidechainEvent(event)) break
        entries.push({ kind: 'tool', seq: event.seq, message: event.data.message })
        break
      case 'session/skill':
        entries.push({ kind: 'skill', seq: event.seq, name: event.data.name, text: event.data.body })
        break
      case 'session/supplement':
        if (userUuids.has(event.data.uuid)) break
        entries.push({ kind: 'supplement', seq: event.seq, text: event.data.text })
        break
      default:
        break
    }
  }

  // Request media budget offload: a `session/media-offload` event after the
  // compact floor records which media blocks the request path replaced with
  // deterministic text placeholders. Apply the same placeholder replacement to
  // the active epoch's user/tool messages so history replay, context
  // accounting and compaction input all see the blocks the model received.
  // (Selections before the compact floor are superseded along with the rest of
  // the pre-compact conversation.)
  const offloaded = offloadedIndexesByMessage(events.slice(start))
  if (offloaded.size > 0) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (entry.kind === 'user') {
        const indexes = offloaded.get(entry.message.id)
        if (indexes === undefined || indexes.size === 0) continue
        entries[i] = { kind: 'user', seq: entry.seq, message: withOffloadedBlocks(entry.message, indexes) }
      } else if (entry.kind === 'tool') {
        const indexes = offloaded.get(entry.message.id)
        if (indexes === undefined || indexes.size === 0) continue
        entries[i] = { kind: 'tool', seq: entry.seq, message: withOffloadedBlocks(entry.message, indexes) }
      }
    }
  }
  return entries
}

/**
 * Rebuild the NEUTRAL model history (`RequestMessage[]`) from a persisted
 * neutral event stream. The wire adapter projects this to the API request.
 *
 * - `session/context` becomes a user text message.
 * - `assistant/message` keeps its settled message (id/source preserved);
 *   reasoning text always survives (DSH semantics — the signature is optional
 *   metadata, not a retention condition); only an empty redacted payload drops.
 * - `tool/result` is a FIRST-CLASS role-tool message, kept UNGROUPED — the
 *   wire adapter merges consecutive ones into the single user message the API
 *   requires per assistant turn.
 * - `user/message` keeps its content (text / image / structured file with the
 *   FULL resolved attachment — modelForm is per-occurrence, so the catalog
 *   alone cannot recover it). A durable compact seed (`isCompactSummary`) is
 *   re-tagged with the compaction-checkpoint source so context accounting can
 *   price it separately — the event's own source stays the normal user kind.
 * - `turn/end` and `session/end-seed` are log bookkeeping, not model messages.
 * - `session/agent`, `session/attachments` and `subagent/descriptor` are
 *   history-only metadata, not model messages.
 * - a `session/compact` event is a floor: everything before the LAST one is
 *   superseded by the captured context snapshot and the summary, so replay
 *   starts there instead of rebuilding the pre-compact conversation. Both
 *   floor messages carry the compaction-checkpoint source (parts 'context' /
 *   'summary') so the context breakdown can separate the checkpoint row.
 * - a `session/skill` event is the canonical instruction body captured for the
 *   raw user invocation immediately before it. Replay inserts that stored body
 *   verbatim as a genuine user text message; it never consults the current
 *   skill catalog. (Context accounting attributes the `skill` entry to Skills
 *   from the event kind before this message projection.)
 * - a `session/supplement` event is a user message carrying the ALREADY
 *   WRAPPED guidance, inserted at its log position. If the same uuid also
 *   appears as a main-thread user/message event (the requeue after a failed
 *   delivery), the supplement is dropped: the plain prompt is the message the
 *   model actually received.
 * - sidechain (nested-runner) message events belong to the transcript UI, not
 *   the MAIN conversation the model continues from, and are skipped.
 */
export function historyFromEvents(events: readonly NativeSessionEvent[]): RequestMessage[] {
  const messages: RequestMessage[] = []
  for (const entry of activeEpochEntries(events)) {
    switch (entry.kind) {
      case 'compaction':
        messages.push(userText(entry.text, { kind: 'compaction-checkpoint', part: entry.part }))
        break
      case 'context':
        messages.push(userText(entry.text, { kind: 'context' }))
        break
      case 'skill':
        messages.push(userText(entry.text))
        break
      case 'supplement':
        messages.push(userText(entry.text))
        break
      case 'user':
        messages.push(freezeMessage({ ...entry.message }))
        break
      case 'assistant':
        messages.push(freezeMessage({
          ...entry.message,
          content: entry.message.content.filter(isRetainedThinkingBlock),
        }))
        break
      case 'tool':
        messages.push(freezeMessage(entry.message))
        break
    }
  }
  return messages
}

interface OpenToolUse {
  id: string
}

/** Scan the post-compact neutral stream for main-thread tool-call ids left
 *  unanswered by a first-class tool/result. */
function collectOpenToolUses(events: readonly NativeSessionEvent[]): OpenToolUse[] {
  const open: OpenToolUse[] = []
  // The repair scope must match the replay/reader floor. A tool-call before the
  // last compact is superseded along with the rest of the pre-compact
  // conversation; appending its synthetic result after the boundary would
  // inject an ORPHAN tool_result into a history that no longer contains the
  // tool-call, which the API rejects.
  for (let i = lastCompactIndex(events) + 1; i < events.length; i++) {
    const event = events[i]
    // Sidechain events are excluded from the main history, so their tool-call
    // ids are not the main history's to repair (a synthetic result for one
    // would be an orphan block in a conversation that never contained it).
    if (event.type === 'assistant/message') {
      if (isSidechainEvent(event)) continue
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call') open.push({ id: block.id })
      }
    } else if (event.type === 'tool/result') {
      if (isSidechainEvent(event)) continue
      const callId = event.data.message.toolCallId
      const index = open.findIndex((entry) => entry.id === callId)
      if (index !== -1) open.splice(index, 1)
    }
  }
  return open
}

/**
 * Scan a persisted neutral event stream for tool-call ids left without a
 * matching first-class tool/result (a crash mid-turn) and return one synthetic
 * neutral tool/result event input per unanswered id. The caller appends these
 * to the log (which assigns `seq`) and then rebuilds history from events +
 * synthetic. The synthetic message's minted id IS the durable uuid the legacy
 * projection stamps, so live emission, disk replay and the seq store share one
 * identity.
 *
 * Independently of unanswered tool calls (a crash while streaming text or
 * between rounds leaves none), `close` reports a main-thread turn the process
 * exited before settling. The caller persists it as a marked `turn/end` so
 * the history-read seam can project an interrupted result for it.
 */
export function repairInterruptedTurn(
  events: readonly NativeSessionEvent[],
  opts?: { now?: () => Date },
): RepairResult {
  const time = (opts?.now?.() ?? new Date()).getTime()
  const lastEnd = lastTurnEndIndex(events)
  const openTurn = hasOpenTurn(events)
  return {
    synthetic: collectOpenToolUses(events).map((open) => {
      const callId = brandString<'ToolCallId'>(open.id)
      return {
        type: 'tool/result',
        time,
        parentToolUseId: null,
        data: {
          message: createToolResultMessage({
            callId,
            content: [{ type: 'text', text: MISSING_TOOL_RESULT_TEXT }],
            isError: true,
          }),
        },
      }
    }),
    ...(openTurn
      ? {
          close: {
            resultUuid: randomUUID(),
            time: lastEventTimeAfter(lastEnd, events) ?? time,
          },
        }
      : {}),
  }
}

// ── reader-facing repair over adapter-projected SDK RawLines ───────────────

interface BlockLike {
  type?: unknown
  id?: unknown
  tool_use_id?: unknown
}

function blocksOf(content: unknown): BlockLike[] {
  return Array.isArray(content) ? (content as BlockLike[]) : []
}

function missingResult(toolUseId: string): Record<string, unknown> {
  return {
    type: 'tool_result',
    tool_use_id: toolUseId,
    content: [{ type: 'text', text: MISSING_TOOL_RESULT_TEXT }],
    is_error: true,
  }
}

/** Native log lines are written with the snake_case `session_id`; older SDK
 *  transcript lines use camelCase `sessionId`. */
function rawLineSessionId(line: RawLine): string {
  return line.session_id ?? line.sessionId ?? ''
}

/** Drop ids answered by any tool_result block in a user line. */
function answerToolUses(open: Array<{ id: string; sessionId: string }>, content: unknown): void {
  for (const block of blocksOf(content)) {
    if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
    const index = open.findIndex((entry) => entry.id === block.tool_use_id)
    if (index !== -1) open.splice(index, 1)
  }
}

/**
 * The reader-facing twin of `repairInterruptedTurn`: scan the adapter-projected
 * SDK transcript lines for unanswered `tool_use` ids and return synthetic user
 * tool_result lines. The reader concatenates these after the persisted lines so
 * a crashed turn renders (and pages) as complete without rewriting the log.
 */
export function repairRenderableLines(
  lines: readonly RawLine[],
  opts?: { now?: () => Date },
): RawLine[] {
  const timestamp = (opts?.now?.() ?? new Date()).toISOString()
  const open: Array<{ id: string; sessionId: string }> = []
  for (const line of lines) {
    // Mirror the replay floor: sidechain lines are UI-only, so neither their
    // tool_use ids nor their results participate in the main-turn repair.
    if (isSidechainLine(line)) continue
    if (line.type === 'assistant') {
      for (const block of blocksOf(line.message?.content)) {
        if (block.type === 'tool_use' && typeof block.id === 'string') {
          open.push({ id: block.id, sessionId: rawLineSessionId(line) })
        }
      }
    } else if (line.type === 'user') {
      answerToolUses(open, line.message?.content)
    }
  }
  return open.map((entry) => ({
    type: 'user',
    uuid: randomUUID(),
    session_id: entry.sessionId,
    parent_tool_use_id: null,
    timestamp,
    message: { role: 'user', content: [missingResult(entry.id)] },
  }))
}