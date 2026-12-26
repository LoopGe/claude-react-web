// The single table of native artifacts `npm run build:native` produces and
// copies into `native/prebuilds/<platform>-<arch>/`. Shared by the build
// script and the desktop packaging guard (desktop/prebuild-guard.mjs) so
// "what the desktop package must contain" cannot drift from "what the build
// produces".
//
//   native/prebuilds/<platform>-<arch>/<name>.node        (N-API addons)
//   native/prebuilds/win32-<arch>/crw-sandbox-runner.exe  (Windows runner)
//   native/prebuilds/win32-<arch>/crw-daemon-launcher.exe (Windows daemon launcher)
//   native/prebuilds/darwin-<arch>/crw-pty-spawn-helper   (macOS PTY helper)

import { existsSync } from 'node:fs'
import { join } from 'node:path'

export const ARTIFACTS = [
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

/** Directory key under `native/prebuilds/`, e.g. `win32-x64`. */
export function prebuildKey(platform, arch) {
  return `${platform}-${arch}`
}

/** Output file name inside the prebuild directory for `platform`. */
export function artifactFilename(artifact, platform) {
  if (artifact.kind === 'addon') return `${artifact.name}.node`
  return platform === 'win32' ? `${artifact.name}.exe` : artifact.name
}

/** File name cargo emits under `<crate>/target/release/` for `platform`. */
export function cargoReleaseFilename(artifact, platform) {
  if (artifact.kind === 'addon') {
    const ext = platform === 'win32' ? 'dll' : platform === 'darwin' ? 'dylib' : 'so'
    const prefix = platform === 'win32' ? '' : 'lib'
    return `${prefix}${artifact.crate}.${ext}`
  }
  return platform === 'win32' ? `${artifact.crate}.exe` : artifact.crate
}

/** File names `native/prebuilds/<platform>-<arch>/` must contain on `platform`. */
export function requiredPrebuildFiles(platform) {
  return ARTIFACTS.filter((a) => a.platform === undefined || a.platform === platform).map((a) =>
    artifactFilename(a, platform),
  )
}

/** Same resolution as the build script: CARGO, then ~/.cargo/bin/cargo.exe on win32, else PATH. */
export function resolveCargo(platform = process.platform, env = process.env) {
  if (env.CARGO) return env.CARGO
  if (platform === 'win32') {
    const home = env.USERPROFILE ?? env.HOME ?? ''
    const candidate = join(home, '.cargo', 'bin', 'cargo.exe')
    if (existsSync(candidate)) return candidate
  }
  return 'cargo'
}
