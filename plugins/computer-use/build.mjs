// Build the two plugin halves as single-file ESM bundles. The host never
// builds a plugin: crw-plugin.json points at dist/service.mjs and
// dist/client.mjs. The native helper binary lives in dist/win-x64 so the
// host's artifact store (crw-plugin.json, package.json, dist/**, assets/**) copies it.
import { build } from 'esbuild'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const sdk = resolve(root, '../../packages/plugin-api/src/index.ts')
const sdkRpc = resolve(root, '../../packages/plugin-api/src/rpc.ts')
const outdir = resolve(root, 'dist')

mkdirSync(outdir, { recursive: true })

const shared = {
  bundle: true,
  format: 'esm',
  sourcemap: false,
  target: 'es2022',
  logLevel: 'warning',
  alias: {
    '@claude-react-web/plugin-api/rpc': sdkRpc,
    '@claude-react-web/plugin-api': sdk,
  },
}

await build({
  ...shared,
  entryPoints: [resolve(root, 'src/service.ts')],
  outfile: resolve(outdir, 'service.mjs'),
  platform: 'node',
})

await build({
  ...shared,
  entryPoints: [resolve(root, 'src/client.ts')],
  outfile: resolve(outdir, 'client.mjs'),
  platform: 'browser',
})

if (!existsSync(resolve(root, 'dist/win-x64/CuaHelper.exe'))) {
  console.warn('[computer-use] dist/win-x64/CuaHelper.exe is missing; run node native/build.mjs')
}