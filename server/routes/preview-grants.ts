// Preview grants: a directory-scoped origin for HTML file previews (the
// opencode `oc-preview://` idea, on the app's own origin).
//
// The srcdoc preview could only ever run INLINE scripts and styles — a
// prototype whose CSS lives in a sibling file rendered unstyled. This route
// serves the previewed file's whole DIRECTORY under /api/preview/<grantId>/
// with a CSP that confines scripts, styles, media and relative fetches to
// that same path, so sibling assets load like a real static site while the
// network stays shut. The iframe stays sandboxed without allow-same-origin
// (opaque origin): relative subresources ride no-cors loads, and the page can
// never touch the app origin's DOM, storage or token.
//
// Grants are process-memory, sliding-TTL and LRU-bounded — previews are
// ephemeral. Auth is the ordinary app gate: the httpOnly `crw_token` cookie
// rides the iframe's requests automatically.

import { Hono } from 'hono'
import { readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve as resolvePath, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { safeJsonValue } from './index.js'

/** Idle grants expire after this long (each served request refreshes it). */
export const PREVIEW_GRANT_TTL_MS = 30 * 60 * 1000
/** At most this many live grants; the least recently used is evicted. */
export const MAX_PREVIEW_GRANTS = 64
/** Per-file serve cap; a preview asset larger than this is refused. */
export const MAX_PREVIEW_FILE_BYTES = 32 * 1024 * 1024

export interface PreviewGrant {
  /** Absolute directory the grant serves (the previewed file's parent). */
  readonly root: string
  /** `root`'s realpath, for the symlink/junction containment check. */
  readonly realRoot: string
  /** Basename of the previewed HTML file. */
  readonly document: string
  /** Client origin adopted for the CSP source expressions. */
  readonly origin: string
  lastAccess: number
}

/** Process-memory grant registry: sliding TTL + LRU eviction. */
export class PreviewGrantStore {
  private readonly grants = new Map<string, PreviewGrant>()
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  mint(root: string, realRoot: string, document: string, origin: string): string {
    this.evictExpired()
    while (this.grants.size >= MAX_PREVIEW_GRANTS) {
      const oldest = this.grants.keys().next().value
      if (oldest === undefined) break
      this.grants.delete(oldest)
    }
    const id = randomUUID()
    this.grants.set(id, { root, realRoot, document, origin, lastAccess: this.now() })
    return id
  }

  /** The grant, with its sliding TTL and LRU position refreshed.
   *  Unknown/expired → undefined. */
  get(id: string): PreviewGrant | undefined {
    const grant = this.grants.get(id)
    if (grant === undefined) return undefined
    if (this.now() - grant.lastAccess > PREVIEW_GRANT_TTL_MS) {
      this.grants.delete(id)
      return undefined
    }
    grant.lastAccess = this.now()
    // Re-insert so Map iteration order is access order (true LRU).
    this.grants.delete(id)
    this.grants.set(id, grant)
    return grant
  }

  private evictExpired(): void {
    for (const [id, grant] of this.grants) {
      if (this.now() - grant.lastAccess > PREVIEW_GRANT_TTL_MS) this.grants.delete(id)
    }
  }
}

/** Static-site MIME table. The uploads map is deliberately conservative
 *  (octet-stream + nosniff fallback) for user-supplied downloads; a preview
 *  origin serves the developer's own prototype tree, where correct types are
 *  the whole point. Unknown extensions still fall back to octet-stream. */
const PREVIEW_MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  wasm: 'application/wasm',
}

export function previewMimeType(name: string): string {
  const dot = name.lastIndexOf('.')
  const ext = dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
  return PREVIEW_MIME[ext] ?? 'application/octet-stream'
}

/** The grant's URL prefix, one spelling for the CSP sources, the link guard
 *  and the serve handler. */
export function grantUrlPrefix(grantId: string): string {
  return `/api/preview/${grantId}/`
}

/** The confinement policy, opencode WORKSPACE_PREVIEW_CSP shaped: every
 *  capability is pinned to the grant's own path prefix; the network is shut. */
export function previewCsp(origin: string, grantId: string): string {
  const src = `${origin}${grantUrlPrefix(grantId)}`
  return (
    "default-src 'none'; " +
    `script-src 'unsafe-inline' ${src}; ` +
    `style-src 'unsafe-inline' ${src}; ` +
    `img-src ${src} data: blob:; ` +
    `font-src ${src} data:; ` +
    `media-src ${src} data: blob:; ` +
    `connect-src ${src}; ` +
    "form-action 'none'; " +
    "base-uri 'none'"
  )
}

