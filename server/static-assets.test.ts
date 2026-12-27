import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createSpaFallback,
  createStaticAssetsHandler,
  IMMUTABLE_CACHE_CONTROL,
  resolveStaticFile,
} from './static-assets'

let dir: string | undefined

afterEach(async () => {
  if (dir) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    dir = undefined
  }
})

const BIG_JS = 'export const payload = "' + 'compress me '.repeat(500) + '"\n'
const INDEX_HTML = '<!doctype html><html><body>' + 'app shell '.repeat(300) + '</body></html>'

async function fixture(): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), 'crw-static-'))
  const root = join(dir, 'client')
  await mkdir(join(root, 'assets'), { recursive: true })
  await writeFile(join(dir, 'outside.txt'), 'top secret outside root')
  await writeFile(join(root, 'index.html'), INDEX_HTML)
  await writeFile(join(root, 'index.html.br'), brotliCompressSync(INDEX_HTML))
  await writeFile(join(root, 'index.html.gz'), gzipSync(INDEX_HTML))
  await writeFile(join(root, 'assets', 'app-abc123.js'), BIG_JS)
  await writeFile(join(root, 'assets', 'app-abc123.js.br'), brotliCompressSync(BIG_JS))
  await writeFile(join(root, 'assets', 'app-abc123.js.gz'), gzipSync(BIG_JS))
  return root
}

function makeApp(root: string): Hono {
  const app = new Hono()
  app.use('/*', createStaticAssetsHandler(root))
  const fallback = createSpaFallback(root)
  app.get('*', (c) => (fallback ? fallback.respond(c) : c.text('missing', 404)))
  return app
}

describe('static assets handler', () => {
  it('serves precompressed br/gzip variants with immutable caching and Vary', async () => {
    const root = await fixture()
    const app = makeApp(root)

    const br = await app.request('http://x/assets/app-abc123.js', {
      headers: { 'Accept-Encoding': 'gzip, deflate, br' },
    })
    expect(br.status).toBe(200)
    expect(br.headers.get('Content-Encoding')).toBe('br')
    expect(br.headers.get('Content-Type')).toMatch(/javascript/)
    expect(br.headers.get('Cache-Control')).toBe(IMMUTABLE_CACHE_CONTROL)
    expect(br.headers.get('Vary')).toContain('Accept-Encoding')
    expect(br.headers.get('ETag')).toBeTruthy()
    expect(brotliDecompressSync(Buffer.from(await br.arrayBuffer())).toString('utf8')).toBe(BIG_JS)

    const gz = await app.request('http://x/assets/app-abc123.js', {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(gz.headers.get('Content-Encoding')).toBe('gzip')
    expect(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString('utf8')).toBe(BIG_JS)

    const plain = await app.request('http://x/assets/app-abc123.js')
    expect(plain.status).toBe(200)
    expect(plain.headers.get('Content-Encoding')).toBeNull()
    expect(await plain.text()).toBe(BIG_JS)
  })

  it('returns 304 for a matching If-None-Match and supports HEAD', async () => {
    const root = await fixture()
    const app = makeApp(root)
    const first = await app.request('http://x/assets/app-abc123.js', {
      headers: { 'Accept-Encoding': 'br' },
    })
    const etag = first.headers.get('ETag')!
    const second = await app.request('http://x/assets/app-abc123.js', {
      headers: { 'Accept-Encoding': 'br', 'If-None-Match': etag },
    })
    expect(second.status).toBe(304)
    expect(second.headers.get('ETag')).toBe(etag)
    expect(second.headers.get('Cache-Control')).toBe(IMMUTABLE_CACHE_CONTROL)
    expect(await second.text()).toBe('')

    const head = await app.request('http://x/assets/app-abc123.js', {
      method: 'HEAD',
      headers: { 'Accept-Encoding': 'br' },
    })
    expect(head.status).toBe(200)
    expect(head.headers.get('Content-Encoding')).toBe('br')
    expect(head.headers.get('Content-Length')).toBeTruthy()
    expect(await head.text()).toBe('')
  })

  it('serves index.html with no-cache and compresses/304s the SPA fallback', async () => {
    const root = await fixture()
    const app = makeApp(root)
    const rootRes = await app.request('http://x/', { headers: { 'Accept-Encoding': 'br' } })
    expect(rootRes.status).toBe(200)
    expect(rootRes.headers.get('Cache-Control')).toBe('no-cache')
    expect(rootRes.headers.get('Content-Encoding')).toBe('br')
    expect(brotliDecompressSync(Buffer.from(await rootRes.arrayBuffer())).toString('utf8')).toBe(INDEX_HTML)

    const deep = await app.request('http://x/sessions/some-id', {
      headers: { 'Accept-Encoding': 'br' },
    })
    expect(deep.status).toBe(200)
    expect(deep.headers.get('Content-Encoding')).toBe('br')
    expect(deep.headers.get('Cache-Control')).toBe('no-cache')
    const etag = deep.headers.get('ETag')!
    expect(etag.startsWith('W/')).toBe(true)
    expect(await deep.text().catch(() => '')).not.toContain('<!doctype') // body is compressed bytes
    const notModified = await app.request('http://x/sessions/some-id', {
      headers: { 'Accept-Encoding': 'br', 'If-None-Match': etag },
    })
    expect(notModified.status).toBe(304)
  })

  it('falls through for missing files and rejects traversal', async () => {
    const root = await fixture()
    const app = makeApp(root)
    const missing = await app.request('http://x/assets/missing.js')
    expect(missing.status).toBe(200)
    expect(missing.headers.get('Content-Type')).toContain('text/html')
    expect(await missing.text()).toBe(INDEX_HTML)

    for (const path of ['/../outside.txt', '/assets/../../outside.txt', '/assets/%2e%2e/%2e%2e/outside.txt']) {
      const traversal = await app.request(`http://x${path}`)
      expect(await traversal.text()).not.toContain('top secret')
    }
    expect(resolveStaticFile(root, '/../outside.txt')).toBeNull()
    expect(resolveStaticFile(root, '/assets/../outside.txt')).toBeNull()
  })
})
