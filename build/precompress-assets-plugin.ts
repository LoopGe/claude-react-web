// Precompress the built client assets into `.br` and `.gz` siblings.
//
// @hono/node-server's serveStatic (and our static handler's sibling lookup)
// serves these when the client accepts them, so compression happens once at
// build time instead of burning CPU on every request. Eligibility is the
// shared policy in shared/static-asset-policy.ts.

import { brotliCompress, constants, gzip } from 'node:zlib'
import { promisify } from 'node:util'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PRECOMPRESS_MIN_BYTES } from '../shared/static-asset-policy'

const brotliAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

const BROTLI_QUALITY = 9
const GZIP_LEVEL = 9
const CONCURRENCY = 4

export interface PrecompressStats {
  files: number
  rawBytes: number
  brBytes: number
  gzipBytes: number
}

async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await walkFiles(full))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

/** Compress one file to both variants. Exported so tests can pin the
 *  eligibility/size rules without walking a Vite build. */
export async function precompressFile(path: string): Promise<{ rawBytes: number; brBytes: number; gzipBytes: number } | null> {
  const info = await stat(path)
  if (!info.isFile() || info.size < PRECOMPRESS_MIN_BYTES) return null
  const raw = await readFile(path)
  const [br, gz] = await Promise.all([
    brotliAsync(raw, {
      params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY },
    }),
    gzipAsync(raw, { level: GZIP_LEVEL }),
  ])
  // Only emit a variant that actually saves bytes; the servers fall back to
  // the uncompressed file when the sibling is absent.
  if (br.length < raw.length) await writeFile(`${path}.br`, br)
  if (gz.length < raw.length) await writeFile(`${path}.gz`, gz)
  return { rawBytes: raw.length, brBytes: br.length, gzipBytes: gz.length }
}

export async function precompressDir(
  dir: string,
  isEligible: (path: string) => boolean,
): Promise<PrecompressStats> {
  const candidates = (await walkFiles(dir)).filter((path) => isEligible(path))
  const stats: PrecompressStats = { files: 0, rawBytes: 0, brBytes: 0, gzipBytes: 0 }
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      if (index >= candidates.length) return
      const result = await precompressFile(candidates[index]!)
      if (!result) continue
      stats.files++
      stats.rawBytes += result.rawBytes
      stats.brBytes += result.brBytes
      stats.gzipBytes += result.gzipBytes
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, () => worker()))
  return stats
}
