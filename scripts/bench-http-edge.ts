// HTTP edge benchmark: static asset compression/304 and API JSON edge policy.
//
// Run: npm run bench:http-edge
// Env: BENCH_ROUNDS=5

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { Hono } from 'hono'
import { createSpaFallback, createStaticAssetsHandler } from '../server/static-assets.js'
import { apiResponseMiddleware } from '../server/api-response-edge.js'
import { formatBytes, formatMs } from './bench-lib.js'

const ROUNDS = Number(process.env.BENCH_ROUNDS) || 5
const BIG_JS = Array.from(
  { length: 12_000 },
  (_, i) => `export const item${i} = { id: ${i}, name: "module-${i}", value: ${i * 37}, text: "${'data '.repeat(8)}" }`,
).join('\n')
const INDEX = '<!doctype html><html><body>' + 'shell '.repeat(400) + '</body></html>'

function staticApp(root: string): Hono {
  const app = new Hono()
  app.use('/*', createStaticAssetsHandler(root))
  const fallback = createSpaFallback(root)
  app.get('*', (c) => (fallback ? fallback.respond(c) : c.text('missing', 404)))
  return app
}

function apiApp(): Hono {
  const app = new Hono()
  app.use('*', apiResponseMiddleware())
  app.get('/big', (c) => c.json({
    items: Array.from({ length: 5000 }, (_, i) => ({
      id: i,
      title: `history message ${i}`,
      text: `content ${i} ${'lorem ipsum dolor sit amet '.repeat(12)}`,
      status: 'ok',
    })),
  }))
  return app
}

async function requestBytes(app: Hono, url: string, headers: Record<string, string> = {}): Promise<{ ms: number; bytes: number; encoding: string | null; status: number; etag: string | null }> {
  const t0 = performance.now()
  const res = await app.request(url, { headers })
  const body = await res.arrayBuffer()
  return {
    ms: performance.now() - t0,
    bytes: body.byteLength,
    encoding: res.headers.get('Content-Encoding'),
    status: res.status,
    etag: res.headers.get('ETag'),
  }
}

async function measureCase(app: Hono, label: string, url: string, headers: Record<string, string> = {}): Promise<Awaited<ReturnType<typeof requestBytes>>> {
  let last = await requestBytes(app, url, headers)
  const times: number[] = []
  for (let i = 0; i < ROUNDS; i++) {
    const result = await requestBytes(app, url, headers)
    times.push(result.ms)
    last = result
  }
  times.sort((a, b) => a - b)
  console.log(
    `${label.padEnd(34)} ${formatMs(times[Math.floor(times.length / 2)]!).padStart(10)}  ` +
    `${formatBytes(last.bytes).padStart(10)}  status=${last.status} enc=${last.encoding ?? 'identity'}`,
  )
  return last
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'crw-bench-http-'))
  try {
    await mkdir(join(root, 'assets'), { recursive: true })
    await writeFile(join(root, 'index.html'), INDEX)
    await writeFile(join(root, 'index.html.br'), brotliCompressSync(INDEX))
    await writeFile(join(root, 'assets/app-abc123.js'), BIG_JS)
    await writeFile(join(root, 'assets/app-abc123.js.br'), brotliCompressSync(BIG_JS))
    await writeFile(join(root, 'assets/app-abc123.js.gz'), gzipSync(BIG_JS))

    const staticHono = staticApp(root)
    console.log(`bench-http-edge — rounds=${ROUNDS}, raw JS=${formatBytes(Buffer.byteLength(BIG_JS))}\n`)
    console.log('Static asset:')
    await measureCase(staticHono, '  identity', 'http://x/assets/app-abc123.js')
    await measureCase(staticHono, '  gzip', 'http://x/assets/app-abc123.js', { 'Accept-Encoding': 'gzip' })
    const br = await measureCase(staticHono, '  br', 'http://x/assets/app-abc123.js', { 'Accept-Encoding': 'br, gzip' })
    await measureCase(staticHono, '  br + If-None-Match (304)', 'http://x/assets/app-abc123.js', {
      'Accept-Encoding': 'br, gzip',
      'If-None-Match': br.etag ?? '',
    })

    const api = apiApp()
    console.log('\nAPI GET JSON:')
    const identity = await measureCase(api, '  identity', 'http://x/big')
    await measureCase(api, '  gzip', 'http://x/big', { 'Accept-Encoding': 'gzip' })
    await measureCase(api, '  br', 'http://x/big', { 'Accept-Encoding': 'br, gzip' })
    await measureCase(api, '  If-None-Match (304)', 'http://x/big', {
      'Accept-Encoding': 'br, gzip',
      'If-None-Match': identity.etag ?? '',
    })
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

await main()