/** Host-injected link/form guard for the served document (best-effort, same
 *  posture as the srcdoc guard it replaces). Links resolving INSIDE the grant
 *  stay clickable — a prototype's own page-to-page nav must work; everything
 *  else (external links, mailto:, parent-relative paths) is prevented. Forms
 *  are already dead via `form-action 'none'`; the submit guard is belt and
 *  braces for pages that bind handlers. */
export function previewGuardScript(grantId: string): string {
  return `
(() => {
  const prefix = '${grantUrlPrefix(grantId)}'
  const allowed = (href) => {
    try {
      const url = new URL(href, location.href)
      return url.pathname.startsWith(prefix)
    } catch { return false }
  }
  const anchorOf = (event) => {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target]
    for (const node of path) {
      if (node && node.nodeType === 1 && typeof node.closest === 'function') {
        const anchor = node.closest('a[href]')
        if (anchor) return anchor
      }
    }
    return null
  }
  const blockAnchor = (event) => {
    const anchor = anchorOf(event)
    if (!anchor) return
    const href = anchor.getAttribute('href') || ''
    if (href.startsWith('#')) return
    if (allowed(anchor.href)) return
    event.preventDefault()
  }
  document.addEventListener('click', blockAnchor, true)
  document.addEventListener('auxclick', (event) => {
    if (event.button === 1) blockAnchor(event)
  }, true)
  document.addEventListener('submit', (event) => event.preventDefault(), true)
})()
`
}

/** Strip what the old DOMParser normalization removed: `<base>` would re-point
 *  every relative reference (and its external form dies on the CSP anyway),
 *  meta-refresh would navigate the sandbox away without a click. Regex-level
 *  on purpose — a preview origin must not depend on a full parser. */
function stripHtmlHazards(html: string): string {
  return html
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, '')
}

/** The end of an opening tag, quote-aware: `>` inside a quoted attribute
 *  value does not close the tag (a naive `[^>]*` match would let a crafted
 *  `<head title="><base …>"` smuggle markup past the strip and the guard). */
function tagOpenEnd(html: string, from: number): number {
  let quote: string | undefined
  for (let i = from; i < html.length; i++) {
    const ch = html[i]
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i + 1
    }
  }
  return -1
}

/** Inject the guard right after an existing <head …> opening tag; documents
 *  without a head element ship unguarded (best-effort, as the srcdoc guard
 *  always was). */
function injectGuard(html: string, grantId: string): string {
  const head = /<head\b/i.exec(html)
  if (head === null) return html
  const end = tagOpenEnd(html, head.index)
  if (end === -1) return html
  return `${html.slice(0, end)}<script>${previewGuardScript(grantId)}</script>${html.slice(end)}`
}

/** Confine the requested relative path under the grant root. `relPath` is the
 *  raw percent-encoded URL remainder (the handler never decodes); exactly one
 *  guarded decode happens here. Returns the absolute file path, or null when
 *  the request is malformed or escapes the root. */
export function resolveGrantPath(root: string, relPath: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(relPath)
  } catch {
    return null
  }
  if (decoded.includes('\0') || decoded.includes('\\') || isAbsolute(decoded)) return null
  const segments = decoded.split('/').filter((segment) => segment !== '')
  const resolved = resolvePath(root, ...segments)
  if (resolved !== root && !resolved.startsWith(root + sep)) return null
  return resolved
}

