// Session metadata persistence.
//
// The SDK itself writes full conversation history to ~/.claude/projects/;
// we only need to remember which sessions existed, their metadata, and
// whether they're resumable. On startup we load this list so dormant
// sessions can appear in the UI as "hibernated" — the user clicks to
// resume and we spin up a fresh Query with `options.resume = <id>`.
//
// Storage is a single JSON file in stateDir (default ~/.claude-react-web/).
// Writes are atomic (tmp + rename) and debounced so a burst of updates
// doesn't thrash the disk. We never block the API path on the write —
// callers fire-and-forget via upsert/remove; shutdown() flushes.
//
// The durable shape (`SessionMeta`) and its parse/coercion live in
// session-meta.ts; this module owns the on-disk index and its sync.

import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { JsonFileStore, DEFAULT_DIR_NAME } from './json-file-store.js'
import type { JsonFileStoreOptions } from './json-file-store.js'
import { createLogger } from './log.js'
import { parseSessionMeta, type SessionMeta } from './session-meta.js'

// Re-exported for the existing import surface: callers that imported these
// from persistence.ts keep working without a migration-only churn.
export type { SessionMeta } from './session-meta.js'
export { coerceMemory, coercePluginSettings, coerceTaskBudget, normalizeLegacyPlanPermissionMode } from './session-meta.js'

const log = createLogger('persistence')

const FILE_NAME = 'sessions.json'

export function defaultStateDir(): string {
  return join(homedir(), DEFAULT_DIR_NAME)
}

export type PersistenceOptions = JsonFileStoreOptions

/**
 * SessionStore — owns the on-disk index and schedules debounced writes.
 *
 * Usage:
 *   const store = new SessionStore({ stateDir })
 *   await store.load()
 *   store.upsert(meta)
 *   store.remove(id)
 *   await store.flush()  // typically on SIGINT
 */
function sessionActivity(meta: SessionMeta): number {
  // createdAt is shared by both copies and would make a tie look "newer";
  // activity fields are the actual write order.
  return Math.max(meta.lastActivityAt ?? 0, meta.lastTurnAt ?? 0)
}

export class SessionStore extends JsonFileStore<SessionMeta> {
  constructor(opts: PersistenceOptions = {}) {
    super(opts, FILE_NAME, DEFAULT_DIR_NAME, 'persistence')
  }

  protected override get sharedAcrossProcesses(): boolean {
    return true
  }

  protected override get tracksRemoteChanges(): boolean {
    return true
  }

  protected getKey(meta: SessionMeta): string {
    return meta.id
  }

  protected override mergeEntry(local: SessionMeta, remote: SessionMeta): SessionMeta {
    // Ties go to the on-disk copy: an untouched local entry is the older
    // snapshot, while a locally touched one wins before this method is called.
    return sessionActivity(remote) >= sessionActivity(local) ? remote : local
  }

  /** Parse the on-disk JSON array into SessionMeta entries. */
  protected parseItems(raw: string): SessionMeta[] {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) {
      log.warn(`${this.file} is not an array; ignoring`)
      return []
    }
    const entries: SessionMeta[] = []
    for (const item of parsed) {
      const meta = parseSessionMeta(item)
      if (meta) entries.push(meta)
    }
    return entries
  }

  /** SessionMeta serialises as a JSON array. */
  protected serializeForWrite(items: SessionMeta[]): unknown {
    return items
  }

  /** Read the index from disk. A missing or corrupt file is treated as
   *  empty — we never want a bad file to prevent startup. */
  async load(): Promise<SessionMeta[]> {
    try {
      const raw = await fs.readFile(this.file, 'utf8')
      const entries = this.parseItems(raw)
      this.initEntries(entries)
      return entries
    } catch (err) {
      const e = err as NodeJS.ErrnoException
      if (e.code === 'ENOENT') return []
      log.warn(`failed to read ${this.file}: ${e.message}`)
      return []
    }
  }
}
