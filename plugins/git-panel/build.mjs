import { build } from 'esbuild'

await build({
  entryPoints: ['plugins/git-panel/src/client.ts'],
  bundle: true,
  minify: true,
  platform: 'browser',
  target: 'es2020',
  format: 'esm',
  outfile: 'plugins/git-panel/dist/client.mjs',
  logLevel: 'info',
})
