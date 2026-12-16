// Host built-in AGENTS.md chain reader — the always-on part of the native
// provider's memory port (native/ports.ts NativeMemoryPort). Plugin memory
// sources (e.g. the bundled claude-plugins plugin's CLAUDE.md chain) run
// beside it through server/memory-sources/registry.ts createHostMemoryPort.
// Lives OUTSIDE native/ on purpose: fs reads, worktree origin resolution and
// per-file caching are host concerns; the neutral core receives text only.
//
// Chain shape: the fixed user-global roots (`<stateDir>/AGENTS.md` and
// `~/.agents/AGENTS.md`) first, then project ancestors root→cwd with the
// configured project candidates (default AGENTS.md / AGENTS.local.md). A
// `.git` POINTER FILE marks a linked worktree: the physical ancestors above
// the worktree root are not the repo's ancestors, so the reader parses the
// pointer's `gitdir:` line (pure fs — no git subprocess), resolves the origin
// repo root and continues the chain from there. Files dedup by repo-relative
// path so the worktree's checked-out version wins and nothing is injected
// twice. Root-marker metadata failures (non-absent `.git` stat/read errors)
// reject the read unchanged instead of being treated as absence.

import { readFile, stat } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { createLogger } from '../log.js'
import type {
  NativeMemoryDirReadResult,
  NativeMemoryFile,
  NativeMemoryPort,
  NativeMemoryReadResult,
  NativeUnavailableInstruction,
} from './native/ports.js'
import type { WorkspaceInstructionConfig } from '../../shared/workspace-instructions.js'
import {
  DEFAULT_WORKSPACE_INSTRUCTION_CONFIG,
  orderedInstructionCandidates,
} from '../../shared/workspace-instructions.js'
import type { UserInstructionRoot } from '../instructions/user-roots.js'
import { isAbsentPathError } from './native/vocabulary/instruction-files.js'

const log = createLogger('native-memory')

/** Built-in project instruction candidates per directory, in candidate order.
 *  The configured candidate lists filter which of these are read. */
const PROJECT_CANDIDATES = [
  { name: 'AGENTS.md', scope: 'project' },
  { name: 'AGENTS.local.md', scope: 'local' },
] as const

/** Bound on nested worktree-pointer jumps in the origin chain; a visited-set
 *  guard stops cycles regardless of the budget. */
const MAX_POINTER_HOPS = 8

interface CacheEntry {
  mtimeMs: number
  size: number
  content: string
}

type StatFile = (path: string) => Promise<Stats>
type ReadTextFile = (path: string, encoding: 'utf8') => Promise<string>

function isAtOrBelow(dir: string, base: string): boolean {
  return dir === base || dir.startsWith(base.endsWith(sep) ? base : base + sep)
}

/** The `.git` marker kind at a directory, or null when confirmed absent.
 *  stat, not lstat, so a symlinked marker resolves to its target's kind.
 *  Non-absent stat errors reject (unavailable metadata is not absence). */
async function gitMarker(dir: string, statFile: StatFile): Promise<'file' | 'dir' | null> {
  const path = join(dir, '.git')
  let st: Stats
  try {
    st = await statFile(path)
  } catch (err) {
    if (!isAbsentPathError(err)) throw err
    return null
  }
  if (st.isFile()) return 'file'
  if (st.isDirectory()) return 'dir'
  return null
}

/** Parse a worktree pointer file to its resolved gitdir path. A non-absent
 *  read error rejects (unavailable metadata is not absence); a malformed
 *  pointer warns and returns null — the caller treats it as a boundary stop. */
async function readPointer(dir: string, readTextFile: ReadTextFile): Promise<string | null> {
  const path = join(dir, '.git')
  let text: string
  try {
    text = await readTextFile(path, 'utf8')
  } catch (err) {
    if (!isAbsentPathError(err)) throw err
    return null
  }
  const m = /^gitdir:\s*(.+)$/m.exec(text)
  if (!m) {
    log.warn(`malformed worktree pointer (no gitdir: line): ${path}`)
    return null
  }
  // trim: the line may carry CRLF or trailing spaces; a relative gitdir
  // resolves against the worktree root, as git itself interprets it.
  return resolve(dir, m[1].trim())
}

/** `<origin>/.git/worktrees/<name>` → `<origin>`; a bare `<origin>/.git`
 *  gitdir also resolves to its repo root. */
