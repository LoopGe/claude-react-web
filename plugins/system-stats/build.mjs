// Build the system-stats service bundle through the shared plugin build helper,
// then warn when the prebuilt native metrics helper is missing.
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPlugin } from '../../scripts/plugin-build.mjs'

const root = dirname(fileURLToPath(import.meta.url))

await buildPlugin(root)

if (!existsSync(resolve(root, 'dist/win-x64/crw-system-stats-helper.exe'))) {
  console.warn('[system-stats] dist/win-x64/crw-system-stats-helper.exe is missing; run node native/build.mjs on Windows')
}
