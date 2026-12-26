// Build the native artifacts and copy them into the per-platform prebuild
// folder the runtime loaders look at. The artifact table, output names and
// cargo resolution live in ./native-artifacts.mjs (shared with the desktop
// packaging guard).
//
// Usage: npm run build:native
// Requires a Rust toolchain (cargo) with the platform's linker (MSVC on
// Windows, Xcode CLT on macOS, gcc/clang on Linux).

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  artifactFilename,
  ARTIFACTS,
  cargoReleaseFilename,
  prebuildKey,
  resolveCargo,
} from './native-artifacts.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const cargo = resolveCargo()
const outDir = join(root, 'native', 'prebuilds', prebuildKey(process.platform, process.arch))
for (const artifact of ARTIFACTS) {
  if (artifact.platform !== undefined && artifact.platform !== process.platform) continue
  const manifest = join(root, artifact.manifest)
  execFileSync(cargo, ['build', '--release', '--manifest-path', manifest], { cwd: root, stdio: 'inherit' })
  const releaseDir = join(root, dirname(artifact.manifest), 'target', 'release')
  const built = join(releaseDir, cargoReleaseFilename(artifact, process.platform))
  const outName = artifactFilename(artifact, process.platform)
  if (!existsSync(built)) {
    console.error(`[build-native] missing build artifact: ${built}`)
    process.exit(1)
  }
  mkdirSync(outDir, { recursive: true })
  const outFile = join(outDir, outName)
  copyFileSync(built, outFile)
  console.log(`[build-native] ${built} -> ${outFile}`)
}
