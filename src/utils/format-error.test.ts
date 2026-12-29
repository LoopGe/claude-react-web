import { describe, expect, it } from 'vitest'
import { formatApiErrorForDisplay, formatError } from './format-error.js'

describe('formatError', () => {
  it('returns the message for Error instances', () => {
    expect(formatError(new Error('boom'))).toBe('boom')
  })

  it('stringifies non-Error values', () => {
    expect(formatError('plain')).toBe('plain')
    expect(formatError(42)).toBe('42')
  })
})

describe('formatApiErrorForDisplay', () => {
  it('reduces the gateway envelope to its status code', () => {
    // Shape captured from a real failed turn: the gateway wraps the upstream
    // provider error in an SSE body, which itself is JSON.
    const raw = 'Anthropic API 400: {"error":{"type":"upstream_error","message":"event:error\\ndata:{\\"request_id\\":\\"d32f92d3-ac9c-94da-92ca-9e391f220d92\\",\\"code\\":\\"InvalidParameter\\",\\"message\\":\\"Range of input length should be [1, 1048576]\\"}"},"request_id":"ff1148ac75692626b9822809ed087061"}'
    expect(formatApiErrorForDisplay(raw)).toBe('Anthropic API 400')
  })

  it('reduces every body shape (JSON, plain text, empty) to the status code', () => {
    expect(
      formatApiErrorForDisplay('Anthropic API 529: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'),
    ).toBe('Anthropic API 529')
    expect(formatApiErrorForDisplay('Anthropic API 500: {"error":"internal failure"}')).toBe('Anthropic API 500')
    expect(
      formatApiErrorForDisplay('Anthropic API 429: {"error":{"type":"rate_limit_error"}}'),
    ).toBe('Anthropic API 429')
    expect(formatApiErrorForDisplay('Anthropic API 502: bad gateway\nplease retry')).toBe('Anthropic API 502')
    expect(formatApiErrorForDisplay('Anthropic API 400: ')).toBe('Anthropic API 400')
  })

  it('passes non-envelope text through untouched', () => {
    const other = 'API Error: Connection closed mid-response. The response above may be incomplete.'
    expect(formatApiErrorForDisplay(other)).toBe(other)
  })
})