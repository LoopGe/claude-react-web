// Canonical writable-root derivation shared by the POSIX sandbox backends.
//
// The Windows ACL runner canonicalizes its own workspace/temp paths and
// ignores extra roots; bwrap, Landlock and Seatbelt express the same per-call
// policy as canonical allow-lists. Missing / non-directory extra roots fail
// closed before the command starts; the workspace root itself is canonicalized
// when it exists and left as spelled otherwise (the runner rejects a missing
// root).

import { realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { SandboxExecutionPolicy } from './provider.js'

/** Strip the Windows `\\?\` namespace prefix from a realpath result. */
function stripWindowsNamespace(value: string): string {
  return process.platform === 'win32' && value.startsWith('\\\\?\\') ? value.slice(4) : value
}

/** Resolve symlinks/aliases to the physical path; as-spelled when resolution
 *  fails (the backend fails closed on an unusable root). */
export function canonicalSandboxPath(path: string): string {
  try {
    return stripWindowsNamespace(realpathSync.native(path))
  } catch {
    return path
  }
}

/** Validate and canonicalize one explicit additional writable directory. */
export function canonicalAdditionalRoot(path: string): string {
  let physical: string
  try {
    physical = stripWindowsNamespace(realpathSync.native(path))
    if (!statSync(physical).isDirectory()) throw new Error('not a directory')
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Invalid additional writable directory ${JSON.stringify(path)}: ${detail}`)
  }
  return physical
}

/** The workspace plus explicit additional directories, canonical and deduped.
 *  These are the roots workspace-write grants beyond each backend's own temp
 *  area. */
export function workspaceWritableRoots(policy: SandboxExecutionPolicy): string[] {
  return [...new Set([
    canonicalSandboxPath(policy.workspaceRoot),
    ...policy.writableRoots.map(canonicalAdditionalRoot),
  ])]
}

/** The Seatbelt writable set: workspace-owned roots plus the host `/tmp` and
 *  per-user temp directory, canonicalized because Seatbelt matches resolved
 *  paths (`/tmp` IS `/private/tmp`) and deduped. */
export function seatbeltWritableRoots(policy: SandboxExecutionPolicy): string[] {
  return [...new Set([
    ...workspaceWritableRoots(policy),
    canonicalSandboxPath('/tmp'),
    canonicalSandboxPath(tmpdir()),
  ])]
}