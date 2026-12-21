// P2 OpenAI Chat adapter pins: neutral → Chat Completions projection, request
// body assembly, usage mapping, the chunk translator (including the
// Anthropic-shaped raw UI events) and the retry/restart streamer semantics.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelCapabilities } from '../../../../shared/model-capability.js'
import { openAIChatEndpoint } from '../../../../shared/openai-chat.js'
import { brandString } from '../vocabulary/brand.js'
import { createAssistantMessage, createToolResultMessage, type RequestMessage } from '../vocabulary/message.js'
import type { ContentBlock } from '../vocabulary/types.js'
import type { ToolDef } from '../tools/types.js'
import {
  buildOpenAIBody,
  createOpenAITranslator,
  mapOpenAIUsage,
  prepareOpenAIRequest,
  streamOpenAIChat,
  OPENAI_CHAT_PROTOCOL,
} from './openai-chat-protocol.js'
import { apiHttpError } from '../../../retry.js'
import type { PreparedWireRequest, WireRuntime } from './protocol.js'

const CAPS: ModelCapabilities = Object.freeze({ thinking: false, reasoning: { efforts: [] }, fastMode: false, source: 'default' })
const SIGNAL = new AbortController().signal

function tool(name: string, schema: Record<string, unknown>): ToolDef {
  return { name, description: `${name} description`, guidance: '', promptOrder: 0, schema, run: async () => ({ text: '' }) }
}

function prepared(over: Partial<PreparedWireRequest> = {}): PreparedWireRequest {
  return { model: 'gpt-4o', system: 'SYS', tools: [], messages: [], capabilities: CAPS, signal: SIGNAL, ...over }
}

function runtime(over: Partial<WireRuntime> = {}): WireRuntime {
  return { baseUrl: 'https://api.openai.com/v1', authToken: 'tok', maxTokens: 1000, onRetry: async () => {}, ...over }
}