function originRootOf(gitdir: string): string {
  let root = gitdir
  if (basename(dirname(root)) === 'worktrees') root = dirname(dirname(root))
  if (basename(root) === '.git') root = dirname(root)
  return root
}

/** `fsRoot` is a host-factory test seam: it bounds both upward walks so
 *  fixture tests never read real ancestors above their tmpdirs. Absent =
 *  the real filesystem root (full ancestor coverage). `config` is the live
 *  workspace-instruction config getter (candidates + per-file byte cap);
 *  absent = built-in defaults. `userRoots` are the fixed user-global roots
 *  (`<stateDir>/AGENTS.md`, `~/.agents/AGENTS.md`); absent = none (hermetic
 *  fixtures). `statFile`/`readFile` are optional fs overrides for tests
 *  (defaults: node:fs/promises). The neutral port shape is unchanged. */
export function createMemoryReader(deps?: {
  fsRoot?: string
  config?: () => WorkspaceInstructionConfig
  userRoots?: readonly UserInstructionRoot[]
  statFile?: StatFile
  readFile?: ReadTextFile
}): NativeMemoryPort {
  // Per-instance (path → mtimeMs+size+content) cache: a turn-boundary re-read
  // re-stats every candidate but only re-reads files that actually changed.
  const cache = new Map<string, CacheEntry>()
  const statFile: StatFile = deps?.statFile ?? stat
  const readTextFile: ReadTextFile = deps?.readFile ?? readFile

  function configSnapshot(): {
    candidates: readonly { name: string; scope: 'project' | 'local' }[]
    maxSourceBytes: number
  } {
    const config = deps?.config?.() ?? DEFAULT_WORKSPACE_INSTRUCTION_CONFIG
    const byName = new Map<string, { name: string; scope: 'project' | 'local' }>(
      PROJECT_CANDIDATES.map((candidate) => [candidate.name, candidate]),
    )
    const candidates = orderedInstructionCandidates(config)
      .map((name) => byName.get(name))
      .filter((candidate): candidate is { name: string; scope: 'project' | 'local' } => candidate !== undefined)
    return { candidates, maxSourceBytes: config.maxSourceBytes }
  }

  /** Load one candidate into `out`; returns `'loaded'`, `'absent'` (missing /
   *  not a file), or `'unavailable'` (non-absent stat/read error or over-cap).
   *  An unavailable candidate still claims its repo-relative key so a lower
   *  precedence worktree/origin copy does not silently take its place. stat
   *  (not lstat) so a symlinked AGENTS.md pointing at a regular file loads
   *  (DSH precedent). */
  async function loadOne(
    out: NativeMemoryFile[],
    unavailable: NativeUnavailableInstruction[],
    path: string,
    scope: NativeMemoryFile['scope'],
    maxSourceBytes: number,
  ): Promise<'loaded' | 'absent' | 'unavailable'> {
    let st: Stats
    try {
      st = await statFile(path)
    } catch (err) {
      if (!isAbsentPathError(err)) {
        log.warn(`memory file stat failed: ${path}`, err)
        unavailable.push({ path, scope })
        return 'unavailable'
      }
      return 'absent'
    }
    if (!st.isFile()) return 'absent'
    if (st.size > maxSourceBytes) {
      log.warn(`memory file over ${maxSourceBytes}-byte cap, skipped: ${path} (${st.size} bytes)`)
      unavailable.push({ path, scope })
      return 'unavailable'
    }
    const hit = cache.get(path)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      out.push({ path, scope, content: hit.content })
      return 'loaded'
    }
    let content: string
    try {
      content = await readTextFile(path, 'utf8')
    } catch (err) {
      if (!isAbsentPathError(err)) {
        log.warn(`memory file read failed: ${path}`, err)
        unavailable.push({ path, scope })
        return 'unavailable'
      }
      return 'absent'
    }
    cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, content })
    out.push({ path, scope, content })
    return 'loaded'
  }

  return {
    async read(cwd: string): Promise<NativeMemoryReadResult> {
      const out: NativeMemoryFile[] = []
      const unavailable: NativeUnavailableInstruction[] = []
      const { candidates, maxSourceBytes } = configSnapshot()
      const fsRoot = deps?.fsRoot ? resolve(deps.fsRoot) : null

      // Fixed user-global roots: `<stateDir>/AGENTS.md` then
      // `<home>/.agents/AGENTS.md`, candidate AGENTS.md only (no local
      // overlay). Loaded before the project chain; over-cap/unreadable files
      // are recorded as unavailable like any other candidate.
      for (const root of deps?.userRoots ?? []) {
        await loadOne(out, unavailable, join(root.dir, 'AGENTS.md'), 'user', maxSourceBytes)
      }

      // Phase 1: cwd upward. A normal `.git` directory records the repo root
      // but the walk continues (ancestors above the repo load too). A `.git`
      // pointer file ends the walk at the worktree root.
      const chain1: string[] = []
      let current = resolve(cwd)
      let worktreeRoot: string | null = null
      let repoRoot: string | null = null
      let originRoot: string | null = null
      for (;;) {
        if (fsRoot && !isAtOrBelow(current, fsRoot)) break
        chain1.push(current)
        const marker = await gitMarker(current, statFile)
        if (marker === 'file') {
          worktreeRoot = current
          const gitdir = await readPointer(current, readTextFile)
          if (gitdir) originRoot = originRootOf(gitdir)
          break
        }
        if (marker === 'dir') repoRoot = current
        const up = dirname(current)
        if (up === current) break
        current = up
      }

      // Phase 2 (worktree only): the origin root upward to the walk boundary
      // (the fsRoot seam, else the filesystem root), following nested pointer
      // files the same way (bounded hops, visited-set cycle guard). Emitted
      // origin-first: the worktree's own files, then the origin repo's, then
      // the origin's ancestors.
      const chain2: string[] = []
      if (worktreeRoot && originRoot) {
        const visited = new Set<string>([worktreeRoot])
        let cur = originRoot
        let hops = 0
        for (;;) {
          if (fsRoot && !isAtOrBelow(cur, fsRoot)) break
          if (visited.has(cur)) break
          visited.add(cur)
          chain2.push(cur)
          const marker = await gitMarker(cur, statFile)
          if (marker === 'file') {
            const gitdir = await readPointer(cur, readTextFile)
            if (!gitdir) break
            hops += 1
            if (hops > MAX_POINTER_HOPS) break
            cur = originRootOf(gitdir)
            continue
          }
          const up = dirname(cur)
          if (up === cur) break
          cur = up
        }
      }

      // Collect in output order, deduping by repo-relative path so the first
      // (worktree) version of a file wins over the origin's same-relative
      // file. Directories above their chain's repo root key absolutely.
      const seen = new Map<string, 'loaded' | 'unavailable'>()
      async function collect(dirs: string[], base: string | null): Promise<void> {
        for (const dir of dirs) {
          for (const candidate of candidates) {
            const path = join(dir, candidate.name)
            const key = base && isAtOrBelow(dir, base) ? relative(base, path) : path
            const prior = seen.get(key)
            if (prior === 'loaded') continue
            if (prior === 'unavailable') {
              // The higher-precedence copy was unreadable: record the shadowed
              // candidate as unavailable too, so its directory group is held
              // back instead of looking removed.
              if (!unavailable.some((entry) => entry.path === path && entry.scope === candidate.scope)) {
                unavailable.push({ path, scope: candidate.scope })
              }
              continue
            }
            const status = await loadOne(out, unavailable, path, candidate.scope, maxSourceBytes)
            if (status !== 'absent') seen.set(key, status)
          }
        }
      }
      await collect([...chain1].reverse(), worktreeRoot ?? repoRoot)
      await collect(chain2, originRoot)

      return {
        files: out,
        isGitRepo: worktreeRoot !== null || repoRoot !== null,
        ...(unavailable.length > 0 ? { unavailable } : {}),
      }
    },

    async readDirs(dirs: readonly string[]): Promise<NativeMemoryDirReadResult> {
      const out: NativeMemoryFile[] = []
      const unavailable: NativeUnavailableInstruction[] = []
      const { candidates, maxSourceBytes } = configSnapshot()
      const seen = new Set<string>()
      for (const dir of dirs) {
        const resolved = resolve(dir)
        for (const candidate of candidates) {
          const path = join(resolved, candidate.name)
          if (seen.has(path)) continue
          seen.add(path)
          await loadOne(out, unavailable, path, candidate.scope, maxSourceBytes)
        }
      }
      return { files: out, ...(unavailable.length > 0 ? { unavailable } : {}) }
    },
  }
}
