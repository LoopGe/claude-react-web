# Agent Note: Precompressed static assets and API JSON edge policy

Status: implemented

## Problem

The production client was served by `@hono/node-server/serveStatic` with no
compression, no cache headers, and no validators. Every reload shipped raw
1.6 MB app entry chunks, the 543 kB markdown vendor, the 593 kB stylesheet,
and the 6.6 MB PDF chunk; browsers re-downloaded or heuristically cached them
without `Cache-Control` guidance. On the API side, large JSON GETs (history
pages, search results, snapshots) were sent uncompressed and re-sent in full
even when unchanged.

## Decision

- **Build-time precompression** (`build/precompress-assets-plugin.ts`,
  `build/precompress-vite-plugin.ts`): every Vite build emits `.br` and `.gz`
  siblings for compressible assets (shared policy in
  `shared/static-asset-policy.ts`, min 1 KiB, brotli q9 + gzip 9, 4-way
  concurrency). No runtime compression CPU on static requests.
- **Custom static middleware** (`server/static-assets.ts` replacing
  `serveStatic`): resolves existing files under the client dir with the old
  traversal guard, serves the first accepted precompressed sibling (honoring
  q-values via the shared parser), emits a strong stat-based ETag with
  `If-None-Match` → 304, and sets `Cache-Control: public, max-age=31536000,
  immutable` for Vite's hashed `/assets/*` while unhashed files (`index.html`,
  `sw.js`, icons) get `no-cache` revalidation. `Vary: Accept-Encoding` rides
  compressible responses. The SPA fallback index is loaded once with its
  optional compressed variants and weak ETag, so deep links share the same
  revalidation/compression behavior.
- **API edge policy** (`server/api-response-edge.ts`, mounted on `/api/*`
  after auth/logging): GET responses with status 200 and a JSON content type
  are buffered once, get a weak SHA-1 ETag (`private, no-cache` unless the
  route set its own policy), answer matching `If-None-Match` with 304, and
  compress bodies ≥1 KiB with brotli q4 or gzip 6 when the client accepts it
  (only when the result is actually smaller). Non-GET and non-JSON responses
  pass through untouched. Browsers' HTTP cache stores these and revalidate
  automatically; no client-side ETag store is needed.

## Alternatives considered

**Precompress with @hono/node-server's `serveStatic({ precompressed: true })`.**
Rejected: it has no ETag/304 or cache-control hook, its Accept-Encoding check
splits exact tokens (ignoring q-values), and replacing it lets us set headers
and stream from one resolution of the file stat.

**Runtime compression of static assets with an in-memory cache.** Rejected:
the client bundle is fixed at build time, so paying compression CPU/RAM at
runtime (even cached) buys nothing over build artifacts; the build plugin adds
~1.2s once.

**A blanket `hono/compress` middleware.** Rejected: it only supports
gzip/deflate via CompressionStream, transforms streaming/binary responses too,
and has no ETag/304 story. The targeted JSON GET middleware keeps the
behavior narrow and testable.

**Client-side ETag map in `webRequest`.** Rejected for now: same-origin
`fetch` already participates in the browser HTTP cache when responses carry
`ETag` + `Cache-Control: no-cache`; a client map would duplicate large history
bodies in JS memory.

## Consequences

- Hashed static assets become immutable and are served brotli-compressed at
  zero per-request CPU; the built client shrinks from ~10.8 MiB raw to ~3.5 MiB
  brotli across compressed assets.
- Static responses have validators and revalidate with 304 instead of
  re-sending; SPA deep links use weak ETag revalidation too.
- Large GET JSON responses compress when accepted and unchanged ones return
  304; all GET JSON responses now pay one buffer copy + SHA-1 for the ETag.
- Range requests are no longer supported on static assets (serveStatic used to
  handle them); Vite build assets do not need them. The SPA index path is
  preloaded in memory as before.