function sseResponse(chunks: unknown[]): Response {
  const body = new ReadableStream({
    start(c) {
      const enc = new TextEncoder()
      for (const chunk of chunks) c.enqueue(enc.encode(`data: ${JSON.stringify(chunk)}\n\n`))
      c.enqueue(enc.encode('data: [DONE]\n\n'))
      c.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('prepareOpenAIRequest', () => {
  it('projects system, user, assistant tool calls and tool results', async () => {
    const messages: RequestMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'run it' }] },
      createAssistantMessage({
        content: [
          { type: 'reasoning', text: 'thinking...' },
          { type: 'text', text: 'calling' },
          { type: 'tool-call', id: brandString<'ToolCallId'>('call_1'), name: 'Bash', arguments: '{"command":"ls"}' },
        ],
        source: { provider: 'openai', model: 'gpt-4o' },
      }),
      createToolResultMessage({
        callId: brandString<'ToolCallId'>('call_1'),
        content: [{ type: 'text', text: 'a.txt' }],
        isError: false,
      }),
    ]
    const req = {
      model: 'gpt-4o',
      system: 'SYS',
      tools: [tool('Bash', { type: 'object', properties: { command: { type: 'string' } } })],
      messages,
      signal: SIGNAL,
    }
    const out = await prepareOpenAIRequest(req, { capabilities: CAPS, projection: {} })
    expect(out.messages).toEqual([
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'run it' },
      {
        role: 'assistant',
        content: 'calling',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'a.txt' },
    ])
    expect(out.tools).toEqual([
      { type: 'function', function: { name: 'Bash', description: 'Bash description', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
    ])
    expect(out.capabilities).toBe(CAPS)
    expect(out.system).toBe('SYS')
    // No undefined-valued optional keys.
    expect('maxTokens' in out).toBe(false)
    expect('thinking' in out).toBe(false)
    expect('outputFormat' in out).toBe(false)
    expect('appendMessages' in out).toBe(false)
  })

  it('omits an assistant message that carries only reasoning, and an empty system prompt', async () => {
    const out = await prepareOpenAIRequest({
      model: 'gpt-4o',
      system: '',
      tools: [],
      messages: [createAssistantMessage({
        content: [{ type: 'reasoning', text: 'only thinking' }],
        source: { provider: 'openai', model: 'gpt-4o' },
      })],
      signal: SIGNAL,
    }, { capabilities: CAPS, projection: {} })
    expect(out.messages).toEqual([])
    expect(out.tools).toEqual([])
  })

  it('folds appendMessages into the message list', async () => {
    const append: RequestMessage[] = [
      createAssistantMessage({ content: [{ type: 'text', text: 'answer' }], source: { provider: 'openai', model: 'gpt-4o' } }),
      { role: 'user', content: [{ type: 'text', text: 'suggest next' }] },
    ]
    const out = await prepareOpenAIRequest({
      model: 'gpt-4o',
      system: 'SYS',
      tools: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }],
      appendMessages: append,
      maxTokens: 64,
      thinking: { type: 'disabled' },
      signal: SIGNAL,
    }, { capabilities: CAPS, projection: {} })
    expect(out.messages).toEqual([
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: 'suggest next' },
    ])
    expect('appendMessages' in out).toBe(false)
    expect(out.maxTokens).toBe(64)
    expect(out.thinking).toEqual({ type: 'disabled' })
  })

  it('projects legacy inline images to image_url data URLs and keeps text/image order', async () => {
    const imageBlock = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
    } as unknown as ContentBlock
    const out = await prepareOpenAIRequest({
      model: 'gpt-4o',
      system: '',
      tools: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'look:' }, imageBlock, { type: 'text', text: 'end' }] }],
      signal: SIGNAL,
    }, { capabilities: CAPS, projection: {} })
    expect(out.messages).toEqual([{
      role: 'user',
      content: [
        { type: 'text', text: 'look:' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        { type: 'text', text: 'end' },
      ],
    }])
  })

  it('resolves store-backed image refs through the image port', async () => {
    const imageBlock = {
      type: 'image',
      attachment: { id: `sha256:${'a'.repeat(64)}`, mediaType: 'image/jpeg', bytes: 10, width: 1, height: 1 },
    } as unknown as ContentBlock
    const imagePort = {
      publishImage: async () => ({ digest: 'd', bytes: 0 }),
      readImage: async () => ({ mediaType: 'image/jpeg' as const, base64: 'BBBB' }),
    }
    const out = await prepareOpenAIRequest({
      model: 'gpt-4o',
      system: '',
      tools: [],
      messages: [{ role: 'user', content: [imageBlock] }],
      signal: SIGNAL,
    }, { capabilities: CAPS, projection: { imagePort: imagePort as never } })
    expect(out.messages).toEqual([{
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBBB' } }],
    }])
  })

  it('degrades PDF/file blocks to handle text and lifts tool-result images into a user message', async () => {
    const fileBlock = {
      type: 'file',
      attachment: { id: 'u1', name: 'report.pdf', size: 12, digest: 'abc', path: '/tmp/report.pdf', modelForm: 'pdf-document' },
    } as unknown as ContentBlock
    const toolImage = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'CCCC' },
    } as unknown as ContentBlock
    const out = await prepareOpenAIRequest({
      model: 'gpt-4o',
      system: '',
      tools: [],
      messages: [
        { role: 'user', content: [fileBlock] },
        createAssistantMessage({
          content: [{ type: 'tool-call', id: brandString<'ToolCallId'>('call_9'), name: 'Read', arguments: '{}' }],
          source: { provider: 'openai', model: 'gpt-4o' },
        }),
        createToolResultMessage({
          callId: brandString<'ToolCallId'>('call_9'),
          content: [toolImage],
          isError: false,
        }),
      ],
      signal: SIGNAL,
    }, { capabilities: CAPS, projection: {} })
    const user = out.messages[0] as { role: string; content: string }
    expect(user.role).toBe('user')
    expect(user.content).toContain('Name: report.pdf')
    expect(user.content).toContain('Upload id: u1')
    expect(out.messages[2]).toEqual({ role: 'tool', tool_call_id: 'call_9', content: '(image output follows)' })
    expect(out.messages[3]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Image output from tool call call_9:' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,CCCC' } },
      ],
    })
  })
})

