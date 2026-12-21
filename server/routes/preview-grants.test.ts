// Preview-grant routes: minting (JSON-only, path/origin validation), the
// directory-confined serve route (MIME, CSP, guard injection, hazard
// stripping, escape rejection), and the grant store's TTL/LRU semantics.

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Hono } from 'hono'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createErrorHandler } from '../errors.js'
import { tempDir } from '../__test-utils__/index.js'
import {
  MAX_PREVIEW_GRANTS,
  PREVIEW_GRANT_TTL_MS,
  PreviewGrantStore,
  buildPreviewGrantRouter,
  previewCsp,
  resolveGrantPath,
} from './preview-grants.js'

let dir: string

function makeApp(): Hono {
  const app = new Hono()
  app.onError(createErrorHandler('[test]'))
  // Mirror production: the API router mounts under /api, and the grant's
  // returned URLs carry that prefix.
  app.route('/api', buildPreviewGrantRouter())
  return app
}

const ORIGIN = 'http://localhost:3456'

function mint(app: Hono, path: string, origin = ORIGIN, contentType = 'application/json') {
  return app.request('/api/preview-grants', {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: JSON.stringify({ path, origin }),
  })
}

beforeEach(() => {
  dir = tempDir('preview-grants')
  writeFileSync(
    join(dir, 'd.html'),
    '<!DOCTYPE html><html><head><title>t</title>' +
      '<base href="https://cdn.example/">' +
      '<meta http-equiv="refresh" content="0;url=https://evil.example/">' +
      '</head><body><link rel="stylesheet" href="mock.css">' +
      '<a href="index.html">B</a><a href="https://evil.example/">out</a>' +
      '</body></html>',
  )
  writeFileSync(join(dir, 'mock.css'), 'body{color:red}')
  writeFileSync(join(dir, 'mock-data.js'), 'window.X=1')
  writeFileSync(join(dir, 'logo.png'), Buffer.from([0x89, 0x50]))
  writeFileSync(join(dir, 'other.txt'), 'plain')
  mkdirSync(join(dir, 'sub'))
  writeFileSync(join(dir, 'sub', 'nested.css'), 'p{}')
  writeFileSync(join(dir, '..', 'outside.css'), 'nope')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  // The escape fixture lives in the shared temp parent; clean it too.
  rmSync(join(dir, '..', 'outside.css'), { force: true })
})