export function buildPreviewGrantRouter(): Hono {
  const app = new Hono()
  const grants = new PreviewGrantStore()

  // Mint a grant for one HTML file. JSON-only (safeJsonValue 415s anything
  // else), so a cross-site form post cannot forge a grant.
  app.post('/preview-grants', async (c) => {
    const body = await safeJsonValue<{ path?: unknown; origin?: unknown } | null>(c.req)
    if (body === null || typeof body !== 'object') {
      return c.json({ error: 'body must be a JSON object' }, 400)
    }
    const rawPath = typeof body.path === 'string' ? body.path : ''
    const rawOrigin = typeof body.origin === 'string' ? body.origin : ''
    if (!isAbsolute(rawPath)) {
      return c.json({ error: 'path must be absolute' }, 400)
    }
    if (!/\.html?$/i.test(rawPath)) {
      return c.json({ error: 'only .html/.htm files can be previewed' }, 400)
    }
    let origin: URL
    try {
      origin = new URL(rawOrigin)
    } catch {
      return c.json({ error: 'origin must be a URL origin' }, 400)
    }
    if (
      origin.username !== '' ||
      origin.password !== '' ||
      (origin.protocol !== 'http:' && origin.protocol !== 'https:' && origin.protocol !== 'crw:') ||
      (origin.pathname !== '' && origin.pathname !== '/') ||
      origin.search !== '' ||
      origin.hash !== ''
    ) {
      return c.json({ error: 'origin must be a bare http(s)/crw origin' }, 400)
    }
    // Fail fast on a missing file so the client can show its error state now.
    let fileStat
    try {
      fileStat = await stat(rawPath)
    } catch {
      return c.json({ error: 'file not found' }, 404)
    }
    if (!fileStat.isFile()) {
      return c.json({ error: 'path must be a file' }, 400)
    }
    // Build the origin string by hand: URL.origin serializes custom schemes
    // (crw://app) as the string 'null', which would poison the CSP sources.
    const originString = `${origin.protocol}//${origin.host}`
    // Canonicalize the root: win32 dirname keeps the caller's forward slashes
    // while resolve() emits backslashes, which would make every later
    // containment check (`startsWith(root + sep)`) fail on mixed separators.
    const root = resolvePath(dirname(rawPath))
    let realRoot: string
    try {
      realRoot = await realpath(root)
    } catch {
      return c.json({ error: 'file not found' }, 404)
    }
    const id = grants.mint(root, realRoot, basename(rawPath), originString)
    return c.json({ grantId: id, url: `${grantUrlPrefix(id)}${encodeURIComponent(basename(rawPath))}` })
  })

  app.get('/preview/:grantId/*', async (c) => {
    const grantId = c.req.param('grantId')
    const grant = grants.get(grantId)
    if (grant === undefined) {
      return c.json({ error: 'preview grant not found or expired' }, 404)
    }
    // The remainder comes from the raw URL pathname: Hono's unnamed wildcard
    // param is not populated in this version, and the pathname keeps percent
    // escapes intact (so `..%2F` still reaches the confinement check below,
    // while the URL parser has already collapsed `%2e%2e` segments before
    // Request construction — those never carry the grant id here).
    const pathname = new URL(c.req.url).pathname
    const prefix = grantUrlPrefix(grantId)
    if (!pathname.startsWith(prefix)) {
      // The route matched `:grantId` but the pathname disagrees with it
      // (encoded-segment normalization); never fall through to the document.
      return c.json({ error: 'preview grant not found or expired' }, 404)
    }
    const rest = pathname.slice(prefix.length)
    const relPath = rest === '' ? encodeURIComponent(grant.document) : rest
    let filePath = resolveGrantPath(grant.root, relPath)
    if (filePath === null) {
      return c.json({ error: 'invalid preview path' }, 400)
    }
    // Physical containment: readFile would follow a symlink/junction planted
    // inside the directory straight out of it, so the realpath must still
    // resolve under the grant root.
    try {
      const real = await realpath(filePath)
      if (real !== grant.realRoot && !real.startsWith(grant.realRoot + sep)) {
        return c.json({ error: 'invalid preview path' }, 400)
      }
      filePath = real
    } catch {
      return c.json({ error: 'file not found' }, 404)
    }
    let fileStat
    try {
      fileStat = await stat(filePath)
    } catch {
      return c.json({ error: 'file not found' }, 404)
    }
    if (!fileStat.isFile()) {
      return c.json({ error: 'path must be a file' }, 400)
    }
    if (fileStat.size > MAX_PREVIEW_FILE_BYTES) {
      return c.json({ error: 'file too large to preview' }, 413)
    }
    let data: Buffer
    try {
      data = await readFile(filePath)
    } catch {
      return c.json({ error: 'file unreadable' }, 404)
    }
    const mime = previewMimeType(filePath)
    const headers: Record<string, string> = {
      'Content-Type': mime,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': previewCsp(grant.origin, grantId),
    }
    if (mime.startsWith('text/html')) {
      const html = injectGuard(stripHtmlHazards(data.toString('utf-8')), grantId)
      return c.body(html, 200, headers)
    }
    return c.body(new Uint8Array(data), 200, headers)
  })

  return app
}
