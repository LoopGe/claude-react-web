// Static client-asset middleware + SPA fallback.
//
// Replaces @hono/node-server's serveStatic so every static response gets:
//   - precompressed `.br` / `.gz` sibling selection (build-time plugin),
//   - a strong stat-based ETag with If-None-Match → 304,
//   - long-lived immutable Cache-Control for Vite's hashed `/assets/*`
//     and `no-cache` revalidation for unhashed files (index.html, sw.js),
//   - streaming bodies with Content-Length and Vary: Accept-Encoding.
//
// Only existing regular files are served; everything else falls through to
// routing / the SPA fallback. Path traversal is rejected with the same rules
// serveStatic used.

import { createReadStream, readFileSync, statSync, type Stats } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import type { Context, MiddlewareHandler } from 'hono'
import { getMimeType } from 'hono/utils/mime'
import {
  acceptedEncodings,
  etagMatches,
  isCompressibleContentType,
  PRECOMPRESS_MIN_BYTES,
  type ContentEncoding,
} from '../shared/static-asset-policy.js'

export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable'
export const REVALIDATE_CACHE_CONTROL = 'no-cache'

const ENCODING_SUFFIX: Record<ContentEncoding, string> = { br: '.br', gzip: '.gz' }

function safeStat(path: string): Stats | null {
  try {
    return statSync(path)
  } catch {
    return null
  }
}

/** Resolve a request path to an existing regular file under root (directory
 *  requests resolve to their index.html). null = no static file. */
export function resolveStaticFile(root: string, reqPath: string): { path: string; stat: Stats } | null {
  let decoded: string
  try {
    decoded = decodeURI(reqPath)
  } catch {
    return null
  }
  if (
    decoded.includes('\0') ||
    /(?:^|[/\\])\.{1,2}(?:$|[/\\])|[/\\]{2}/.test(decoded)
  ) return null
  const rootPath = resolve(root)
  const relative = decoded.replace(/^[/\\]+/, '')
  let filePath = resolve(rootPath, relative)
  if (filePath !== rootPath && !filePath.startsWith(rootPath + sep)) return null
  let stat = safeStat(filePath)
  if (!stat) return null
  if (stat.isDirectory()) {
    filePath = join(filePath, 'index.html')
    stat = safeStat(filePath)
  }
  if (!stat || !stat.isFile()) return null
  return { path: filePath, stat }
}

interface SelectedVariant {
  path: string
  stat: Stats
  encoding: ContentEncoding | null
  mimeType: string
  compressible: boolean
}

export function selectStaticVariant(
  filePath: string,
  stat: Stats,
  acceptEncoding: string | undefined,
): SelectedVariant {
  const mimeType = getMimeType(filePath) || 'application/octet-stream'
  const compressible = isCompressibleContentType(mimeType) && stat.size >= PRECOMPRESS_MIN_BYTES
  if (compressible) {
    for (const encoding of acceptedEncodings(acceptEncoding)) {
      const variantPath = filePath + ENCODING_SUFFIX[encoding]
      const variantStat = safeStat(variantPath)
      if (variantStat?.isFile()) {
        return { path: variantPath, stat: variantStat, encoding, mimeType, compressible }
      }
    }
  }
  return { path: filePath, stat, encoding: null, mimeType, compressible }
}

function staticEtag(variant: SelectedVariant): string {
  const tag = `${variant.encoding ?? 'raw'}-${variant.stat.size.toString(16)}-${Math.floor(variant.stat.mtimeMs).toString(16)}`
  return `"${tag}"`
}

function cacheControlFor(reqPath: string): string {
  // Vite emits every hashed asset under /assets/ (JS, CSS, fonts, images).
  // Everything else (index.html, sw.js, favicon, tool-server-icons) has no
  // content hash and must revalidate.
  return reqPath.startsWith('/assets/') ? IMMUTABLE_CACHE_CONTROL : REVALIDATE_CACHE_CONTROL
}

export function createStaticAssetsHandler(root: string): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next()
    const found = resolveStaticFile(root, c.req.path)
    if (!found) return next()
    const reqPath = c.req.path
    const variant = selectStaticVariant(found.path, found.stat, c.req.header('Accept-Encoding'))
    const etag = staticEtag(variant)
    const cacheControl = cacheControlFor(reqPath)
    const headerMap = new Headers({
      'Content-Type': variant.mimeType,
      ETag: etag,
      'Cache-Control': cacheControl,
    })
    if (variant.compressible) headerMap.set('Vary', 'Accept-Encoding')
    if (variant.encoding) headerMap.set('Content-Encoding', variant.encoding)

    if (etagMatches(c.req.header('If-None-Match'), etag)) {
      return new Response(null, { status: 304, headers: headerMap })
    }
    headerMap.set('Content-Length', String(variant.stat.size))
    if (c.req.method === 'HEAD') {
      return new Response(null, { status: 200, headers: headerMap })
    }
    const stream = Readable.toWeb(createReadStream(variant.path)) as unknown as ConstructorParameters<typeof Response>[0]
    return new Response(stream, { status: 200, headers: headerMap })
  }
}

export interface SpaFallback {
  respond(c: Context): Response
}

/** Build the SPA index.html responder once (files read at startup, like the
 *  previous cached index.html). Returns null when index.html is missing. */
export function createSpaFallback(root: string): SpaFallback | null {
  const indexPath = resolve(root, 'index.html')
  let html: Buffer
  try {
    html = readFileSync(indexPath)
  } catch {
    return null
  }
  const variants: Partial<Record<ContentEncoding, Buffer>> = {}
  for (const encoding of ['br', 'gzip'] as const) {
    try {
      const compressed = readFileSync(indexPath + ENCODING_SUFFIX[encoding])
      if (compressed.length < html.length) variants[encoding] = compressed
    } catch {
      // optional sibling
    }
  }
  const etag = `W/"${createHash('sha1').update(html).digest('base64url')}"`
  const hasCompressed = Object.keys(variants).length > 0
  return {
    respond(c) {
      const headers = new Headers({
        'Content-Type': 'text/html; charset=UTF-8',
        ETag: etag,
        'Cache-Control': REVALIDATE_CACHE_CONTROL,
      })
      if (hasCompressed) headers.set('Vary', 'Accept-Encoding')
      if (etagMatches(c.req.header('If-None-Match'), etag)) {
        return new Response(null, { status: 304, headers })
      }
      let body: Buffer | null = c.req.method === 'HEAD' ? null : html
      for (const encoding of acceptedEncodings(c.req.header('Accept-Encoding'))) {
        const compressed = variants[encoding]
        if (!compressed) continue
        headers.set('Content-Encoding', encoding)
        headers.set('Content-Length', String(compressed.length))
        body = c.req.method === 'HEAD' ? null : compressed
        break
      }
      if (!headers.has('Content-Length')) headers.set('Content-Length', String(html.length))
      // Buffer is a valid Node Response body; DOM's BodyInit rejects the
      // ArrayBufferLike generic, so narrow the view without copying bytes.
      return new Response(body === null ? null : body as unknown as Uint8Array<ArrayBuffer>, { status: 200, headers })
    },
  }
}
