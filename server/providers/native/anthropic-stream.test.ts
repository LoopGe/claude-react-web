import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildRequestBody, FAST_MODE_BETA, streamAnthropicMessages, type RequestThinking, type StreamRequest } from './anthropic-stream.js'
import { apiHttpError, MAX_API_RETRIES } from '../../retry.js'
import type { ModelCapabilities } from '../../../shared/model-capability.js'

/** A resolved capability set. Tests state the DECLARED facts explicitly: the
 *  builder must never look at `model` to decide what to send. */
const caps = (over: Partial<ModelCapabilities> = {}): ModelCapabilities => ({
  thinking: false,
  reasoning: { efforts: [] },
  fastMode: false,
  source: 'default',
  ...over,
})

const levels = (ids: readonly ('low' | 'medium' | 'high' | 'xhigh' | 'max')[], defaultEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max') => ({
  efforts: ids.map(id => ({ id, name: id[0]!.toUpperCase() + id.slice(1), wire: id })),
  ...(defaultEffort === undefined ? {} : { defaultEffort }),
})

const baseReq: StreamRequest = {
  baseUrl: 'https://api.example.com',
  authToken: 'tok',
  model: 'claude-sonnet-4-5',
  capabilities: caps({ thinking: true }),
  system: 'sys',
  tools: [],
  messages: [{ role: 'user', content: 'hi' }],
  maxTokens: 1024,
  signal: new AbortController().signal,
}

function sseResponse(events: string[]): Response {
  const body = new ReadableStream({
    start(c) {
      const enc = new TextEncoder()
      for (const e of events) c.enqueue(enc.encode(e))
      c.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** A 200 response whose body hands out `events` one per pull, THEN errors the
 *  stream with `err` — the undici mid-stream drop (`TypeError: terminated`
 *  when a remote closes a started TLS response). Pull-based on purpose:
 *  `controller.error()` discards a synchronously-enqueued buffer, so the
 *  chunks must be delivered to reads before the error, exactly as a stream that
 *  already started and then died. */
function sseResponseDrop(events: string[], err: Error): Response {
  const enc = new TextEncoder()
  let i = 0
  const body = new ReadableStream({
    pull(c) {
      if (i < events.length) {
        c.enqueue(enc.encode(events[i++]))
        return
      }
      c.error(err)
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

afterEach(() => vi.unstubAllGlobals())

describe('streamAnthropicMessages translation', () => {
  it('translates raw Anthropic SSE into canonical events, carrying raw', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    ))
    const out = []
    for await (const ev of streamAnthropicMessages(baseReq, async () => {})) out.push(ev)
    expect(out).toEqual([
      { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 }, raw: { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      { kind: 'block_start', index: 0, block: { type: 'text' }, raw: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { kind: 'block_delta', index: 0, delta: { type: 'text', text: 'hi' }, raw: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } } },
      { kind: 'block_end', index: 0, raw: { type: 'content_block_stop', index: 0 } },
      { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 }, raw: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } } },
      // message_stop maps to nothing — message_end already closed the message
    ])
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe('https://api.example.com/v1/messages')
  })

  it('translates thinking text and its signature_delta as separate canonical events', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse([
        MS,
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-1"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        MDELTA,
      ]),
    ))
    const out = []
    for await (const ev of streamAnthropicMessages(baseReq, async () => {})) out.push(ev)
    expect(out).toEqual([
      { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 }, raw: { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      { kind: 'block_start', index: 0, block: { type: 'thinking' }, raw: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
      { kind: 'block_delta', index: 0, delta: { type: 'thinking', thinking: 'hmm' }, raw: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } } },
      { kind: 'block_delta', index: 0, delta: { type: 'signature', signature: 'sig-1' }, raw: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } } },
      { kind: 'block_end', index: 0, raw: { type: 'content_block_stop', index: 0 } },
      { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 }, raw: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } } },
    ])
  })

  it('coalesces same-chunk adjacent deltas into one canonical delta', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseSingleChunk(
      MS
      + CBS
      + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hel"}}\n\n'
      + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}\n\n'
      + CBE
      + MDELTA,
    )))
    const out = []
    for await (const ev of streamAnthropicMessages(baseReq, async () => {})) out.push(ev)
    expect(out).toEqual([
      { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 }, raw: { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      { kind: 'block_start', index: 0, block: { type: 'text' }, raw: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { kind: 'block_delta', index: 0, delta: { type: 'text', text: 'hello' }, raw: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } } },
      { kind: 'block_end', index: 0, raw: { type: 'content_block_stop', index: 0 } },
      { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 }, raw: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } } },
    ])
  })

  it('carries redacted_thinking data at block start', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse([
        MS,
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"ENCRYPTED"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        MDELTA,
      ]),
    ))
    const out = []
    for await (const ev of streamAnthropicMessages(baseReq, async () => {})) out.push(ev)
    expect(out).toEqual([
      { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 }, raw: { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      { kind: 'block_start', index: 1, block: { type: 'redacted_thinking', data: 'ENCRYPTED' }, raw: { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'ENCRYPTED' } } },
      { kind: 'block_end', index: 1, raw: { type: 'content_block_stop', index: 1 } },
      { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 }, raw: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } } },
    ])
  })

  it('translates tool_use blocks with input_json_delta', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse([
        MS,
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"Bash","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        MDELTA,
      ]),
    ))
    const out = []
    for await (const ev of streamAnthropicMessages(baseReq, async () => {})) out.push(ev)
    expect(out).toEqual([
      { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 }, raw: { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      { kind: 'block_start', index: 1, block: { type: 'tool_use', id: 't1', name: 'Bash' }, raw: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'Bash', input: {} } } },
      { kind: 'block_delta', index: 1, delta: { type: 'tool_input', json: '{"command":' }, raw: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":' } } },
      { kind: 'block_end', index: 1, raw: { type: 'content_block_stop', index: 1 } },
      { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 }, raw: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } } },
    ])
  })
})

