// Bundle the Node server into a single dist/cli.mjs file.
//
// All JS/TS deps (hono, open, ...) are bundled; the native/win32, native/pty
// and native/sandbox-runner artifacts are loaded from native/prebuilds at
// runtime.
import { build } from 'esbuild'
import { mkdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs'
import { copyPluginsMarketplace } from './scripts/copy-plugins.mjs'
import { copyPluginDocs } from './scripts/copy-plugin-docs.mjs'

mkdirSync('dist', { recursive: true })

await build({
  entryPoints: ['server/cli.ts'],
  bundle: true,
  minify: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: 'dist/cli.mjs',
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
  target: 'node22',
  format: 'esm',
  outfile: 'dist/daemon.mjs',
  banner: {
    js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
  },
  logLevel: 'info',
})

// Ship the official App Plugin marketplace with the package so the built-in
// marketplace works offline without a runtime git clone. The desktop bundle
// ships the same filtered copy (desktop/build.mjs) — one layout, two hosts.
copyPluginsMarketplace('dist/plugins')
// Bundle the App Plugin authoring docs + manifest schema for plugin-dev-tools.
copyPluginDocs('dist/plugin-docs')

console.log('✔ Built dist/cli.mjs + dist/daemon.mjs')
