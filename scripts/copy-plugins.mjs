// Shared copy of the official App Plugin marketplace (plugins/) into a build
// output dir. The npm package (build.mjs) and the desktop bundle
// (desktop/build.mjs, shipped through electron-builder) both ship this ONE
// filtered copy at dist/plugins, so the built-in marketplace seeds offline on
// first launch of either host — see server/app-plugins/builtin-marketplace.ts.

import { cpSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, relative, resolve as resolvePath, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pluginsRoot = join(root, 'plugins')

/** Copy the marketplace to `dest` (repo-root relative), dropping build-time
 *  noise. Test files are excluded, and node_modules / .vite / src/ / test/ /
 *  native/ are dropped
 *  — the plugins run from their pre-built dist/ + crw-plugin.json only. A
 *  plugin-local package.json is build-tooling metadata, not runtime, so it is
 *  excluded too (a plugins/ root package.json, if one ever appears, is kept).
 *  The previous copy is removed first so stale files never survive into the
 *  tarball or the asar. */
export function copyPluginsMarketplace(dest) {
  const target = resolvePath(root, dest)
  rmSync(target, { recursive: true, force: true })
  mkdirSync(dirname(target), { recursive: true })
  cpSync(pluginsRoot, target, {
    recursive: true,
    filter: (src) => {
      if (/\.test\.(ts|js|tsx|jsx)$/.test(src)) return false
      const parts = relative(pluginsRoot, src).split(sep).filter(Boolean)
      if (parts.length >= 2 && ['package.json', 'tsconfig.json', 'build.mjs'].includes(parts[parts.length - 1])) return false
      return !parts.some((part) => part === 'node_modules' || part === '.vite' || part === 'src' || part === 'test' || part === 'native')
    },
  })
}