describe('buildOpenAIBody', () => {
  it('builds the Chat Completions body with stream usage, tools, schema format and effort', () => {
    const withEffort: ModelCapabilities = { thinking: false, reasoning: { efforts: [{ id: 'low', name: 'Low', wire: 'low' }, { id: 'xhigh', name: 'XHigh', wire: 'xhigh' }] }, fastMode: false, source: 'declared' }
    const body = buildOpenAIBody(
      prepared({
        tools: [{ type: 'function', function: { name: 'Bash' } }],
        messages: [{ role: 'user', content: 'hi' }],
        outputFormat: { type: 'json_schema', schema: { type: 'object' } },
        capabilities: withEffort,
      }),
      runtime({ maxTokens: 777, effort: 'xhigh' }),
    )
    expect(body).toEqual({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 777,
      tools: [{ type: 'function', function: { name: 'Bash' } }],
      response_format: { type: 'json_schema', json_schema: { name: 'response', schema: { type: 'object' } } },
      reasoning_effort: 'xhigh',
    })
  })

  it('sends declared wire values and materializes the model default', () => {
    const custom: ModelCapabilities = {
      thinking: false,
      reasoning: { efforts: [{ id: 'max', name: 'Max', wire: 'ultra' }], defaultEffort: 'max' },
      fastMode: false,
      source: 'declared',
    }
    expect(buildOpenAIBody(prepared({ capabilities: custom }), runtime())).toMatchObject({ reasoning_effort: 'ultra' })
    expect(buildOpenAIBody(prepared({ capabilities: custom }), runtime({ effort: 'max' }))).toMatchObject({ reasoning_effort: 'ultra' })
  })

  it('uses the per-request maxTokens over the runtime cap and omits undeclared effort', () => {
    const body = buildOpenAIBody(prepared({ maxTokens: 64 }), runtime({ effort: 'high' }))
    expect(body.max_tokens).toBe(64)
    expect('reasoning_effort' in body).toBe(false)
    expect('tools' in body).toBe(false)
    expect('response_format' in body).toBe(false)
    expect('thinking' in body).toBe(false)
  })
})

describe('usage and errors', () => {
  it('maps prompt/completion/cached usage with cached tokens subtracted from input', () => {
    expect(mapOpenAIUsage({ prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 } }))
      .toEqual({ input_tokens: 60, output_tokens: 20, cache_read_input_tokens: 40 })
    expect(mapOpenAIUsage({ prompt_tokens: 5, completion_tokens: 1 })).toEqual({ input_tokens: 5, output_tokens: 1 })
    expect(mapOpenAIUsage(undefined)).toBeUndefined()
  })

  it('classifies api errors like the Anthropic streamer', () => {
    expect(apiHttpError('OpenAI API', 500, 'x').retryable).toBe(true)
    expect(apiHttpError('OpenAI API', 429, 'x').retryable).toBe(true)
    expect(apiHttpError('OpenAI API', 400, 'x').retryable).toBe(false)
    expect(apiHttpError('OpenAI API', 429, 'x', '2').retryDelayMs).toBe(2000)
  })

  it('resolves the Chat Completions endpoint from both baseUrl spellings', () => {
    expect(openAIChatEndpoint('https://api.openai.com/v1')).toBe('https://api.openai.com/v1/chat/completions')
    expect(openAIChatEndpoint('https://api.openai.com')).toBe('https://api.openai.com/v1/chat/completions')
    expect(openAIChatEndpoint('https://gw.example/openai/v1/')).toBe('https://gw.example/openai/v1/chat/completions')
  })
})

