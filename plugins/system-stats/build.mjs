// Build the plugin's runtime service bundle. `crw-plugin.json` points at
// dist/service.mjs; the native helper binary is committed under dist/win-x64
// by `node native/build.mjs` and copied with dist/** by the plugin store.
import { build } from 'esbuild'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const outdir = resolve(root, 'dist')

await build({
  entryPoints: [resolve(root, 'src/service.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile: resolve(outdir, 'service.mjs'),
  banner: {
    js: "import { createRequire } from 'node:module';const require=createRequire(import.meta.url);",
  },
  logLevel: 'warning',
})

if (!existsSync(resolve(outdir, 'win-x64/crw-system-stats-helper.exe'))) {
  console.warn('[system-stats] dist/win-x64/crw-system-stats-helper.exe is missing; run node native/build.mjs on Windows')
}
