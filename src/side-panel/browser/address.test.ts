import { describe, expect, it } from 'vitest'
import { MAX_BROWSER_URL_LENGTH, parseBrowserAddress } from './address'

describe('parseBrowserAddress', () => {
  it('accepts https and http targets', () => {
    expect(parseBrowserAddress('https://example.com/a?b=1')).toEqual({
      ok: true,
      target: { kind: 'https', url: 'https://example.com/a?b=1', title: 'example.com' },
    })
    expect(parseBrowserAddress('http://example.com')).toEqual({
      ok: true,
      target: { kind: 'http', url: 'http://example.com/', title: 'example.com' },
    })
  })

  it('defaults a schemeless host to https, loopback ports included', () => {
    expect(parseBrowserAddress('example.com')?.ok).toBe(true)
    expect(parseBrowserAddress('example.com')).toMatchObject({
      target: { kind: 'https', url: 'https://example.com/' },
    })
    // `localhost:3000` must not read as a scheme — the port disambiguates.
    expect(parseBrowserAddress('localhost:3000')).toMatchObject({
      ok: true,
      target: { kind: 'https', url: 'https://localhost:3000/' },
    })
  })

  it('rejects an empty address', () => {
    expect(parseBrowserAddress('   ')).toEqual({ ok: false, reason: 'empty' })
  })

  it('rejects non-http(s) schemes', () => {
    expect(parseBrowserAddress('file:///etc/passwd')).toEqual({ ok: false, reason: 'protocol' })
    expect(parseBrowserAddress('javascript:alert(1)')).toEqual({ ok: false, reason: 'protocol' })
    expect(parseBrowserAddress('data:text/html,x')).toEqual({ ok: false, reason: 'protocol' })
    expect(parseBrowserAddress('ws://example.com')).toEqual({ ok: false, reason: 'protocol' })
  })

  it('rejects embedded credentials', () => {
    expect(parseBrowserAddress('https://user:pass@example.com/')).toEqual({
      ok: false,
      reason: 'credentials',
    })
    expect(parseBrowserAddress('https://user@example.com/')).toEqual({
      ok: false,
      reason: 'credentials',
    })
  })

  it('rejects the application origin, exact origin only', () => {
    const origin = 'http://localhost:3456'
    expect(parseBrowserAddress('http://localhost:3456/api/x', origin)).toEqual({
      ok: false,
      reason: 'application-origin',
    })
    // Same host, different port is a different origin — allowed (dev servers).
    expect(parseBrowserAddress('http://localhost:5173/', origin).ok).toBe(true)
  })

  it('fails closed on an unparseable application origin (caller bug throws)', () => {
    expect(() => parseBrowserAddress('https://example.com/', 'not a url')).toThrow()
  })

  it('rejects malformed input and over-length addresses', () => {
    expect(parseBrowserAddress('http://')).toEqual({ ok: false, reason: 'invalid' })
    expect(parseBrowserAddress('https://exa mple.com')).toEqual({ ok: false, reason: 'invalid' })
    expect(parseBrowserAddress(`https://example.com/${'a'.repeat(MAX_BROWSER_URL_LENGTH)}`)).toEqual(
      { ok: false, reason: 'invalid' },
    )
  })
})