describe('createOpenAITranslator', () => {
  it('translates text deltas and finish_reason into canonical + Anthropic-shaped raw events', () => {
    const tr = createOpenAITranslator()
    const events = [
      ...tr.push({ choices: [{ delta: { role: 'assistant', content: '' } }] }),
      ...tr.push({ choices: [{ delta: { content: 'He' } }] }),
      ...tr.push({ choices: [{ delta: { content: 'llo' }, finish_reason: 'stop' }] }),
    ]
    expect(tr.hasFinishReason()).toBe(true)
    events.push(...tr.finish())
    expect(events).toEqual([
      { kind: 'message_start', raw: { type: 'message_start' } },
      {
        kind: 'block_start', index: 0, block: { type: 'text' },
        raw: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      },
      {
        kind: 'block_delta', index: 0, delta: { type: 'text', text: 'He' },
        raw: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'He' } },
      },
      {
        kind: 'block_delta', index: 0, delta: { type: 'text', text: 'llo' },
        raw: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'llo' } },
      },
      { kind: 'block_end', index: 0, raw: { type: 'content_block_stop', index: 0 } },
      {
        kind: 'message_end', stopReason: 'end_turn',
        raw: { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      },
    ])
    expect(tr.finish()).toEqual([])
  })

  it('fragments tool call arguments into one tool_use block per OpenAI index', () => {
    const tr = createOpenAITranslator()
    const events = [
      ...tr.push({ choices: [{ delta: { content: 'one sec' } }] }),
      ...tr.push({
        choices: [{
          delta: {
            tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'Bash', arguments: '' } }],
          },
        }],
      }),
      ...tr.push({
        choices: [{
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '{"command":' } }],
          },
        }],
      }),
      ...tr.push({
        choices: [{
          delta: {
            tool_calls: [
              { index: 0, function: { arguments: '"ls"}' } },
              { index: 1, id: 'call_b', type: 'function', function: { name: 'Read', arguments: '{}' } },
            ],
          },
          finish_reason: 'tool_calls',
        }],
      }),
    ]
    events.push(...tr.finish())
    expect(events.filter((ev) => ev.kind === 'block_start')).toEqual([
      { kind: 'block_start', index: 0, block: { type: 'text' }, raw: expect.anything() },
      { kind: 'block_start', index: 1, block: { type: 'tool_use', id: 'call_a', name: 'Bash' }, raw: expect.anything() },
      { kind: 'block_start', index: 2, block: { type: 'tool_use', id: 'call_b', name: 'Read' }, raw: expect.anything() },
    ])
    const deltas = events.filter((ev) => ev.kind === 'block_delta' && ev.delta.type === 'tool_input')
    expect(deltas).toEqual([
      { kind: 'block_delta', index: 1, delta: { type: 'tool_input', json: '{"command":' }, raw: expect.anything() },
      { kind: 'block_delta', index: 1, delta: { type: 'tool_input', json: '"ls"}' }, raw: expect.anything() },
      { kind: 'block_delta', index: 2, delta: { type: 'tool_input', json: '{}' }, raw: expect.anything() },
    ])
    const end = events.at(-1)!
    expect(end).toMatchObject({ kind: 'message_end', stopReason: 'tool_use' })
  })

  it('maps reasoning_content to a thinking block ahead of text', () => {
    const tr = createOpenAITranslator()
    const events = [
      ...tr.push({ choices: [{ delta: { reasoning_content: 'hmm' } }] }),
      ...tr.push({ choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }] }),
      ...tr.finish(),
    ]
    expect(events.map((ev) => ev.kind)).toEqual(['message_start', 'block_start', 'block_delta', 'block_end', 'block_start', 'block_delta', 'block_end', 'message_end'])
    expect(events[1]).toMatchObject({ kind: 'block_start', index: 0, block: { type: 'thinking' } })
    expect(events[4]).toMatchObject({ kind: 'block_start', index: 1, block: { type: 'text' } })
  })

  it('captures usage from a trailing choices-empty chunk and maps finish_reason length', () => {
    const tr = createOpenAITranslator()
    const events = [
      ...tr.push({ choices: [{ delta: { content: 'cut' }, finish_reason: 'length' }] }),
      ...tr.push({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2 } } }),
      ...tr.finish(),
    ]
    expect(events.at(-1)).toMatchObject({
      kind: 'message_end',
      stopReason: 'max_tokens',
      usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 2 },
    })
  })

  it('throws classified stream errors from an error chunk', () => {
    const tr = createOpenAITranslator()
    expect(() => tr.push({ error: { type: 'rate_limit_exceeded', message: 'slow down' } }))
      .toThrowError(/OpenAI stream error \(rate_limit_exceeded\): slow down/)
    try {
      tr.push({ error: { type: 'server_error', message: 'boom' } })
      expect.unreachable()
    } catch (err) {
      expect((err as { retryable: boolean; status: number }).retryable).toBe(true)
      expect((err as { status: number }).status).toBe(500)
    }
  })

  it('tags a context-overflow error chunk with the structured code while staying non-retryable', () => {
    const tr = createOpenAITranslator()
    try {
      tr.push({
        error: {
          code: 'context_length_exceeded',
          message: "This model's maximum context length is 128000 tokens.",
        },
      })
      expect.unreachable()
    } catch (err) {
      expect(err).toMatchObject({ status: 400, retryable: false, code: 'CONTEXT_WINDOW_EXCEEDED' })
    }
  })
})

