import { build } from 'esbuild'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))

const common = {
  bundle: true,
  format: 'esm',
  sourcemap: false,
  legalComments: 'none',
}

await Promise.all([
  build({
    ...common,
    entryPoints: [resolve(root, 'src/service.ts')],
    outfile: resolve(root, 'dist/service.mjs'),
    platform: 'node',
    target: 'node22',
    // The bundled `yaml` CJS dependency issues `require('process')` through
    // esbuild's dynamic-require shim; ESM has no `require`, so provide one via
    // createRequire at the top of the bundle.
    banner: {
      js: `import { createRequire as __cr } from 'node:module';
const require = __cr(import.meta.url);`,
    },
  }),
  build({
    ...common,
    entryPoints: [resolve(root, 'src/client.ts')],
    outfile: resolve(root, 'dist/client.mjs'),
    platform: 'browser',
    target: 'es2022',
  }),
])
