// server/providers/native/subagent-progress.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  SubagentProgress,
  PROGRESS_INTERVAL_MS,
  type SubagentProgressDeps,
} from './subagent-progress.js'
import { createAssistantMessage } from './vocabulary/message.js'
import { brandString } from './vocabulary/brand.js'
import type { ContentBlock, TokenUsage, ToolCallBlock } from './vocabulary/types.js'
import type { OperationalFrame } from './vocabulary/live-frame.js'
import { metrics } from '../../metrics.js'

type ProgressFrame = Extract<OperationalFrame, { type: 'task/progress' }>

const toolCall = (id: string, name: string): ToolCallBlock => ({
  type: 'tool-call',
  id: brandString<'ToolCallId'>(id),
  name,
  arguments: '{}',
})

const assistantFrame = (content: ContentBlock[], usage: TokenUsage = { inputTokens: 0, outputTokens: 0 }) => ({
  type: 'assistant-frame' as const,
  message: createAssistantMessage({ content, source: { provider: 'anthropic', model: 'claude-sonnet-4-5' } }),
  usage,
  stopReason: 'tool_use',
  model: 'claude-sonnet-4-5',
})

interface Harness {
  tracker: SubagentProgress
  frames: ProgressFrame[]
  parent: AbortController
}

const makeHarness = (): Harness => {
  const frames: ProgressFrame[] = []
  const parent = new AbortController()
  const deps: SubagentProgressDeps = {
    taskId: 'task-1',
    toolUseId: 'tu-agent',
    description: 'review the diff',
    subagentType: 'reviewer',
    emit: (frame) => {
      expect(frame.type).toBe('task/progress')
      frames.push(frame as ProgressFrame)
    },
    parentToolUseId: 'tu-agent',
    signal: parent.signal,
  }
  return { tracker: new SubagentProgress(deps), frames, parent }
}

const counter = (outcome: string): number =>
  metrics.snapshot().counters[`native_task_progress_total:outcome=${outcome}`] ?? 0

beforeEach(() => {
  vi.useFakeTimers()
  metrics.reset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('mechanical emission', () => {
  it('emits usage + lastToolName each tick', async () => {
    const h = makeHarness()
    h.tracker.observe(assistantFrame([toolCall('tu1', 'Read')], { inputTokens: 100, outputTokens: 50 }))
    h.tracker.start()
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS)
    expect(h.frames).toHaveLength(1)
    const mechanical = h.frames[0]
    expect(mechanical).toMatchObject({
      type: 'task/progress',
      taskId: 'task-1',
      toolUseId: 'tu-agent',
      description: 'review the diff',
      subagentType: 'reviewer',
      lastToolName: 'Read',
      usage: { toolUses: 1, totalTokens: 150 },
    })
    expect(mechanical.usage.durationMs).toBeGreaterThanOrEqual(30_000)
    expect(typeof mechanical.time).toBe('number')
    expect(counter('mechanical')).toBe(1)
    h.tracker.stop()
  })

  it('accumulates tool uses, tokens (cache buckets included) and the latest tool name', async () => {
    const h = makeHarness()
    h.tracker.observe(assistantFrame(
      [toolCall('tu1', 'Read'), toolCall('tu2', 'Bash')],
      { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200 },
    ))
    h.tracker.observe(assistantFrame([toolCall('tu3', 'Edit')], { inputTokens: 10, outputTokens: 5 }))
    // Non-assistant frames carry no material.
    h.tracker.observe({ type: 'raw-stream-event', event: { kind: 'message_start' } })
    h.tracker.start()
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS)
    expect(h.frames).toHaveLength(1)
    expect(h.frames[0].usage).toMatchObject({ toolUses: 3, totalTokens: 1365 })
    expect(h.frames[0].lastToolName).toBe('Edit')
    h.tracker.stop()
  })

  it('emits a zeroed frame before any assistant frame arrives', async () => {
    const h = makeHarness()
    h.tracker.start()
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS)
    expect(h.frames).toHaveLength(1)
    expect(h.frames[0].usage).toMatchObject({ toolUses: 0, totalTokens: 0 })
    expect(h.frames[0].lastToolName).toBeUndefined()
    h.tracker.stop()
  })

  it('stop() silences the cadence and later frames emit nothing', async () => {
    const h = makeHarness()
    h.tracker.observe(assistantFrame([toolCall('tu1', 'Read')], { inputTokens: 10, outputTokens: 5 }))
    h.tracker.start()
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS)
    expect(h.frames).toHaveLength(1)
    h.tracker.stop()
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS * 3)
    expect(h.frames).toHaveLength(1)
    expect(counter('mechanical')).toBe(1)
  })

  it('the subagent signal abort stops emission', async () => {
    const h = makeHarness()
    h.tracker.observe(assistantFrame([toolCall('tu1', 'Read')], { inputTokens: 10, outputTokens: 5 }))
    h.tracker.start()
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS)
    expect(h.frames).toHaveLength(1)
    h.parent.abort()
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS * 3)
    expect(h.frames).toHaveLength(1)
    h.tracker.stop()
  })
})
