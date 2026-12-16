import { describe, expect, it } from 'vitest'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  isContextWindowExceededError,
  isContextWindowExceededResponse,
} from './context-overflow.js'

describe('context-overflow classification', () => {
  it.each([
    '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 213847 tokens > 200000 maximum"}}',
    '{"type":"error","error":{"type":"invalid_request_error","message":"input length and `max_tokens` exceed context limit: 198000 + 8192 > 200000"}}',
    '{"error":{"code":"context_length_exceeded","message":"This model\'s maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens."}}',
    '{"error":{"message":"This model\'s maximum context length is 8192 tokens"}}',
    '{"error":{"message":"Request context window exceeded"}}',
    '{"error":{"message":"input exceeds the context window and must be reduced"}}',
    '{"error":{"message":"Please reduce the length of the messages and try again"}}',
  ])('recognizes provider overflow bodies: %s', (body) => {
    expect(isContextWindowExceededResponse(400, body)).toBe(true)
  })

  it('accepts 413 payload-too-large confirmed by the body', () => {
    expect(isContextWindowExceededResponse(413, 'prompt is too long: 300000 tokens > 200000 maximum')).toBe(true)
  })

  it('requires a non-retryable 4xx status', () => {
    expect(isContextWindowExceededResponse(500, 'prompt is too long')).toBe(false)
    expect(isContextWindowExceededResponse(429, 'prompt is too long')).toBe(false)
  })

  it('leaves ordinary 400 bodies unclassified', () => {
    expect(isContextWindowExceededResponse(400, '{"error":{"message":"max_tokens: 999999 > 64000"}}')).toBe(false)
    expect(isContextWindowExceededResponse(400, 'invalid model')).toBe(false)
    expect(isContextWindowExceededResponse(400, 'bad request')).toBe(false)
  })

  it('checks structured error codes without parsing messages', () => {
    expect(isContextWindowExceededError({ code: CONTEXT_WINDOW_EXCEEDED_CODE, message: 'x' })).toBe(true)
    expect(isContextWindowExceededError({ code: 'OTHER', message: 'prompt is too long' })).toBe(false)
    expect(isContextWindowExceededError(new Error('prompt is too long'))).toBe(false)
    expect(isContextWindowExceededError(null)).toBe(false)
  })
})
