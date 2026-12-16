import { describe, expect, it } from 'vitest'
import type { SessionEvent } from './vocabulary/session-event.js'
import type { NativeSessionEvent } from './vocabulary/session-event.js'
import type { AssistantMessage, ToolResultMessage } from './vocabulary/message.js'
import { foldSessionStats, sameSessionStats, emptySessionStats } from './session-stats.js'
import { parseEventLineV3, serializeEvent } from './session-log/format.js'

const assistantMessage = { id: 'm', role: 'assistant', source: { provider: 'anthropic', model: 'm' }, content: [] } as unknown as AssistantMessage
const toolMessage = { id: 't', role: 'tool', source: { kind: 'tool', callId: 'c' }, toolCallId: 'c', content: [] } as unknown as ToolResultMessage

function assistant(
  seq: number,
  time: number,
  opts: {
    parent?: string | null
    usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
    timing?: { requestStartedAt: number; firstTokenAt: number | null }
  } = {},
): NativeSessionEvent {
  const event: SessionEvent<'assistant/message'> = {
    type: 'assistant/message',
    seq,
    time,
    parentToolUseId: opts.parent ?? null,
    data: {
      message: assistantMessage,
      stream: [],
      ...(opts.usage !== undefined ? { usage: opts.usage } : {}),
      ...(opts.timing !== undefined ? { timing: opts.timing } : {}),
    },
  }
  return event as NativeSessionEvent
}

function toolResult(seq: number, time: number, opts: { parent?: string | null; startedAt?: number; completedAt?: number } = {}): NativeSessionEvent {
  const event: SessionEvent<'tool/result'> = {
    type: 'tool/result',
    seq,
    time,
    parentToolUseId: opts.parent ?? null,
    data: {
      message: toolMessage,
      ...(opts.startedAt !== undefined && opts.completedAt !== undefined
        ? { timing: { startedAt: opts.startedAt, completedAt: opts.completedAt } }
        : {}),
    },
  }
  return event as NativeSessionEvent
}

function turnEnd(seq: number, time: number): NativeSessionEvent {
  return { type: 'turn/end', seq, time, data: { reason: 'completed' } } as NativeSessionEvent
}

describe('foldSessionStats', () => {
  it('returns zeros for an empty log', () => {
    const stats = foldSessionStats([])
    expect(stats).toEqual(emptySessionStats())
  })

  it('counts main-thread steps and turns, keeping an in-flight turn counted once', () => {
    const events = [
      assistant(0, 1000),
      assistant(1, 2000),
      assistant(2, 3000, { parent: 'agent-1' }), // sidechain step: not a main step
      turnEnd(3, 4000),
      // Second turn is still in flight: one settled step, no turn/end yet.
      assistant(4, 5000),
    ]
    const stats = foldSessionStats(events)
    expect(stats.turns).toBe(2)
    expect(stats.steps).toBe(3)
  })

  it('accumulates the four token buckets across main and sidechain messages', () => {
    const events = [
      assistant(0, 1000, { usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 90, cacheWriteTokens: 3 } }),
      assistant(1, 2000, { parent: 'agent-1', usage: { inputTokens: 4, outputTokens: 6 } }),
    ]
    const stats = foldSessionStats(events)
    expect(stats.usage).toEqual({
      uncachedInputTokens: 14,
      outputTokens: 11,
      cacheReadTokens: 90,
      cacheWriteTokens: 3,
    })
    // Sidechain contributes tokens only — never counts or wall time.
    expect(stats.steps).toBe(1)
    expect(stats.turns).toBe(1)
  })

  it('folds llm time, TTFT and decode speed from persisted round timing', () => {
    const events = [
      // 1.0s → 1.8s first token → 4.8s settled, 60 output tokens.
      assistant(0, 4800, {
        usage: { inputTokens: 100, outputTokens: 60 },
        timing: { requestStartedAt: 1000, firstTokenAt: 1800 },
      }),
      // A setting round without a first token: llm time only.
      assistant(1, 7400, {
        usage: { inputTokens: 100, outputTokens: 0 },
        timing: { requestStartedAt: 5000, firstTokenAt: null },
      }),
    ]
    const stats = foldSessionStats(events)
    expect(stats.llmMs).toBe(3800 + 2400)
    expect(stats.ttftMs).toBe(800)
    expect(stats.ttftSteps).toBe(1)
    expect(stats.decodeMs).toBe(3000)
    expect(stats.decodeTokens).toBe(60)
  })

  it('leaves timing at zero for logs written before timing existed', () => {
    const events = [
      assistant(0, 4800, { usage: { inputTokens: 100, outputTokens: 60 } }),
      toolResult(1, 9000),
    ]
    const stats = foldSessionStats(events)
    expect(stats.steps).toBe(1)
    expect(stats.turns).toBe(1)
    expect(stats.usage.outputTokens).toBe(60)
    expect(stats.llmMs).toBe(0)
    expect(stats.ttftSteps).toBe(0)
    expect(stats.decodeMs).toBe(0)
    expect(stats.toolMs).toBe(0)
  })

  it('sums main-thread tool execution wall time and ignores sidechain results', () => {
    const events = [
      toolResult(0, 3000, { startedAt: 1000, completedAt: 2500 }),
      toolResult(1, 4000, { parent: 'agent-1', startedAt: 3000, completedAt: 3900 }),
      toolResult(2, 5000), // no timing block (old log / denied call)
    ]
    const stats = foldSessionStats(events)
    expect(stats.toolMs).toBe(1500)
  })

  it('clamps negative spans to zero instead of folding backwards time', () => {
    const events = [
      assistant(0, 500, {
        usage: { inputTokens: 1, outputTokens: 10 },
        timing: { requestStartedAt: 1000, firstTokenAt: 2000 },
      }),
    ]
    const stats = foldSessionStats(events)
    expect(stats.llmMs).toBe(0)
    expect(stats.ttftMs).toBe(1000)
    expect(stats.ttftSteps).toBe(1)
    expect(stats.decodeMs).toBe(0)
    expect(stats.decodeTokens).toBe(10)
  })

  it('advances llmMs with every timed round while decodeMs excludes the next round gap', () => {
    const events = [
      assistant(0, 4800, { usage: { inputTokens: 1, outputTokens: 20 }, timing: { requestStartedAt: 1000, firstTokenAt: 1800 } }),
      assistant(1, 9000, { usage: { inputTokens: 1, outputTokens: 30 }, timing: { requestStartedAt: 6000, firstTokenAt: 6500 } }),
      turnEnd(2, 9100),
    ]
    const stats = foldSessionStats(events)
    expect(stats.llmMs).toBe(3800 + 3000)
    expect(stats.ttftMs).toBe(800 + 500)
    expect(stats.ttftSteps).toBe(2)
    expect(stats.decodeMs).toBe(3000 + 2500)
    expect(stats.decodeTokens).toBe(50)
  })
})

