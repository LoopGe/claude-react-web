import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

// The typed Git client is consumed from the host repo's package source and
// bundled into dist/client.mjs, so the shipped bundle stays self-contained.
const pluginClient = fileURLToPath(new URL('../../packages/plugin-client/src/index.ts', import.meta.url))

await build({
  entryPoints: ['plugins/git-panel/src/client.ts'],
  bundle: true,
  minify: true,
  platform: 'browser',
  target: 'es2020',
  format: 'esm',
  outfile: 'plugins/git-panel/dist/client.mjs',
  alias: {
    '@claude-react-web/plugin-client': pluginClient,
  },
  logLevel: 'info',
})
