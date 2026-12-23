// Locate the native Windows ACL sandbox runner executable.
//
// Preferred artifact: native/prebuilds/win32-x64/crw-sandbox-runner.exe
// (also mapped to app.asar.unpacked in packaged Electron builds). The
// TypeScript runner fallback (dist/sandbox-runner.mjs / hidden CLI subcommand)
// stays available during migration via CRW_SANDBOX_RUNNER or the legacy entries.

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const NATIVE_RUNNER_FILENAME = 'crw-sandbox-runner.exe'

function nativeCandidates(): string[] {
  if (process.platform !== 'win32') return []
  const here = dirname(fileURLToPath(import.meta.url))
  const key = `${process.platform}-${process.arch}`
  // Source: server/sandbox/windows-acl/native-runner.ts → ../../../native/prebuilds
  // Bundled CLI: dist/cli.mjs → ../native/prebuilds
  // Bundled desktop: dist/desktop/main.mjs → ../../native/prebuilds
  const bases = [
    join(here, '..', '..', '..', 'native', 'prebuilds', key, NATIVE_RUNNER_FILENAME),
    join(here, '..', 'native', 'prebuilds', key, NATIVE_RUNNER_FILENAME),
    join(here, '..', '..', 'native', 'prebuilds', key, NATIVE_RUNNER_FILENAME),
  ]
  const out: string[] = []
  for (const base of bases) {
    out.push(base)
    if (base.includes('app.asar')) out.push(base.replace('app.asar', 'app.asar.unpacked'))
  }
  return out
}

/** Absolute path to an existing native runner executable, or undefined. */
export function resolveNativeRunnerExePath(): string | undefined {
  const override = process.env.CRW_SANDBOX_RUNNER
  if (override) {
    // An explicit .mjs/.js override selects the legacy Node runner path.
    if (/\.(?:mjs|cjs|js)$/i.test(override)) return undefined
    return existsSync(override) ? override : undefined
  }
  for (const candidate of nativeCandidates()) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** True when a runner entry path names the legacy Node/Electron-as-Node script. */
export function isLegacyScriptRunner(entry: string): boolean {
  return /\.(?:mjs|cjs|js)$/i.test(entry) || /^cli\./i.test(entry.split(/[\\/]/).pop() ?? '')
}
