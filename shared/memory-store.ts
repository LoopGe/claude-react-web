// Memory store audit shape shared by the bundled memory plugin and the host.
//
// A memory provider lists what its store actually contains: the MEMORY.md
// index stats and one entry per topic file, with the source root (the
// provider's writable store or a plugin-provided read-only store), frontmatter
// type and size. Reads are strictly bounded and read-only.
//
// External stores are contributed by App Plugins (`contributes.memoryStores`);
// the host and the memory plugin know them only by opaque id, display title
// and resolved directory.

import type { LocalizedText } from './app-plugins/localized-text.js'

/** One plugin-provided read-only memory store, resolved for a session cwd. */
export interface MemoryExternalStore {
  /** Qualified store id (`<pluginId>.<local>`); opaque to core. */
  id: string
  /** Display title from the plugin manifest. */
  title: LocalizedText
  /** Absolute on-disk directory. */
  dir: string
}

export interface MemoryFileEntry {
  /** Root-relative path with POSIX separators (single level today: the audit
   *  read resolves by bare filename). */
  filename: string
  /** Absolute fs path (display only — never accepted as a read argument). */
  path: string
  /** `own` or a plugin-provided store id. */
  source: 'own' | string
  bytes: number
  mtimeMs: number
  description: string | null
  memoryType: 'user' | 'feedback' | 'project' | 'reference' | null
}

export interface MemoryStoreIndex {
  path: string
  bytes: number
  lines: number
  truncated: boolean
  mtimeMs: number
}

export interface MemoryStoreSnapshot {
  ownDir: string
  externalStores: MemoryExternalStore[]
  index: MemoryStoreIndex | null
  files: MemoryFileEntry[]
}

/** One audit file read (bounded, read-only). */
export interface MemoryFileResponse {
  source: 'own' | string
  name: string
  content: string
  truncated: boolean
  bytes: number
}
