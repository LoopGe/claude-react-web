// Build the native addons and copy each cdylib into the per-platform prebuild
// folder the runtime loaders look at:
//   native/prebuilds/<platform>-<arch>/<name>.node
//
// Usage: npm run build:native
// Requires a Rust toolchain (cargo) with the platform's linker (MSVC on
// Windows, Xcode CLT on macOS, gcc/clang on Linux).

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const ADDONS = [
  { name: 'search', crate: 'search', manifest: 'native/search/Cargo.toml' },
  { name: 'win32', crate: 'win32', manifest: 'native/win32/Cargo.toml' },
]

function resolveCargo() {
  if (process.env.CARGO) return process.env.CARGO
  if (process.platform === 'win32') {
    const home = process.env.USERPROFILE ?? process.env.HOME ?? ''
    const candidate = join(home, '.cargo', 'bin', 'cargo.exe')
    if (existsSync(candidate)) return candidate
  }
  return 'cargo'
}

const cargo = resolveCargo()
for (const addon of ADDONS) {
  const manifest = join(root, addon.manifest)
  execFileSync(cargo, ['build', '--release', '--manifest-path', manifest], { cwd: root, stdio: 'inherit' })
  const ext = process.platform === 'win32' ? 'dll' : process.platform === 'darwin' ? 'dylib' : 'so'
  const prefix = process.platform === 'win32' ? '' : 'lib'
  const built = join(root, dirname(addon.manifest), 'target', 'release', `${prefix}${addon.crate}.${ext}`)
  if (!existsSync(built)) {
    console.error(`[build-native] missing build artifact: ${built}`)
    process.exit(1)
  }
  const outDir = join(root, 'native', 'prebuilds', `${process.platform}-${process.arch}`)
  mkdirSync(outDir, { recursive: true })
  const outFile = join(outDir, `${addon.name}.node`)
  copyFileSync(built, outFile)
  console.log(`[build-native] ${built} -> ${outFile}`)
}
