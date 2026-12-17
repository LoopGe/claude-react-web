// Application identity for per-app consent on Windows.
//
// A stable identity comes from the canonical executable path: every window
// and every launch of that executable shares one consent. When the path is
// unavailable the identity degrades to the process name and is marked weak —
// callers must not offer persistent ("Always") grants for it.

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { win32 } from 'node:path'

export interface AppIdentity {
  id: string
  name: string
  executablePath?: string
  weak?: boolean
  /** Optional small raster icon (`data:image/png;base64,...`) for the card. */
  icon?: string
}

export interface ProcessIdentitySource {
  processName?: string | null
  executablePath?: string | null
}

export function displayNameFromProcess(
  processName: string | null | undefined,
  executablePath?: string | null,
): string {
  const candidate = (processName ?? '').trim() || (executablePath ? win32.basename(executablePath) : '')
  if (!candidate) return 'Unknown application'
  return candidate.replace(/\.exe$/i, '')
}

/** Canonical path used only for identity matching: resolves links and 8.3
 *  names when possible, then normalizes case and separators. */
export function canonicalExecutablePath(executablePath: string): string {
  let resolved = executablePath.trim()
  try {
    resolved = realpathSync.native(resolved)
  } catch {
    // The file may be gone or unreadable; fall back to lexical normalization.
  }
  return win32.normalize(resolved).replace(/[\\/]+$/, '').toLowerCase()
}

export function executableAppIdentity(executablePath: string, nameHint?: string | null): AppIdentity {
  const canonical = canonicalExecutablePath(executablePath)
  return {
    id: createHash('sha256').update(`windows-exe\0${canonical}`).digest('hex'),
    name: displayNameFromProcess(nameHint, executablePath),
    executablePath: executablePath.trim(),
  }
}

export function weakProcessAppIdentity(processName: string): AppIdentity {
  const normalized = processName.trim().toLowerCase()
  return {
    id: createHash('sha256').update(`windows-process\0${normalized}`).digest('hex'),
    name: displayNameFromProcess(processName),
    weak: true,
  }
}

export function appIdentityFromProcess(source: ProcessIdentitySource): AppIdentity | null {
  const executablePath = typeof source.executablePath === 'string' ? source.executablePath.trim() : ''
  if (executablePath.length > 0) {
    return executableAppIdentity(executablePath, source.processName)
  }
  const processName = typeof source.processName === 'string' ? source.processName.trim() : ''
  if (processName.length > 0) return weakProcessAppIdentity(processName)
  return null
}

export function appIdentityFromPath(executablePath: string): AppIdentity {
  return executableAppIdentity(executablePath)
}