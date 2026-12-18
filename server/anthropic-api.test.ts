import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __setConfigForTest, config } from './config.js'
import { callAnthropicMessages, callAnthropicMessagesDetailed } from './anthropic-api.js'
import { MAX_API_RETRIES } from './retry.js'

// GLM / reasoning-style gateways (e.g. Volcengine Ark) return a `thinking`
// block BEFORE the text block in `content`. The extraction must skip
// non-text blocks instead of reading `content[0].text` — see the
// thinking-first fixture below, modeled on a real captured response.

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

describe('callAnthropicMessages', () => {
  const origConfig = { ...config }

  beforeEach(() => {
    __setConfigForTest({
      authToken: 'test-token',
      baseUrl: 'https://api.anthropic.com',
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    __setConfigForTest(origConfig)
  })

  const call = (extra: Partial<Parameters<typeof callAnthropicMessages>[0]> = {}) =>
    callAnthropicMessages({
      model: 'test-model',
      system: 'sys',
      userContent: 'hi',
      maxTokens: 100,
      temperature: 0,
      caller: 'recap',
      ...extra,
    })

  it('extracts text when a thinking block precedes the text block', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          content: [
            { type: 'thinking', thinking: 'reasoning here' },
            { type: 'text', text: 'Hello!' },
          ],
          stop_reason: 'end_turn',
        }),
      ),
    )
    await expect(call()).resolves.toBe('Hello!')
  })

  it('surfaces the JSON stop reason to callers that need it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          content: [{ type: 'text', text: 'partial' }],
          stop_reason: 'max_tokens',
        }),
      ),
    )
    const result = await callAnthropicMessagesDetailed({
      model: 'test-model',
      system: 'sys',
      userContent: 'hi',
      maxTokens: 100,
      temperature: 0,
      caller: 'compact-summary',
    })
    expect(result).toEqual({ text: 'partial', stopReason: 'max_tokens' })
  })

  it('passes an empty truncated answer to the detailed caller, not the text wrapper', async () => {
    // Thinking consumed the whole budget: there is no text, but the stop
    // reason is the fact a load-bearing caller needs to retry.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          content: [{ type: 'thinking', thinking: 'all budget spent' }],
          stop_reason: 'max_tokens',
        }),
      ),
    )
    const result = await callAnthropicMessagesDetailed({
      model: 'test-model',
      system: 'sys',
      userContent: 'hi',
      maxTokens: 100,
      temperature: 0,
      caller: 'compact-summary',
    })
    expect(result).toEqual({ text: '', stopReason: 'max_tokens' })
    // The text-only wrapper keeps its historical empty-response failure.
    await expect(call()).rejects.toThrow(/Empty response/)
  })

  it('returns only the FIRST text block (caller post-processing contract)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          content: [
            { type: 'text', text: 'part one' },
            { type: 'text', text: 'part two' },
          ],
        }),
      ),
    )
    await expect(call()).resolves.toBe('part one')
  })

  it('accepts a text block missing the type field (loose gateway)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ content: [{ text: 'no type field' }] })),
    )
    await expect(call()).resolves.toBe('no type field')
  })

  it('skips an empty text block and takes the first one with content', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          content: [
            { type: 'thinking', thinking: 'reasoning' },
            { type: 'text', text: '' },
            { type: 'text', text: 'real answer' },
          ],
        }),
      ),
    )
    await expect(call()).resolves.toBe('real answer')
  })

  it('still throws on truly empty content', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ content: [] })))
    await expect(call()).rejects.toThrow(/Empty response/)
  })

  it('still throws when content has no text blocks at all', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ content: [{ type: 'thinking', thinking: 'only reasoning' }] }),
      ),
    )
    await expect(call()).rejects.toThrow(/Empty response/)
  })

  it.each(['image', 'document'] as const)('uses streaming Messages for %s content and collects text deltas', async (kind) => {
    const encoder = new TextEncoder()
    const events = [
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"streamed "}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"summary"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) controller.enqueue(encoder.encode(event))
        controller.close()
      },
    })
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => ({ ok: true, status: 200, body }) as unknown as Response)
    vi.stubGlobal('fetch', fetchMock)

    const media = kind === 'image'
      ? { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }
      : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'aGVsbG8=' } }
    const result = await callAnthropicMessages({
      model: 'effective-model', system: 'sys',
      userContent: [{ type: 'text', text: 'compact this' }, media],
      maxTokens: 2048, temperature: 0, caller: 'compact-summary',
    })

    expect(result).toBe('streamed summary')
    const request = JSON.parse(fetchMock.mock.calls[0][1]?.body as string)
    expect(request.stream).toBe(true)
    expect(request.model).toBe('effective-model')
  })

  it('surfaces the streaming message_delta stop reason', async () => {
    const encoder = new TextEncoder()
    const events = [
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":7}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) controller.enqueue(encoder.encode(event))
        controller.close()
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, body }) as unknown as Response))
    const result = await callAnthropicMessagesDetailed({
      model: 'effective-model',
      system: 'sys',
      userContent: [{ type: 'text', text: 'compact' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }],
      maxTokens: 100,
      temperature: 0,
      caller: 'compact-summary',
    })
    expect(result).toEqual({ text: 'partial', stopReason: 'max_tokens' })
  })

  it('passes an empty truncated stream to the detailed caller', async () => {
    const encoder = new TextEncoder()
    const events = [
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":100}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) controller.enqueue(encoder.encode(event))
        controller.close()
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, body }) as unknown as Response))
    const result = await callAnthropicMessagesDetailed({
      model: 'effective-model',
      system: 'sys',
      userContent: [{ type: 'text', text: 'compact' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }],
      maxTokens: 100,
      temperature: 0,
      caller: 'compact-summary',
    })
    expect(result).toEqual({ text: '', stopReason: 'max_tokens' })
  })

  it('reports the JSON response usage to the auxiliary sink', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          content: [{ type: 'text', text: 'ok' }],
          usage: {
            input_tokens: 120,
            output_tokens: 30,
            cache_read_input_tokens: 4000,
            cache_creation_input_tokens: 500,
          },
        }),
      ),
    )
    const seen: Array<{ usage: unknown; model: string }> = []
    await callAnthropicMessages({
      model: 'test-model',
      system: 'sys',
      userContent: 'hi',
      maxTokens: 100,
      temperature: 0,
      caller: 'recap',
      onUsage: (usage, model) => seen.push({ usage, model }),
    })
    expect(seen).toEqual([{
      usage: {
        inputTokens: 120,
        outputTokens: 30,
        cacheReadInputTokens: 4000,
        cacheCreationInputTokens: 500,
      },
      model: 'test-model',
    }])
  })

  it('merges streaming message_start input/cache with message_delta output', async () => {
    const encoder = new TextEncoder()
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":80,"cache_read_input_tokens":9000}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) controller.enqueue(encoder.encode(event))
        controller.close()
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, body }) as unknown as Response))
    const seen: unknown[] = []
    await callAnthropicMessages({
      model: 'effective-model',
      system: 'sys',
      userContent: [{ type: 'text', text: 'compact' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }],
      maxTokens: 100,
      temperature: 0,
      caller: 'compact-summary',
      onUsage: (usage) => seen.push(usage),
    })
    expect(seen).toEqual([{
      inputTokens: 80,
      outputTokens: 12,
      cacheReadInputTokens: 9000,
    }])
  })

  it('reports usage already witnessed when a stream later times out', async () => {
    vi.useFakeTimers()
    try {
      const encoder = new TextEncoder()
      let controller!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c
          c.enqueue(encoder.encode(
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":77}}}\n\n',
          ))
        },
      })
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, body }) as unknown as Response))
      const seen: unknown[] = []
      const pending = callAnthropicMessages({
        model: 'effective-model',
        system: 'sys',
        userContent: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }],
        maxTokens: 100,
        temperature: 0,
        caller: 'compact-summary',
        onUsage: (usage) => seen.push(usage),
      })
      const rejection = expect(pending).rejects.toThrow(/60 seconds/i)
      await vi.advanceTimersByTimeAsync(60_000)
      await rejection
      expect(seen).toEqual([{ inputTokens: 77 }])
      // Keep the controller referenced so the stream is not GC'd mid-test.
      expect(controller).toBeDefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the existing non-streaming request shape for text-only auxiliary calls', async () => {
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => jsonResponse({ content: [{ type: 'text', text: 'plain' }] }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(call()).resolves.toBe('plain')
    const request = JSON.parse(fetchMock.mock.calls[0][1]?.body as string)
    expect(request.stream).toBeUndefined()
  })

  it('hands the caller signal to fetch instead of the 30s default', async () => {
    // User-invoked compact passes a 10-minute deadline through opts.signal;
    // the precedence chain (streaming idle ?? caller ?? 30s default) must
    // deliver that exact signal to fetch, not shadow it with the default.
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) =>
      jsonResponse({ content: [{ type: 'text', text: 'ok' }] }))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    await callAnthropicMessages({
      model: 'test-model', system: 'sys', userContent: 'hi',
      maxTokens: 100, temperature: 0, signal: controller.signal,
    })
    expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal)
  })

  it('falls back to a 30s default deadline when no caller signal is given', async () => {
    // The send-blocking native auto-compact relies on this short fail-open
    // cap; a caller-less auxiliary call must not wait indefinitely.
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) =>
      jsonResponse({ content: [{ type: 'text', text: 'ok' }] }))
    vi.stubGlobal('fetch', fetchMock)
    await call()
    expect(timeoutSpy).toHaveBeenCalledWith(30_000)
    expect(fetchMock.mock.calls[0][1]?.signal).toBe(timeoutSpy.mock.results[0].value)
  })

  it('propagates a caller abort into the streaming idle deadline', async () => {
    // Native-media compact streams; the caller's long deadline reaches fetch
    // only through StreamIdleDeadline's external-abort wiring. A body that
    // never emits keeps the read parked so the abort is the only way out.
    const body = new ReadableStream<Uint8Array>({ start() { /* never emits */ } })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, body }) as unknown as Response))
    const controller = new AbortController()
    const pending = callAnthropicMessages({
      model: 'test-model', system: 'sys',
      userContent: [
        { type: 'text', text: 'compact this' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
      ],
      maxTokens: 100, temperature: 0, signal: controller.signal,
    })
    controller.abort(new Error('caller deadline reached'))
    await expect(pending).rejects.toThrow('caller deadline reached')
  })

  it('times out a streaming response after exactly 60 seconds without data', async () => {
    vi.useFakeTimers()
    try {
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({ start() {} }),
      }) as unknown as Response))
      let settled = false
      const pending = callAnthropicMessages({
        model: 'effective-model', system: 'sys',
        userContent: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }],
        maxTokens: 100, temperature: 0, caller: 'compact-summary',
      })
      void pending.catch(() => { settled = true })

      await vi.advanceTimersByTimeAsync(59_999)
      expect(settled).toBe(false)
      const rejection = expect(pending).rejects.toThrow(/60 seconds/i)
      await vi.advanceTimersByTimeAsync(1)
      await rejection
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries a 429 honoring retry-after, then succeeds', async () => {
    vi.useFakeTimers()
    let attempts = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      attempts++
      if (attempts === 1) return new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } })
      return jsonResponse({ content: [{ type: 'text', text: 'ok' }] })
    }))
    const pending = call({ retry: true })
    await vi.advanceTimersByTimeAsync(1999)
    expect(attempts).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toBe('ok')
    expect(attempts).toBe(2)
  })

  it('retries a network failure, then succeeds', async () => {
    vi.useFakeTimers()
    let attempts = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      attempts++
      if (attempts === 1) throw new TypeError('fetch failed')
      return jsonResponse({ content: [{ type: 'text', text: 'ok' }] })
    }))
    const pending = call({ retry: true })
    await vi.advanceTimersByTimeAsync(999)
    expect(attempts).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toBe('ok')
    expect(attempts).toBe(2)
  })

  it('stays one-shot unless retry is enabled', async () => {
    const fetchMock = vi.fn(async () => new Response('down', { status: 500 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(call()).rejects.toThrow('Anthropic API 500')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not retry a 400', async () => {
    const fetchMock = vi.fn(async () => new Response('bad request', { status: 400 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(call({ retry: true })).rejects.toThrow('Anthropic API 400')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('caps retries at MAX_API_RETRIES', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(async () => new Response('down', { status: 500 }))
    vi.stubGlobal('fetch', fetchMock)
    const pending = call({ retry: true })
    const assertion = expect(pending).rejects.toThrow('Anthropic API 500')
    for (let i = 0; i < MAX_API_RETRIES + 3; i++) await vi.advanceTimersByTimeAsync(60_000)
    await assertion
    expect(fetchMock).toHaveBeenCalledTimes(MAX_API_RETRIES + 1)
  })

  it('stops retrying when the caller signal aborts during the backoff', async () => {
    vi.useFakeTimers()
    const ac = new AbortController()
    const fetchMock = vi.fn(async () => new Response('down', { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)
    const pending = call({ retry: true, signal: ac.signal })
    const assertion = expect(pending).rejects.toThrow('caller deadline reached')
    await vi.advanceTimersByTimeAsync(0)
    ac.abort(new Error('caller deadline reached'))
    await assertion
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries a transient drop while reading a streaming media response', async () => {
    vi.useFakeTimers()
    const encoder = new TextEncoder()
    let attempts = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      attempts++
      if (attempts === 1) {
        return {
          ok: true,
          status: 200,
          body: new ReadableStream<Uint8Array>({
            start(controller) { controller.error(new TypeError('terminated')) },
          }),
        } as unknown as Response
      }
      return {
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(
              'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"recovered"}}\n\n',
            ))
            controller.enqueue(encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'))
            controller.close()
          },
        }),
      } as unknown as Response
    }))
    const pending = call({
      retry: true,
      userContent: [
        { type: 'text', text: 'describe' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
      ],
    })
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pending).resolves.toBe('recovered')
    expect(attempts).toBe(2)
  })

  it('keeps the 30s per-attempt cap alongside a retrying caller signal', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    const anySpy = vi.spyOn(AbortSignal, 'any')
    const ac = new AbortController()
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ content: [{ type: 'text', text: 'ok' }] })))
    await call({ retry: true, signal: ac.signal })
    expect(timeoutSpy).toHaveBeenCalledWith(30_000)
    expect(anySpy).toHaveBeenCalledWith([ac.signal, timeoutSpy.mock.results[0].value])
  })

  it('does not retry an idle timeout', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({ start() {} }),
      }) as unknown as Response)
      vi.stubGlobal('fetch', fetchMock)
      const pending = call({
        retry: true,
        userContent: [
          { type: 'text', text: 'describe' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
        ],
      })
      const rejection = expect(pending).rejects.toThrow(/60 seconds/i)
      await vi.advanceTimersByTimeAsync(60_000)
      await rejection
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('callAnthropicMessages with an openai-chat target', () => {
  it('posts to /chat/completions, projects system + text, maps usage and returns the text', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      choices: [{ message: { content: 'openai answer' } }],
      usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 40 } },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const onUsage = vi.fn()
    const text = await callAnthropicMessages({
      model: 'gpt-4o',
      system: 'sys',
      userContent: 'hi',
      maxTokens: 100,
      temperature: 0,
      caller: 'recap',
      target: { model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1', authToken: 'sk-x', protocol: 'openai-chat' },
      onUsage,
    })
    expect(text).toBe('openai answer')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.openai.com/v1/chat/completions')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-x')
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: 'gpt-4o',
      max_tokens: 100,
      temperature: 0,
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
    })
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 60, outputTokens: 7, cacheReadInputTokens: 40 }, 'gpt-4o')
  })

  it('surfaces the OpenAI finish reason to callers that need it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      choices: [{ message: { content: 'partial' }, finish_reason: 'length' }],
    })))
    const result = await callAnthropicMessagesDetailed({
      model: 'gpt-4o',
      system: 'sys',
      userContent: 'hi',
      maxTokens: 100,
      temperature: 0,
      caller: 'compact-summary',
      target: { model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1', authToken: 'sk-x', protocol: 'openai-chat' },
    })
    expect(result).toEqual({ text: 'partial', stopReason: 'length' })
  })

  it('passes an empty truncated OpenAI answer to the detailed caller', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      choices: [{ message: { content: '' }, finish_reason: 'length' }],
    })))
    const result = await callAnthropicMessagesDetailed({
      model: 'gpt-4o',
      system: 'sys',
      userContent: 'hi',
      maxTokens: 100,
      temperature: 0,
      caller: 'compact-summary',
      target: { model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1', authToken: 'sk-x', protocol: 'openai-chat' },
    })
    expect(result).toEqual({ text: '', stopReason: 'length' })
  })

  it('projects base64 image blocks to image_url data URLs', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ choices: [{ message: { content: 'seen' } }] }))
    vi.stubGlobal('fetch', fetchMock)
    const text = await callAnthropicMessages({
      model: 'gpt-4o',
      system: '',
      userContent: [
        { type: 'text', text: 'describe' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
      ],
      maxTokens: 100,
      temperature: 0,
      caller: 'recap',
      target: { model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1', authToken: 'sk-x', protocol: 'openai-chat' },
    })
    expect(text).toBe('seen')
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content: unknown }> }
    expect(body.messages).toEqual([{
      role: 'user',
      content: [
        { type: 'text', text: 'describe' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
      ],
    }])
  })

  it('retries a transient 429 through the shared policy, then succeeds', async () => {
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++
      if (calls === 1) return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } })
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))
    const text = await callAnthropicMessages({
      model: 'gpt-4o',
      system: 'sys',
      userContent: 'hi',
      maxTokens: 100,
      temperature: 0,
      caller: 'session-title',
      target: { model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1', authToken: 'sk-x', protocol: 'openai-chat' },
      retry: true,
    })
    expect(text).toBe('ok')
    expect(calls).toBe(2)
  })

  it('rejects document content on the openai-chat branch', async () => {
    await expect(callAnthropicMessages({
      model: 'gpt-4o',
      system: '',
      userContent: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'QQ==' } }],
      maxTokens: 100,
      temperature: 0,
      caller: 'recap',
      target: { model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1', authToken: 'sk-x', protocol: 'openai-chat' },
    })).rejects.toThrow('OpenAI chat protocol does not support "document" content')
  })
})
