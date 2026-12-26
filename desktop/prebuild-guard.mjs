// Fail-closed native prebuild guard for `npm run desktop:package`.
//
// electron-builder's `files: native/prebuilds/**` glob matches nothing
// silently, so a source checkout that never ran `npm run build:native`
// produced an installer with no PTY addon, no sandbox runner and no daemon
// launcher. Before the client/desktop builds, require every artifact the
// target platform needs: build them when a Rust toolchain is present,
// otherwise refuse to package with the exact missing files and the fix.

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { prebuildKey, requiredPrebuildFiles, resolveCargo } from '../scripts/native-artifacts.mjs'

const PLATFORM_FLAGS = { '--win': 'win32', '--mac': 'darwin', '--linux': 'linux' }
const ARCH_FLAGS = { '--x64': 'x64', '--ia32': 'ia32', '--arm64': 'arm64', '--armv7l': 'armv7l' }

/**
 * Resolve the packaging target from electron-builder passthrough flags.
 * Cross-OS / cross-arch packaging is rejected: `build-native` produces host
 * artifacts only, and the desktop workflow builds one runner per OS.
 * Returns `{ ok: true, platform, arch }` or `{ ok: false, error }`.
 */
export function resolveTarget(args, hostPlatform, hostArch) {
  const platform = pickFlag(args, PLATFORM_FLAGS, 'platform')
  if (platform.error) return { ok: false, error: platform.error }
  if ((platform.value ?? hostPlatform) !== hostPlatform) {
    return {
      ok: false,
      error: `cross-platform packaging (${platform.value} on ${hostPlatform}) is not supported; run desktop:package on the target OS`,
    }
  }
  if (args.includes('--universal')) {
    return {
      ok: false,
      error: 'universal builds are not supported: native prebuilds are built for the host arch only',
    }
  }
  const arch = pickFlag(args, ARCH_FLAGS, 'arch')
  if (arch.error) return { ok: false, error: arch.error }
  if ((arch.value ?? hostArch) !== hostArch) {
    return {
      ok: false,
      error: `cross-arch packaging (${arch.value} on ${hostArch}) is not supported; native prebuilds are built for the host arch only`,
    }
  }
  return { ok: true, platform: hostPlatform, arch: hostArch }
}

function pickFlag(args, flags, label) {
  const selected = [...new Set(args.map((a) => flags[a]).filter(Boolean))]
  if (selected.length > 1) return { error: `conflicting ${label} flags: ${selected.join(', ')}` }
  return { value: selected[0] }
}

/** Required artifacts missing under `native/prebuilds/<platform>-<arch>/`, as repo-relative posix paths. */
export function missingPrebuilds(root, platform, arch, exists = existsSync) {
  const key = prebuildKey(platform, arch)
  return requiredPrebuildFiles(platform)
    .map((file) => `native/prebuilds/${key}/${file}`)
    .filter((rel) => !exists(join(root, rel)))
}

/**
 * Ensure the target platform's prebuilds exist, building them with
 * `scripts/build-native.mjs` when cargo is available. Returns
 * `{ ok: true, built }` or `{ ok: false, error }`. `exists`, `cargoPresent`
 * and `runBuild` are injectable for tests.
 */
export function ensureNativePrebuilds({
  root,
  platform,
  arch,
  env = process.env,
  exists = existsSync,
  cargoPresent,
  runBuild,
}) {
  const initial = missingPrebuilds(root, platform, arch, exists)
  if (initial.length === 0) return { ok: true, built: false }

  const hasCargo =
    cargoPresent === undefined
      ? spawnSync(resolveCargo(platform, env), ['--version'], { env, stdio: 'ignore' }).status === 0
      : cargoPresent
  if (!hasCargo) {
    return {
      ok: false,
      error: [
        `missing native prebuilds: ${initial.join(', ')}`,
        'Rust (cargo) was not found, so they cannot be built automatically.',
        'Install a Rust toolchain (rustup + the platform linker), run `npm run build:native`, then retry.',
      ].join('\n'),
    }
  }

  const build =
    runBuild ??
    (() => {
      execFileSync(process.execPath, [join(root, 'scripts', 'build-native.mjs')], {
        cwd: root,
        env,
        stdio: 'inherit',
      })
    })
  try {
    build()
  } catch (err) {
    return {
      ok: false,
      error: `native prebuild build failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  const stillMissing = missingPrebuilds(root, platform, arch, exists)
  if (stillMissing.length > 0) {
    return {
      ok: false,
      error: `native prebuild build finished but these are still missing: ${stillMissing.join(', ')}`,
    }
  }
  return { ok: true, built: true }
}
