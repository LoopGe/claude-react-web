// Host-owned atomic publication of a native v3 successor. Importers never
// write session logs: this module is the only write authority. The write-open
// discipline is the one already proven by adopt-on-resume: serialize to a
// sibling temp file, fsync the write handle, then rename. A crash leaves only
// the temp artifact — never a header-only or partial final log.

import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { hasNativeSessionLog, loadNativeSessionLog, removeNativeSessionLogDir } from '../providers/native/session-log/log.js'
import { acquireNativeSessionExclusiveLease, type NativeSessionWriteLease } from '../providers/native/session-log/lease.js'
import { NativeSessionStorageError } from '../providers/native/session-log/errors.js'
import { NATIVE_SESSION_LOG_V3, serializeHeader, serializeEvent } from '../providers/native/session-log/format.js'
import { nativeSessionLogZstdPath, nativeSessionDir } from '../providers/native/session-log/paths.js'
import { encodeZstdTextFramesSync } from '../providers/native/session-log/zstd.js'
import type { NativeSessionEvent, NativeSessionHeader } from '../providers/native/vocabulary/session-event.js'
import { createLogger } from '../log.js'

const log = createLogger('transcript-import')

/** Hard ceiling for a serialized successor. This is a host guard, not a
 *  plugin-negotiable limit; a source at the importer's 64 MB ceiling still
 *  fits comfortably for ordinary JSONL. */
const MAX_PUBLISHED_LOG_BYTES = 128 * 1024 * 1024

const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

export type PublishTranscriptLogResult =
  | { status: 'published' | 'replaced' | 'already' }
  | { status: 'refused'; reason: string }

/** Publish `events` as the native log for `id`.
 *
 *  - A complete existing log is `already` (idempotent, never rewritten).
 *  - A torn/corrupt existing log is replaced only when `replaceTorn` is true.
 *  - Any other existing log refuses without touching it.
 *  - On failure only the temp sibling can remain; the caller's source file is
 *    never read for writing here. */
export async function publishTranscriptLog(opts: {
  stateDir: string
  id: string
  cwd: string
  events: readonly NativeSessionEvent[]
  /** Sibling suffix; distinct per entry point so crash artifacts are legible. */
  tempSuffix?: string
  /** Replace a crash-torn successor from an intact source. Default true. */
  replaceTorn?: boolean
}): Promise<PublishTranscriptLogResult> {
  const { stateDir, id, cwd, events } = opts
  const replaceTorn = opts.replaceTorn !== false
  let lease: NativeSessionWriteLease
  try {
    lease = acquireNativeSessionExclusiveLease(stateDir, id)
  } catch (err) {
    if (err instanceof NativeSessionStorageError && err.kind === 'locked') {
      return { status: 'refused', reason: 'a session writer is active' }
    }
    throw err
  }
  try {
    let replacedExisting = false
    if (await hasNativeSessionLog(stateDir, id)) {
      try {
        const snapshot = await loadNativeSessionLog(stateDir, id)
        if (snapshot && snapshot.totalBytes === snapshot.completeBytes) return { status: 'already' }
      } catch {
        // Corrupt header / torn tail: fall through to the replacement gate.
      }
      if (!replaceTorn) return { status: 'refused', reason: 'a native log already exists' }
      log.warn(`[${id}] replacing torn native successor from intact imported source`)
      await removeNativeSessionLogDir(stateDir, id)
      replacedExisting = true
    }

    const finalPath = nativeSessionLogZstdPath(stateDir, id)
    const tempPath = `${finalPath}${opts.tempSuffix ?? '.importing'}`
    try {
      const header: NativeSessionHeader = {
        type: 'session/header', v: NATIVE_SESSION_LOG_V3, id, cwd,
        createdAt: Date.now(), isSeeded: true, inheritedEventCount: 0,
      }
      let text = serializeHeader(header) + '\n'
      let bytes = Buffer.byteLength(text)
      for (let i = 0; i < events.length; i++) {
        if (i > 0 && i % 200 === 0) await yieldToLoop()
        const line = serializeEvent(events[i])
        bytes += Buffer.byteLength(line) + 1
        if (bytes > MAX_PUBLISHED_LOG_BYTES) {
          return { status: 'refused', reason: 'successor exceeds the size cap' }
        }
        text += line + '\n'
      }
      const encoded = encodeZstdTextFramesSync(text, { headerFirst: true })
      await mkdir(nativeSessionDir(stateDir, id), { recursive: true })
      const fh = await open(tempPath, 'w')
      try { await fh.writeFile(encoded); await fh.sync() } finally { await fh.close() }
      if (await hasNativeSessionLog(stateDir, id)) {
        // A racing publisher won. Its successor stands; drop our temp.
        await unlink(tempPath)
        return { status: 'already' }
      }
      await rename(tempPath, finalPath)
      return { status: replacedExisting ? 'replaced' : 'published' }
    } catch (err) {
      try { await unlink(tempPath) } catch { /* best-effort temp cleanup */ }
      log.warn(`[${id}] successor publication failed:`, err)
      return { status: 'refused', reason: 'successor publication failed' }
    }
  } finally {
    lease.release()
  }
}
