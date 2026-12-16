import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  anthropicStreamError,
  apiHttpError,
  classifyStreamAttemptFailure,
  createRetryPolicy,
  isRetryableHttpStatus,
  isRetryableStreamDrop,
  MAX_API_RETRIES,
  retryAfterDelayMs,
} from './retry.js'

describe('shared API retry policy', () => {
  afterEach(() => vi.useRealTimers())

  it('caps attempts and backs off exponentially with a 60s ceiling', async () => {
    vi.useFakeTimers()
    const seen: Array<{ attempt: number; maxRetries: number; delayMs: number }> = []
    const policy = createRetryPolicy({ onRetry: async (info) => { seen.push(info) } })
    let done = false
    const run = (async () => {
      for (let i = 0; i < MAX_API_RETRIES; i++) {
        expect(policy.shouldRetry()).toBe(true)
        await policy.retry(`fail ${i}`)
      }
      done = true
    })()
    for (let i = 0; i < MAX_API_RETRIES + 3 && !done; i++) await vi.advanceTimersByTimeAsync(60_000)
    await run
    expect(policy.shouldRetry()).toBe(false)
    expect(seen.map((s) => s.delayMs)).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000])
    expect(seen[0]).toMatchObject({ attempt: 1, maxRetries: MAX_API_RETRIES })
    expect(seen[MAX_API_RETRIES - 1]).toMatchObject({ attempt: MAX_API_RETRIES, maxRetries: MAX_API_RETRIES })
  })

  it('honors a retry-after override capped at 60s', async () => {
    vi.useFakeTimers()
    const delays: number[] = []
    const policy = createRetryPolicy({ onRetry: async (info) => { delays.push(info.delayMs) } })
    const first = policy.retry('api 429', retryAfterDelayMs('2'))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(2000)
    await first
    const second = policy.retry('api 429', 999_999)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(60_000)
    await second
    expect(retryAfterDelayMs('2')).toBe(2000)
    expect(Number.isNaN(retryAfterDelayMs(null))).toBe(true)
    expect(delays).toEqual([2000, 60_000])
  })

  it('stops retrying once the wall-clock budget is spent', () => {
    vi.useFakeTimers()
    const policy = createRetryPolicy({ onRetry: async () => {}, budgetMs: 5_000 })
    expect(policy.shouldRetry()).toBe(true)
    vi.advanceTimersByTime(5_000)
    expect(policy.shouldRetry()).toBe(false)
  })

  it('aborts an in-flight backoff and refuses further retries', async () => {
    const ac = new AbortController()
    const onRetry = vi.fn(async () => {})
    const policy = createRetryPolicy({ signal: ac.signal, onRetry })
    expect(policy.shouldRetry()).toBe(true)
    const pending = policy.retry('api 503')
    ac.abort(new Error('stop'))
    await expect(pending).rejects.toThrow('stop')
    expect(policy.shouldRetry()).toBe(false)
  })

  it('classifies retryable HTTP statuses', () => {
    for (const status of [408, 429, 500, 503, 529]) {
      expect(isRetryableHttpStatus(status)).toBe(true)
    }
    for (const status of [400, 401, 403, 404, 422]) {
      expect(isRetryableHttpStatus(status)).toBe(false)
    }
  })

  it('apiHttpError carries the retry decision and retry-after delay', () => {
    const error = apiHttpError('Anthropic API', 429, 'x'.repeat(1000), '3', 200)
    expect(error).toBeInstanceOf(Error)
    expect(error.status).toBe(429)
    expect(error.retryable).toBe(true)
    expect(error.retryDelayMs).toBe(3000)
    expect(error.message).toBe(`Anthropic API 429: ${'x'.repeat(200)}`)
    expect(apiHttpError('Anthropic API', 400, 'bad').retryable).toBe(false)
    expect(apiHttpError('Anthropic API', 400, 'bad').code).toBeUndefined()
  })

  it('apiHttpError tags provider-confirmed context overflow while staying non-retryable', () => {
    const error = apiHttpError(
      'Anthropic API',
      400,
      '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}',
    )
    expect(error.retryable).toBe(false)
    expect(error.code).toBe('CONTEXT_WINDOW_EXCEEDED')
    expect(apiHttpError('OpenAI API', 400, '{"error":{"code":"context_length_exceeded"}}').code)
      .toBe('CONTEXT_WINDOW_EXCEEDED')
  })

  it('classifies Anthropic stream error events', () => {
    expect(anthropicStreamError('overloaded_error', 'busy')).toMatchObject({ status: 529, retryable: true })
    expect(anthropicStreamError('rate_limit_error', '')).toMatchObject({ status: 429, retryable: true })
    expect(anthropicStreamError('api_error', 'boom')).toMatchObject({ status: 500, retryable: true })
    expect(anthropicStreamError('invalid_request_error', 'bad')).toMatchObject({ status: 400, retryable: false })
    expect(anthropicStreamError('unknown_error', '')).toMatchObject({ status: 400, retryable: false })
    expect(anthropicStreamError('invalid_request_error', 'prompt is too long: 1 tokens > 0 maximum').code)
      .toBe('CONTEXT_WINDOW_EXCEEDED')
    expect(anthropicStreamError('invalid_request_error', 'bad').code).toBeUndefined()
  })

  it('classifies transient transport drops by message and cause', () => {
    expect(isRetryableStreamDrop(new TypeError('terminated'))).toBe(true)
    expect(isRetryableStreamDrop(new TypeError('fetch failed', { cause: new Error('connect ECONNRESET') }))).toBe(true)
    expect(isRetryableStreamDrop(new Error('invalid sse data'))).toBe(false)
    expect(isRetryableStreamDrop('terminated')).toBe(false)
  })

  it('classifyStreamAttemptFailure retries transparently, rewinds only on restart-capable callers, and stops at the gate', () => {
    const signal = new AbortController().signal
    const open = { shouldRetry: () => true, retry: async () => {} }
    const closed = { shouldRetry: () => false, retry: async () => {} }
    const err = new Error('drop')
    expect(classifyStreamAttemptFailure({ signal, policy: open }, err, false)).toBe('retry')
    expect(classifyStreamAttemptFailure({ signal, policy: open, supportsRestart: true }, err, true)).toBe('restart')
    expect(() => classifyStreamAttemptFailure({ signal, policy: open }, err, true)).toThrow('drop')
    expect(() => classifyStreamAttemptFailure({ signal, policy: closed }, err, false)).toThrow('drop')
    const aborted = new AbortController()
    aborted.abort(new Error('stop'))
    expect(() => classifyStreamAttemptFailure({ signal: aborted.signal, policy: open }, err, false)).toThrow('drop')
  })
})
