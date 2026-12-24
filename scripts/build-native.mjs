// Build the native artifacts and copy them into the per-platform prebuild
// folder the runtime loaders look at:
//   native/prebuilds/<platform>-<arch>/<name>.node        (N-API addons)
//   native/prebuilds/win32-<arch>/crw-sandbox-runner.exe  (Windows runner)
//   native/prebuilds/win32-<arch>/crw-daemon-launcher.exe (Windows daemon launcher)
//   native/prebuilds/darwin-<arch>/crw-pty-spawn-helper   (macOS PTY helper)
//
// Usage: npm run build:native
// Requires a Rust toolchain (cargo) with the platform's linker (MSVC on
// Windows, Xcode CLT on macOS, gcc/clang on Linux).

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const ARTIFACTS = [
  { name: 'search', crate: 'search', manifest: 'native/search/Cargo.toml', kind: 'addon' },
  { name: 'win32', crate: 'win32', manifest: 'native/win32/Cargo.toml', kind: 'addon' },
  { name: 'pty', crate: 'pty', manifest: 'native/pty/Cargo.toml', kind: 'addon' },
  {
    name: 'crw-pty-spawn-helper',
    crate: 'crw-pty-spawn-helper',
    manifest: 'native/pty-helper/Cargo.toml',
    kind: 'bin',
    platform: 'darwin',
  },
  {
    name: 'crw-sandbox-runner',
    crate: 'crw-sandbox-runner',
    manifest: 'native/sandbox-runner/Cargo.toml',
    kind: 'bin',
    platform: 'win32',
  },
  {
    name: 'crw-daemon-launcher',
    crate: 'crw-daemon-launcher',
    manifest: 'native/daemon-launcher/Cargo.toml',
    kind: 'bin',
    platform: 'win32',
  },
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
const outDir = join(root, 'native', 'prebuilds', `${process.platform}-${process.arch}`)
for (const artifact of ARTIFACTS) {
  if (artifact.platform !== undefined && artifact.platform !== process.platform) continue
  const manifest = join(root, artifact.manifest)
  execFileSync(cargo, ['build', '--release', '--manifest-path', manifest], { cwd: root, stdio: 'inherit' })
  const releaseDir = join(root, dirname(artifact.manifest), 'target', 'release')
  let built
  let outName
  if (artifact.kind === 'addon') {
    const ext = process.platform === 'win32' ? 'dll' : process.platform === 'darwin' ? 'dylib' : 'so'
    const prefix = process.platform === 'win32' ? '' : 'lib'
    built = join(releaseDir, `${prefix}${artifact.crate}.${ext}`)
    outName = `${artifact.name}.node`
  } else {
    built = join(releaseDir, process.platform === 'win32' ? `${artifact.crate}.exe` : artifact.crate)
    outName = process.platform === 'win32' ? `${artifact.name}.exe` : artifact.name
  }
  if (!existsSync(built)) {
    console.error(`[build-native] missing build artifact: ${built}`)
    process.exit(1)
  }
  mkdirSync(outDir, { recursive: true })
  const outFile = join(outDir, outName)
  copyFileSync(built, outFile)
  console.log(`[build-native] ${built} -> ${outFile}`)
}
