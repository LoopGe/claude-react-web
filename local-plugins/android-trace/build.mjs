// Build the two plugin halves as single-file ESM bundles.
//
// The host never builds a plugin: `crw-plugin.json` points at the pre-built
// `dist/service.mjs` and `dist/client.mjs`. The vendored Perfetto wasm is
// copied next to the service so the adapter can resolve it from `dist/`.

import { build } from 'esbuild'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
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
    immer: resolve(root, 'vendor/perfetto/immer-shim.js'),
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

const wasm = resolve(root, 'vendor/perfetto/trace_processor.wasm')
if (existsSync(wasm)) {
  copyFileSync(wasm, resolve(outdir, 'trace_processor.wasm'))
} else {
  console.warn('[android-trace] vendor/perfetto/trace_processor.wasm is missing; WASM traces will fail to open')
}

const shellName = process.platform === 'win32' ? 'trace_processor_shell.exe' : 'trace_processor_shell'
if (!existsSync(resolve(root, 'vendor/perfetto/bin', shellName))) {
  console.warn(`[android-trace] vendor/perfetto/bin/${shellName} is missing; only small WASM traces will work`)
}