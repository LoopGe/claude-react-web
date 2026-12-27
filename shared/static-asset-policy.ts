// Shared cache/compression policy for static assets and API JSON responses.
//
// One source of truth for what may be compressed and how Accept-Encoding is
// interpreted, consumed by both the Vite precompress plugin (build time) and
// the runtime static/API handlers.

export type ContentEncoding = 'br' | 'gzip'

/** Below this size compression's framing overhead outweighs the savings;
 *  both the build precompressor and the runtime handlers use the same bound. */
export const PRECOMPRESS_MIN_BYTES = 1024

/** Extensions the Vite build precompresses to sibling `.br` / `.gz` files.
 *  Keep in sync with `isCompressibleContentType` — a type only one side
 *  considers compressible would either ship dead `.br` files or never serve
 *  the precompressed one. */
const COMPRESSIBLE_EXTENSIONS = new Set([
  '.html', '.htm', '.js', '.mjs', '.cjs', '.css',
  '.svg', '.json', '.xml', '.txt', '.map',
])

export function isCompressibleAssetPath(path: string): boolean {
  const lower = path.toLowerCase()
  const dot = lower.lastIndexOf('.')
  if (dot < 0) return false
  return COMPRESSIBLE_EXTENSIONS.has(lower.slice(dot))
}

const COMPRESSIBLE_CONTENT_TYPE_RE =
  /^\s*(?:text\/[^;\s]+|application\/(?:javascript|ecmascript|json|xml|x-javascript|wasm|[a-z0-9.+-]+\+(?:json|xml))|image\/svg\+xml)(?:[;\s]|$)/i

export function isCompressibleContentType(contentType: string | null | undefined): boolean {
  return !!contentType && COMPRESSIBLE_CONTENT_TYPE_RE.test(contentType)
}

/** Accepted encodings in server preference order (higher q first; br wins
 *  ties). Returns [] when nothing supported is acceptable. */
export function acceptedEncodings(acceptEncoding: string | undefined): ContentEncoding[] {
  if (!acceptEncoding) return []
  const weights = new Map<string, number>()
  for (const part of acceptEncoding.split(',')) {
    const segments = part.split(';')
    const name = segments[0]?.trim().toLowerCase()
    if (!name) continue
    let q = 1
    for (const segment of segments.slice(1)) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(segment)
      if (match) q = Number(match[1])
    }
    if (Number.isFinite(q)) weights.set(name, q)
  }
  const weightOf = (encoding: string): number => {
    const direct = weights.get(encoding)
    if (direct !== undefined) return direct
    return weights.get('*') ?? 0
  }
  return (['br', 'gzip'] as const)
    .filter((encoding) => weightOf(encoding) > 0)
    .sort((a, b) => weightOf(b) - weightOf(a) || (a === 'br' ? -1 : 1))
}

/** Weak comparison per RFC 9110 §13.1.2 (If-None-Match uses weak comparison). */
export function etagMatches(ifNoneMatch: string | undefined | null, etag: string): boolean {
  if (!ifNoneMatch) return false
  const strip = (tag: string): string => tag.trim().replace(/^W\//, '')
  const target = strip(etag)
  return ifNoneMatch.split(',').some((candidate) => {
    const tag = candidate.trim()
    return tag === '*' || strip(tag) === target
  })
}
