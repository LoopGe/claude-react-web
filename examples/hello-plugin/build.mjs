// Build the example: node examples/hello-plugin/build.mjs
import { build } from 'esbuild'

await build({
  entryPoints: ['examples/hello-plugin/src/service.ts'],
  outfile: 'examples/hello-plugin/dist/service.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
})