describe('buildRequestBody', () => {
  it('adds cache_control breakpoints without mutating the caller objects', async () => {
    const tools = [{ name: 'Read', description: 'r', input_schema: {} }, { name: 'Bash', description: 'b', input_schema: {} }]
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    ]
    const req = { ...baseReq, system: 'SYS', tools, messages }
    const body = buildRequestBody(req) as {
      system: Array<{ type: string; text: string; cache_control?: unknown }>
      tools: Array<{ name: string; cache_control?: unknown }>
      messages: Array<{ content: Array<{ type: string; cache_control?: unknown }> }>
    }
    expect(body.system).toEqual([{ type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } }])
    expect(body.tools[0].cache_control).toBeUndefined()
    expect(body.tools[1].cache_control).toEqual({ type: 'ephemeral' })
    expect(body.messages[1].content[0].cache_control).toEqual({ type: 'ephemeral' })
    // The loop's objects are untouched.
    expect(tools[1]).not.toHaveProperty('cache_control')
    expect(messages[1].content[0]).not.toHaveProperty('cache_control')
  })

  it('converts a string-content last message into a cached text block', () => {
    const body = buildRequestBody({ ...baseReq, system: '', messages: [{ role: 'user', content: 'hello' }] }) as {
      system: unknown
      messages: Array<{ content: Array<{ type: string; text: string; cache_control?: unknown }> }>
    }
    expect(body.system).toBe('')
    expect(body.messages[0].content).toEqual([{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }])
  })
})

