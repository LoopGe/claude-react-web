// Locate the native Windows ACL sandbox runner executable.
//
// Artifact: native/prebuilds/win32-x64/crw-sandbox-runner.exe (also mapped to
// app.asar.unpacked in packaged Electron builds). Set CRW_SANDBOX_RUNNER to
// override the executable path explicitly (tests / unusual hosts).

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const NATIVE_RUNNER_FILENAME = 'crw-sandbox-runner.exe'

export interface SandboxCleanupResult {
  dir: string
  sid: string
  cleaned: boolean
}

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
  if (override) return existsSync(override) ? override : undefined
  for (const candidate of nativeCandidates()) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}
