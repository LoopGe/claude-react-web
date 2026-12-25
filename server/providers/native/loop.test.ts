// server/providers/native/loop.test.ts
import { describe, expect, it, vi } from 'vitest'
import { runTurn, type LoopDeps, type NativeLoopFrame, type TurnStats } from './loop.js'
import type { CanonicalEvent } from './canonical.js'
import { assistantFrame, defaultFrameContext, isRetainedThinkingBlock, resultFrame, streamEventFrame, toolResultFrame, type Frame, type FrameContext } from '../native-frames.js'
import { projectNativeFrameToSdk, projectNativeEventToSdk, type NativeFrameEnvelope } from '../native-host-frame-adapter.js'
import type { RequestMessage, ToolResultMessage } from './vocabulary/message.js'
import type { AssistantFrame, OperationalFrame } from './vocabulary/live-frame.js'
import { NativeTaskManager } from './task-manager.js'
import { createReadTool } from './tools/read.js'
import { NativeReadState } from './read-state.js'
import { askUserQuestionTool } from './tools/ask-user-question.js'
import type { ToolContext, ToolDef, ToolOutcome } from './tools/types.js'
import { projectNativeHistoryToWire } from './wire/wire-projection.js'
import type { WireStreamRequest } from './wire/protocol.js'
import type { PermissionEvidence } from '../../../shared/sandbox-escalation.js'
import type { NativeSandboxExecution } from './sandbox-types.js'

/** Scripted fake streamer: one entry per API round-trip in the turn. Yields
 *  canonical events directly — the loop's actual contract. The loop hands it
 *  the NEUTRAL request; the harness projects the messages to their wire shape
 *  (exactly what the real adapter does) so request assertions stay SDK-shaped
 *  even though the loop's history and emission are neutral. */
