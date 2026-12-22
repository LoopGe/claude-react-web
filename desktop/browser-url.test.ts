import { describe, expect, it } from 'vitest'
import { externalHttpUrl } from './browser-url.js'

describe('externalHttpUrl', () => {
  it('accepts http(s) URLs without credentials', () => {
    expect(externalHttpUrl('https://gerrit.example/c/1')).toBe('https://gerrit.example/c/1')
    expect(externalHttpUrl('http://localhost:5174/')).toBe('http://localhost:5174/')
  })

  it('refuses non-network schemes, malformed input and embedded credentials', () => {
    expect(externalHttpUrl('javascript:alert(1)')).toBeNull()
    expect(externalHttpUrl('file:///C:/x.txt')).toBeNull()
    expect(externalHttpUrl('mailto:a@example.com')).toBeNull()
    expect(externalHttpUrl('crw://app/index.html')).toBeNull()
    expect(externalHttpUrl('not a url')).toBeNull()
    expect(externalHttpUrl('https://user:pass@example.com/')).toBeNull()
    expect(externalHttpUrl('https://user@example.com/')).toBeNull()
  })
})
