// Bundle the Electron main + preload into dist/desktop/.
//
// - main  → dist/desktop/main.mjs  (ESM, run by Electron's main process)
// - preload → dist/desktop/preload.cjs (CommonJS — preload scripts with
//   contextIsolation are loaded as CJS unless .mjs is explicitly supported;
//   CJS is the portable choice across Electron versions)
//
// koffi stays external: a native Node-API addon loaded via createRequire
// at runtime (win32 only), shipped through electron-builder's asarUnpack.
// Electron itself is external (provided by the runtime).

import { build } from 'esbuild'
import { mkdirSync, existsSync } from 'node:fs'
import { copyPluginsMarketplace } from '../scripts/copy-plugins.mjs'

mkdirSync('dist/desktop', { recursive: true })

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  external: ['electron', 'koffi'],
  logLevel: 'info',
}

// Main process — ESM.
//
// A createRequire shim is required: bundled CJS deps (cross-spawn, etc.) call
// `require()` dynamically and ESM has no require. Names are mangled so they
// cannot collide with identifiers in the bundle or Electron's loader
// (the plain `createRequire` name collided earlier).
await build({
  ...shared,
  entryPoints: ['desktop/main.ts'],
  format: 'esm',
  outfile: 'dist/desktop/main.mjs',
  banner: {
    js: "import { createRequire as __crwCreateRequire } from 'module'; const require = __crwCreateRequire(import.meta.url);",
  },
})

// Preload — CommonJS.
await build({
  ...shared,
  entryPoints: ['desktop/preload.ts'],
  format: 'cjs',
  outfile: 'dist/desktop/preload.cjs',
})

// Update-dialog preload — CommonJS, same reasoning. Separate bundle so the
// dialog window's bridge stays the narrow three-call surface
// (desktop/preload-update-dialog.ts).
await build({
  ...shared,
  entryPoints: ['desktop/preload-update-dialog.ts'],
  format: 'cjs',
  outfile: 'dist/desktop/preload-update-dialog.cjs',
})

// The packaged app ships this filtered marketplace copy through electron-
// builder (`files`), so the built-in marketplace seeds on first launch of the
// installed desktop app — resolvePluginsDirFrom finds it one level above
// dist/desktop/main.mjs. It is the same copy the npm package gets (build.mjs);
// both hosts read one layout.
copyPluginsMarketplace('dist/plugins')

// main.ts resolves the client at dist/client (one level up from dist/desktop),
// so the desktop bundle and the web bundle share one client build. Just warn
// if it is missing — `electron .` from a plain checkout needs it.
if (!existsSync('dist/client/index.html')) {
  console.warn('⚠ dist/client missing — run `npm run build:client` before launching the desktop app')
}

console.log('✔ Built dist/desktop')

// The Windows ACL runner runs as a separate Node/Electron-as-Node process.
// It sits next to main.mjs so the provider's bundled `./sandbox-runner.mjs`
// candidate resolves inside the packaged app (and asar).
await build({
  ...shared,
  entryPoints: ['server/sandbox/windows-acl/runner-entry.ts'],
  format: 'esm',
  outfile: 'dist/desktop/sandbox-runner.mjs',
})
