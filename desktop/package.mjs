// Packaging entry point for the desktop app.
//
// Ensures the native prebuilds the packaged app loads at runtime exist, runs
// the client + host builds, then invokes electron-builder. The prebuild guard
// (prebuild-guard.mjs) exists because electron-builder's `native/prebuilds/**`
// glob matches nothing silently — a checkout without `build:native` used to
// produce an installer with no PTY addon, sandbox runner or daemon launcher.
//
// The only reason this is a script rather than a plain `electron-builder` call
// is the `.electron-dist/` fast path below.
//
// Why: app-builder's zip extractor has been observed to exit 0 while silently
// dropping `Electron.app/Contents/MacOS/Electron` (and `Contents/Library/`) for
// some Electron archives — the resulting `.app` fails the later
// `MacOS/Electron → <productName>` rename with ENOENT. When an already-unzipped
// Electron runtime is present at `.electron-dist/` (created with plain `unzip`,
// which extracts it correctly), we point electron-builder's `electronDist` at
// it so it takes the faithful `copyDir` path instead. Absent that directory we
// fall back to the normal download/extract flow, so CI and fresh checkouts are
// unaffected.
//
// To create the fast path locally (macOS example):
//   mkdir -p .electron-dist && (cd .electron-dist && \
//     unzip ~/Library/Caches/electron-builder/electron/electron-v<VERSION>-darwin-arm64.zip)

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { runNpm } from '../scripts/run-npm.mjs'
import { ensureNativePrebuilds, resolveTarget } from './prebuild-guard.mjs'
import { buildInstallerBanner } from './installer/build.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const passthrough = process.argv.slice(2)

function run(bin, args) {
  // npm/npx are .cmd shims on Windows and Node >= 18.20 refuses to spawn a
  // .cmd without a shell (CVE-2024-27980) — this script used to exit 1 there
  // silently (the spawn error was swallowed, output empty). runNpm routes
  // through node + npm's own cli entry instead: no shell, exact argv, so the
  // flag passthrough below keeps its quoting semantics on every platform.
  try {
    runNpm(bin, args, { cwd: root })
  } catch (err) {
    console.error(`[package] ${bin} ${args.join(' ')} failed:`, err)
    process.exit(1)
  }
}

const target = resolveTarget(passthrough, process.platform, process.arch)
if (!target.ok) {
  console.error(`[package] ${target.error}`)
  process.exit(1)
}

const prebuilds = ensureNativePrebuilds({ root, platform: target.platform, arch: target.arch })
if (!prebuilds.ok) {
  console.error(`[package] ${prebuilds.error}`)
  process.exit(1)
}
if (prebuilds.built) console.log('[package] built native prebuilds')

run('npm', ['run', 'build:client'])
run('npm', ['run', 'build:desktop'])

// The NSIS include embeds the silent-update banner DLL (desktop/installer/).
// Fail here with the toolchain error instead of a missing-file NSIS abort.
if (target.platform === 'win32') {
  console.log('[package] building installer update banner')
  try {
    buildInstallerBanner({ root })
  } catch (err) {
    console.error(`[package] installer update banner failed: ${err instanceof Error ? err.message : err}`)
    process.exit(1)
  }
}

const args = ['electron-builder', '--config', 'desktop/electron-builder.yml']

// The `.electron-dist/` fast path holds ONE pre-extracted runtime — a macOS
// Electron.app. Apply it only when this run actually targets macOS; the
// guard above already rejected every non-host platform selector, so the
// resolved target platform is the host's.
if (target.platform === 'darwin' && existsSync(join(root, '.electron-dist', 'Electron.app'))) {
  console.log('[package] using pre-extracted Electron from .electron-dist/')
  args.push('--config.electronDist=.electron-dist')
}

// Forward caller flags (--mac/--win/--linux/--dir/--publish …) so a CI matrix
// job can target one platform per runner.
args.push(...passthrough)
run('npx', args)
