/** Canonical workspace spellings shared by the provider and cleanup. */
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'

/** Strip the Windows `\\?\` namespace prefix from a realpath result. */
export function stripWindowsNamespace(value: string): string {
  return process.platform === 'win32' && value.startsWith('\\\\?\\') ? value.slice(4) : value
}

/** The workspace identity used for the standing ACE: 8.3-expanded, realpath
 *  canonical, namespace-prefix-free. Falls back to the resolved input when the
 *  directory cannot be resolved (the runner will fail closed on it anyway). */
export function canonicalSandboxPath(path: string): string {
  try {
    return stripWindowsNamespace(process.platform === 'win32' ? realpathSync.native(path) : realpathSync(path))
  } catch {
    return resolve(path)
  }
}
