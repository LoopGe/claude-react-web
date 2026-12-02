// Host-side IO for plugin transcript importers. The plugin sees root-relative
// entries and opaque refs only; every path resolution, symlink rejection,
// byte cap, and permission check happens here.

import { randomUUID } from 'node:crypto'
import { open, lstat, readdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { AppPluginPermission } from '../../shared/app-plugins/permissions.js'
import type {
  TranscriptFileInfo,
  TranscriptIO,
  TranscriptReadOptions,
  TranscriptRootId,
} from '../../shared/transcript-importers.js'

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_DEPTH = 2
const DEFAULT_MAX_FILES = 2000

interface FileRecord {
  root: TranscriptRootId
  path: string
  info: TranscriptFileInfo
}

export interface HostTranscriptIO extends TranscriptIO {
  /** Host-only resolution for the adapter wrapper; never exposed to a plugin. */
  resolve(ref: string): FileRecord | undefined
  /** Drop every ref issued by this IO instance. */
  dispose(): void
}

export function createTranscriptIO(opts: {
  roots: Partial<Record<TranscriptRootId, string>>
  assertPermission?: (permission: AppPluginPermission) => void
}): HostTranscriptIO {
  const refs = new Map<string, FileRecord>()
  const assertRead = (): void => opts.assertPermission?.('sessions.transcript.read')

  const rootPath = (root: TranscriptRootId): string => {
    const candidate = opts.roots[root]
    if (!candidate) throw new Error(`transcript root '${root}' is not available`)
    if (!isAbsolute(candidate)) throw new Error(`transcript root '${root}' is not absolute`)
    const path = resolve(candidate)
    return path
  }

  const relInside = (rootPathValue: string, filePath: string): string => {
    const rel = relative(rootPathValue, filePath)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('transcript path escaped its root')
    return rel.split(sep).join('/')
  }

  return {
    async walk(root, walkOpts = {}) {
      assertRead()
      if (!opts.roots[root]) throw new Error(`transcript root '${root}' is not declared`)
      const rootDir = rootPath(root)
      const rootStat = await lstat(rootDir)
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new Error(`transcript root '${root}' is not a directory`)
      }
      const maxDepth = Math.max(0, Math.min(walkOpts.maxDepth ?? DEFAULT_MAX_DEPTH, 8))
      const maxFiles = Math.max(1, Math.min(walkOpts.maxFiles ?? DEFAULT_MAX_FILES, 10_000))
      const files: TranscriptFileInfo[] = []
      let truncated = false

      const visit = async (dir: string, depth: number): Promise<void> => {
        if (truncated) return
        const entries = await readdir(dir, { withFileTypes: true })
        for (const entry of entries) {
          if (truncated || files.length >= maxFiles) {
            truncated = true
            return
          }
          const full = join(dir, entry.name)
          const st = await lstat(full)
          if (st.isSymbolicLink()) continue
          if (st.isDirectory()) {
            if (depth < maxDepth) await visit(full, depth + 1)
            continue
          }
          if (!st.isFile()) continue
          const relPath = relInside(rootDir, full)
          const info: TranscriptFileInfo = {
            ref: randomUUID(),
            relPath,
            bytes: st.size,
            mtimeMs: st.mtimeMs,
          }
          refs.set(info.ref, { root, path: full, info })
          files.push(info)
        }
      }

      await visit(rootDir, 0)
      return files
    },

    async read(file, readOpts: TranscriptReadOptions = {}) {
      assertRead()
      const record = refs.get(file.ref)
      if (!record) throw new Error('unknown or stale transcript ref')
      const st = await lstat(record.path)
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('transcript source is no longer a regular file')
      const maxBytes = Math.max(1, Math.min(readOpts.maxBytes ?? DEFAULT_MAX_BYTES, DEFAULT_MAX_BYTES))
      const from = readOpts.from
      if (!from && st.size > maxBytes) throw new Error('transcript exceeds the read cap')

      let start = 0
      let length = st.size
      if (from === 'start') length = Math.min(st.size, maxBytes)
      else if (from === 'end') {
        start = Math.max(0, st.size - maxBytes)
        length = st.size - start
      } else if (length > maxBytes) length = maxBytes
      if (length === 0) return ''

      const handle = await open(record.path, 'r')
      try {
        const buffer = Buffer.alloc(length)
        const read = await handle.read(buffer, 0, length, start)
        return buffer.subarray(0, read.bytesRead).toString('utf8')
      } finally {
        await handle.close()
      }
    },

    resolve(ref) {
      return refs.get(ref)
    },

    dispose() {
      refs.clear()
    },
  }
}
