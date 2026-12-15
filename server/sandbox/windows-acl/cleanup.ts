/** Remove the standing workspace ACE this sandbox added. */
import { revokeWrite } from './acl.js'
import { allocPtrSlot, decodePtr, throwLastError, win32Sync } from './ffi.js'
import { canonicalSandboxPath } from './paths.js'
import { workspaceWriteSid } from './workspace-sid.js'

export interface SandboxCleanupResult {
  dir: string
  sid: string
  cleaned: boolean
}

/** Revoke every ACE for the workspace write SID on `dir`. Never touches other
 *  SIDs (a machine may carry third-party sandbox ACEs). Windows-only. */
export function revokeWorkspaceGrant(dir: string): SandboxCleanupResult {
  if (process.platform !== 'win32') throw new Error('sandbox cleanup is Windows-only')
  const canonical = canonicalSandboxPath(dir)
  const sid = workspaceWriteSid(canonical)
  const api = win32Sync()
  const slot = allocPtrSlot()
  if (api.convertStringSidToSidW(sid, slot) === 0) throwLastError(api, 'ConvertStringSidToSidW', sid)
  const sidPtr = decodePtr(slot)
  if (sidPtr === null) throwLastError(api, 'ConvertStringSidToSidW', `null SID for ${sid}`)
  try {
    return { dir: canonical, sid, cleaned: revokeWrite(api, canonical, sidPtr) }
  } finally {
    api.localFree(sidPtr)
  }
}