describe('sameSessionStats', () => {
  it('detects byte-for-byte identical snapshots and any changed figure', () => {
    const a = foldSessionStats([assistant(0, 4800, { usage: { inputTokens: 1, outputTokens: 1 }, timing: { requestStartedAt: 1000, firstTokenAt: 2000 } })])
    const b = foldSessionStats([assistant(0, 4800, { usage: { inputTokens: 1, outputTokens: 1 }, timing: { requestStartedAt: 1000, firstTokenAt: 2000 } })])
    expect(sameSessionStats(a, b)).toBe(true)
    const c = foldSessionStats([assistant(0, 4900, { usage: { inputTokens: 1, outputTokens: 1 }, timing: { requestStartedAt: 1000, firstTokenAt: 2000 } })])
    expect(sameSessionStats(a, c)).toBe(false)
  })
})

describe('v3 log timing fields', () => {
  it('round-trips assistant and tool timing through serialize/parse', () => {
    const assistantLine = JSON.parse(serializeEvent(assistant(0, 4800, {
      usage: { inputTokens: 10, outputTokens: 5 },
      timing: { requestStartedAt: 1000, firstTokenAt: 1800 },
    })))
    const parsedAssistant = parseEventLineV3(assistantLine, 0, 's1', '/tmp/log')
    expect(parsedAssistant.type === 'assistant/message' && parsedAssistant.data.timing).toEqual({ requestStartedAt: 1000, firstTokenAt: 1800 })

    const toolLine = JSON.parse(serializeEvent(toolResult(0, 3000, { startedAt: 1000, completedAt: 2500 })))
    const parsedTool = parseEventLineV3(toolLine, 0, 's1', '/tmp/log')
    expect(parsedTool.type === 'tool/result' && parsedTool.data.timing).toEqual({ startedAt: 1000, completedAt: 2500 })
  })

  it('rejects malformed timing values as corruption', () => {
    const bad = {
      seq: 0, type: 'assistant/message', time: 4800, parentToolUseId: null,
      data: { message: assistantMessage, stream: [], timing: { requestStartedAt: 1000, firstTokenAt: 'soon' } },
    }
    expect(() => parseEventLineV3(bad, 0, 's1', '/tmp/log')).toThrow(/firstTokenAt/)
  })
})