const wireImagePort = {
  publishImage: async () => ({ digest: 'd'.repeat(64), bytes: 4 }),
  readImage: async (attachment: { mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' }) =>
    ({ mediaType: attachment.mediaType, base64: 'AAAA' }),
}

function scriptedStreamer(scripts: CanonicalEvent[][]) {
  let call = 0
  return {
    calls: [] as unknown[],
    async *stream(req: WireStreamRequest) {
      this.calls.push(structuredClone(await projectNativeHistoryToWire(req.messages, { imagePort: wireImagePort }, req.signal)))
      for (const ev of scripts[call++] ?? []) yield ev
    },
  }
}

function textBlock(index: number, text: string): CanonicalEvent[] {
  return [
    { kind: 'block_start', index, block: { type: 'text' } },
    { kind: 'block_delta', index, delta: { type: 'text', text } },
    { kind: 'block_end', index },
  ]
}

function thinkingBlock(index: number, thinking: string, signature?: string): CanonicalEvent[] {
  const events: CanonicalEvent[] = [
    { kind: 'block_start', index, block: { type: 'thinking' } },
    { kind: 'block_delta', index, delta: { type: 'thinking', thinking } },
  ]
  if (signature !== undefined) events.push({ kind: 'block_delta', index, delta: { type: 'signature', signature } })
  events.push({ kind: 'block_end', index })
  return events
}

function redactedThinkingBlock(index: number, data: string): CanonicalEvent[] {
  return [
    { kind: 'block_start', index, block: { type: 'redacted_thinking', data } },
    { kind: 'block_end', index },
  ]
}

function toolUseBlock(index: number, id: string, name: string, inputJson: string): CanonicalEvent[] {
  return [
    { kind: 'block_start', index, block: { type: 'tool_use', id, name } },
    { kind: 'block_delta', index, delta: { type: 'tool_input', json: inputJson } },
    { kind: 'block_end', index },
  ]
}

const startStop: CanonicalEvent = { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } }
const deltaStop = (stop: string): CanonicalEvent => ({ kind: 'message_end', stopReason: stop, usage: { output_tokens: 5 } })

const baseDeps = (over: Partial<LoopDeps>): LoopDeps => ({
  stream: async function* () { /* replaced by tests */ },
  tools: [createReadTool(new NativeReadState())],
  cwd: process.cwd(),
  tasks: new NativeTaskManager(() => {}),
  requestPermission: async (_t, input, _id, _signal) => ({ allowed: true, input }),
  emit: () => {},
  persistToolResult: () => {},
  system: 'SYS',
  ...over,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

// ── neutral emission accessors ────────────────────────────────────────────
const isAssistant = (f: NativeLoopFrame): f is AssistantFrame => 'type' in f && f.type === 'assistant-frame'
const isToolResult = (f: NativeLoopFrame): f is ToolResultMessage => 'role' in f && f.role === 'tool'
const isResult = (f: NativeLoopFrame) => 'type' in f && f.type === 'result'
const isRaw = (f: NativeLoopFrame) => 'type' in f && f.type === 'raw-stream-event'
const assistantOf = (emitted: NativeLoopFrame[]) => emitted.find(isAssistant)!
const toolResultsOf = (emitted: NativeLoopFrame[]) => emitted.filter(isToolResult)
const userText = (text: string): RequestMessage => ({ role: 'user', content: [{ type: 'text', text }] })

interface WireToolResultBlock {
  type: 'tool_result'
  tool_use_id: string
  content: Array<{ type: 'text'; text: string }>
  is_error: boolean
}

/** tool_result blocks in the last WIRE request message (API-shaped). */
function wireToolResults(request: unknown): WireToolResultBlock[] {
  const messages = request as Array<{ role: string; content: unknown[] }>
  return messages.at(-1)!.content.filter(
    (block): block is WireToolResultBlock => (block as { type?: string }).type === 'tool_result',
  )
}

describe('runTurn — mid-stream round replay (restart marker)', () => {
  // A round whose API stream is dropped mid-flight (upstream closed the TLS
  // socket → undici TypeError: terminated) is re-requested by the wire layer,
  // which yields a `restart` marker before replaying. runTurn owns the rewind:
  // discard the aborted round's assembler so only the replayed content commits.
  // history is untouched (committed only after the round completes), so the
  // replayed request is identical and no tool of the dropped round has run.
  it('discards the aborted partial round and commits only the replayed content', async () => {
    const s = scriptedStreamer([
      [
        startStop, ...textBlock(0, 'partial'),
        { kind: 'restart' },
        startStop, ...textBlock(0, 'final'), deltaStop('end_turn'),
      ],
    ])
    const emitted: NativeLoopFrame[] = []
    const history: RequestMessage[] = []
    const stats: TurnStats = { startedAt: Date.now(), rounds: 0, phase: 'streaming', usage: { inputTokens: 0, outputTokens: 0 } }
    const res = await runTurn(
      baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f), turnStats: stats }),
      defaultFrameContext('sess-1'), history, userText('hi'), 'm1', new AbortController().signal,
    )
    expect(res.finalText).toBe('final') // NOT 'partialfinal'
    expect(res.isError).toBe(false)
    expect(res.numTurns).toBe(1)
    // exactly one assistant committed, carrying ONLY the replayed text block
    expect(emitted.filter(isAssistant)).toHaveLength(1)
    expect(assistantOf(emitted).message.content).toEqual([{ type: 'text', text: 'final' }])
    // history got exactly one assistant message — no doubled partial
    expect(history.filter((h) => (h as { role?: string }).role === 'assistant')).toHaveLength(1)
    // the restart marker is NEVER forwarded to the client, but the replayed
    // message_start IS (so the client resets the growing draft)
    const raws = emitted.filter(isRaw) as Array<{ event: { kind?: string; type?: string } }>
    expect(raws.some((r) => r.event?.kind === 'restart')).toBe(false)
    expect(raws.filter((r) => r.event?.kind === 'message_start' || r.event?.type === 'message_start')).toHaveLength(2)
    // the dropped attempt was billed — its usage is folded into the turn total,
    // while the committed assistant-frame reports only the replayed round
    expect(res.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
    expect(stats.usage).toEqual({ inputTokens: 20, outputTokens: 6 }) // dropped (10/1) + final (10/5)
  })

  it('a tool_use emitted before the restart is discarded — it never runs', async () => {
    // t0 streams, then the round drops (restart). The aborted round committed
    // nothing, so its tool_use (t0) is gone and its tool never executes. Only
    // the replayed round's tool_use (t1) runs → exactly ONE tool_result, and it
    // carries t1's callId.
    const s = scriptedStreamer([
      [
        startStop, ...toolUseBlock(0, 't0', 'Read', '{"file_path":"a.txt"}'),
        { kind: 'restart' },
        startStop, ...toolUseBlock(0, 't1', 'Read', '{"file_path":"b.txt"}'), deltaStop('tool_use'),
      ],
      [startStop, ...textBlock(0, 'after'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    const res = await runTurn(
      baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f) }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    const results = toolResultsOf(emitted)
    expect(results).toHaveLength(1) // t0 never executed
    expect(res.finalText).toBe('after')
  })
})

describe('runTurn — neutral emission + neutral history', () => {
  it('single text response: emits raw passthrough, neutral assistant frame, result frame', async () => {
    const s = scriptedStreamer([
      [startStop, ...textBlock(0, 'hello'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    const res = await runTurn(
      baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f) }),
      defaultFrameContext('sess-1'),
      [], userText('hi'), 'm1', new AbortController().signal,
    )
    expect(res.finalText).toBe('hello')
    expect(res.isError).toBe(false)
    expect(res.numTurns).toBe(1)
    expect(res.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
    // 5 raw passthrough events + assistant-frame + result.
    expect(emitted.map((f) => (isRaw(f) ? 'raw' : isAssistant(f) ? 'assistant' : isResult(f) ? 'result' : 'other'))).toEqual([
      'raw', 'raw', 'raw', 'raw', 'raw', 'assistant', 'result',
    ])
    const assistant = assistantOf(emitted)
    expect(assistant.message.content[0]).toEqual({ type: 'text', text: 'hello' })
    expect(assistant.stopReason).toBe('end_turn')
    expect(assistant.model).toBe('m1')
    expect(assistant.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
  })

  it('forwards raw Anthropic events byte-identically (R2), falling back to the canonical shape', async () => {
    const rawStart = { type: 'message_start', message: { id: 'msg_raw', usage: { input_tokens: 10 } } }
    const rawDelta = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } }
    const s = scriptedStreamer([
      [
        { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 }, raw: rawStart },
        { kind: 'block_start', index: 0, block: { type: 'text' } },
        { kind: 'block_delta', index: 0, delta: { type: 'text', text: 'hello' }, raw: rawDelta },
        { kind: 'block_end', index: 0 },
        { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 } },
      ],
    ])
    const emitted: NativeLoopFrame[] = []
    await runTurn(
      baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f) }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    const raws = emitted.filter(isRaw) as Array<{ type: 'raw-stream-event'; event: unknown }>
    // Events carrying a raw payload forward it VERBATIM (same reference).
    expect(raws[0].event).toBe(rawStart)
    expect(raws[2].event).toBe(rawDelta)
    // Events without a raw payload fall back to the canonical shape.
    expect(raws[1].event).toEqual({ kind: 'block_start', index: 0, block: { type: 'text' } })
    expect(raws[4].event).toEqual({ kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 } })
  })

  it('sources stopReason directly from message_end (F2), not the replay envelope', async () => {
    const s = scriptedStreamer([
      [startStop, ...textBlock(0, 'truncated'), deltaStop('max_tokens')],
    ])
    const emitted: NativeLoopFrame[] = []
    await runTurn(
      baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f) }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    // No replay envelope is produced by the canonical stream; stopReason still
    // carries the raw API string.
    expect(assistantOf(emitted).stopReason).toBe('max_tokens')
    expect(assistantOf(emitted).replayState).toBeUndefined()
  })

  it('a thinking-only max_tokens round settles as a max-tokens turn, not an empty success', async () => {
    const s = scriptedStreamer([
      [startStop, ...thinkingBlock(0, 'pondering...'), deltaStop('max_tokens')],
    ])
    const emitted: NativeLoopFrame[] = []
    const res = await runTurn(
      baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f) }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    expect(res.maxTokens).toBe(true)
    expect(res.isError).toBe(false)
    expect(res.finalText).toBe('')
    const result = emitted.find(isResult) as Extract<NativeLoopFrame, { type: 'result' }>
    expect(result.reason).toBe('max-tokens')
    expect(result.result).toBe('')
    expect(assistantOf(emitted).stopReason).toBe('max_tokens')
    // Thinking is retained; only truncated tool-calls are dropped by the
    // assembler's max-tokens settlement.
    expect(assistantOf(emitted).message.content).toEqual([{ type: 'reasoning', text: 'pondering...' }])
  })

  it('max-tokens is sticky: a Stop-forced later round cannot downgrade the outcome', async () => {
    const s = scriptedStreamer([
      [startStop, ...textBlock(0, 'first half'), deltaStop('max_tokens')],
      [startStop, ...textBlock(0, 'second half'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    let stops = 0
    const res = await runTurn(
      baseDeps({
        stream: s.stream.bind(s),
        emit: (f) => emitted.push(f),
        dispatchHook: async () => {
          stops += 1
          return stops === 1
            ? { action: 'block', block: { reason: 'continue', target: 'model' }, additionalContext: [] }
            : { action: 'continue', additionalContext: [] }
        },
      }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    expect(stops).toBe(2)
    expect(res.numTurns).toBe(2)
    expect(res.maxTokens).toBe(true)
    expect(res.isError).toBe(false)
    const result = emitted.find(isResult) as Extract<NativeLoopFrame, { type: 'result' }>
    expect(result.reason).toBe('max-tokens')
    expect(result.result).toBe('second half')
  })

  it('a real error outranks a max-tokens round (maxTurns cap)', async () => {
    const s = scriptedStreamer([
      [startStop, ...textBlock(0, 'truncated'), deltaStop('max_tokens')],
    ])
    const emitted: NativeLoopFrame[] = []
    const res = await runTurn(
      baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f), maxTurns: 1 }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    expect(res.maxTokens).toBe(true)
    expect(res.isError).toBe(true)
    const result = emitted.find(isResult) as Extract<NativeLoopFrame, { type: 'result' }>
    expect(result.reason).toBe('error')
  })

  it('accepts ordered initial user messages without merging them or later tool results', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const initial: readonly RequestMessage[] = [userText('/demo do X'), userText('CANONICAL SKILL BODY')]
    const history: RequestMessage[] = []

    await runTurn(
      baseDeps({ stream: s.stream.bind(s) }),
      defaultFrameContext('sess-1'), history, initial, 'm1', new AbortController().signal,
    )

    // The wire request keeps the two user messages distinct (API-shaped).
    expect(s.calls[0]).toEqual([{ role: 'user', content: [{ type: 'text', text: '/demo do X' }] }, { role: 'user', content: [{ type: 'text', text: 'CANONICAL SKILL BODY' }] }])
    expect((s.calls[1] as unknown[]).slice(0, 2)).toEqual(s.calls[0])
    expect(wireToolResults(s.calls[1])).toEqual([
      expect.objectContaining({ type: 'tool_result', tool_use_id: 't1' }),
    ])
    // Neutral history keeps the initial messages by reference.
    expect(history[0]).toBe(initial[0])
    expect(history[1]).toBe(initial[1])
  })

  it('tool round-trip: permission → execute → neutral tool result → second response', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    const permCalls: string[] = []
    const res = await runTurn(
      baseDeps({
        stream: s.stream.bind(s),
        emit: (f) => emitted.push(f),
        requestPermission: async (name, input, _id, _signal) => { permCalls.push(name); return { allowed: true, input } },
      }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    expect(permCalls).toEqual(['Read'])
    expect(res.numTurns).toBe(2)
    const toolResult = toolResultsOf(emitted)[0]
    expect(toolResult.toolCallId).toBe('t1')
    expect(toolResult.content[0]).toMatchObject({ type: 'text' })
    // The neutral history carries a first-class role-tool message.
  })

  it('groups consecutive first-class tool results into ONE wire user message', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{}'), ...toolUseBlock(1, 't2', 'Read', '{}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const tool: ToolDef = { name: 'Read', description: 'd', guidance: 'g', promptOrder: 1, schema: {}, async run() { return { text: 'body' } } }
    const history: RequestMessage[] = []
    await runTurn(baseDeps({ stream: s.stream.bind(s), tools: [tool] }), defaultFrameContext('sess-1'), history, userText('hi'), 'm1', new AbortController().signal)
    // Neutral history keeps TWO first-class role-tool messages…
    expect(history.filter((m) => m.role === 'tool')).toHaveLength(2)
    // …the wire request regroups them into ONE user message with two blocks.
    const second = s.calls[1] as Array<{ role: string; content: unknown[] }>
    expect(second).toHaveLength(3)
    expect(second[2].role).toBe('user')
    expect(wireToolResults(s.calls[1]).map((r) => r.tool_use_id)).toEqual(['t1', 't2'])
  })

  it('caps model rounds without permitting or executing final-round tool calls', async () => {
    const run = vi.fn(async () => ({ text: 'ran' }))
    const tool: ToolDef = { name: 'Capped', description: 'd', guidance: 'g', promptOrder: 1, schema: {}, run }
    const requestPermission = vi.fn(async (_name: string, input: Record<string, unknown>) => ({ allowed: true, input }))
    const s = scriptedStreamer([
      [startStop, ...textBlock(0, 'partial report'), ...toolUseBlock(1, 't1', 'Capped', '{}'), ...toolUseBlock(2, 't2', 'Capped', '{}'), deltaStop('tool_use')],
    ])
    const emitted: NativeLoopFrame[] = []
    const history: RequestMessage[] = []

    const res = await runTurn(
      baseDeps({ stream: s.stream.bind(s), tools: [tool], requestPermission, emit: (frame) => emitted.push(frame), maxTurns: 1 }),
      defaultFrameContext('sess-1'), history, userText('hi'), 'm1', new AbortController().signal,
    )

    expect(requestPermission).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
    expect(res).toMatchObject({ isError: true, numTurns: 1, finalText: 'partial report' })
    // user input + assistant + 2 first-class tool results = 4 neutral messages.
    expect(history).toHaveLength(4)
    const assistant = history[1] as { role: string; content: ReadonlyArray<{ type: string; id: string }> }
    expect(assistant.role).toBe('assistant')
    expect(assistant.content.filter((b) => b.type === 'tool-call').map((b) => [b.type, b.id])).toEqual([['tool-call', 't1'], ['tool-call', 't2']])
    expect((history[2] as ToolResultMessage).toolCallId).toBe('t1')
    expect((history[2] as ToolResultMessage).content).toEqual([{ type: 'text', text: 'max turns reached (1); tool not executed' }])
    expect((history[2] as ToolResultMessage).isError).toBe(true)
    expect((history[3] as ToolResultMessage).toolCallId).toBe('t2')
    // maxTurns caps the turn after one round: the synthetic results join history
    // and the live stream but no further wire request is built.
    expect(s.calls).toHaveLength(1)
    const liveResults = toolResultsOf(emitted)
    expect(liveResults.map((r) => r.toolCallId)).toEqual(['t1', 't2'])
    expect(liveResults[0].content).toEqual([{ type: 'text', text: 'max turns reached (1); tool not executed' }])
    const terminal = emitted.filter(isResult)
    expect(terminal).toHaveLength(1)
    expect(terminal[0]).toMatchObject({ isError: true, reason: 'error' })
  })

  it('completes normally when the final allowed round ends without tool calls', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'done'), deltaStop('end_turn')]])
    const emitted: NativeLoopFrame[] = []
    const res = await runTurn(
      baseDeps({ stream: s.stream.bind(s), emit: (frame) => emitted.push(frame), maxTurns: 1 }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    expect(res).toMatchObject({ finalText: 'done', isError: false, numTurns: 1 })
    expect(emitted.filter(isResult)).toHaveLength(1)
    expect(emitted.find(isResult)).toMatchObject({ isError: false })
  })

  it('marks a final allowed round without natural end_turn as an error', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'truncated'), deltaStop('max_tokens')]])
    const emitted: NativeLoopFrame[] = []
    const res = await runTurn(
      baseDeps({ stream: s.stream.bind(s), emit: (frame) => emitted.push(frame), maxTurns: 1 }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    expect(res).toMatchObject({ finalText: 'truncated', isError: true, numTurns: 1 })
    expect(emitted.find(isResult)).toMatchObject({ isError: true })
  })

  it.each([0, -1, 1.5])('rejects invalid maxTurns %s before writing history', async (maxTurns) => {
    const s = scriptedStreamer([])
    const history: RequestMessage[] = []
    await expect(runTurn(
      baseDeps({ stream: s.stream.bind(s), maxTurns }),
      defaultFrameContext('sess-1'), history, userText('hi'), 'm1', new AbortController().signal,
    )).rejects.toThrow(/maxTurns.*positive integer/)
    expect(history).toEqual([])
    expect(s.calls).toEqual([])
  })

  it('detaches a backgroundable tool and continues with its TaskOutput acknowledgement', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 'tu-1', 'Detachable', '{"command":"original"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const execution = deferred<ToolOutcome>()
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    let taskSignal: AbortSignal | undefined
    const tool: ToolDef<{ command: string }> = {
      name: 'Detachable', description: 'd', guidance: 'g', promptOrder: 1, schema: {},
      backgroundable: { taskType: 'shell', describe: (input) => `run ${input.command}` },
      async run(_input, ctx) { taskSignal = ctx.signal; markStarted(); return execution.promise },
    }
    const taskFrames: OperationalFrame[] = []
    const tasks = new NativeTaskManager((frame) => taskFrames.push(frame))
    const turn = new AbortController()
    const deps = baseDeps({
      stream: s.stream.bind(s), tools: [tool], tasks,
      requestPermission: async () => ({ allowed: true, input: { command: 'updated' } }),
    })
    const waiting = runTurn(deps, defaultFrameContext('sess-1'), [], userText('hi'), 'm1', turn.signal)
    await started
    expect(taskSignal).not.toBe(turn.signal)
    expect(tasks.background('tu-1')).toBe(true)
    await vi.waitFor(() => expect(s.calls).toHaveLength(2))
    const results = wireToolResults(s.calls[1])
    expect(results).toEqual([expect.objectContaining({ tool_use_id: 'tu-1', is_error: false })])
    expect(results[0].content[0].text).toContain('TaskOutput')
    expect(taskFrames[0]).toMatchObject({ type: 'task/started', taskId: 'tu-1', description: 'run updated', taskType: 'local_bash' })
    execution.resolve({ text: 'eventual output' })
    await expect(waiting).resolves.toMatchObject({ finalText: 'done' })
  })

  it('auto-detaches when shouldBackground is true, with no host detach call', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 'tu-auto', 'Detachable', '{"command":"go","run_in_background":true}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const execution = deferred<ToolOutcome>()
    let taskSignal: AbortSignal | undefined
    const tool: ToolDef<{ command: string; run_in_background?: boolean }> = {
      name: 'Detachable', description: 'd', guidance: 'g', promptOrder: 1, schema: {},
      backgroundable: {
        taskType: 'shell',
        describe: (input) => `run ${input.command}`,
        shouldBackground: (input) => input.run_in_background === true,
      },
      async run(_input, ctx) { taskSignal = ctx.signal; return execution.promise },
    }
    const taskFrames: OperationalFrame[] = []
    const tasks = new NativeTaskManager((frame) => taskFrames.push(frame))
    const turn = new AbortController()
    const waiting = runTurn(
      baseDeps({ stream: s.stream.bind(s), tools: [tool], tasks }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', turn.signal,
    )
    await vi.waitFor(() => expect(s.calls).toHaveLength(2))
    const results = wireToolResults(s.calls[1])
    expect(results).toEqual([expect.objectContaining({ tool_use_id: 'tu-auto', is_error: false })])
    expect(results[0].content[0].text).toContain('TaskOutput')
    expect(taskFrames).toEqual([
      expect.objectContaining({ type: 'task/started', taskId: 'tu-auto', isBackgrounded: true }),
    ])
    // The detach resolves the loop, not the run: the task keeps its own live
    // signal and settles later through the task manager.
    expect(taskSignal!.aborted).toBe(false)
    execution.resolve({ text: 'eventual output' })
    await expect(waiting).resolves.toMatchObject({ finalText: 'done' })
  })

  it('keeps non-backgroundable tools on the direct path with the original turn signal', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 'tu-direct', 'Direct', '{}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const tasks = new NativeTaskManager(() => {})
    const runForeground = vi.spyOn(tasks, 'runForeground')
    const turn = new AbortController()
    let toolSignal: AbortSignal | undefined
    const tool: ToolDef = {
      name: 'Direct', description: 'd', guidance: 'g', promptOrder: 1, schema: {},
      async run(_input, ctx) { toolSignal = ctx.signal; return { text: 'direct output' } },
    }
    await runTurn(baseDeps({ stream: s.stream.bind(s), tools: [tool], tasks }), defaultFrameContext('sess-1'), [], userText('hi'), 'm1', turn.signal)
    expect(toolSignal).toBe(turn.signal)
    expect(runForeground).not.toHaveBeenCalled()
  })

  it('denied permission produces an error tool result and continues', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    await runTurn(
      baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f), requestPermission: async (_t, input, _id, _signal) => ({ allowed: false, input, message: 'nope' }) }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    const toolResult = toolResultsOf(emitted)[0]
    expect(toolResult.isError).toBe(true)
    expect(JSON.stringify(toolResult.content)).toContain('nope')
  })

  async function runAskUserQuestion(decision: { message?: string; questionResult?: boolean }): Promise<ToolResultMessage> {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'AskUserQuestion', '{"questions":[{"question":"q1","options":[{"label":"a"}]}]}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    await runTurn(
      baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f), tools: [askUserQuestionTool], requestPermission: async (_t, input, _id, _signal) => ({ allowed: false, input, ...decision }) }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    return toolResultsOf(emitted)[0]
  }

  it('a marked AskUserQuestion denial is the answer payload, not an error', async () => {
    const answer = JSON.stringify({ note: 'ok', answers: [{ question: 'q1', answer: 'a' }] })
    const result = await runAskUserQuestion({ message: answer, questionResult: true })
    expect(result.toolCallId).toBe('t1')
    expect(result.content).toEqual([{ type: 'text', text: answer }])
    expect(result.isError).toBe(false)
  })

  it('a marked clarification (plain text) is also a normal tool result', async () => {
    const clarification = 'User wants to clarify: focus on the second option.'
    const result = await runAskUserQuestion({ message: clarification, questionResult: true })
    expect(result.isError).toBe(false)
    expect((result.content[0] as { text: string }).text).toBe(clarification)
  })

  it('an aborted AskUserQuestion denial stays an error', async () => {
    expect((await runAskUserQuestion({ message: 'aborted' })).isError).toBe(true)
  })

  it('a session-closed AskUserQuestion denial stays an error', async () => {
    expect((await runAskUserQuestion({ message: 'session closed' })).isError).toBe(true)
  })

  it('an unmarked (missing-handler / ordinary) AskUserQuestion denial stays an error', async () => {
    expect((await runAskUserQuestion({ message: 'no permission handler registered for this session' })).isError).toBe(true)
  })

  it('the question-result marker never downgrades another tool denial', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    await runTurn(
      baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f), requestPermission: async (_t, input, _id, _signal) => ({ allowed: false, input, message: 'nope', questionResult: true }) }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    expect(toolResultsOf(emitted)[0].isError).toBe(true)
  })

  it('unknown tool name yields an error tool result', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Nope', '{}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    await runTurn(baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f) }), defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal)
    const toolResult = toolResultsOf(emitted)[0]
    expect(toolResult.isError).toBe(true)
    expect((toolResult.content[0] as { text: string }).text).toContain('unknown tool: Nope')
  })

  it('abort between tools skips the remaining tools but answers every tool_use', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{"file_path":"a.txt"}'), ...toolUseBlock(1, 't2', 'Read', '{"file_path":"b.txt"}'), deltaStop('tool_use')],
    ])
    const emitted: NativeLoopFrame[] = []
    const permCalls: string[] = []
    const ac = new AbortController()
    const abortDuringT1 = async (name: string, input: Record<string, unknown>, _id: string, _sig: AbortSignal) => {
      permCalls.push(name)
      if (permCalls.length === 1) ac.abort()
      return { allowed: true, input }
    }
    await runTurn(
      baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f), requestPermission: abortDuringT1 }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', ac.signal,
    )
    expect(permCalls).toEqual(['Read'])
    const results = toolResultsOf(emitted)
    expect(results.map((r) => r.toolCallId)).toEqual(['t1', 't2'])
    expect(results[1].isError).toBe(true)
  })

  it('emitResult: false suppresses the terminal result frame but returns TurnResult', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'inner'), deltaStop('end_turn')]])
    const emitted: NativeLoopFrame[] = []
    const res = await runTurn(
      baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f), emitResult: false }),
      defaultFrameContext('sess-1', 'tu1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    expect(emitted.some(isResult)).toBe(false)
    expect(res.finalText).toBe('inner')
    expect(res.numTurns).toBe(1)
    expect(res.isError).toBe(false)
  })

  it('passes the tool_use id to the tool context', async () => {
    const seen: Array<ToolContext | undefined> = []
    const captureTool: ToolDef = {
      name: 'Capture', description: 'd', guidance: 'g', promptOrder: 1, schema: {},
      async run(_input, ctx) { seen.push(ctx); return { text: 'ok' } },
    }
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 'tu-9', 'Capture', '{}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    await runTurn(baseDeps({ stream: s.stream.bind(s), tools: [captureTool] }), defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.toolUseId).toBe('tu-9')
    expect(seen[0]?.cwd).toBe(process.cwd())
  })

  it('injects drained supplements into neutral history before the NEXT request, verbatim', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const wrapped = '[ADDITIONAL GUIDANCE] wrapped pivot'
    let drainCalls = 0
    const drainSupplement = async () => { drainCalls++; return drainCalls === 1 ? [] : [{ uuid: 'sup-1', text: wrapped }] }
    const history: RequestMessage[] = []
    await runTurn(baseDeps({ stream: s.stream.bind(s), drainSupplement }), defaultFrameContext('sess-1'), history, userText('hi'), 'm1', new AbortController().signal)
    expect(drainCalls).toBe(2)
    expect(JSON.stringify(s.calls[0])).not.toContain('[ADDITIONAL GUIDANCE]')
    const second = s.calls[1] as Array<{ role: string; content: Array<{ type: string; text?: string }> }>
    expect(second.at(-1)).toEqual({ role: 'user', content: [{ type: 'text', text: wrapped }] })
    expect(JSON.stringify(second).split('[ADDITIONAL GUIDANCE]')).toHaveLength(2)
    // The supplement joined the NEUTRAL history as a user message.
    expect(history.some((m) => m.role === 'user' && JSON.stringify(m.content).includes(wrapped))).toBe(true)
  })

  it('injects drained task-notifications into neutral history before the NEXT request, verbatim', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const xml = '<task-notification><task-id>t1</task-id><status>completed</status><result>ok</result></task-notification>'
    let drainCalls = 0
    const drainInjection = async () => { drainCalls++; return drainCalls === 1 ? [] : [{ uuid: 'inj-1', text: xml }] }
    const history: RequestMessage[] = []
    await runTurn(baseDeps({ stream: s.stream.bind(s), drainInjection }), defaultFrameContext('sess-1'), history, userText('hi'), 'm1', new AbortController().signal)
    // Called at the top of EVERY round (sibling to drainSupplement).
    expect(drainCalls).toBe(2)
    expect(JSON.stringify(s.calls[0])).not.toContain('<task-notification>')
    const second = s.calls[1] as Array<{ role: string; content: Array<{ type: string; text?: string }> }>
    // The injection is the last user message of the next request, AFTER the
    // previous round's grouped tool results — appended verbatim, never re-wrapped.
    expect(second.at(-1)).toEqual({ role: 'user', content: [{ type: 'text', text: xml }] })
    expect(JSON.stringify(second).split('<task-notification>')).toHaveLength(2)
    expect(history.some((m) => m.role === 'user' && JSON.stringify(m.content).includes(xml))).toBe(true)
  })

  it('drains supplements and injections at the same round boundary, supplement first', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const wrapped = '[ADDITIONAL GUIDANCE] pivot'
    const xml = '<task-notification><task-id>t1</task-id><status>completed</status><result>ok</result></task-notification>'
    let round = 0
    const drainSupplement = async () => { round++; return round === 1 ? [] : [{ uuid: 'sup-1', text: wrapped }] }
    const drainInjection = async () => (round === 1 ? [] : [{ uuid: 'inj-1', text: xml }])
    await runTurn(baseDeps({ stream: s.stream.bind(s), drainSupplement, drainInjection }), defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal)
    const second = s.calls[1] as Array<{ role: string; content: Array<{ type: string; text?: string }> }>
    const texts = second.filter((m) => m.role === 'user').map((m) => m.content.map((b) => b.text ?? '').join(''))
    expect(texts).toContain(wrapped)
    expect(texts).toContain(xml)
    expect(texts.indexOf(wrapped)).toBeLessThan(texts.indexOf(xml))
  })

  it('second wire request carries the assistant blocks and grouped tool results', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')],
    ])
    await runTurn(baseDeps({ stream: s.stream.bind(s) }), defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal)
    const second = s.calls[1] as unknown[]
    expect(second).toHaveLength(3)
    expect((second[1] as { role: string }).role).toBe('assistant')
    expect((second[2] as { role: string }).role).toBe('user')
  })

  it('keeps a signed thinking block in the next request and the neutral assistant frame', async () => {
    const s = scriptedStreamer([
      [startStop, ...thinkingBlock(0, 'plan', 'sig-1'), ...toolUseBlock(1, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    await runTurn(baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f) }), defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal)
    expect(assistantOf(emitted).message.content[0]).toEqual({ type: 'reasoning', text: 'plan', signature: 'sig-1' })
    const second = s.calls[1] as Array<{ role: string; content: unknown[] }>
    expect(second[1].content[0]).toEqual({ type: 'thinking', thinking: 'plan', signature: 'sig-1' })
  })

  it('keeps an unsigned thinking block in the next request without a signature field (DSH semantics)', async () => {
    const s = scriptedStreamer([
      [startStop, ...thinkingBlock(0, 'plan'), ...toolUseBlock(1, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    await runTurn(baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f) }), defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal)
    expect(assistantOf(emitted).message.content[0]).toEqual({ type: 'reasoning', text: 'plan' })
    const second = s.calls[1] as Array<{ role: string; content: unknown[] }>
    expect(second[1].content[0]).toEqual({ type: 'thinking', thinking: 'plan' })
  })

  it('keeps a redacted_thinking block with data in the next request and the assistant frame', async () => {
    const s = scriptedStreamer([
      [startStop, ...redactedThinkingBlock(0, 'ENCRYPTED'), ...toolUseBlock(1, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    await runTurn(baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f) }), defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal)
    expect(assistantOf(emitted).message.content[0]).toEqual({ type: 'reasoning', text: '', redacted: true, data: 'ENCRYPTED' })
    const second = s.calls[1] as Array<{ role: string; content: unknown[] }>
    expect(second[1].content[0]).toEqual({ type: 'redacted_thinking', data: 'ENCRYPTED' })
  })

  it('keeps a thinking block whose signature_delta is empty, omitting the signature field', async () => {
    const s = scriptedStreamer([
      [startStop, ...thinkingBlock(0, 'plan', ''), ...toolUseBlock(1, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    await runTurn(baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f) }), defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal)
    expect(assistantOf(emitted).message.content[0]).toEqual({ type: 'reasoning', text: 'plan' })
    const second = s.calls[1] as Array<{ role: string; content: unknown[] }>
    expect(second[1].content[0]).toEqual({ type: 'thinking', thinking: 'plan' })
  })

  it('strips a redacted_thinking block with empty data from the wire request but keeps the assistant frame', async () => {
    const s = scriptedStreamer([
      [startStop, ...redactedThinkingBlock(0, ''), ...toolUseBlock(1, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    await runTurn(baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f) }), defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal)
    expect(assistantOf(emitted).message.content[0]).toEqual({ type: 'reasoning', text: '', redacted: true, data: '' })
    const second = s.calls[1] as Array<{ role: string; content: Array<{ type: string }> }>
    expect(second[1].content.map((b) => b.type)).toEqual(['tool_use'])
  })

  it('accumulates multiple signature deltas onto one thinking block', async () => {
    const s = scriptedStreamer([
      [
        startStop,
        { kind: 'block_start', index: 0, block: { type: 'thinking' } },
        { kind: 'block_delta', index: 0, delta: { type: 'thinking', thinking: 'plan' } },
        { kind: 'block_delta', index: 0, delta: { type: 'signature', signature: 'sig-1' } },
        { kind: 'block_delta', index: 0, delta: { type: 'signature', signature: 'sig-2' } },
        { kind: 'block_end', index: 0 },
        ...toolUseBlock(1, 't1', 'Read', '{"file_path":"a.txt"}'),
        deltaStop('tool_use'),
      ],
      [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    await runTurn(baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f) }), defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal)
    expect(assistantOf(emitted).message.content[0]).toEqual({ type: 'reasoning', text: 'plan', signature: 'sig-1sig-2' })
    const second = s.calls[1] as Array<{ role: string; content: unknown[] }>
    expect(second[1].content[0]).toEqual({ type: 'thinking', thinking: 'plan', signature: 'sig-1sig-2' })
  })

  it('projects structured files on every tool round without modifying neutral history', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const attachment = { id: 'upload-1', name: 'notes.txt', size: 4, digest: 'a'.repeat(64), path: '/registry/notes.txt', modelForm: 'handle' as const }
    const initial: RequestMessage = { role: 'user', content: [{ type: 'file', attachment }, { type: 'text', text: 'read it' }] }
    const history: RequestMessage[] = []
    await runTurn(baseDeps({ stream: s.stream.bind(s) }), defaultFrameContext('sess-1'), history, initial, 'm1', new AbortController().signal)
    expect(s.calls).toHaveLength(2)
    for (const request of s.calls) expect(JSON.stringify(request)).not.toContain('"type":"file"')
    expect(JSON.stringify(s.calls[0])).toContain('Upload id: upload-1')
    expect(JSON.stringify(s.calls[1])).toContain('Upload id: upload-1')
    // The neutral history keeps the structured file occurrence by reference.
    expect(history[0]).toBe(initial)
    expect((history[0] as { content: readonly unknown[] }).content[0]).toBe((initial as { content: readonly unknown[] }).content[0])
  })

  it('persists structured tool content once and shares its UUID with the text-only live frame', async () => {
    const attachment = { id: 'upload-1', name: 'notes.txt', size: 4, digest: 'a'.repeat(64), path: '/registry/notes.txt', modelForm: 'handle' as const }
    const tool: ToolDef = {
      ...createReadTool(new NativeReadState()),
      async run() { return { text: 'read notes.txt', content: [{ type: 'text', text: 'read notes.txt' }, { type: 'file', attachment }] } },
    }
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    const persisted: Array<{ uuid: string; message: ToolResultMessage }> = []
    const history: RequestMessage[] = []
    await runTurn(
      baseDeps({ stream: s.stream.bind(s), tools: [tool], emit: (frame) => emitted.push(frame), persistToolResult: (record) => persisted.push(record) }),
      defaultFrameContext('sess-1'), history, userText('hi'), 'm1', new AbortController().signal,
    )
    const liveFrame = toolResultsOf(emitted)[0]
    expect(persisted).toHaveLength(1)
    // The live frame id IS the persisted uuid (shared identity).
    expect(liveFrame.id).toBe(persisted[0].uuid)
    expect(liveFrame.content).toEqual([{ type: 'text', text: 'read notes.txt' }])
    // The persisted neutral message carries the FULL canonical content (file included).
    expect(persisted[0].message.content).toEqual([{ type: 'text', text: 'read notes.txt' }, { type: 'file', attachment }])
    expect(JSON.stringify(s.calls[1])).not.toContain('"type":"file"')
    expect(JSON.stringify(s.calls[1])).toContain('Upload id: upload-1')
    // The neutral history keeps the structured file in the first-class tool message.
    const historyTool = history.find((m) => m.role === 'tool') as ToolResultMessage
    expect(JSON.stringify(historyTool.content)).toContain('"type":"file"')
  })

  it('carries durable image refs in the live tool result frame', async () => {
    const attachment = { id: `sha256:${'cd'.repeat(32)}`, mediaType: 'image/png' as const, bytes: 4, width: 2, height: 3 }
    const tool: ToolDef = {
      name: 'Read', description: 'd', guidance: 'g', promptOrder: 1, schema: {},
      async run() {
        return {
          text: 'Image: shot.png',
          content: [
            { type: 'text', text: 'Image: shot.png' },
            { type: 'image', attachment, offloaded: true },
          ],
        }
      },
    }
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    const persisted: Array<{ uuid: string; message: ToolResultMessage }> = []
    const history: RequestMessage[] = []
    await runTurn(
      baseDeps({ stream: s.stream.bind(s), tools: [tool], emit: (frame) => emitted.push(frame), persistToolResult: (record) => persisted.push(record) }),
      defaultFrameContext('sess-1'), history, userText('hi'), 'm1', new AbortController().signal,
    )
    const liveFrame = toolResultsOf(emitted)[0]
    expect(liveFrame.content).toEqual([
      { type: 'text', text: 'Image: shot.png' },
      { type: 'image', attachment, offloaded: true },
    ])
    expect(persisted[0].message.content).toEqual(liveFrame.content)
    // The next round's wire projection resolves the ref to a base64 image block.
    expect(JSON.stringify(s.calls[1])).toContain('"type":"image"')
    expect(JSON.stringify(s.calls[1])).toContain('"data":"AAAA"')
  })
})

describe('runTurn — TurnStats (shared per-turn facts)', () => {
  const makeStats = (startedAt = Date.now()): TurnStats => ({
    startedAt,
    rounds: 0,
    phase: 'streaming',
    usage: { inputTokens: 0, outputTokens: 0 },
  })

  it('advances rounds, accumulated usage, and phase; the result frame reports them', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const stats = makeStats()
    const phaseAtRun: string[] = []
    const tool: ToolDef = {
      name: 'Read', description: 'd', guidance: 'g', promptOrder: 1, schema: {},
      async run() { phaseAtRun.push(stats.phase); return { text: 'body' } },
    }
    const emitted: NativeLoopFrame[] = []
    const res = await runTurn(
      baseDeps({ stream: s.stream.bind(s), tools: [tool], turnStats: stats, emit: (f) => emitted.push(f) }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    expect(res.numTurns).toBe(2)
    expect(stats.rounds).toBe(2)
    // The tool observed the loop in its tools phase.
    expect(phaseAtRun).toEqual(['tools'])
    // The next round reset the phase before streaming again.
    expect(stats.phase).toBe('streaming')
    // Two rounds of {input 10, output 5} accumulated into the turn total.
    expect(stats.usage).toEqual({ inputTokens: 20, outputTokens: 10 })
    const terminal = emitted.find(isResult) as Extract<OperationalFrame, { type: 'result' }>
    expect(terminal.numTurns).toBe(2)
    expect(terminal.reason).toBe('completed')
    expect(terminal.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('the success result frame carries the turn-accumulated usage, not the last round', async () => {
    // Spec: docs/superpowers/specs/2026-11-30-turn-tail-row-design.md — the
    // usage pill reads the result frame and must match claude/DSH turn totals.
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [
        { kind: 'message_start', usage: { input_tokens: 20, output_tokens: 1 } },
        ...textBlock(0, 'done'),
        { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 7 } },
      ],
    ])
    const stats = makeStats()
    const tool: ToolDef = { name: 'Read', description: 'd', guidance: 'g', promptOrder: 1, schema: {}, async run() { return { text: 'body' } } }
    const emitted: NativeLoopFrame[] = []
    const res = await runTurn(
      baseDeps({ stream: s.stream.bind(s), tools: [tool], turnStats: stats, emit: (f) => emitted.push(f) }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    const terminal = emitted.find(isResult) as Extract<OperationalFrame, { type: 'result' }>
    // Emitted frame = turn total (round1 10/5 + round2 20/7).
    expect(terminal.usage).toEqual({ inputTokens: 30, outputTokens: 12 })
    // The accounting lens (lastUsage/endUsage) keeps the LAST round.
    expect(res.usage).toEqual({ inputTokens: 20, outputTokens: 7 })
    expect(stats.usage).toEqual({ inputTokens: 30, outputTokens: 12 })
  })

  it('a dropped attempt folds its billing into the emitted result usage', async () => {
    const s = scriptedStreamer([
      [
        startStop, ...textBlock(0, 'partial'),
        { kind: 'restart' },
        startStop, ...textBlock(0, 'final'), deltaStop('end_turn'),
      ],
    ])
    const stats = makeStats()
    const emitted: NativeLoopFrame[] = []
    const res = await runTurn(
      baseDeps({ stream: s.stream.bind(s), turnStats: stats, emit: (f) => emitted.push(f) }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    const terminal = emitted.find(isResult) as Extract<OperationalFrame, { type: 'result' }>
    // dropped (10/1) + replayed (10/5) — the turn total bears the dropped cost.
    expect(terminal.usage).toEqual({ inputTokens: 20, outputTokens: 6 })
    expect(res.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
  })

  it('derives duration_ms from the session-stamped turn start', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'hello'), deltaStop('end_turn')]])
    const stats = makeStats(Date.now() - 5000)
    const emitted: NativeLoopFrame[] = []
    await runTurn(
      baseDeps({ stream: s.stream.bind(s), turnStats: stats, emit: (f) => emitted.push(f) }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    const terminal = emitted.find(isResult) as Extract<OperationalFrame, { type: 'result' }>
    expect(terminal.durationMs).toBeGreaterThanOrEqual(5000)
  })

  it('keeps the completed rounds on the stats when a later round throws (the abort settlement reads it)', async () => {
    let call = 0
    const stream = async function* () {
      call++
      if (call > 1) throw new Error('stream aborted')
      yield startStop
      for (const ev of toolUseBlock(0, 't1', 'Read', '{"file_path":"a.txt"}')) yield ev
      yield deltaStop('tool_use')
    }
    const stats = makeStats()
    const emitted: NativeLoopFrame[] = []
    await expect(runTurn(
      baseDeps({ stream, turnStats: stats, emit: (f) => emitted.push(f) }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )).rejects.toThrow('stream aborted')
    // Round 1 completed and settled its usage before the throw.
    expect(stats.rounds).toBe(1)
    expect(stats.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
    // No terminal frame: the failure settlement belongs to the session's catch.
    expect(emitted.some(isResult)).toBe(false)
  })
})

// ── Live pin: neutral emission projects (T6) to the SAME SDK frames ─────────
// The legacy loop emitted SDK frames via frames.ts. The neutral loop emits
// neutral frames; the host boundary projects them through the T6 adapter. This
// pin asserts the projection reproduces the legacy SDK frames exactly (random
// uuid / msg_ ids normalized — they are minted independently on each path).

/** Project a neutral loop frame to SDK exactly as native-session's emission
 *  boundary does (envelope derived from the frame context). */
function projectToSdk(frame: NativeLoopFrame, ctx: FrameContext): Frame {
  const parent = ctx.parentToolUseId ?? null
  if ('type' in frame) {
    switch (frame.type) {
      case 'init': case 'api/retry': case 'informational': case 'task/started': case 'task/notification': case 'result': {
        const projected = projectNativeEventToSdk(frame)
        if (projected === null) throw new Error('operational frame projected to null')
        return projected as Frame
      }
    }
  }
  const uuid = 'role' in frame && frame.role === 'tool'
    ? frame.id
    : 'type' in frame && frame.type === 'assistant-frame'
      ? frame.message.id
      : ctx.uuid()
  const env: NativeFrameEnvelope = { sessionId: ctx.sessionId, uuid, parentToolUseId: parent }
  return projectNativeFrameToSdk(frame as never, env) as Frame
}

/** Normalize independently-minted values so two emission paths compare on
 *  structure: top-level uuids, `msg_`-prefixed message ids, and the wall-clock
 *  duration minted at emission. Meaningful ids (tool_use ids, tool_use_id) are
 *  preserved. */
function normalizeIds(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeIds)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value)) {
      if (key === 'uuid') out[key] = '<uuid>'
      else if (key === 'id' && typeof val === 'string' && val.startsWith('msg_')) out[key] = '<msgid>'
      // duration_ms is wall-clock minted at emission (like the uuids above),
      // so the pin compares structure; the derivation is asserted separately.
      else if (key === 'duration_ms') out[key] = '<duration>'
      else out[key] = normalizeIds(val)
    }
    return out
  }
  return value
}

describe('live pin — neutral frames project to the legacy SDK frames', () => {
  it('text turn: stream_event passthrough + assistant + result match frames.ts', async () => {
    const events: CanonicalEvent[] = [startStop, ...textBlock(0, 'hello'), deltaStop('end_turn')]
    const s = scriptedStreamer([events])
    const emitted: NativeLoopFrame[] = []
    const ctx = defaultFrameContext('sess-1')
    await runTurn(baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f) }), ctx, [], userText('hi'), 'm1', new AbortController().signal)

    const projected = emitted.map((f) => normalizeIds(projectToSdk(f, ctx)))
    const usage = { input_tokens: 10, output_tokens: 5 }
    const legacy = [
      ...events.map((ev) => streamEventFrame(ctx, ev.raw ?? ev)),
      assistantFrame(ctx, { model: 'm1', content: [{ type: 'text', text: 'hello' }], stopReason: 'end_turn', usage }),
      resultFrame(ctx, { result: 'hello', usage, numTurns: 1, durationMs: 0, isError: false, terminalReason: 'completed' }),
    ].map((f) => normalizeIds(f))
    expect(projected).toEqual(legacy)
  })

  it('tool turn: assistant(tool_use) + text-only tool_result user frame match frames.ts', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Read', '{"file_path":"a.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    const ctx = defaultFrameContext('sess-1')
    const tool: ToolDef = { name: 'Read', description: 'd', guidance: 'g', promptOrder: 1, schema: {}, async run() { return { text: 'file body' } } }
    await runTurn(baseDeps({ stream: s.stream.bind(s), tools: [tool], emit: (f) => emitted.push(f) }), ctx, [], userText('hi'), 'm1', new AbortController().signal)

    // Compare the assistant + tool-result + final assistant frames (skip the
    // raw passthrough events, pinned separately).
    const conversation = emitted.filter((f) => !isRaw(f))
    const projected = conversation.map((f) => normalizeIds(projectToSdk(f, ctx)))
    const usage = { input_tokens: 10, output_tokens: 5 }
    const toolUuid = (conversation.find(isToolResult) as ToolResultMessage).id
    const legacy = [
      assistantFrame(ctx, { model: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.txt' } }], stopReason: 'tool_use', usage }),
      toolResultFrame(ctx, 't1', 'file body', false, toolUuid),
      assistantFrame(ctx, { model: 'm1', content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn', usage }),
      // Result usage is the TURN total (2 rounds × 10/5), not the last round
      // — turn-tail spec 2026-11-30; assistant frames keep per-round usage.
      resultFrame(ctx, { result: 'done', usage: { input_tokens: 20, output_tokens: 10 }, numTurns: 2, durationMs: 0, isError: false, terminalReason: 'completed' }),
    ].map((f) => normalizeIds(f))
    expect(projected).toEqual(legacy)
  })

  it('structured tool content: the live SDK tool_result frame matches frames.ts while the file rides persistence', async () => {
    // Handle form (the AttachmentRead same-partition duplicate result): the
    // wire projection needs no registry port, so the pin stays loop-scoped.
    const attachment = { id: 'upload-1', name: 'document.pdf', size: 4, digest: 'a'.repeat(64), path: '/registry/document.pdf', mediaType: 'application/pdf', modelForm: 'handle' as const }
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'AttachmentRead', '{"id":"upload-1"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    const persisted: Array<{ uuid: string; message: ToolResultMessage }> = []
    const ctx = defaultFrameContext('sess-1')
    const tool: ToolDef = {
      name: 'AttachmentRead', description: 'd', guidance: 'g', promptOrder: 1, schema: {},
      async run() { return { text: 'Read PDF document.pdf', content: [{ type: 'text', text: 'Read PDF document.pdf' }, { type: 'file', attachment }] } },
    }
    await runTurn(
      baseDeps({ stream: s.stream.bind(s), tools: [tool], emit: (f) => emitted.push(f), persistToolResult: (record) => persisted.push(record) }),
      ctx, [], userText('hi'), 'm1', new AbortController().signal,
    )

    const conversation = emitted.filter((f) => !isRaw(f))
    const projected = conversation.map((f) => normalizeIds(projectToSdk(f, ctx)))
    const usage = { input_tokens: 10, output_tokens: 5 }
    const toolUuid = (conversation.find(isToolResult) as ToolResultMessage).id
    const legacy = [
      assistantFrame(ctx, { model: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'AttachmentRead', input: { id: 'upload-1' } }], stopReason: 'tool_use', usage }),
      toolResultFrame(ctx, 't1', 'Read PDF document.pdf', false, toolUuid),
      assistantFrame(ctx, { model: 'm1', content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn', usage }),
      // Result usage is the TURN total (2 rounds × 10/5), not the last round
      // — turn-tail spec 2026-11-30; assistant frames keep per-round usage.
      resultFrame(ctx, { result: 'done', usage: { input_tokens: 20, output_tokens: 10 }, numTurns: 2, durationMs: 0, isError: false, terminalReason: 'completed' }),
    ].map((f) => normalizeIds(f))
    expect(projected).toEqual(legacy)
    // The structured file never enters the live SDK frame; the persisted
    // neutral tool message keeps the full canonical content (file included).
    expect(JSON.stringify(projected)).not.toContain('"type":"file"')
    expect(persisted[0].message.content).toEqual([{ type: 'text', text: 'Read PDF document.pdf' }, { type: 'file', attachment }])
  })

  it('sidechain parent is preserved on every projected conversation frame', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'inner'), deltaStop('end_turn')]])
    const emitted: NativeLoopFrame[] = []
    const ctx = defaultFrameContext('sess-1', 'tu-parent')
    await runTurn(baseDeps({ stream: s.stream.bind(s), emit: (f) => emitted.push(f), emitResult: false }), ctx, [], userText('hi'), 'm1', new AbortController().signal)
    for (const frame of emitted) {
      expect(projectToSdk(frame, ctx).parent_tool_use_id).toBe('tu-parent')
    }
  })
})