describe('buildRequestBody appendMessages', () => {
  // The suggestion fork sends the cached parent prefix plus the turn's final
  // assistant response and a SUGGESTION MODE user prompt. The appended tail
  // must never carry a cache breakpoint — a breakpoint there would cache-write
  // ephemeral suggestion content at 1.25x cost (skipCacheWrite equivalent).
  const forkTail = () => [
    { role: 'assistant', content: [{ type: 'text', text: 'done' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file: 'x' } }] },
    { role: 'user', content: 'SUGGESTION MODE: predict the next prompt' },
  ]

  it('appends the fork tail after the prefix breakpoint, with no cache_control on it', () => {
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'do the thing' }] }]
    const appendMessages = forkTail()
    const body = buildRequestBody({ ...baseReq, messages, appendMessages }) as {
      messages: Array<{ role: string; content: unknown }>
    }
    expect(body.messages).toHaveLength(3)
    // The prefix's last message keeps its breakpoint on its last block.
    const prefixBlocks = body.messages[0].content as Array<Record<string, unknown>>
    expect(prefixBlocks[prefixBlocks.length - 1].cache_control).toEqual({ type: 'ephemeral' })
    // The appended messages match the input verbatim.
    expect(body.messages[1]).toEqual(appendMessages[0])
    expect(body.messages[2]).toEqual(appendMessages[1])
    // No cache_control anywhere in the appended tail (any block, any depth).
    expect(JSON.stringify(body.messages.slice(1))).not.toContain('cache_control')
    // The caller's arrays are untouched — the loop reuses history across turns.
    expect(messages).toHaveLength(1)
    expect(appendMessages).toHaveLength(2)
    expect((messages[0].content as Array<Record<string, unknown>>)[0]).not.toHaveProperty('cache_control')
    expect((appendMessages[0].content as Array<Record<string, unknown>>)[0]).not.toHaveProperty('cache_control')
    expect((appendMessages[0].content as Array<Record<string, unknown>>)[1]).not.toHaveProperty('cache_control')
  })

  it('makes appendMessages the whole body when the prefix is empty', () => {
    const appendMessages = forkTail()
    const body = buildRequestBody({ ...baseReq, messages: [], appendMessages }) as { messages: unknown[] }
    expect(body.messages).toHaveLength(2)
    expect(body.messages[0]).toEqual(appendMessages[0])
    expect(body.messages[1]).toEqual(appendMessages[1])
    expect(JSON.stringify(body.messages)).not.toContain('cache_control')
    expect(appendMessages).toHaveLength(2)
  })

  it('without appendMessages the body matches the current contract (regression)', () => {
    const messages = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    ]
    const body = buildRequestBody({ ...baseReq, messages }) as {
      messages: Array<{ role: string; content: unknown }>
    }
    expect(body.messages).toHaveLength(2)
    expect(body.messages[0]).toEqual({ role: 'user', content: 'hi' })
    const lastBlocks = body.messages[1].content as Array<Record<string, unknown>>
    expect(lastBlocks[0].cache_control).toEqual({ type: 'ephemeral' })
    // An empty append list is a no-op — identical to omitting the field.
    expect(buildRequestBody({ ...baseReq, messages, appendMessages: [] })).toEqual(body)
  })
})

