import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { precompressDir } from './precompress-assets-plugin'
import { isCompressibleAssetPath } from '../shared/static-asset-policy'

let dir: string | undefined

afterEach(async () => {
  if (dir) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    dir = undefined
  }
})

describe('precompressDir', () => {
  it('writes .br/.gz siblings for eligible files and skips small or binary ones', async () => {
    dir = await mkdtemp(join(tmpdir(), 'crw-precompress-'))
    const big = 'const value = "' + 'hello world '.repeat(400) + '"\n'
    const small = 'export const x = 1\n'
    await writeFile(join(dir, 'app-abc123.js'), big)
    await writeFile(join(dir, 'index.html'), '<html>' + 'a'.repeat(2048) + '</html>')
    await writeFile(join(dir, 'tiny.js'), small)
    await writeFile(join(dir, 'icon.png'), Buffer.alloc(4096, 7))

    const stats = await precompressDir(dir, isCompressibleAssetPath)
    expect(stats.files).toBe(2)
    expect(stats.rawBytes).toBe(Buffer.byteLength(big) + Buffer.byteLength('<html>' + 'a'.repeat(2048) + '</html>'))

    const jsBr = await readFile(join(dir, 'app-abc123.js.br'))
    const jsGz = await readFile(join(dir, 'app-abc123.js.gz'))
    expect(brotliDecompressSync(jsBr).toString('utf8')).toBe(big)
    expect(gunzipSync(jsGz).toString('utf8')).toBe(big)
    expect(jsBr.length).toBeLessThan(Buffer.byteLength(big))

    const htmlBr = await readFile(join(dir, 'index.html.br'))
    expect(brotliDecompressSync(htmlBr).toString('utf8')).toContain('a'.repeat(2048))

    await expect(readFile(join(dir, 'tiny.js.br'))).rejects.toThrow()
    await expect(readFile(join(dir, 'icon.png.br'))).rejects.toThrow()
  })
})
