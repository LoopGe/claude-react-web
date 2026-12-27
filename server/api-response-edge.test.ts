import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { apiResponseMiddleware } from './api-response-edge'

const BIG_PAYLOAD = { data: 'compress me '.repeat(1024) }
const BIG_JSON = JSON.stringify(BIG_PAYLOAD)

function makeApp(): Hono {
  const app = new Hono()
  app.use('*', apiResponseMiddleware())
  app.get('/big', (c) => c.json(BIG_PAYLOAD))
  app.get('/small', (c) => c.json({ ok: true }))
  app.get('/stored', (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json({ stored: true })
  })
  app.post('/big', (c) => c.json(BIG_PAYLOAD))
  return app
}

describe('apiResponseMiddleware', () => {
  it('adds weak ETag + revalidation headers and compresses br/gzip for larger JSON', async () => {
    const app = makeApp()
    const br = await app.request('http://x/big', { headers: { 'Accept-Encoding': 'gzip, br' } })
    expect(br.status).toBe(200)
    expect(br.headers.get('Content-Encoding')).toBe('br')
    expect(br.headers.get('Vary')).toContain('Accept-Encoding')
    expect(br.headers.get('ETag')).toMatch(/^W\//)
    expect(br.headers.get('Cache-Control')).toBe('private, no-cache')
    expect(br.headers.get('Content-Length')).toBeTruthy()
    const brBody = brotliDecompressSync(Buffer.from(await br.arrayBuffer())).toString('utf8')
    expect(JSON.parse(brBody)).toEqual(BIG_PAYLOAD)

    const gz = await app.request('http://x/big', { headers: { 'Accept-Encoding': 'gzip' } })
    expect(gz.headers.get('Content-Encoding')).toBe('gzip')
    const gzBody = gunzipSync(Buffer.from(await gz.arrayBuffer())).toString('utf8')
    expect(JSON.parse(gzBody)).toEqual(BIG_PAYLOAD)

    const identity = await app.request('http://x/big')
    expect(identity.headers.get('Content-Encoding')).toBeNull()
    expect(await identity.text()).toBe(BIG_JSON)
  })

  it('returns 304 for a matching If-None-Match and keeps small JSON uncompressed', async () => {
    const app = makeApp()
    const first = await app.request('http://x/big', { headers: { 'Accept-Encoding': 'br' } })
    const etag = first.headers.get('ETag')!
    const notModified = await app.request('http://x/big', {
      headers: { 'Accept-Encoding': 'br', 'If-None-Match': etag },
    })
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get('ETag')).toBe(etag)
    expect(notModified.headers.get('Cache-Control')).toBe('private, no-cache')
    expect(await notModified.text()).toBe('')

    const small = await app.request('http://x/small', { headers: { 'Accept-Encoding': 'br' } })
    expect(small.headers.get('Content-Encoding')).toBeNull()
    expect(small.headers.get('ETag')).toMatch(/^W\//)
    expect(small.headers.get('Cache-Control')).toBe('private, no-cache')
    expect(await small.json()).toEqual({ ok: true })

    const stored = await app.request('http://x/stored')
    expect(stored.headers.get('Cache-Control')).toBe('no-store')
  })

  it('leaves non-GET responses alone', async () => {
    const app = makeApp()
    const post = await app.request('http://x/big', {
      method: 'POST',
      headers: { 'Accept-Encoding': 'br' },
    })
    expect(post.headers.get('ETag')).toBeNull()
    expect(post.headers.get('Content-Encoding')).toBeNull()
    expect(await post.json()).toEqual(BIG_PAYLOAD)
  })
})