describe('POST /preview-grants', () => {
  it('mints a grant for an html file and returns its url', async () => {
    const app = makeApp()
    const res = await mint(app, join(dir, 'd.html'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { grantId: string; url: string }
    expect(body.grantId).toMatch(/^[0-9a-f-]{36}$/)
    expect(body.url).toBe(`/api/preview/${body.grantId}/d.html`)
  })

  it('rejects a null JSON body with 400 (not 500)', async () => {
    const app = makeApp()
    const res = await app.request('/api/preview-grants', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'null',
    })
    expect(res.status).toBe(400)
  })

  it('rejects non-JSON bodies (CSRF surface)', async () => {
    const app = makeApp()
    const res = await mint(app, join(dir, 'd.html'), ORIGIN, 'text/plain')
    expect(res.status).toBe(415)
  })

  it('rejects relative paths, non-html files, missing files and bad origins', async () => {
    const app = makeApp()
    expect((await mint(app, 'd.html')).status).toBe(400)
    expect((await mint(app, join(dir, 'mock.css'))).status).toBe(400)
    expect((await mint(app, join(dir, 'missing.html'))).status).toBe(404)
    expect((await mint(app, join(dir, 'd.html'), 'http://localhost:3456/x')).status).toBe(400)
    expect((await mint(app, join(dir, 'd.html'), 'http://u:p@localhost:3456')).status).toBe(400)
    expect((await mint(app, join(dir, 'd.html'), 'javascript:alert(1)')).status).toBe(400)
    expect((await mint(app, join(dir, 'd.html'), 'crw://app')).status).toBe(200)
  })
})

describe('GET /api/preview/:grantId/*', () => {
  async function grant(app: Hono): Promise<{ grantId: string; url: string }> {
    const res = await mint(app, join(dir, 'd.html'))
    return (await res.json()) as { grantId: string; url: string }
  }

  it('serves the document with CSP, guard and hazards stripped', async () => {
    const app = makeApp()
    const { grantId, url } = await grant(app)
    const res = await app.request(url)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cache-control')).toBe('no-store')
    const csp = res.headers.get('content-security-policy') ?? ''
    expect(csp).toContain('default-src \'none\'')
    expect(csp).toContain(`script-src 'unsafe-inline' ${ORIGIN}/api/preview/${grantId}/`)
    expect(csp).toContain(`connect-src ${ORIGIN}/api/preview/${grantId}/`)
    expect(csp).toContain("form-action 'none'")
    const html = await res.text()
    // The guard rides right after <head> and allows in-grant nav only.
    expect(html).toContain(`/api/preview/${grantId}/`)
    expect(html.indexOf('<script>')).toBeLessThan(html.indexOf('<title>'))
    // <base> and meta-refresh are stripped before serving.
    expect(html).not.toContain('<base')
    expect(html.toLowerCase()).not.toContain('http-equiv')
    // The document body is untouched.
    expect(html).toContain('href="mock.css"')
  })

  it('serves sibling assets with their MIME types', async () => {
    const app = makeApp()
    const { grantId } = await grant(app)
    const base = `/api/preview/${grantId}/`
    const css = await app.request(`${base}mock.css`)
    expect(css.status).toBe(200)
    expect(css.headers.get('content-type')).toContain('text/css')
    expect(await css.text()).toBe('body{color:red}')
    const js = await app.request(`${base}mock-data.js`)
    expect(js.headers.get('content-type')).toContain('text/javascript')
    const png = await app.request(`${base}logo.png`)
    expect(png.headers.get('content-type')).toContain('image/png')
    const txt = await app.request(`${base}other.txt`)
    expect(txt.headers.get('content-type')).toContain('text/plain')
    // Nested relative paths stay inside the grant.
    const nested = await app.request(`${base}sub/nested.css`)
    expect(nested.status).toBe(200)
  })

  it('answers the empty path with the document itself', async () => {
    const app = makeApp()
    const { grantId } = await grant(app)
    const res = await app.request(`/api/preview/${grantId}/`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
  })

  it('rejects path escapes and unknown grants', async () => {
    const app = makeApp()
    const { grantId } = await grant(app)
    const base = `/api/preview/${grantId}/`
    // A percent-encoded slash survives URL normalization and reaches the
    // confinement check (decoded once there) → 400.
    expect((await app.request(`${base}..%2Foutside.css`)).status).toBe(400)
    // Percent-encoded dot segments are collapsed by the URL parser before
    // routing, so the request never carries the grant id → unknown grant.
    expect((await app.request(`${base}%2e%2e/outside.css`)).status).toBe(404)
    expect((await app.request(`${base}C:%5Cwindows`)).status).toBe(400)
    expect((await app.request(`/api/preview/no-such/mock.css`)).status).toBe(404)
    expect((await app.request(`${base}missing.css`)).status).toBe(404)
  })

  it('serves the document minted from a forward-slash (client-style) path', async () => {
    const app = makeApp()
    const res = await mint(app, join(dir, 'd.html').replace(/\\/g, '/'))
    const { url } = (await res.json()) as { url: string }
    const doc = await app.request(url)
    expect(doc.status).toBe(200)
    expect(await doc.text()).toContain('<title>t</title>')
  })

  it('rejects a symlink inside the directory that points out of it', async () => {
    // Windows may refuse symlink creation without developer mode; skip then.
    try {
      symlinkSync(join(dir, '..', 'outside.css'), join(dir, 'leak.css'), 'file')
    } catch {
      return
    }
    const app = makeApp()
    const { grantId } = await grant(app)
    const res = await app.request(`/api/preview/${grantId}/leak.css`)
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('invalid preview path')
  })

  it('a quoted-attribute <head> cannot smuggle markup past the strip and guard', async () => {
    // The naive `[^>]*` head match would end at the attribute's inner `>`,
    // injecting the guard inside the title attribute (inert) while the
    // smuggled <base> survives. The quote-aware matcher closes the whole tag.
    writeFileSync(
      join(dir, 'sneaky.html'),
      '<!DOCTYPE html><html><head title="x><base href=\'/api/preview/OTHER/\'>">' +
        '<title>t</title></head><body>x</body></html>',
    )
    const app = makeApp()
    const res = await mint(app, join(dir, 'sneaky.html'))
    const { url } = (await res.json()) as { url: string }
    const doc = await app.request(url)
    const html = await doc.text()
    // The guard script is injected after the full head opening tag.
    expect(html).toMatch(/<script>[\s\S]*?location\.href/)
    const guardAt = html.indexOf('<script>')
    const headEnd = html.indexOf('>') + html.indexOf('>', html.indexOf('>') + 1)
    expect(guardAt).toBeGreaterThan(headEnd)
    // And the smuggled base is still gone (literal <base matched the strip).
    expect(html).not.toContain('<base')
  })

  it('adopts the crw://app origin for the desktop host', async () => {
    const app = makeApp()
    const res = await mint(app, join(dir, 'd.html'), 'crw://app')
    const { grantId, url } = (await res.json()) as { grantId: string; url: string }
    const doc = await app.request(url)
    expect(doc.headers.get('content-security-policy')).toContain(
      `script-src 'unsafe-inline' crw://app/api/preview/${grantId}/`,
    )
  })
})

describe('preview helpers', () => {
  it('previewCsp pins every capability to the grant path', () => {
    const csp = previewCsp('http://h:1', 'g')
    expect(csp).toContain('connect-src http://h:1/api/preview/g/')
    expect(csp).toContain("default-src 'none'")
  })

  it('resolveGrantPath rejects escapes and malformed input', () => {
    const root = join(dir, 'sub')
    expect(resolveGrantPath(root, 'nested.css')).toBe(join(root, 'nested.css'))
    // The input is the raw URL remainder; one decode happens inside.
    expect(resolveGrantPath(root, '100%25.css')).toBe(join(root, '100%.css'))
    expect(resolveGrantPath(root, '../mock.css')).toBeNull()
    expect(resolveGrantPath(root, 'a/../../mock.css')).toBeNull()
    expect(resolveGrantPath(root, 'x\0y')).toBeNull()
    expect(resolveGrantPath(root, 'C:\\x')).toBeNull()
  })
})

describe('PreviewGrantStore', () => {
  it('sliding-TTL expiry and LRU eviction', () => {
    let now = 0
    const store = new PreviewGrantStore(() => now)
    const id = store.mint('/root', '/root', 'd.html', ORIGIN)
    expect(store.get(id)?.document).toBe('d.html')
    // Access refreshes the TTL.
    now = PREVIEW_GRANT_TTL_MS - 1
    expect(store.get(id)).toBeDefined()
    now += PREVIEW_GRANT_TTL_MS - 1
    expect(store.get(id)).toBeDefined()
    // Idle past the TTL → gone.
    now += PREVIEW_GRANT_TTL_MS + 1
    expect(store.get(id)).toBeUndefined()
    // True LRU: `first` is re-accessed (moving to the tail), so the 65th
    // mint evicts the oldest UNACCESSED grant — the loop's first mint.
    const first = store.mint('/a', '/a', 'd.html', ORIGIN)
    let oldestUnaccessed = ''
    for (let i = 0; i < MAX_PREVIEW_GRANTS - 1; i++) {
      const minted = store.mint(`/r${i}`, `/r${i}`, 'd.html', ORIGIN)
      if (i === 0) oldestUnaccessed = minted
    }
    expect(store.get(first)).toBeDefined() // warm again after this access
    store.mint('/new', '/new', 'd.html', ORIGIN)
    expect(store.get(first)).toBeDefined()
    expect(store.get(oldestUnaccessed)).toBeUndefined()
  })
})
