// Host registry of plugin-provided read-only memory stores.
//
// The host memory-loop adapter passes every registered external store for the
// session cwd to the active memory provider and exposes existing directories
// as read-only roots. Core only sees an opaque id, the plugin manifest title
// and an absolute directory; it never learns which vendor convention produced
// the path. The registry is process-wide (the memorySourceRegistry precedent):
// the plugin pool registers into it, the host adapter reads from it, and tests
// pass a fresh instance to either side. Resolution is synchronous — the session
// spawn / memory-settings path needs the roots without an await.

import { isAbsolute, resolve } from 'node:path'
import { createLogger } from '../log.js'
import type { LocalizedText } from '../../shared/app-plugins/localized-text.js'
import type { MemoryExternalStore } from '../../shared/memory-store.js'

const log = createLogger('memory-stores')

export interface MemoryStoreEntry {
  /** Qualified id, `<pluginId>.<local>`. */
  id: string
  pluginId: string
  title: LocalizedText
  /** Absolute directory for this cwd, or null when the store does not apply. */
  resolve(cwd: string): string | null
  /** Checked on every resolve, so a revoked grant stops the next spawn. */
  assertAllowed?: () => void
}

export class MemoryStoreRegistry {
  private readonly entries = new Map<string, MemoryStoreEntry>()

  /** Returns the unregister function. A duplicate id is rejected. */
  register(entry: MemoryStoreEntry): () => void {
    if (this.entries.has(entry.id)) throw new Error(`memory store '${entry.id}' is already registered`)
    this.entries.set(entry.id, entry)
    return () => {
      if (this.entries.get(entry.id) === entry) this.entries.delete(entry.id)
    }
  }

  /** Registration order. A broken or relative path is dropped per entry; two
   *  stores resolving to one directory keep the first. */
  resolve(cwd: string): MemoryExternalStore[] {
    const out: MemoryExternalStore[] = []
    const seen = new Set<string>()
    for (const entry of this.entries.values()) {
      try {
        entry.assertAllowed?.()
        const raw = entry.resolve(cwd)
        if (typeof raw !== 'string' || raw.trim() === '') continue
        if (!isAbsolute(raw)) {
          log.warn(`memory store '${entry.id}' returned a relative dir; ignored: ${raw}`)
          continue
        }
        const dir = resolve(raw)
        if (seen.has(dir)) continue
        seen.add(dir)
        out.push({ id: entry.id, title: entry.title, dir })
      } catch (err) {
        log.warn(`memory store '${entry.id}' resolve failed:`, err)
      }
    }
    return out
  }
}

export const memoryStoreRegistry = new MemoryStoreRegistry()
