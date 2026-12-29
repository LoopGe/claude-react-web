// Edge policy for API GET JSON responses: weak ETag + conditional 304 +
// on-the-fly Brotli/Gzip compression for larger payloads.
//
// GET JSON is buffered to compute the ETag and (when beneficial) compress the
// body; every other method/type passes through untouched. `Cache-Control:
// private, no-cache` (only when the route did not set its own policy) makes
// browsers keep the body and revalidate with If-None-Match — unchanged history
// pages then cost a 304 instead of re-downloading the page.

import { createHash } from 'node:crypto'
import { brotliCompress, constants, gzip } from 'node:zlib'
import { promisify } from 'node:util'
import type { MiddlewareHandler } from 'hono'
import {
  acceptedEncodings,
  etagMatches,
  isCompressibleContentType,
  PRECOMPRESS_MIN_BYTES,
  type ContentEncoding,
} from '../shared/static-asset-policy.js'

const brotliAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

const DYNAMIC_BROTLI_QUALITY = 4
const DYNAMIC_GZIP_LEVEL = 6
const JSON_CONTENT_TYPE_RE = /^\s*application\/(?:[\w.+-]+\+)?json\b/i

const RETAINED_304_HEADERS = ['etag', 'cache-control', 'vary', 'content-location']

function appendVary(headers: Headers, value: string): void {
  const current = headers.get('Vary')
  if (!current) {
    headers.set('Vary', value)
    return
  }
  const tokens = current.split(',').map((token) => token.trim().toLowerCase())
  if (tokens.includes(value.toLowerCase()) || tokens.includes('*')) return
  headers.set('Vary', `${current}, ${value}`)
}

async function compressBody(body: Buffer, encoding: ContentEncoding): Promise<Buffer> {
  if (encoding === 'br') {
    return brotliAsync(body, {
      params: { [constants.BROTLI_PARAM_QUALITY]: DYNAMIC_BROTLI_QUALITY },
    })
  }
  return gzipAsync(body, { level: DYNAMIC_GZIP_LEVEL })
}

export function apiResponseMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    await next()
    const res = c.res
    if (
      c.req.method !== 'GET' ||
      res.status !== 200 ||
      !res.body ||
      res.headers.has('Content-Encoding') ||
      !JSON_CONTENT_TYPE_RE.test(res.headers.get('Content-Type') ?? '')
    ) {
      return
    }
    const body = Buffer.from(await res.arrayBuffer())
    const headers = new Headers(res.headers)
    let etag = headers.get('ETag')
    if (!etag) {
      etag = `W/"${createHash('sha1').update(body).digest('base64url')}"`
      headers.set('ETag', etag)
    } else if (!etag.startsWith('W/')) {
      etag = `W/${etag}`
      headers.set('ETag', etag)
    }
    if (!headers.has('Cache-Control')) headers.set('Cache-Control', 'private, no-cache')

    if (etagMatches(c.req.header('If-None-Match'), etag)) {
      const retained = new Headers()
      for (const name of RETAINED_304_HEADERS) {
        const value = headers.get(name)
        if (value !== null) retained.set(name, value)
      }
      c.res = new Response(null, { status: 304, statusText: 'Not Modified', headers: retained })
      return
    }

    let out: Buffer = body
    if (
      body.length >= PRECOMPRESS_MIN_BYTES &&
      isCompressibleContentType(headers.get('Content-Type'))
    ) {
      for (const encoding of acceptedEncodings(c.req.header('Accept-Encoding'))) {
        const compressed = await compressBody(body, encoding)
        if (compressed.length >= body.length) continue
        headers.set('Content-Encoding', encoding)
        appendVary(headers, 'Accept-Encoding')
        out = compressed
        break
      }
    }
    headers.delete('Transfer-Encoding')
    headers.set('Content-Length', String(out.length))
    // Node's Buffer is a Uint8Array over ArrayBufferLike; DOM's Response
    // BodyInit is typed over ArrayBuffer. The runtime value is a valid
    // BodyInit, so narrow the buffer view without copying the payload.
    c.res = new Response(out as unknown as Uint8Array<ArrayBuffer>, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }
}