describe('buildRequestBody thinking', () => {
  const bodyWithThinking = (
    thinking: RequestThinking,
    opts: { maxTokens?: number; display?: 'summarized' | 'omitted' | 'highlights' } = {},
  ): { thinking?: unknown } =>
    buildRequestBody({ ...baseReq, maxTokens: opts.maxTokens ?? 16384, thinking, thinkingDisplay: opts.display })

  it('emits the snake_case adaptive / enabled / disabled wire forms', () => {
    expect(bodyWithThinking({ type: 'adaptive' }).thinking).toEqual({ type: 'adaptive' })
    expect(bodyWithThinking({ type: 'disabled' }).thinking).toEqual({ type: 'disabled' })
    expect(bodyWithThinking({ type: 'enabled', budgetTokens: 4096 }).thinking).toEqual({
      type: 'enabled',
      budget_tokens: 4096,
    })
  })

  it('omits the field when no thinking config is present', () => {
    const body = buildRequestBody({ ...baseReq, maxTokens: 16384 })
    expect(body).not.toHaveProperty('thinking')
  })

  it('emits thinking only when the route declared it', () => {
    const thinking = { type: 'enabled', budgetTokens: 4096 } as const
    // The id is deliberately one the old keyword table never matched: the gate
    // reads the declared fact, so a declared gateway route is reachable.
    const declared = (over: Partial<ModelCapabilities>) =>
      buildRequestBody({
        ...baseReq,
        model: 'ppio/pa/qwen4-max',
        maxTokens: 16384,
        thinking,
        capabilities: caps(over),
      }) as { thinking?: unknown }
    // An undeclared/non-thinking route omits the config entirely — the API
    // answers 400 for it, and a session switched there must keep working.
    expect(declared({ thinking: false })).not.toHaveProperty('thinking')
    expect(declared({ thinking: true }).thinking).toEqual({ type: 'enabled', budget_tokens: 4096 })
  })

  it('maps bare enabled (no budget) to adaptive — there is no bare-enabled wire form', () => {
    expect(bodyWithThinking({ type: 'enabled' }).thinking).toEqual({ type: 'adaptive' })
  })

  it('clamps budget_tokens to [1024, max_tokens - 1]', () => {
    expect(bodyWithThinking({ type: 'enabled', budgetTokens: 100 }).thinking).toEqual({
      type: 'enabled',
      budget_tokens: 1024,
    })
    expect(bodyWithThinking({ type: 'enabled', budgetTokens: 99_999 }).thinking).toEqual({
      type: 'enabled',
      budget_tokens: 16_383,
    })
  })

  it('clamps against a non-default max_tokens', () => {
    expect(bodyWithThinking({ type: 'enabled', budgetTokens: 99_999 }, { maxTokens: 4096 }).thinking).toEqual({
      type: 'enabled',
      budget_tokens: 4095,
    })
  })

  it('leaves the budget as-is when max_tokens <= 1024 (empty clamp range)', () => {
    expect(bodyWithThinking({ type: 'enabled', budgetTokens: 500 }, { maxTokens: 1024 }).thinking).toEqual({
      type: 'enabled',
      budget_tokens: 500,
    })
    expect(bodyWithThinking({ type: 'enabled', budgetTokens: 5000 }, { maxTokens: 1024 }).thinking).toEqual({
      type: 'enabled',
      budget_tokens: 5000,
    })
  })

  it("forwards the tracked display only for 'summarized' | 'omitted', never 'highlights'", () => {
    expect(bodyWithThinking({ type: 'adaptive' }, { display: 'summarized' }).thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
    })
    expect(bodyWithThinking({ type: 'enabled', budgetTokens: 4096 }, { display: 'omitted' }).thinking).toEqual({
      type: 'enabled',
      budget_tokens: 4096,
      display: 'omitted',
    })
    expect(bodyWithThinking({ type: 'adaptive' }, { display: 'highlights' }).thinking).toEqual({ type: 'adaptive' })
  })
})

describe('buildRequestBody effort and fast mode', () => {
  const wire = (overrides: Partial<StreamRequest>) =>
    buildRequestBody({ ...baseReq, model: 'claude-opus-4-8', ...overrides }) as {
      output_config?: unknown
      speed?: unknown
    }

  it('emits the declared wire value for an offered level', () => {
    const opus = caps({ reasoning: { ...levels(['low', 'medium', 'high', 'xhigh', 'max'], 'high'), efforts: [{ id: 'low', name: 'Low', wire: 'low' }, { id: 'high', name: 'High', wire: 'high' }, { id: 'xhigh', name: 'XHigh', wire: 'xhigh' }, { id: 'max', name: 'Max', wire: 'ultra' }] } })
    expect(wire({ effort: 'high', capabilities: opus }).output_config).toEqual({ effort: 'high' })
    expect(wire({ effort: 'max', capabilities: opus }).output_config).toEqual({ effort: 'ultra' })
  })

  it('materializes the model default and falls back to it for an unoffered request', () => {
    const sonnet = caps({ reasoning: levels(['low', 'medium', 'high', 'max'], 'high') })
    expect(wire({ capabilities: sonnet }).output_config).toEqual({ effort: 'high' })
    expect(wire({ effort: 'xhigh', capabilities: sonnet }).output_config).toEqual({ effort: 'high' })
    // No effort support at all (undeclared route): every level is omitted.
    expect(wire({ effort: 'high', capabilities: caps() })).not.toHaveProperty('output_config')
  })

  it('omits both fields when no intent is configured', () => {
    const body = wire({ capabilities: caps({ reasoning: levels(['high']), fastMode: true }) })
    expect(body).not.toHaveProperty('output_config')
    expect(body).not.toHaveProperty('speed')
  })

  it('emits speed: fast only when the route declared fast mode', () => {
    expect(wire({ fastMode: true, capabilities: caps({ fastMode: true }) }).speed).toBe('fast')
    expect(wire({ fastMode: false, capabilities: caps({ fastMode: true }) })).not.toHaveProperty('speed')
    expect(wire({ fastMode: true, capabilities: caps({ fastMode: false }) })).not.toHaveProperty('speed')
  })
})

