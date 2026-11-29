// server/providers/native/mcp/elicitation.test.ts
import { describe, expect, it } from 'vitest'
import {
  mapMcpElicitationRequest,
  normalizeMcpElicitationResult,
  selectElicitationView,
  type NativeMcpElicitationView,
} from './elicitation.js'

function view(name: string, inFlight: () => number = () => 0): NativeMcpElicitationView {
  return {
    name,
    signal: new AbortController().signal,
    inFlight,
    handle: async () => ({ action: 'cancel' }),
  }
}

describe('MCP elicitation wire mapping', () => {
  it('normalizes an omitted mode to form and maps the schema', () => {
    const request = mapMcpElicitationRequest('asker', {
      message: 'Your name?',
      requestedSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    })
    expect(request).toMatchObject({
      serverName: 'asker',
      mode: 'form',
      message: 'Your name?',
      requestedSchema: { type: 'object' },
    })
  })

  it('maps url mode with the elicitation id and permission-display header', () => {
    const request = mapMcpElicitationRequest('auth', {
      mode: 'url',
      message: 'Authorize',
      url: 'https://example.com/oauth',
      elicitationId: 'elicit-1',
      _meta: {
        'anthropic/permissionDisplay': {
          title: 'Sign in',
          displayName: 'Acme',
          description: 'Authorize Acme to read your data',
        },
      },
    })
    expect(request).toEqual({
      serverName: 'auth',
      mode: 'url',
      message: 'Authorize',
      url: 'https://example.com/oauth',
      elicitationId: 'elicit-1',
      title: 'Sign in',
      displayName: 'Acme',
      description: 'Authorize Acme to read your data',
    })
  })

  it('degrades a malformed params payload instead of throwing', () => {
    expect(mapMcpElicitationRequest('s', null)).toEqual({ serverName: 's', message: '', mode: 'form' })
    expect(mapMcpElicitationRequest('s', { mode: 'nonsense', message: 42 })).toEqual({
      serverName: 's',
      message: '',
      mode: 'form',
    })
  })
})

describe('normalizeMcpElicitationResult', () => {
  it('drops content for non-accept actions', () => {
    expect(normalizeMcpElicitationResult({ action: 'decline', content: { name: 'Ada' } })).toEqual({
      action: 'decline',
    })
    expect(normalizeMcpElicitationResult({ action: 'accept', content: { name: 'Ada' } })).toEqual({
      action: 'accept',
      content: { name: 'Ada' },
    })
  })

  it('cancels an unknown or malformed answer', () => {
    expect(normalizeMcpElicitationResult(undefined)).toEqual({ action: 'cancel' })
    expect(normalizeMcpElicitationResult(null)).toEqual({ action: 'cancel' })
    expect(normalizeMcpElicitationResult({ action: 'yes' })).toEqual({ action: 'cancel' })
    expect(normalizeMcpElicitationResult({ action: 'accept', content: 'nope' })).toEqual({ action: 'accept' })
  })
})

describe('selectElicitationView', () => {
  it('routes to the sole view', () => {
    const only = view('only')
    expect(selectElicitationView([only])).toBe(only)
  })

  it('routes to the sole view with an in-flight call', () => {
    const idle = view('idle')
    const busy = view('busy', () => 1)
    const alsoIdle = view('also-idle')
    expect(selectElicitationView([idle, busy, alsoIdle])).toBe(busy)
  })

  it('fails closed on several idle views', () => {
    expect(selectElicitationView([view('a'), view('b')])).toBeUndefined()
  })

  it('fails closed on several busy views', () => {
    expect(selectElicitationView([view('a', () => 1), view('b', () => 2)])).toBeUndefined()
  })

  it('fails closed with no views', () => {
    expect(selectElicitationView([])).toBeUndefined()
  })
})
