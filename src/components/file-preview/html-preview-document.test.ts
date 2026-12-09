// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { HTML_PREVIEW_CSP, buildHtmlPreviewDocument } from './html-preview-document'

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html')
}

describe('buildHtmlPreviewDocument', () => {
  it('wraps a fragment into a complete document', () => {
    const out = buildHtmlPreviewDocument('<h1 id="title">Hello</h1>')
    expect(out).not.toBeNull()
    const doc = parse(out!)
    expect(doc.querySelector('#title')?.textContent).toBe('Hello')
    expect(doc.documentElement.tagName).toBe('HTML')
  })

  it('preserves a full document head and body', () => {
    const out = buildHtmlPreviewDocument(
      '<!doctype html><html lang="zh"><head><title>T</title></head><body class="page"><p>Body</p></body></html>',
    )
    expect(out).not.toBeNull()
    const doc = parse(out!)
    expect(doc.documentElement.lang).toBe('zh')
    expect(doc.title).toBe('T')
    expect(doc.body.className).toBe('page')
    expect(doc.querySelector('p')?.textContent).toBe('Body')
  })

  it('puts the CSP meta first, before page content', () => {
    const out = buildHtmlPreviewDocument('<head><script src="https://example.com/x.js"></script></head><body>x</body>')
    const doc = parse(out!)
    const first = doc.head.firstElementChild
    expect(first?.tagName).toBe('META')
    expect(first?.getAttribute('charset')).toBe('utf-8')
    const csp = doc.head.querySelector('meta[http-equiv="Content-Security-Policy"]')
    expect(csp).not.toBeNull()
    expect(csp?.getAttribute('content')).toBe(HTML_PREVIEW_CSP)
    expect(csp?.getAttribute('content')).toContain("default-src 'none'")
    expect(csp?.getAttribute('content')).toContain("connect-src 'none'")
    expect(csp?.getAttribute('content')).toContain("frame-src 'none'")
  })

  it('removes base, meta refresh and speculative link hints', () => {
    const out = buildHtmlPreviewDocument(
      '<head>' +
        '<base href="https://example.com/">' +
        '<meta http-equiv="refresh" content="0;url=https://example.com/">' +
        '<link rel="dns-prefetch" href="//example.com">' +
        '<link rel="preconnect" href="https://example.com">' +
        '<link rel="prefetch" href="https://example.com/x">' +
        '<link rel="stylesheet" href="data:text/css,body{}">' +
        '</head><body>x</body>',
    )
    const doc = parse(out!)
    expect(doc.querySelector('base')).toBeNull()
    expect(doc.querySelector('meta[http-equiv="refresh"]')).toBeNull()
    expect(doc.querySelector('link[rel="dns-prefetch"]')).toBeNull()
    expect(doc.querySelector('link[rel="preconnect"]')).toBeNull()
    expect(doc.querySelector('link[rel="prefetch"]')).toBeNull()
    // The policy removes only speculative hints; a data stylesheet is not
    // a hint and is left for the CSP to judge.
    expect(doc.querySelector('link[rel="stylesheet"]')).not.toBeNull()
  })

  it('injects a static link/form guard with no page content interpolated', () => {
    const out = buildHtmlPreviewDocument('<body><a id="x" href="https://example.com">x</a></body>')
    const doc = parse(out!)
    const scripts = [...doc.querySelectorAll('script')]
    const guard = scripts.find((s) => s.textContent?.includes('composedPath'))
    expect(guard).toBeTruthy()
    expect(guard?.textContent).toContain('preventDefault')
    expect(guard?.textContent).not.toContain('example.com')
    expect(guard?.textContent).not.toContain('<a')
  })

  it('returns a valid empty document for empty input', () => {
    const out = buildHtmlPreviewDocument('')
    expect(out).not.toBeNull()
    const doc = parse(out!)
    expect(doc.body).toBeTruthy()
    expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')).not.toBeNull()
  })
})