describe('streamAnthropicMessages fast mode header', () => {
  it('adds the fast-mode beta header only when the model can serve fast mode', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse(FULL)))
    const sent = async (overrides: Partial<StreamRequest>): Promise<{ headers: Record<string, string>; body: string }> => {
      vi.mocked(fetch).mockClear()
      for await (const _ of streamAnthropicMessages({ ...baseReq, model: 'claude-opus-4-8', ...overrides }, async () => {})) {
        /* drain */
      }
      return vi.mocked(fetch).mock.calls[0][1] as { headers: Record<string, string>; body: string }
    }

    // Enabled on a capable route: header + speed.
    const fast = await sent({ fastMode: true, capabilities: caps({ fastMode: true }) })
    expect(fast.headers['anthropic-beta']).toBe(FAST_MODE_BETA)
    expect(JSON.parse(fast.body)).toMatchObject({ speed: 'fast' })

    // Explicitly disabled and absent intent: neither the header nor speed.
    for (const fastMode of [false, undefined]) {
      const off = await sent({ fastMode, capabilities: caps({ fastMode: true }) })
      expect(off.headers['anthropic-beta']).toBeUndefined()
      expect(JSON.parse(off.body)).not.toHaveProperty('speed')
    }

    // Intent on, route without the declared capability: both are omitted
    // together, and the header follows the body — never half a fast request.
    const unsupported = await sent({ fastMode: true, capabilities: caps({ fastMode: false }) })
    expect(unsupported.headers['anthropic-beta']).toBeUndefined()
    expect(JSON.parse(unsupported.body)).not.toHaveProperty('speed')
  })
})

describe('streamAnthropicMessages retry', () => {
  it('retries a 429 honoring retry-after, then succeeds', async () => {
    const waits: number[] = []
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      call++
      if (call === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } })
      }
      return sseResponse(FULL)
    }))
    const onRetry = vi.fn(async (info: { delayMs: number }) => { waits.push(info.delayMs) })
    const out = []
    for await (const ev of streamAnthropicMessages(baseReq, onRetry)) out.push(ev)
    expect(out.map((ev) => ev.kind)).toEqual(['message_start', 'block_start', 'block_delta', 'block_end', 'message_end'])
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(waits[0]).toBe(2000)
  })

  it('throws after exhausting retries', async () => {
    vi.useFakeTimers()
    try {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 500 })))
      const iter = streamAnthropicMessages(baseReq, async () => {})[Symbol.asyncIterator]()
      const expectation = expect(iter.next()).rejects.toThrow(`Anthropic API 500`)
      // flush the retry backoff without really waiting
      for (let i = 0; i < MAX_API_RETRIES; i++) await vi.advanceTimersByTimeAsync(60_000)
      await expectation
      expect(vi.mocked(fetch)).toHaveBeenCalledTimes(MAX_API_RETRIES + 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry a 400', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('bad request', { status: 400 })))
    await expect(async () => {
      for await (const _ of streamAnthropicMessages(baseReq, async () => {})) { /* drain */ }
    }).rejects.toThrow('Anthropic API 400')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })

  it('apiHttpError marks 5xx retryable and 4xx not', () => {
    expect(apiHttpError('Anthropic API', 500, 'x').retryable).toBe(true)
    expect(apiHttpError('Anthropic API', 401, 'x').retryable).toBe(false)
    expect(apiHttpError('Anthropic API', 429, 'x').retryable).toBe(true)
  })
})