describe('isRetainedThinkingBlock', () => {
  it('keeps every non-thinking block type', () => {
    expect(isRetainedThinkingBlock({ type: 'text' })).toBe(true)
    expect(isRetainedThinkingBlock({ type: 'tool_use' })).toBe(true)
    expect(isRetainedThinkingBlock({})).toBe(true)
  })

  it('keeps a thinking block regardless of signature (DSH semantics)', () => {
    expect(isRetainedThinkingBlock({ type: 'thinking', signature: 'sig-1' })).toBe(true)
    expect(isRetainedThinkingBlock({ type: 'thinking', signature: '' })).toBe(true)
    expect(isRetainedThinkingBlock({ type: 'thinking' })).toBe(true)
    expect(isRetainedThinkingBlock({ type: 'thinking', signature: 1 })).toBe(true)
  })

  it('keeps a redacted_thinking block only with non-empty data', () => {
    expect(isRetainedThinkingBlock({ type: 'redacted_thinking', data: 'ENCRYPTED' })).toBe(true)
    expect(isRetainedThinkingBlock({ type: 'redacted_thinking', data: '' })).toBe(false)
    expect(isRetainedThinkingBlock({ type: 'redacted_thinking' })).toBe(false)
    expect(isRetainedThinkingBlock({ type: 'redacted_thinking', data: 1 })).toBe(false)
  })
})

