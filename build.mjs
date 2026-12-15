// Bundle the Node server into a single dist/cli.mjs file.
//
// koffi (win32 process-identity FFI, optional dep) is external because it is a
// native Node-API addon loaded via createRequire at runtime, only on win32.
// node-pty (embedded terminal, optional dep) is external for the same reason:
// its N-API prebuilds and JS lib resolve relative to the package on disk. All
// other deps (hono, open) are bundled.
import { build } from 'esbuild'
import { mkdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs'
import { copyPluginsMarketplace } from './scripts/copy-plugins.mjs'

mkdirSync('dist', { recursive: true })

await build({
  entryPoints: ['server/cli.ts'],
  bundle: true,
  minify: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  outfile: 'dist/cli.mjs',
  external: ['koffi', 'node-pty'],
  banner: {
    // Needed because we're an ESM bundle but depend on pkgs that use require()
    js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
  },
  logLevel: 'info',
})

// Prepend a Unix shebang so the file is directly executable via the bin entry.
const path = 'dist/cli.mjs'
const bundled = readFileSync(path, 'utf8')
if (!bundled.startsWith('#!')) {
  writeFileSync(path, `#!/usr/bin/env node\n${bundled}`)
}

// Mark it executable (chmod 755)
chmodSync(path, 0o755)

// Second entry: the daemon supervisor (server/daemon/main.ts → dist/daemon.mjs).
// Spawned by the OS autostart registration as `node <abs>/daemon.mjs --state-dir <abs>`;
// it in turn spawns the sibling dist/cli.mjs. No shebang — it is never exec'd directly.
await build({
  entryPoints: ['server/daemon/main.ts'],
  bundle: true,
  minify: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  outfile: 'dist/daemon.mjs',
  external: ['koffi', 'node-pty'],
  banner: {
    js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
  },
  logLevel: 'info',
})

// Ship the official App Plugin marketplace with the package so the built-in
// marketplace works offline without a runtime git clone. The desktop bundle
// ships the same filtered copy (desktop/build.mjs) — one layout, two hosts.
copyPluginsMarketplace('dist/plugins')

console.log('✔ Built dist/cli.mjs + dist/daemon.mjs')

// Windows ACL confinement runner: a standalone Node entry spawned by the
// sandbox provider. Kept out of cli.mjs's startup path; koffi stays external.
await build({
  entryPoints: ['server/sandbox/windows-acl/runner-entry.ts'],
  bundle: true,
  minify: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  outfile: 'dist/sandbox-runner.mjs',
  external: ['koffi', 'node-pty'],
  banner: {
    js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
  },
  logLevel: 'info',
})