const MS = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n'
const CBS = 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
const CBD = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n'
const CBE = 'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n'
const MDELTA = 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n'
const FULL = [MS, CBS, CBD, CBE, MDELTA]

/** Build a response whose body arrives as one encoded SSE chunk. */
function sseSingleChunk(text: string): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text))
      c.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** Drive a fake-timer-paced stream consumer to completion, advancing the
 *  retry backoff between attempts. */
async function drain(gen: AsyncIterable<{ kind: string }>): Promise<string[]> {
  const out: string[] = []
  const done = (async () => { for await (const ev of gen) out.push(ev.kind) })()
  for (let i = 0; i < MAX_API_RETRIES + 3; i++) await vi.advanceTimersByTimeAsync(60_000)
  await done
  return out
}

describe('streamAnthropicMessages mid-stream drop', () => {
  afterEach(() => vi.useRealTimers())

  it('supportsRestart + events already yielded: yields a restart, then replays the round', async () => {
    vi.useFakeTimers()
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      call++
      if (call === 1) return sseResponseDrop([MS, CBS, CBD], new TypeError('terminated'))
      return sseResponse(FULL)
    }))
    const onRetry = vi.fn(async () => {})
    const out = await drain(streamAnthropicMessages({ ...baseReq, supportsRestart: true }, onRetry))
    // the partial round's message_start/block_start/block_delta, then the restart
    // marker, then the FULL replay — no duplicated tail from the dropped attempt
    expect(out).toEqual([
      'message_start', 'block_start', 'block_delta',
      'restart',
      'message_start', 'block_start', 'block_delta', 'block_end', 'message_end',
    ])
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
  })

  it('drop BEFORE any canonical event: retries transparently, no restart marker', async () => {
    vi.useFakeTimers()
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      call++
      if (call === 1) return sseResponseDrop([], new TypeError('terminated')) // errored before first line
      return sseResponse(FULL)
    }))
    const onRetry = vi.fn(async () => {})
    const out = await drain(streamAnthropicMessages({ ...baseReq, supportsRestart: true }, onRetry))
    expect(out).not.toContain('restart') // nothing was ever yielded to rewind
    expect(out).toEqual(['message_start', 'block_start', 'block_delta', 'block_end', 'message_end'])
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('transparency holds for a consumer that did NOT opt into restart (zero-yield case)', async () => {
    vi.useFakeTimers()
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      call++
      if (call === 1) return sseResponseDrop([], new TypeError('other side closed'))
      return sseResponse(FULL)
    }))
    const out = await drain(streamAnthropicMessages({ ...baseReq /* no supportsRestart */ }, async () => {}))
    expect(out).toEqual(['message_start', 'block_start', 'block_delta', 'block_end', 'message_end'])
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
  })

  it('events already yielded + NO supportsRestart: surfaces the drop (no retry) — today behavior', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponseDrop([MS], new TypeError('terminated'))))
    const onRetry = vi.fn(async () => {})
    await expect(async () => {
      for await (const _ of streamAnthropicMessages({ ...baseReq }, onRetry)) { /* drain */ }
    }).rejects.toThrow('terminated')
    expect(onRetry).not.toHaveBeenCalled()
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })

  it('aborted signal during a drop: never retries', async () => {
    const ac = new AbortController()
    ac.abort()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('aborted') }))
    const onRetry = vi.fn(async () => {})
    await expect(async () => {
      for await (const _ of streamAnthropicMessages({ ...baseReq, signal: ac.signal, supportsRestart: true }, onRetry)) { /* drain */ }
    }).rejects.toBeTruthy()
    expect(onRetry).not.toHaveBeenCalled()
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })

  it('caps retries at MAX_API_RETRIES on a persistently-dropping stream', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async () => sseResponseDrop([MS], new TypeError('terminated'))))
    const onRetry = vi.fn(async () => {})
    const done = (async () => {
      for await (const _ of streamAnthropicMessages({ ...baseReq, supportsRestart: true }, onRetry)) { /* drain */ }
    })()
    const assertion = expect(done).rejects.toThrow('terminated')
    for (let i = 0; i < MAX_API_RETRIES + 3; i++) await vi.advanceTimersByTimeAsync(60_000)
    await assertion
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(MAX_API_RETRIES + 1)
    expect(onRetry).toHaveBeenCalledTimes(MAX_API_RETRIES)
  })

  it('stops retrying once the wall-clock budget is spent', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async () => sseResponseDrop([MS], new TypeError('terminated'))))
    const onRetry = vi.fn(async () => {})
    // budget 0 → the very first mid-stream drop cannot retry (elapsed >= budget)
    await expect(async () => {
      for await (const _ of streamAnthropicMessages({ ...baseReq, supportsRestart: true, retryBudgetMs: 0 }, onRetry)) { /* drain */ }
    }).rejects.toThrow('terminated')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
    expect(onRetry).not.toHaveBeenCalled()
  })

  it('a non-network body error (bad SSE) is never treated as a drop', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponseDrop(['data: {not json}\n\n'], new Error('invalid sse data'))))
    await expect(async () => {
      for await (const _ of streamAnthropicMessages({ ...baseReq, supportsRestart: true }, async () => {})) { /* drain */ }
    }).rejects.toThrow('invalid sse data')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })
})