describe('streamOpenAIChat', () => {
  it('posts to /chat/completions and streams text to message_end', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse([
        { choices: [{ delta: { content: 'Hi ' } }] },
        { choices: [{ delta: { content: 'there' }, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } },
      ]),
    ))
    const out = []
    for await (const ev of streamOpenAIChat(
      prepared({ messages: [{ role: 'user', content: 'hello' }] }),
      runtime(),
    )) out.push(ev)
    expect(out.map((ev) => ev.kind)).toEqual([
      'message_start', 'block_start', 'block_delta', 'block_delta', 'block_end', 'message_end',
    ])
    expect(out.at(-1)).toMatchObject({
      kind: 'message_end',
      stopReason: 'end_turn',
      usage: { input_tokens: 7, output_tokens: 2 },
    })
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.openai.com/v1/chat/completions')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    expect(JSON.parse(init.body as string)).toMatchObject({
      model: 'gpt-4o',
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 1000,
      messages: [{ role: 'user', content: 'hello' }],
    })
  })

  it('retries a 429 honoring retry-after, then succeeds', async () => {
    vi.useFakeTimers()
    const waits: number[] = []
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      call++
      if (call === 1) return new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } })
      return sseResponse([
        { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
      ])
    }))
    const out: unknown[] = []
    const draining = (async () => {
      for await (const ev of streamOpenAIChat(prepared(), runtime({
        onRetry: async (info) => { waits.push(info.delayMs) },
      }))) out.push(ev)
    })()
    await vi.advanceTimersByTimeAsync(2000)
    await draining
    expect(call).toBe(2)
    expect(waits).toEqual([2000])
    expect(out.at(-1)).toMatchObject({ kind: 'message_end', stopReason: 'end_turn' })
  })

  it('restarts a dropped stream that already yielded text when supportsRestart is set', async () => {
    vi.useFakeTimers()
    const enc = new TextEncoder()
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      call++
      if (call === 1) {
        let i = 0
        const events = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`,
        ]
        const body = new ReadableStream({
          pull(c) {
            if (i < events.length) c.enqueue(enc.encode(events[i++]))
            else c.error(new TypeError('terminated'))
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return sseResponse([
        { choices: [{ delta: { content: 'replayed' }, finish_reason: 'stop' }] },
      ])
    }))
    const out: unknown[] = []
    const draining = (async () => {
      for await (const ev of streamOpenAIChat(prepared(), runtime({ supportsRestart: true }))) out.push(ev)
    })()
    await vi.advanceTimersByTimeAsync(60_000)
    await draining
    expect(out).toContainEqual({ kind: 'restart' })
    expect(out.at(-1)).toMatchObject({ kind: 'message_end', stopReason: 'end_turn' })
  })

  it('surfaces an incomplete stream (no finish_reason) instead of settling empty for a non-restart caller', async () => {
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`))
        c.close()
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })))
    await expect(async () => {
      for await (const _ of streamOpenAIChat(prepared(), runtime())) { /* drain */ }
    }).rejects.toThrow('OpenAI stream ended before finish_reason')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })

  it('does not retry a terminal 400', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('bad request', { status: 400 })))
    await expect(async () => {
      for await (const _ of streamOpenAIChat(prepared(), runtime())) { /* drain */ }
    }).rejects.toThrow('OpenAI API 400')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })
})

describe('registry entry', () => {
  it('exposes the openai-chat id', () => {
    expect(OPENAI_CHAT_PROTOCOL.id).toBe('openai-chat')
  })
})