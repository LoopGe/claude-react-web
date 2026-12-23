// Build the native search addon and copy the cdylib into the per-platform
// prebuild folder the runtime loader looks at:
//   native/prebuilds/<platform>-<arch>/search.node
//
// Usage: npm run build:native
// Requires a Rust toolchain (cargo) with the platform's linker (MSVC on
// Windows, Xcode CLT on macOS, gcc/clang on Linux).

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = join(root, 'native', 'search', 'Cargo.toml')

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
execFileSync(cargo, ['build', '--release', '--manifest-path', manifest], { cwd: root, stdio: 'inherit' })

const libName =
  process.platform === 'win32'
    ? 'search.dll'
    : process.platform === 'darwin'
      ? 'libsearch.dylib'
      : 'libsearch.so'
const built = join(root, 'native', 'search', 'target', 'release', libName)
if (!existsSync(built)) {
  console.error(`[build-native] missing build artifact: ${built}`)
  process.exit(1)
}

const key = `${process.platform}-${process.arch}`
const outDir = join(root, 'native', 'prebuilds', key)
mkdirSync(outDir, { recursive: true })
const outFile = join(outDir, 'search.node')
copyFileSync(built, outFile)
console.log(`[build-native] ${built} -> ${outFile}`)
