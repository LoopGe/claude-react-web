// Run a TypeScript benchmark entry through esbuild first, defining Vite's
// `import.meta.env.*` globals. Lets Node-run benchmarks import client modules
// (SessionStore etc.) whose dev-only blocks reference import.meta.env without
// changing production tree-shaking behavior.

import { build } from 'esbuild'
import { rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const [entry, ...args] = process.argv.slice(2)
if (!entry) {
  console.error('usage: node scripts/run-bundled-bench.mjs <entry.ts> [...args]')
  process.exit(2)
}
const outfile = join(process.cwd(), `.bench-run-${process.pid}.mjs`)
try {
  const result = await build({
    entryPoints: [resolve(entry)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    write: false,
    packages: 'external',
    logLevel: 'silent',
    define: {
      'import.meta.env.DEV': 'false',
      'import.meta.env.PROD': 'true',
      'import.meta.env.MODE': '"production"',
      'process.env.NODE_ENV': '"production"',
    },
  })
  await writeFile(outfile, result.outputFiles[0].text, 'utf8')
  const child = spawnSync(process.execPath, [outfile, ...args], {
    stdio: 'inherit',
    env: process.env,
    cwd: process.cwd(),
  })
  process.exitCode = child.status ?? 1
} finally {
  await rm(outfile, { force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {})
}
