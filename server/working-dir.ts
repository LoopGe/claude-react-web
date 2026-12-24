// Working-directory validation shared by create/resume route guards and
// workspace relocation commands.

import { statSync } from 'node:fs'

/** Message for a cwd that is absent or not a directory. Shared so the
 *  resume pre-check, the spawn-error classifier, and the PATCH /cwd route
 *  all speak with one voice. */
export function workingDirMissingMsg(cwd: string): string {
  return (
    `Working directory not found: ${cwd}. ` +
    `The project may have been moved — update the session's cwd ` +
    `or restore the directory, then resume.`
  )
}

/** True when `p` is absent or not a directory. An unset cwd is not a
 *  failure (the SDK would fall back to the process cwd). Requires a real
 *  directory — `existsSync` alone accepts regular files, which would let
 *  PATCH /cwd store a file path and fail later with ENOTDIR. */
export function cwdMissing(p: string | undefined): boolean {
  // `undefined` = no cwd configured (SDK falls back to process cwd) — not a
  // failure. Empty string IS a failure: it would be stored as the workspace
  // and then rejected by spawn with a confusing ERR_INVALID_ARG_VALUE.
  if (p == null) return false
  if (p.length === 0) return true
  try {
    return !statSync(p).isDirectory()
  } catch {
    return true
  }
}
