import { build } from 'esbuild'

const common = {
  bundle: true,
  format: 'esm',
  sourcemap: false,
  legalComments: 'none',
}

await Promise.all([
  build({
    ...common,
    entryPoints: ['src/service.ts'],
    outfile: 'dist/service.mjs',
    platform: 'node',
    target: 'node20',
  }),
  build({
    ...common,
    entryPoints: ['src/client.ts'],
    outfile: 'dist/client.mjs',
    platform: 'browser',
    target: 'es2022',
  }),
])
