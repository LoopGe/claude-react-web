/**
 * Whole-log session statistics fold over the neutral durable event stream.
 *
 * Mirrors DSH's `sessionStats` + `tokenUsage` projections in one pure fold
 * (no generic projection registry here): the figures come from the complete
 * durable log, so client paging and compaction cannot change them.
 *
 * Rules:
 * - Token usage accumulates every settled `assistant/message` (sidechain
 *   rounds included — the same billing lens as `usageByModel`/UsagePanel).
 * - Counts and wall times cover the MAIN thread (`parentToolUseId === null`).
 *   A step is one settled `assistant/message`; a turn is a main-thread
 *   `turn/end` segment that carried at least one step (an in-flight turn with
 *   a settled step already counts, so a live pill reads "1 轮 1 步").
 * - Timing fields are optional on the events: logs written before they
 *   existed fold counts and tokens only (timing stays 0 → the UI hides those
 *   rows rather than guessing).
 */

import type { NativeSessionEvent } from './vocabulary/session-event.js'
import type { SessionStats } from '../../../shared/session-stats.js'

/** A zeroed stats record (the fold seed and the "no data yet" value). */
export function emptySessionStats(): SessionStats {
  return {
    turns: 0,
    steps: 0,
    llmMs: 0,
    toolMs: 0,
    ttftMs: 0,
    ttftSteps: 0,
    decodeMs: 0,
    decodeTokens: 0,
    usage: {
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
  }
}

const mainThread = (event: NativeSessionEvent): boolean => (event.parentToolUseId ?? null) === null

/**
 * Fold one session's durable events into whole-session statistics.
 * @param events - complete neutral event list in seq order.
 * @returns a fresh stats object (never shared).
 */
export function foldSessionStats(events: readonly NativeSessionEvent[]): SessionStats {
  const stats = emptySessionStats()
  let openTurnHasStep = false
  for (const event of events) {
    switch (event.type) {
      case 'assistant/message': {
        const usage = event.data.usage
        if (usage !== undefined) {
          stats.usage.uncachedInputTokens += usage.inputTokens
          stats.usage.outputTokens += usage.outputTokens
          stats.usage.cacheReadTokens += usage.cacheReadTokens ?? 0
          stats.usage.cacheWriteTokens += usage.cacheWriteTokens ?? 0
        }
        if (!mainThread(event)) break
        stats.steps += 1
        openTurnHasStep = true
        const timing = event.data.timing
        if (timing === undefined) break
        stats.llmMs += Math.max(0, event.time - timing.requestStartedAt)
        if (timing.firstTokenAt === null) break
        stats.ttftMs += Math.max(0, timing.firstTokenAt - timing.requestStartedAt)
        stats.ttftSteps += 1
        if (usage !== undefined && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0) {
          stats.decodeMs += Math.max(0, event.time - timing.firstTokenAt)
          stats.decodeTokens += usage.outputTokens
        }
        break
      }
      case 'tool/result': {
        if (!mainThread(event)) break
        const timing = event.data.timing
        if (timing !== undefined) stats.toolMs += Math.max(0, timing.completedAt - timing.startedAt)
        break
      }
      case 'turn/end': {
        if (openTurnHasStep) {
          stats.turns += 1
          openTurnHasStep = false
        }
        break
      }
      default:
        break
    }
  }
  // In-flight turn: its settled steps already count as one live turn.
  if (openTurnHasStep) stats.turns += 1
  return stats
}

/** Field-wise equality of two stats snapshots (skips redundant pushes). */
export function sameSessionStats(a: SessionStats, b: SessionStats): boolean {
  return a.turns === b.turns
    && a.steps === b.steps
    && a.llmMs === b.llmMs
    && a.toolMs === b.toolMs
    && a.ttftMs === b.ttftMs
    && a.ttftSteps === b.ttftSteps
    && a.decodeMs === b.decodeMs
    && a.decodeTokens === b.decodeTokens
    && a.usage.uncachedInputTokens === b.usage.uncachedInputTokens
    && a.usage.outputTokens === b.usage.outputTokens
    && a.usage.cacheReadTokens === b.usage.cacheReadTokens
    && a.usage.cacheWriteTokens === b.usage.cacheWriteTokens
}