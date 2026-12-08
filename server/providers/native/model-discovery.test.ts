import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProviderProfile } from '../../config.js'
import { getLogConfig, setLogConfig } from '../../log.js'
import { AnthropicModelDiscovery, DiscoveryFailure, decodeModelFacts } from './model-discovery.js'
import type { NativeModelRoute } from './model-context.js'

const TOKEN = 'test-discovery-token'
const BASE_URL = 'https://gateway.example'
const MODEL = 'vendor/model'

function makeRoute(): NativeModelRoute {
  const profile: ProviderProfile = {
    id: 'profile-a',
    name: 'Profile A',
    authToken: TOKEN,
    baseUrl: BASE_URL,
    modelList: [MODEL],
    recapModel: '',
    commitMessageModel: '',
  }
  return {
    profile,
    providerId: profile.id,
    baseUrl: BASE_URL,
    model: MODEL,
    api: 'anthropic-messages',
    credentials: vi.fn(() => ({ baseUrl: BASE_URL, authToken: TOKEN })),
  }
}

function modelBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: MODEL,
    type: 'model',
    display_name: 'Vendor Model',
    created_at: '2026-01-01T00:00:00Z',
    capabilities: {},
    max_input_tokens: 512_000,
    max_tokens: 16_384,
    ...overrides,
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function errorFrom(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(Error)
  return error as Error
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('decodeModelFacts', () => {
  it('decodes the Anthropic names and the DSH listing aliases', () => {
    expect(decodeModelFacts({ max_input_tokens: 200_000, max_tokens: 64_000 }))
      .toEqual({ contextWindow: 200_000, maxOutputTokens: 64_000 })
    expect(decodeModelFacts({ context_window: 1_000_000, max_output_tokens: 128_000 }))
      .toEqual({ contextWindow: 1_000_000, maxOutputTokens: 128_000 })
  })

  it('validates each field independently', () => {
    expect(decodeModelFacts({ max_input_tokens: 'nope', max_tokens: 64_000 }))
      .toEqual({ maxOutputTokens: 64_000 })
    expect(decodeModelFacts({ max_input_tokens: 200_000, max_tokens: 0 }))
      .toEqual({ contextWindow: 200_000 })
    expect(decodeModelFacts({ max_input_tokens: 0, max_tokens: 1.5 })).toBeUndefined()
  })

  it('never substitutes one field for the other', () => {
    expect(decodeModelFacts({ max_tokens: 16_384 })).toEqual({ maxOutputTokens: 16_384 })
    expect(decodeModelFacts({ max_input_tokens: 512_000 })).toEqual({ contextWindow: 512_000 })
  })
})

describe('AnthropicModelDiscovery', () => {
  it('retrieves the encoded exact model with lazy credentials and Anthropic headers', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse(modelBody()))
    const route = makeRoute()
    const discovery = new AnthropicModelDiscovery({ fetchFn })

    await expect(discovery.retrieve(route)).resolves.toEqual({ contextWindow: 512_000, maxOutputTokens: 16_384 })
    expect(route.credentials).toHaveBeenCalledTimes(1)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const [url, init] = fetchFn.mock.calls[0]
    expect(url).toBe('https://gateway.example/v1/models/vendor%2Fmodel')
    expect(init?.method).toBe('GET')
    expect(init?.redirect).toBe('error')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    const headers = new Headers(init?.headers)
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    expect(headers.get('anthropic-version')).toBe('2023-06-01')
  })

  it('accepts a valid response without an id', async () => {
    const body = modelBody()
    delete body.id
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => jsonResponse(body)),
    })

    await expect(discovery.retrieve(makeRoute())).resolves.toEqual({ contextWindow: 512_000, maxOutputTokens: 16_384 })
  })

  it('rejects facts from a response whose id names another model', async () => {
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => jsonResponse(modelBody({ id: 'vendor/other' }))),
    })

    await expect(discovery.retrieve(makeRoute())).resolves.toBeUndefined()
  })

  it('reports a 404 with its status so the resolver can try the listing', async () => {
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => jsonResponse({ error: 'not found' }, 404)),
    })

    const error = await errorFrom(discovery.retrieve(makeRoute()))
    expect(error).toBeInstanceOf(DiscoveryFailure)
    expect((error as DiscoveryFailure).status).toBe(404)
  })

  it('drops an invalid context field but keeps a valid output fact', async () => {
    const body = modelBody({ max_input_tokens: '512000' })
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => jsonResponse(body)),
    })

    await expect(discovery.retrieve(makeRoute())).resolves.toEqual({ maxOutputTokens: 16_384 })
  })

  it('returns undefined when every fact field is missing or invalid', async () => {
    const body = modelBody({ max_input_tokens: 0, max_tokens: -1 })
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => jsonResponse(body)),
    })

    await expect(discovery.retrieve(makeRoute())).resolves.toBeUndefined()
  })

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['string', '512000'],
    ['unsafe', Number.MAX_SAFE_INTEGER + 1],
  ])('ignores a %s max_input_tokens field', async (_name, value) => {
    const body = modelBody({ max_input_tokens: value })
    delete body.max_tokens
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => jsonResponse(body)),
    })

    await expect(discovery.retrieve(makeRoute())).resolves.toBeUndefined()
  })

  it.each([302, 401, 500])('rejects HTTP %s without exposing credentials or the response body', async (status) => {
    const secretBody = `secret-response-body-${status}`
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => new Response(secretBody, { status })),
    })

    const error = await errorFrom(discovery.retrieve(makeRoute()))
    expect(error.message).toContain(String(status))
    expect(error.message).not.toContain(TOKEN)
    expect(error.message).not.toContain(secretBody)
  })

  it('cancels a non-success response body before rejecting', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true
      },
    })
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => new Response(body, { status: 500 })),
    })

    await expect(discovery.retrieve(makeRoute())).rejects.toThrow(/500/)
    expect(cancelled).toBe(true)
  })

  it('rejects invalid JSON without exposing the response body', async () => {
    const secretBody = 'invalid-json-secret-body'
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => new Response(secretBody)),
    })

    const error = await errorFrom(discovery.retrieve(makeRoute()))
    expect(error.message).toMatch(/json/i)
    expect(error.message).not.toContain(TOKEN)
    expect(error.message).not.toContain(secretBody)
  })

  it('accepts a valid detail body at the 64 KiB boundary', async () => {
    const text = JSON.stringify(modelBody()).padEnd(65_536, ' ')
    expect(new TextEncoder().encode(text)).toHaveLength(65_536)
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => new Response(text)),
    })

    await expect(discovery.retrieve(makeRoute())).resolves.toEqual({ contextWindow: 512_000, maxOutputTokens: 16_384 })
  })

  it('rejects a detail stream as soon as it exceeds 64 KiB', async () => {
    const chunk = new Uint8Array(65_536)
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk)
      },
    })
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => new Response(body)),
    })

    await expect(discovery.retrieve(makeRoute())).rejects.toThrow(/64 KiB/)
  })

  it('lists exact ids with their facts from a data array', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse({
      data: [
        { id: 'vendor/other', max_input_tokens: 100_000, max_tokens: 8_000 },
        {
          id: MODEL,
          max_input_tokens: 512_000,
          max_tokens: 16_384,
        },
      ],
    }))
    const discovery = new AnthropicModelDiscovery({ fetchFn })

    await expect(discovery.listing(makeRoute())).resolves.toEqual(new Map([
      ['vendor/other', { contextWindow: 100_000, maxOutputTokens: 8_000 }],
      [MODEL, { contextWindow: 512_000, maxOutputTokens: 16_384 }],
    ]))
    expect(fetchFn.mock.calls[0][0]).toBe('https://gateway.example/v1/models')
  })

  it('lists from a bare array and accepts the DSH aliases', async () => {
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => jsonResponse([
        { id: MODEL, context_window: 200_000, max_output_tokens: 64_000 },
      ])),
    })

    await expect(discovery.listing(makeRoute())).resolves.toEqual(new Map([
      [MODEL, { contextWindow: 200_000, maxOutputTokens: 64_000 }],
    ]))
  })

  it('skips malformed entries and invalid fields per entry', async () => {
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => jsonResponse({
        data: [
          null,
          'nope',
          { id: '' },
          { id: 'vendor/bad', max_input_tokens: -1, max_tokens: 0 },
          { id: 'vendor/partial', max_input_tokens: 200_000, max_tokens: 'nope' },
        ],
      })),
    })

    await expect(discovery.listing(makeRoute())).resolves.toEqual(new Map([
      ['vendor/partial', { contextWindow: 200_000 }],
    ]))
  })

  it('rejects a listing without a data array', async () => {
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => jsonResponse({ object: 'list' })),
    })

    await expect(discovery.listing(makeRoute())).rejects.toThrow(/no data array/)
  })

  it('rejects a listing stream as soon as it exceeds 512 KiB', async () => {
    const chunk = new Uint8Array(512 * 1024)
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk)
      },
    })
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => new Response(body)),
    })

    await expect(discovery.listing(makeRoute())).rejects.toThrow(/512 KiB/)
  })

  it('sanitizes network failures', async () => {
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => {
        throw new Error(`network failed with ${TOKEN}`)
      }),
    })

    const error = await errorFrom(discovery.retrieve(makeRoute()))
    expect(error.message).not.toContain(TOKEN)
    expect(error.message).toMatch(/request failed/i)
  })

  it('settles a request that ignores abort after five seconds', async () => {
    vi.useFakeTimers()
    let requestSignal: AbortSignal | null | undefined
    const fetchFn = vi.fn<typeof fetch>((_input, init) => {
      requestSignal = init?.signal
      return new Promise<Response>(() => {})
    })
    const discovery = new AnthropicModelDiscovery({ fetchFn })

    let settled = false
    const observed = discovery.retrieve(makeRoute()).catch((error: unknown) => {
      settled = true
      return error
    })
    await vi.advanceTimersByTimeAsync(5_000)
    await Promise.resolve()
    expect(settled).toBe(true)
    expect(requestSignal?.aborted).toBe(true)
    expect(await observed).toMatchObject({ message: expect.stringMatching(/timed out/i) })
  })

  it('cancels a late response without starting body processing', async () => {
    vi.useFakeTimers()
    let resolveFetch!: (response: Response) => void
    const fetchResponse = new Promise<Response>((resolve) => {
      resolveFetch = resolve
    })
    const fetchFn = vi.fn<typeof fetch>(() => fetchResponse)
    const discovery = new AnthropicModelDiscovery({ fetchFn })
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull() {},
      cancel() {
        cancelled = true
      },
    })
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    const originalGetReader = body.getReader.bind(body)
    const getReader = vi.spyOn(body, 'getReader').mockImplementation(() => {
      reader = originalGetReader()
      return reader
    })
    const response = new Response(body)
    const observed = discovery.retrieve(makeRoute()).catch((error: unknown) => error)

    try {
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await observed).toMatchObject({ message: expect.stringMatching(/timed out/i) })
      await vi.advanceTimersByTimeAsync(1_000)
      resolveFetch(response)
      await flushMicrotasks()

      expect(cancelled).toBe(true)
      expect(getReader).not.toHaveBeenCalled()
    } finally {
      if (reader) await reader.cancel().catch(() => undefined)
      else await body.cancel().catch(() => undefined)
    }
  })

  it('cancels a pending body read at the deadline and does not decode afterward', async () => {
    vi.useFakeTimers()
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull() {},
      cancel() {
        cancelled = true
      },
    })
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    const originalGetReader = body.getReader.bind(body)
    const getReader = vi.spyOn(body, 'getReader').mockImplementation(() => {
      reader = originalGetReader()
      return reader
    })
    const decode = vi.spyOn(TextDecoder.prototype, 'decode')
    const discovery = new AnthropicModelDiscovery({
      fetchFn: vi.fn<typeof fetch>(async () => new Response(body)),
    })
    const observed = discovery.retrieve(makeRoute()).catch((error: unknown) => error)

    try {
      await flushMicrotasks()
      expect(getReader).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await observed).toMatchObject({ message: expect.stringMatching(/timed out/i) })
      await flushMicrotasks()

      expect(cancelled).toBe(true)
      expect(decode).not.toHaveBeenCalled()
    } finally {
      if (reader) await reader.cancel().catch(() => undefined)
      else await body.cancel().catch(() => undefined)
    }
  })

  it('omits URL-path credentials from diagnostic logs', async () => {
    const previous = getLogConfig()
    const route = makeRoute()
    route.baseUrl = `https://gateway.example/${TOKEN}`
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    setLogConfig({ level: 'debug', scopes: ['native-model-discovery'] })
    try {
      const discovery = new AnthropicModelDiscovery({
        fetchFn: vi.fn<typeof fetch>(async () => new Response('secret-body', { status: 503 })),
      })
      await expect(discovery.retrieve(route)).rejects.toThrow(/503/)
      const output = logSpy.mock.calls.flat().join(' ')
      expect(output).toContain('503')
      expect(output).not.toContain(TOKEN)
    } finally {
      setLogConfig(previous)
    }
  })

  it('keeps credentials and response bodies out of diagnostic logs', async () => {
    const previous = getLogConfig()
    const secretBody = 'secret-log-response-body'
    const urlPassword = 'secret-url-password'
    const route = makeRoute()
    route.baseUrl = `https://user:${urlPassword}@gateway.example`
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    setLogConfig({ level: 'debug', scopes: ['native-model-discovery'] })
    try {
      const discovery = new AnthropicModelDiscovery({
        fetchFn: vi.fn<typeof fetch>(async () => new Response(secretBody, { status: 503 })),
      })
      await expect(discovery.retrieve(route)).rejects.toThrow(/503/)
      const output = logSpy.mock.calls.flat().join(' ')
      expect(output).toContain('503')
      expect(output).not.toContain(TOKEN)
      expect(output).not.toContain(secretBody)
      expect(output).not.toContain(urlPassword)
    } finally {
      setLogConfig(previous)
    }
  })
})