// Build the bundled git-tools plugin into dist/service.mjs.
//
// The root build copies plugins/**/dist verbatim; it does not compile plugin
// sources. Run this after editing src/service.ts: node plugins/git-tools/build.mjs
import { build } from 'esbuild'

await build({
  entryPoints: ['plugins/git-tools/src/service.ts'],
  outfile: 'plugins/git-tools/dist/service.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  sourcemap: false,
  logLevel: 'info',
})