describe('streamAnthropicMessages attempt completion', () => {
  afterEach(() => vi.useRealTimers())

  // Success is "message_end observed", never "the body ended". A body that
  // closes cleanly with zero canonical events (a gateway stall it closed
  // itself, ping-only keepalives) used to settle as an EMPTY completed
  // assistant turn — the 2026-12-07 session that looked permanently stuck.

  it('a zero-event 200 stream is retried transparently, then completes', async () => {
    vi.useFakeTimers()
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      call++
      return call === 1 ? sseResponse([]) : sseResponse(FULL)
    }))
    const onRetry = vi.fn(async () => {})
    const out = await drain(streamAnthropicMessages(baseReq, onRetry))
    expect(out).toEqual(['message_start', 'block_start', 'block_delta', 'block_end', 'message_end'])
    expect(out).not.toContain('restart') // nothing was yielded, nothing to rewind
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
  })

  it('a ping-only stream is incomplete too', async () => {
    vi.useFakeTimers()
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () =>
      (++call === 1 ? sseResponse(['event: ping\ndata: {"type":"ping"}\n\n']) : sseResponse(FULL))))
    const out = await drain(streamAnthropicMessages(baseReq, async () => {}))
    expect(out).toEqual(['message_start', 'block_start', 'block_delta', 'block_end', 'message_end'])
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
  })

  it('a truncated body with supportsRestart yields restart, then replays the round', async () => {
    vi.useFakeTimers()
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () =>
      (++call === 1 ? sseResponse([MS, CBS, CBD]) : sseResponse(FULL))))
    const onRetry = vi.fn(async () => {})
    const out = await drain(streamAnthropicMessages({ ...baseReq, supportsRestart: true }, onRetry))
    expect(out).toEqual([
      'message_start', 'block_start', 'block_delta',
      'restart',
      'message_start', 'block_start', 'block_delta', 'block_end', 'message_end',
    ])
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
  })

  it('a truncated body WITHOUT supportsRestart surfaces the incomplete-stream error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([MS])))
    const onRetry = vi.fn(async () => {})
    await expect(async () => {
      for await (const _ of streamAnthropicMessages(baseReq, onRetry)) { /* drain */ }
    }).rejects.toThrow('Anthropic stream ended before message_end (1 SSE events received)')
    expect(onRetry).not.toHaveBeenCalled()
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })

  it('a persistently empty stream exhausts retries and throws — never an empty success', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([])))
    const onRetry = vi.fn(async () => {})
    const done = (async () => {
      for await (const _ of streamAnthropicMessages({ ...baseReq, supportsRestart: true }, onRetry)) { /* drain */ }
    })()
    const assertion = expect(done).rejects.toThrow('ended before message_end')
    for (let i = 0; i < MAX_API_RETRIES + 3; i++) await vi.advanceTimersByTimeAsync(60_000)
    await assertion
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(MAX_API_RETRIES + 1)
    expect(onRetry).toHaveBeenCalledTimes(MAX_API_RETRIES)
  })

  it('an overloaded_error stream event is retried, then completes', async () => {
    vi.useFakeTimers()
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () =>
      (++call === 1
        ? sseResponse(['event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n'])
        : sseResponse(FULL))))
    const onRetry = vi.fn(async () => {})
    const out = await drain(streamAnthropicMessages({ ...baseReq, supportsRestart: true }, onRetry))
    expect(out).toEqual(['message_start', 'block_start', 'block_delta', 'block_end', 'message_end'])
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
  })

  it('a non-retryable stream error (invalid_request_error) surfaces immediately', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse(['event: error\ndata: {"type":"error","error":{"type":"invalid_request_error","message":"bad"}}\n\n'])))
    const onRetry = vi.fn(async () => {})
    await expect(async () => {
      for await (const _ of streamAnthropicMessages(baseReq, onRetry)) { /* drain */ }
    }).rejects.toThrow('Anthropic stream error (invalid_request_error): bad')
    expect(onRetry).not.toHaveBeenCalled()
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })

  it('classifies a stream error by its declared retryability, not the drop string heuristic', async () => {
    // The payload text contains "network" — the drop matcher would call it a
    // transient drop; the declared error type must win.
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse(['event: error\ndata: {"type":"error","error":{"type":"invalid_request_error","message":"bad network config"}}\n\n'])))
    const onRetry = vi.fn(async () => {})
    await expect(async () => {
      for await (const _ of streamAnthropicMessages(baseReq, onRetry)) { /* drain */ }
    }).rejects.toThrow('Anthropic stream error (invalid_request_error): bad network config')
    expect(onRetry).not.toHaveBeenCalled()
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })

  it('an aborted signal during an empty stream never retries', async () => {
    const ac = new AbortController()
    ac.abort()
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([])))
    const onRetry = vi.fn(async () => {})
    await expect(async () => {
      for await (const _ of streamAnthropicMessages({ ...baseReq, signal: ac.signal, supportsRestart: true }, onRetry)) { /* drain */ }
    }).rejects.toThrow('ended before message_end')
    expect(onRetry).not.toHaveBeenCalled()
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })

  // message_end is the completion fact: once observed, a trailing transport
  // failure or trailing error event must not rewind/replay a finished round.
  it('a transport drop AFTER message_end does not rewind an already-complete round', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponseDrop(FULL, new TypeError('terminated'))))
    const onRetry = vi.fn(async () => {})
    const out = []
    for await (const ev of streamAnthropicMessages({ ...baseReq, supportsRestart: true }, onRetry)) out.push(ev)
    expect(out.map((ev) => ev.kind)).toEqual(['message_start', 'block_start', 'block_delta', 'block_end', 'message_end'])
    expect(onRetry).not.toHaveBeenCalled()
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })

  it('a retryable stream error AFTER message_end cannot undo the completed message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse([...FULL, 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"late"}}\n\n'])))
    const onRetry = vi.fn(async () => {})
    const out = []
    for await (const ev of streamAnthropicMessages({ ...baseReq, supportsRestart: true }, onRetry)) out.push(ev)
    expect(out.map((ev) => ev.kind)).toEqual(['message_start', 'block_start', 'block_delta', 'block_end', 'message_end'])
    expect(onRetry).not.toHaveBeenCalled()
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })

  it('a user stop after message_end still unwinds as an interrupt', async () => {
    const ac = new AbortController()
    vi.stubGlobal('fetch', vi.fn(async () => sseResponseDrop(FULL, new TypeError('terminated'))))
    const onRetry = vi.fn(async () => {})
    await expect(async () => {
      for await (const ev of streamAnthropicMessages({ ...baseReq, signal: ac.signal, supportsRestart: true }, onRetry)) {
        // The consumer stops between receiving message_end and the body's end.
        if (ev.kind === 'message_end') ac.abort()
      }
    }).rejects.toThrow()
    expect(onRetry).not.toHaveBeenCalled()
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })
})
