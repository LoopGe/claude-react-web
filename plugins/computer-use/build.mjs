// Build the Computer Use bundles through the shared plugin build helper, then
// warn when the prebuilt native helper is missing (run native/build.mjs).
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPlugin } from '../../scripts/plugin-build.mjs'

const root = dirname(fileURLToPath(import.meta.url))

await buildPlugin(root)

if (!existsSync(resolve(root, 'dist/win-x64/CuaHelper.exe'))) {
  console.warn('[computer-use] dist/win-x64/CuaHelper.exe is missing; run node native/build.mjs')
}