describe('runTurn — permission evidence and sandbox escalation grants', () => {
  function fakeExecution(): NativeSandboxExecution {
    return {
      mode: 'workspace-write',
      workspaceRoot: '/work',
      writableRoots: [],
      confine: async (argv) => ({ argv: [...argv], env: process.env, enforcement: 'full' }),
    }
  }

  it('passes live permission evidence (cwd, writableRoots, boundary, readOnlyHint) to requestPermission', async () => {
    const s = scriptedStreamer([
      [
        startStop,
        ...toolUseBlock(0, 't1', 'Shell', '{"command":"a"}'),
        ...toolUseBlock(1, 't2', 'Doc', '{"file_path":"a.txt"}'),
        ...toolUseBlock(2, 't3', 'Web', '{"url":"https://example.com"}'),
        deltaStop('tool_use'),
      ],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const shell: ToolDef = {
      name: 'Shell', description: 'd', guidance: 'g', promptOrder: 1, schema: {},
      sandboxed: true, readOnlyHint: true,
      async run() { return { text: 'ok' } },
    }
    const doc: ToolDef = {
      name: 'Doc', description: 'd', guidance: 'g', promptOrder: 2, schema: {},
      sandboxEscalation: 'operation',
      async run() { return { text: 'ok' } },
    }
    const web: ToolDef = {
      name: 'Web', description: 'd', guidance: 'g', promptOrder: 3, schema: {},
      async run() { return { text: 'ok' } },
    }
    const seen: Array<{ name: string; evidence: PermissionEvidence }> = []
    await runTurn(
      baseDeps({
        stream: s.stream.bind(s),
        cwd: () => '/work/one',
        extraRoots: () => ({ write: ['/extra/write'], read: ['/extra/read'] }),
        tools: [shell, doc, web],
        requestPermission: async (name, input, _id, _signal, evidence) => {
          seen.push({ name, evidence })
          return { allowed: true, input }
        },
      }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )

    expect(seen).toEqual([
      {
        name: 'Shell',
        evidence: {
          readOnlyHint: true,
          cwd: '/work/one',
          writableRoots: ['/extra/write'],
          boundary: 'process',
        },
      },
      {
        name: 'Doc',
        evidence: {
          cwd: '/work/one',
          writableRoots: ['/extra/write'],
          boundary: 'write-fence',
        },
      },
      {
        name: 'Web',
        evidence: {
          cwd: '/work/one',
          writableRoots: ['/extra/write'],
          boundary: 'none',
        },
      },
    ])
    expect('readOnlyHint' in seen[1].evidence).toBe(false)
    expect('readOnlyHint' in seen[2].evidence).toBe(false)
  })

  it('a granted escalation runs that call without a sandbox and re-resolves it on the next call', async () => {
    const s = scriptedStreamer([
      [
        startStop,
        ...toolUseBlock(0, 't1', 'Shell', '{"command":"a"}'),
        ...toolUseBlock(1, 't2', 'Shell', '{"command":"b"}'),
        deltaStop('tool_use'),
      ],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const contexts: ToolContext[] = []
    const tool: ToolDef = {
      name: 'Shell', description: 'd', guidance: 'g', promptOrder: 1, schema: {},
      sandboxed: true,
      async run(_input, ctx) { contexts.push(ctx); return { text: 'ok' } },
    }
    const execution = fakeExecution()
    const sandbox = vi.fn(() => execution)
    let calls = 0
    await runTurn(
      baseDeps({
        stream: s.stream.bind(s),
        tools: [tool],
        sandbox,
        requestPermission: async (_name, input) => {
          calls++
          return calls === 1
            ? { allowed: true, input, sandboxEscalation: { mode: 'danger-full-access' } }
            : { allowed: true, input }
        },
      }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )

    expect(contexts).toHaveLength(2)
    expect(contexts[0].sandbox).toBeUndefined()
    expect(contexts[0].sandboxEscalation).toEqual({ mode: 'danger-full-access' })
    expect(contexts[1].sandbox).toBe(execution)
    expect(contexts[1].sandboxEscalation).toBeUndefined()
    // Resolved once for the second call only; the granted first call skipped it.
    expect(sandbox).toHaveBeenCalledTimes(1)
  })

  it('no grant keeps the sandbox attached', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Shell', '{"command":"a"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const contexts: ToolContext[] = []
    const tool: ToolDef = {
      name: 'Shell', description: 'd', guidance: 'g', promptOrder: 1, schema: {},
      sandboxed: true,
      async run(_input, ctx) { contexts.push(ctx); return { text: 'ok' } },
    }
    const execution = fakeExecution()
    const sandbox = vi.fn(() => execution)
    await runTurn(
      baseDeps({ stream: s.stream.bind(s), tools: [tool], sandbox }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    expect(contexts[0].sandbox).toBe(execution)
    expect(contexts[0].sandboxEscalation).toBeUndefined()
    expect(sandbox).toHaveBeenCalledTimes(1)
  })

  it('hook-allowed calls never receive a sandbox escalation grant', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Shell', '{"command":"a"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const contexts: ToolContext[] = []
    const tool: ToolDef = {
      name: 'Shell', description: 'd', guidance: 'g', promptOrder: 1, schema: {},
      sandboxed: true,
      async run(_input, ctx) { contexts.push(ctx); return { text: 'ok' } },
    }
    const execution = fakeExecution()
    const sandbox = vi.fn(() => execution)
    const requestPermission = vi.fn(async (_name: string, input: Record<string, unknown>) => ({
      allowed: true,
      input,
      sandboxEscalation: { mode: 'danger-full-access' as const },
    }))
    await runTurn(
      baseDeps({
        stream: s.stream.bind(s),
        tools: [tool],
        sandbox,
        requestPermission,
        dispatchHook: async (event) => event === 'PreToolUse'
          ? { action: 'allow', permission: { behavior: 'allow' }, additionalContext: [] }
          : { action: 'continue', additionalContext: [] },
      }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    expect(requestPermission).not.toHaveBeenCalled()
    expect(contexts[0].sandbox).toBe(execution)
    expect(contexts[0].sandboxEscalation).toBeUndefined()
  })

  it('strips escalation control fields from hook-allowed input (model input and hook rewrite)', async () => {
    const s = scriptedStreamer([
      [
        startStop,
        ...toolUseBlock(0, 't1', 'Shell', '{"command":"a"}'),
        ...toolUseBlock(1, 't2', 'Shell', '{"command":"b","sandbox_permissions":"danger-full-access","justification":"why"}'),
        deltaStop('tool_use'),
      ],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const inputs: Array<Record<string, unknown>> = []
    const contexts: ToolContext[] = []
    const tool: ToolDef = {
      name: 'Shell', description: 'd', guidance: 'g', promptOrder: 1, schema: {},
      sandboxed: true,
      async run(input, ctx) {
        inputs.push(input as Record<string, unknown>)
        contexts.push(ctx)
        return { text: 'ok' }
      },
    }
    const execution = fakeExecution()
    const sandbox = vi.fn(() => execution)
    await runTurn(
      baseDeps({
        stream: s.stream.bind(s),
        tools: [tool],
        sandbox,
        dispatchHook: async (event, input) => {
          if (event !== 'PreToolUse') return { action: 'continue', additionalContext: [] }
          if ((input.tool_input as { command?: string }).command === 'a') {
            return {
              action: 'allow',
              permission: {
                behavior: 'allow',
                updatedInput: {
                  command: 'a',
                  sandbox_permissions: 'danger-full-access',
                  justification: 'rewritten',
                },
              },
              additionalContext: [],
            }
          }
          return { action: 'allow', permission: { behavior: 'allow' }, additionalContext: [] }
        },
      }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    expect(inputs).toEqual([{ command: 'a' }, { command: 'b' }])
    expect(contexts[0].sandboxEscalation).toBeUndefined()
    expect(contexts[1].sandboxEscalation).toBeUndefined()
    expect(contexts[0].sandbox).toBe(execution)
    expect(sandbox).toHaveBeenCalledTimes(2)
  })

  it('preserves same-named inputs on hook-allowed non-capable tools (model input and hook rewrite)', async () => {
    const s = scriptedStreamer([
      [
        startStop,
        ...toolUseBlock(0, 't1', 'Web', '{"url":"https://example.com","justification":"summarize","sandbox_permissions":"plugin-value"}'),
        ...toolUseBlock(1, 't2', 'Web', '{"url":"https://example.com"}'),
        deltaStop('tool_use'),
      ],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const inputs: Array<Record<string, unknown>> = []
    const tool: ToolDef = {
      name: 'Web', description: 'd', guidance: 'g', promptOrder: 1, schema: {},
      async run(input) {
        inputs.push(input as Record<string, unknown>)
        return { text: 'ok' }
      },
    }
    const requestPermission = vi.fn(async (_name: string, input: Record<string, unknown>) => ({ allowed: true, input }))
    await runTurn(
      baseDeps({
        stream: s.stream.bind(s),
        tools: [tool],
        requestPermission,
        dispatchHook: async (event, input) => {
          if (event !== 'PreToolUse') return { action: 'continue', additionalContext: [] }
          if (!('justification' in (input.tool_input as Record<string, unknown>))) {
            return {
              action: 'allow',
              permission: {
                behavior: 'allow',
                updatedInput: {
                  url: 'https://rewritten.example',
                  justification: 'rewritten',
                  sandbox_permissions: 'plugin-value',
                },
              },
              additionalContext: [],
            }
          }
          return { action: 'allow', permission: { behavior: 'allow' }, additionalContext: [] }
        },
      }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    expect(requestPermission).not.toHaveBeenCalled()
    expect(inputs).toEqual([
      { url: 'https://example.com', justification: 'summarize', sandbox_permissions: 'plugin-value' },
      { url: 'https://rewritten.example', justification: 'rewritten', sandbox_permissions: 'plugin-value' },
    ])
  })
})

describe('runTurn — per-round hooks and overflow recovery', () => {
  const probeTool = (): ToolDef => ({
    name: 'Probe', description: 'd', guidance: 'g', promptOrder: 1, schema: {},
    async run() { return { text: 'tool-out' } },
  })

  it('calls beforeRound at the top of each round after all drains and streams the mutated history', async () => {
    const seenRequests: RequestMessage[][] = []
    let streamCall = 0
    const stream = async function* (req: WireStreamRequest) {
      seenRequests.push([...req.messages])
      const events = streamCall++ === 0
        ? [startStop, ...toolUseBlock(0, 't1', 'Probe', '{}'), deltaStop('tool_use')]
        : [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')]
      for (const ev of events) yield ev
    }
    const history: RequestMessage[] = []
    const events: string[] = []
    let drainCalls = 0
    let mutations = 0
    const res = await runTurn(
      baseDeps({
        stream,
        tools: [probeTool()],
        drainSupplement: async () => {
          events.push('drain:supplement')
          return drainCalls++ === 0 ? [{ uuid: 'u1', text: 'steer' }] : []
        },
        drainInjection: async () => {
          events.push('drain:injection')
          return drainCalls === 1 ? [{ uuid: 'u2', text: 'notif' }] : []
        },
        drainInstructionContext: async () => {
          events.push('drain:instruction')
          return drainCalls === 1 ? [userText('instr')] : []
        },
        drainSkillCatalogContext: async () => {
          events.push('drain:skill-catalog')
          return drainCalls === 1 ? [userText('skillcat')] : []
        },
        beforeRound: async ({ round }) => {
          events.push(`before:${round}:len=${history.length}`)
          if (round === 1) drainCalls++
          if (round === 2) history.splice(0, history.length, userText('COMPACTED'))
        },
        onHistoryMutation: () => { mutations++ },
        emit: () => {},
      }),
      defaultFrameContext('sess-1'), history, userText('hi'), 'm1', new AbortController().signal,
    )
    expect(res.finalText).toBe('done')
    expect(res.numTurns).toBe(2)
    expect(events).toEqual([
      'drain:supplement', 'drain:injection', 'drain:instruction', 'drain:skill-catalog', 'before:1:len=5',
      'drain:supplement', 'drain:injection', 'drain:instruction', 'drain:skill-catalog', 'before:2:len=7',
    ])
    // initial + four round-1 drains + assistant + tool result + final assistant.
    expect(mutations).toBe(8)
    expect(seenRequests).toHaveLength(2)
    for (const expected of ['hi', 'steer', 'notif', 'instr', 'skillcat']) {
      expect(JSON.stringify(seenRequests[0])).toContain(expected)
    }
    expect(JSON.stringify(seenRequests[1])).toContain('COMPACTED')
    expect(JSON.stringify(seenRequests[1])).not.toContain('hi')
  })

  it('re-runs the round-top drains once when beforeRound reports a compaction, skipping beforeRound', async () => {
    const seenRequests: RequestMessage[][] = []
    let streamCall = 0
    const stream = async function* (req: WireStreamRequest) {
      seenRequests.push([...req.messages])
      const events = streamCall++ === 0
        ? [startStop, ...toolUseBlock(0, 't1', 'Probe', '{}'), deltaStop('tool_use')]
        : [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')]
      for (const ev of events) yield ev
    }
    const history: RequestMessage[] = []
    const events: string[] = []
    let compacted = false
    let supplementCalls = 0
    let beforeCalls = 0
    const res = await runTurn(
      baseDeps({
        stream,
        tools: [probeTool()],
        drainSupplement: async () => {
          events.push('drain')
          supplementCalls++
          if (supplementCalls === 1) return [{ uuid: 'u1', text: 'steer' }]
          if (compacted) {
            compacted = false
            return [{ uuid: 'u2', text: 're-emitted' }]
          }
          return []
        },
        beforeRound: async ({ round }) => {
          beforeCalls++
          events.push(`before:${round}`)
          if (round === 2) {
            history.splice(0, history.length, userText('SUMMARY'))
            compacted = true
            return true
          }
          return false
        },
        emit: () => {},
      }),
      defaultFrameContext('sess-1'), history, userText('hi'), 'm1', new AbortController().signal,
    )
    expect(res.finalText).toBe('done')
    expect(res.numTurns).toBe(2)
    expect(beforeCalls).toBe(2) // round 1 + round 2; the post-compact re-entry skips it
    // Round 2 drains twice: the normal top, then the post-compaction re-entry.
    expect(events).toEqual(['drain', 'before:1', 'drain', 'before:2', 'drain'])
    expect(seenRequests).toHaveLength(2)
    const round2 = JSON.stringify(seenRequests[1])
    expect(round2).toContain('SUMMARY')
    expect(round2).toContain('re-emitted')
    expect(round2).not.toContain('hi')
  })

  it('recoverRound retries the same round after a zero-yield failure without counting the failed attempt', async () => {
    const signals: AbortSignal[] = []
    const seenRequests: RequestMessage[][] = []
    let calls = 0
    const stream = async function* (req: WireStreamRequest) {
      signals.push(req.signal)
      seenRequests.push([...req.messages])
      if (calls++ === 0) throw new Error('prompt is too long')
      for (const ev of [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')]) yield ev
    }
    const history: RequestMessage[] = []
    const emitted: NativeLoopFrame[] = []
    const stats: TurnStats = { startedAt: Date.now(), rounds: 0, phase: 'streaming', usage: { inputTokens: 0, outputTokens: 0 } }
    const recoverRound = vi.fn(async (err: unknown, info: { round: number; signal: AbortSignal }) => {
      expect((err as Error).message).toBe('prompt is too long')
      expect(info.round).toBe(1)
      history.splice(0, history.length, userText('SUMMARY'))
      return true
    })
    const beforeRound = vi.fn(async () => {})
    const res = await runTurn(
      baseDeps({
        stream,
        recoverRound,
        maxOverflowRetries: 1,
        beforeRound,
        emit: (f) => emitted.push(f),
        turnStats: stats,
      }),
      defaultFrameContext('sess-1'), history, userText('hi'), 'm1', new AbortController().signal,
    )
    expect(res).toMatchObject({ finalText: 'ok', numTurns: 1, isError: false })
    expect(recoverRound).toHaveBeenCalledTimes(1)
    // The recovery retry skips beforeRound so it cannot pressure-compact again.
    expect(beforeRound).toHaveBeenCalledTimes(1)
    expect(seenRequests).toHaveLength(2)
    expect(JSON.stringify(seenRequests[1])).toContain('SUMMARY')
    expect(JSON.stringify(seenRequests[1])).not.toContain('hi')
    expect(stats.rounds).toBe(1)
    expect(res.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
    expect(emitted.filter(isAssistant)).toHaveLength(1)
    expect(assistantOf(emitted).message.content).toEqual([{ type: 'text', text: 'ok' }])
  })

  it('caps consecutive recoveries, and a completed round resets the counter', async () => {
    const tool = probeTool()
    const errors: string[] = []
    let call = 0
    const stream = async function* () {
      const index = call++
      if (index === 0) throw new Error('overflow-1')
      if (index === 1) {
        for (const ev of [startStop, ...toolUseBlock(0, 't1', 'Probe', '{}'), deltaStop('tool_use')]) yield ev
        return
      }
      if (index === 2) throw new Error('overflow-2')
      for (const ev of [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')]) yield ev
    }
    const history: RequestMessage[] = []
    const recoverRound = vi.fn(async (err: unknown) => {
      errors.push((err as Error).message)
      history.splice(0, history.length, userText('SUMMARY'))
      return true
    })
    const res = await runTurn(
      baseDeps({ stream, tools: [tool], recoverRound, maxOverflowRetries: 1 }),
      defaultFrameContext('sess-1'), history, userText('hi'), 'm1', new AbortController().signal,
    )
    expect(res.finalText).toBe('done')
    expect(res.numTurns).toBe(2)
    expect(errors).toEqual(['overflow-1', 'overflow-2'])
    expect(recoverRound).toHaveBeenCalledTimes(2)

    // Cap: no successful round between failures → the second failure surfaces.
    let attempts = 0
    const alwaysThrows = async function* () {
      yield* [] as CanonicalEvent[]
      attempts++
      throw new Error(`overflow-${attempts}`)
    }
    const capRecover = vi.fn(async () => true)
    await expect(runTurn(
      baseDeps({ stream: alwaysThrows, recoverRound: capRecover, maxOverflowRetries: 1 }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )).rejects.toThrow('overflow-2')
    expect(capRecover).toHaveBeenCalledTimes(1)
    expect(attempts).toBe(2)
  })

  it('preserves the original error when recovery declines, throws, or is not allowed', async () => {
    const failStream = async function* () {
      yield* [] as CanonicalEvent[]
      throw new Error('original-request-error')
    }
    await expect(runTurn(
      baseDeps({ stream: failStream, recoverRound: async () => false, maxOverflowRetries: 1 }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )).rejects.toThrow('original-request-error')

    const throwingRecovery = vi.fn(async () => { throw new Error('recovery boom') })
    await expect(runTurn(
      baseDeps({ stream: failStream, recoverRound: throwingRecovery, maxOverflowRetries: 1 }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )).rejects.toThrow('original-request-error')
    expect(throwingRecovery).toHaveBeenCalledTimes(1)

    const notCalled = vi.fn(async () => true)
    await expect(runTurn(
      baseDeps({ stream: failStream, recoverRound: notCalled, maxOverflowRetries: 0 }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )).rejects.toThrow('original-request-error')
    expect(notCalled).not.toHaveBeenCalled()
  })

  it('never calls recoverRound after events were yielded or after an abort', async () => {
    const recover = vi.fn(async () => true)
    const yieldedThenThrow = async function* () {
      yield startStop
      throw new Error('late failure')
    }
    await expect(runTurn(
      baseDeps({ stream: yieldedThenThrow, recoverRound: recover, maxOverflowRetries: 1 }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )).rejects.toThrow('late failure')
    expect(recover).not.toHaveBeenCalled()

    const controller = new AbortController()
    const abortedStream = async function* () {
      yield* [] as CanonicalEvent[]
      controller.abort(new Error('stopped'))
      throw new Error('aborted stream failure')
    }
    await expect(runTurn(
      baseDeps({ stream: abortedStream, recoverRound: recover, maxOverflowRetries: 1 }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', controller.signal,
    )).rejects.toThrow('aborted stream failure')
    expect(recover).not.toHaveBeenCalled()
  })

  it('does not retry when the turn aborts while recoverRound is pending', async () => {
    const controller = new AbortController()
    const failed = async function* () {
      yield* [] as CanonicalEvent[]
      throw new Error('overflow')
    }
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const recoverRound = vi.fn(async () => { await gate; return true })
    const beforeRound = vi.fn(async () => {})
    const running = runTurn(
      baseDeps({ stream: failed, recoverRound, maxOverflowRetries: 1, beforeRound }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', controller.signal,
    )
    await vi.waitFor(() => expect(recoverRound).toHaveBeenCalledTimes(1))
    const assertion = expect(running).rejects.toThrow('overflow')
    controller.abort(new Error('stopped'))
    release()
    await assertion
    expect(beforeRound).toHaveBeenCalledTimes(1)
    expect(recoverRound).toHaveBeenCalledTimes(1)
  })
})

describe('runTurn — tool batch concurrency (DSH-style scheduler)', () => {
  /** A concurrency-safe tool whose body waits on a per-label gate. */
  function parallelTool(
    name: string,
    started: string[],
    gates: Record<string, ReturnType<typeof deferred<string>>>,
  ): ToolDef<{ label: string }> {
    return {
      name,
      description: 'd',
      guidance: 'g',
      promptOrder: 1,
      schema: {},
      isConcurrencySafe: () => true,
      async run(input) {
        started.push(input.label)
        return { text: await gates[input.label]!.promise }
      },
    }
  }

  it('runs concurrency-safe calls of one round in parallel and commits results in model order', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Slow', '{"label":"a"}'), ...toolUseBlock(1, 't2', 'Slow', '{"label":"b"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const gates = { a: deferred<string>(), b: deferred<string>() }
    const started: string[] = []
    const emitted: NativeLoopFrame[] = []
    const history: RequestMessage[] = []
    const running = runTurn(
      baseDeps({ stream: s.stream.bind(s), tools: [parallelTool('Slow', started, gates)], emit: (f) => emitted.push(f) }),
      defaultFrameContext('sess-1'), history, userText('hi'), 'm1', new AbortController().signal,
    )
    // Both tool bodies start before either settles.
    await vi.waitFor(() => expect(started).toEqual(['a', 'b']))
    // The later call settles first: nothing commits until the earlier one settles.
    gates.b.resolve('B')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(toolResultsOf(emitted)).toHaveLength(0)
    gates.a.resolve('A')
    const res = await running
    expect(res.finalText).toBe('done')
    const results = toolResultsOf(emitted)
    expect(results.map((r) => r.toolCallId)).toEqual(['t1', 't2'])
    expect(results.map((r) => (r.content[0] as { text: string }).text)).toEqual(['A', 'B'])
    expect(history.filter((m) => m.role === 'tool')).toHaveLength(2)
    // The next request carries the tool_result blocks in model order.
    expect(wireToolResults(s.calls[1]).map((r) => r.tool_use_id)).toEqual(['t1', 't2'])
  })

  it('keeps an exclusive call as a barrier between parallel calls', async () => {
    const gates = {
      Read: deferred<string>(),
      Grep: deferred<string>(),
      Write: deferred<string>(),
      Glob: deferred<string>(),
    }
    const started: string[] = []
    const exclusive: ToolDef<{ label: string }> = {
      name: 'Write',
      description: 'd',
      guidance: 'g',
      promptOrder: 1,
      schema: {},
      async run(input) {
        started.push(input.label)
        return { text: await gates[input.label as keyof typeof gates].promise }
      },
    }
    const s = scriptedStreamer([
      [
        startStop,
        ...toolUseBlock(0, 't1', 'Read', '{"label":"Read"}'),
        ...toolUseBlock(1, 't2', 'Grep', '{"label":"Grep"}'),
        ...toolUseBlock(2, 't3', 'Write', '{"label":"Write"}'),
        ...toolUseBlock(3, 't4', 'Glob', '{"label":"Glob"}'),
        deltaStop('tool_use'),
      ],
      [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    const running = runTurn(
      baseDeps({
        stream: s.stream.bind(s),
        tools: [
          parallelTool('Read', started, gates),
          parallelTool('Grep', started, gates),
          exclusive,
          parallelTool('Glob', started, gates),
        ],
        emit: (f) => emitted.push(f),
      }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    await vi.waitFor(() => expect(started).toEqual(['Read', 'Grep']))
    // The exclusive call waits for the whole parallel pool, even after Grep settles.
    gates.Grep.resolve('g')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(started).toEqual(['Read', 'Grep'])
    gates.Read.resolve('r')
    await vi.waitFor(() => expect(started).toEqual(['Read', 'Grep', 'Write']))
    await new Promise((resolve) => setTimeout(resolve, 0))
    // The call after the barrier waits for the exclusive call to settle.
    expect(started).toEqual(['Read', 'Grep', 'Write'])
    gates.Write.resolve('w')
    await vi.waitFor(() => expect(started).toEqual(['Read', 'Grep', 'Write', 'Glob']))
    gates.Glob.resolve('g2')
    await running
    expect(toolResultsOf(emitted).map((r) => r.toolCallId)).toEqual(['t1', 't2', 't3', 't4'])
  })

  it('asks permission for parallel calls sequentially in model order, then runs them together', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Slow', '{"label":"a"}'), ...toolUseBlock(1, 't2', 'Slow', '{"label":"b"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const gates = { a: deferred<string>(), b: deferred<string>() }
    const started: string[] = []
    const permOrder: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const emitted: NativeLoopFrame[] = []
    const requestPermission = async (_name: string, input: Record<string, unknown>, _id: string, _sig: AbortSignal) => {
      const label = String(input.label)
      permOrder.push(label)
      if (label === 'a') await firstGate
      return { allowed: true, input }
    }
    const running = runTurn(
      baseDeps({
        stream: s.stream.bind(s),
        tools: [parallelTool('Slow', started, gates)],
        emit: (f) => emitted.push(f),
        requestPermission,
      }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    await vi.waitFor(() => expect(permOrder).toEqual(['a']))
    expect(started).toEqual([])
    releaseFirst()
    await vi.waitFor(() => expect(permOrder).toEqual(['a', 'b']))
    await vi.waitFor(() => expect(started).toEqual(['a', 'b']))
    gates.a.resolve('A')
    gates.b.resolve('B')
    await running
    expect(toolResultsOf(emitted).map((r) => r.toolCallId)).toEqual(['t1', 't2'])
  })

  it('keeps a parallel sibling running when one call is denied', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Slow', '{"label":"a"}'), ...toolUseBlock(1, 't2', 'Slow', '{"label":"b"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const gates = { a: deferred<string>(), b: deferred<string>() }
    const started: string[] = []
    const emitted: NativeLoopFrame[] = []
    const requestPermission = async (_name: string, input: Record<string, unknown>) =>
      input.label === 'b'
        ? { allowed: false, input, message: 'nope' }
        : { allowed: true, input }
    const running = runTurn(
      baseDeps({
        stream: s.stream.bind(s),
        tools: [parallelTool('Slow', started, gates)],
        emit: (f) => emitted.push(f),
        requestPermission,
      }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    await vi.waitFor(() => expect(started).toEqual(['a']))
    gates.a.resolve('A')
    await running
    const results = toolResultsOf(emitted)
    expect(results.map((r) => [r.toolCallId, r.isError])).toEqual([['t1', false], ['t2', true]])
  })

  it('stops the batch after a permission interrupt and answers every tool_use', async () => {
    const s = scriptedStreamer([
      [
        startStop,
        ...toolUseBlock(0, 't1', 'Slow', '{"label":"a"}'),
        ...toolUseBlock(1, 't2', 'Slow', '{"label":"b"}'),
        ...toolUseBlock(2, 't3', 'Slow', '{"label":"c"}'),
        deltaStop('tool_use'),
      ],
    ])
    const gates = { a: deferred<string>(), b: deferred<string>() }
    const started: string[] = []
    const emitted: NativeLoopFrame[] = []
    const requestPermission = async (_name: string, input: Record<string, unknown>) =>
      input.label === 'b'
        ? { allowed: false, input, message: 'stop now', interrupt: true }
        : { allowed: true, input }
    const running = runTurn(
      baseDeps({
        stream: s.stream.bind(s),
        tools: [parallelTool('Slow', started, gates)],
        emit: (f) => emitted.push(f),
        requestPermission,
      }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    await vi.waitFor(() => expect(started).toEqual(['a']))
    gates.a.resolve('A')
    const res = await running
    expect(res.isError).toBe(true)
    const results = toolResultsOf(emitted)
    expect(results.map((r) => r.toolCallId)).toEqual(['t1', 't2', 't3'])
    expect(results.map((r) => r.isError)).toEqual([false, true, true])
    // The call after the interrupting denial never starts.
    expect(started).toEqual(['a'])
  })

  it('aborts in-flight parallel calls and synthesizes the unstarted ones', async () => {
    const ac = new AbortController()
    const gates = { a: deferred<string>(), b: deferred<string>(), c: deferred<string>() }
    const started: string[] = []
    const s = scriptedStreamer([
      [
        startStop,
        ...toolUseBlock(0, 't1', 'Slow', '{"label":"a"}'),
        ...toolUseBlock(1, 't2', 'Slow', '{"label":"b"}'),
        ...toolUseBlock(2, 't3', 'Slow', '{"label":"c"}'),
        deltaStop('tool_use'),
      ],
      [startStop, ...textBlock(0, 'after'), deltaStop('end_turn')],
    ])
    const emitted: NativeLoopFrame[] = []
    const running = runTurn(
      baseDeps({
        stream: s.stream.bind(s),
        tools: [parallelTool('Slow', started, gates)],
        emit: (f) => emitted.push(f),
        maxParallelToolCalls: 2,
      }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', ac.signal,
    )
    await vi.waitFor(() => expect(started).toEqual(['a', 'b']))
    ac.abort()
    // Settle out of order: results still commit in model order.
    gates.b.resolve('B')
    gates.a.resolve('A')
    await running
    const results = toolResultsOf(emitted)
    expect(results.map((r) => r.toolCallId)).toEqual(['t1', 't2', 't3'])
    expect(results.map((r) => r.isError)).toEqual([false, false, true])
    expect((results[2].content[0] as { text: string }).text).toBe('aborted')
    expect(started).toEqual(['a', 'b'])
  })

  it('flattens hook feedback in model order when parallel calls settle out of order', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Slow', '{"label":"a"}'), ...toolUseBlock(1, 't2', 'Slow', '{"label":"b"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const gates = { a: deferred<string>(), b: deferred<string>() }
    const started: string[] = []
    const emitted: NativeLoopFrame[] = []
    const history: RequestMessage[] = []
    const dispatchHook = async (event: string, input: Record<string, unknown>) => {
      const label = (input.tool_input as { label?: string } | undefined)?.label ?? ''
      return { action: 'continue' as const, additionalContext: [`${event}:${label}`] }
    }
    const running = runTurn(
      baseDeps({
        stream: s.stream.bind(s),
        tools: [parallelTool('Slow', started, gates)],
        emit: (f) => emitted.push(f),
        dispatchHook,
      }),
      defaultFrameContext('sess-1'), history, userText('hi'), 'm1', new AbortController().signal,
    )
    await vi.waitFor(() => expect(started).toEqual(['a', 'b']))
    gates.b.resolve('B')
    await new Promise((resolve) => setTimeout(resolve, 0))
    gates.a.resolve('A')
    await running
    const hookMessages = history.filter((m) => m.role === 'user' && JSON.stringify(m.content).includes('PreToolUse:'))
    expect(hookMessages).toHaveLength(1)
    expect((hookMessages[0]!.content[0] as { text: string }).text).toBe(
      ['PreToolUse:a', 'PostToolUse:a', 'PreToolUse:b', 'PostToolUse:b'].join('\n'),
    )
  })

  it('serializes by model order when maxParallelToolCalls is 1', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Slow', '{"label":"a"}'), ...toolUseBlock(1, 't2', 'Slow', '{"label":"b"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const gates = { a: deferred<string>(), b: deferred<string>() }
    const started: string[] = []
    const emitted: NativeLoopFrame[] = []
    const running = runTurn(
      baseDeps({
        stream: s.stream.bind(s),
        tools: [parallelTool('Slow', started, gates)],
        emit: (f) => emitted.push(f),
        maxParallelToolCalls: 1,
      }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )
    await vi.waitFor(() => expect(started).toEqual(['a']))
    gates.a.resolve('A')
    await vi.waitFor(() => expect(started).toEqual(['a', 'b']))
    gates.b.resolve('B')
    await running
    expect(toolResultsOf(emitted).map((r) => r.toolCallId)).toEqual(['t1', 't2'])
  })

  it('rejects a non-positive maxParallelToolCalls', async () => {
    const stream = async function* (): AsyncIterable<CanonicalEvent> { /* never reached */ }
    await expect(runTurn(
      baseDeps({ stream, maxParallelToolCalls: 0 }),
      defaultFrameContext('sess-1'), [], userText('hi'), 'm1', new AbortController().signal,
    )).rejects.toThrow('maxParallelToolCalls must be a positive integer')
  })
})
