import { describe, expect, it, vi } from 'vitest'
import { NativePromptSuggestionService, type PromptSuggestionHost } from './prompt-suggestion-service.js'
import type { NativeStreamRequest } from './wire/protocol.js'
import type { CanonicalEvent } from './canonical.js'
import type { NativeCoreFrame } from './vocabulary/live-frame.js'
import type { RequestMessage } from './vocabulary/message.js'
import type { TurnResult } from './loop.js'

const user = (text: string): RequestMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
} as unknown as RequestMessage)
const assistant = (text: string): RequestMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
} as unknown as RequestMessage)

function makeHost(overrides: Partial<PromptSuggestionHost> = {}): PromptSuggestionHost {
  return {
    id: 's1',
    enabled: true,
    currentModel: () => 'claude-sonnet-4-5',
    assistantCount: () => 2,
    lastAssistantMessage: () => assistant('done'),
    lastRoundUsage: () => ({ inputTokens: 120, outputTokens: 7, cacheReadTokens: 4096 }),
    isSessionAborted: () => false,
    uuid: () => 'frame-uuid',
    pushOutput: vi.fn(),
    recordAuxUsage: vi.fn(),
    runFork: async function* () {},
    ...overrides,
  }
}

const request = (): NativeStreamRequest => ({
  model: 'claude-sonnet-4-5',
  system: 'sys',
  tools: [],
  messages: [user('hi'), assistant('done')],
  signal: new AbortController().signal,
})

const successTurn = (text: string): CanonicalEvent[] => [
  { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
  { kind: 'block_start', index: 0, block: { type: 'text' } },
  { kind: 'block_delta', index: 0, delta: { type: 'text', text } },
  { kind: 'block_end', index: 0 },
  { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 2 } },
]

const turnResult: TurnResult = {
  usage: { inputTokens: 120, outputTokens: 7 },
  numTurns: 1,
  finalText: 'done',
  isError: false,
  reason: 'completed',
  maxTokens: false,
}

describe('NativePromptSuggestionService', () => {
  it('captures a shallow snapshot, runs one fork and emits the suggestion frame + aux usage', async () => {
    const pushed: NativeCoreFrame[] = []
    const recordAuxUsage = vi.fn()
    const runFork = vi.fn((_req: NativeStreamRequest) => (async function* () {
      yield* successTurn('run the tests')
    })())
    const host = makeHost({
      pushOutput: (frame) => pushed.push(frame),
      recordAuxUsage,
      runFork,
    })
    const service = new NativePromptSuggestionService(host)
    const req = request()
    service.captureSnapshot(req)
    expect((service as unknown as { snapshot: { messages: RequestMessage[] } }).snapshot.messages)
      .not.toBe(req.messages)

    await service.maybeSuggestPrompt(turnResult)
    await vi.waitFor(() => expect(pushed).toHaveLength(1))
    expect(runFork).toHaveBeenCalledTimes(1)
    const forkReq = runFork.mock.calls[0][0] as NativeStreamRequest
    expect(forkReq.model).toBe('claude-sonnet-4-5')
    expect(forkReq.messages).toHaveLength(2)
    expect(forkReq.appendMessages?.[0]).toEqual(assistant('done'))
    expect(forkReq.thinking).toEqual({ type: 'disabled' })
    expect(pushed[0]).toMatchObject({
      type: 'prompt/suggestion',
      suggestion: 'run the tests',
      sessionId: 's1',
      uuid: 'frame-uuid',
      parentToolUseId: null,
    })
    expect(recordAuxUsage).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokens: 10, outputTokens: 2 }),
      'claude-sonnet-4-5',
    )
    await vi.waitFor(() =>
      expect((service as unknown as { inFlight: Promise<void> | null }).inFlight).toBeNull())
  })

  it('suppresses the fork when the gate rejects (disabled or error turn)', async () => {
    const runFork = vi.fn(async function* () {})
    const disabled = new NativePromptSuggestionService(makeHost({ enabled: false, runFork }))
    disabled.captureSnapshot(request())
    await disabled.maybeSuggestPrompt(turnResult)
    expect(runFork).not.toHaveBeenCalled()

    const service = new NativePromptSuggestionService(makeHost({ runFork }))
    service.captureSnapshot(request())
    await service.maybeSuggestPrompt({ ...turnResult, isError: true })
    expect(runFork).not.toHaveBeenCalled()
  })

  it('aborts an in-flight fork on abort() and settles on destroy()', async () => {
    let forkStarted = false
    let aborted = false
    const runFork = vi.fn((req: NativeStreamRequest) =>
      (async function* () {
        forkStarted = true
        await new Promise<never>((_resolve, reject) => {
          req.signal.addEventListener('abort', () => {
            aborted = true
            reject(new Error('aborted'))
          }, { once: true })
        })
        yield {} as CanonicalEvent
      })(),
    )
    const pushed = vi.fn()
    const service = new NativePromptSuggestionService(makeHost({ runFork, pushOutput: pushed }))
    service.captureSnapshot(request())
    await service.maybeSuggestPrompt(turnResult)
    await vi.waitFor(() => expect(forkStarted).toBe(true))

    await service.destroy()
    expect(aborted).toBe(true)
    expect(pushed).not.toHaveBeenCalled()
    await vi.waitFor(() =>
      expect((service as unknown as { inFlight: Promise<void> | null }).inFlight).toBeNull())
  })

  it('abort() cancels a previous fork before starting a newer one', async () => {
    const signals: AbortSignal[] = []
    const pushed: NativeCoreFrame[] = []
    const runFork = vi.fn((req: NativeStreamRequest) =>
      (async function* () {
        signals.push(req.signal)
        await new Promise<never>((_resolve, reject) => {
          if (req.signal.aborted) reject(new Error('aborted'))
          else req.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
        yield {} as CanonicalEvent
      })(),
    )
    const service = new NativePromptSuggestionService(makeHost({ runFork, pushOutput: (f) => pushed.push(f) }))
    service.captureSnapshot(request())
    await service.maybeSuggestPrompt(turnResult)
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    service.abort()
    expect(signals[0].aborted).toBe(true)
    expect(pushed).toHaveLength(0)
  })
})
