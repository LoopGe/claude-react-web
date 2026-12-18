// Locked read-modify-write for App Plugin user data (config, secrets,
// storage). Each target is one JSON file shared by both hosts; the generic
// helpers live in ../json-file-lock.ts and this thin wrapper keeps the
// plugin-facing contention contract (HttpError 409 with the plugin message).

import { HttpError } from '../errors.js'
import { jsonFileRevision, withJsonFileLock as withSharedJsonFileLock } from '../json-file-lock.js'

export { jsonFileRevision }

export function withJsonFileLock<T>(file: string, operation: () => Promise<T>): Promise<T> {
  return withSharedJsonFileLock(file, operation, {
    onLocked: (detail) => new HttpError(409, `plugin data is locked by another process (${detail})`),
  })
}
