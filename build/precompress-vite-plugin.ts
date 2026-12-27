// Vite plugin: run precompression after the client build writes its output.
// Applying only to builds keeps `vite dev` untouched (the dev server compresses
// on the fly itself).

import type { Plugin } from 'vite'
import { resolve } from 'node:path'
import { isCompressibleAssetPath } from '../shared/static-asset-policy'
import { precompressDir } from './precompress-assets-plugin'

export function precompressAssetsPlugin(): Plugin {
  let outDir = ''
  return {
    name: 'crw-precompress-assets',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    async closeBundle() {
      if (!outDir) return
      const started = Date.now()
      const stats = await precompressDir(outDir, isCompressibleAssetPath)
      console.log(
        `precompressed ${stats.files} files: ` +
        `${(stats.rawBytes / 1024).toFixed(0)} KiB → ` +
        `${(stats.brBytes / 1024).toFixed(0)} KiB br / ${(stats.gzipBytes / 1024).toFixed(0)} KiB gz ` +
        `(${Date.now() - started}ms)`,
      )
    },
  }
}
