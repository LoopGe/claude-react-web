// Claude memory plugin (server-side v2 service). It owns the Claude CLI
// memory-file convention: the user file <configDir>/CLAUDE.md, then project
// ancestors root→cwd, each directory contributing CLAUDE.md,
// .claude/CLAUDE.md and CLAUDE.local.md in that order.
//
// A `.git` POINTER FILE marks a linked worktree: the physical ancestors above
// the worktree root are not the repo's ancestors, so the reader parses the
// pointer's `gitdir:` line (pure fs — no git subprocess), resolves the origin
// repo root and continues the chain from there. Files dedup by repo-relative
// path so the worktree's checked-out version wins and nothing is injected
// twice.
//
// This file must never import host modules, so the plugin stays portable and
// can be disabled without leaving Claude naming in the core. The host owns
// the merge with its own AGENTS.md reader, the time box and validation.

import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

/** Default over-cap limit when the host passes no `maxSourceBytes`; an
 *  over-cap file is skipped, never truncated into the prompt. */
const MAX_FILE_BYTES = 1_048_576

const PROJECT_CANDIDATES = ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md']

/** Bound on nested worktree-pointer jumps in the origin chain; a visited-set
 *  guard stops cycles regardless of the budget. */
const MAX_POINTER_HOPS = 8

/** The Claude CLI config dir: a non-blank CLAUDE_CONFIG_DIR (resolved, NFC),
 *  else ~/.claude. Read per call so a runtime change is picked up. Mirrors the
 *  host's claudeConfigDir() without importing it. */
export function claudeConfigDir(env = process.env, home = homedir()) {
  const override = env.CLAUDE_CONFIG_DIR
  const raw = override !== undefined && override.trim() !== '' ? resolve(override) : join(home, '.claude')
  return raw.normalize('NFC')
}

/** The Claude CLI projects-dir slug (sanitized cwd, 200-char cap + base36
 *  hash suffix). Mirrors shared/project-slug.ts without importing it. */
export function projectSlug(cwd) {
  const base = cwd.replace(/[/\\]+$/, '').replace(/[^a-zA-Z0-9]/g, '-')
  if (base.length <= 200) return base
  let h = 0
  for (let i = 0; i < cwd.length; i++) {
    h = ((h << 5) - h + cwd.charCodeAt(i)) | 0
  }
  return `${base.slice(0, 200)}-${Math.abs(h).toString(36)}`
}

/** ENOENT/ENOTDIR are the expected absent states (skip silently). */
function isAbsent(err) {
  const code = err && err.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function isAtOrBelow(dir, base) {
  return dir === base || dir.startsWith(base.endsWith(sep) ? base : base + sep)
}

/** The `.git` marker kind at a directory, or null when confirmed absent.
 *  stat, not lstat, so a symlinked marker resolves to its target's kind.
 *  Non-absent stat errors reject (unavailable metadata is not absence). */
async function gitMarker(dir, statFile) {
  const path = join(dir, '.git')
  let st
  try {
    st = await statFile(path)
  } catch (err) {
    if (!isAbsent(err)) throw err
    return null
  }
  if (st.isFile()) return 'file'
  if (st.isDirectory()) return 'dir'
  return null
}

/** Parse a worktree pointer file to its resolved gitdir path. A non-absent
 *  read error rejects (unavailable metadata is not absence); a malformed
 *  pointer warns and returns null — the caller treats it as a boundary stop. */
async function readPointer(dir, readTextFile, warn) {
  const path = join(dir, '.git')
  let text
  try {
    text = await readTextFile(path, 'utf8')
  } catch (err) {
    if (!isAbsent(err)) throw err
    return null
  }
  const m = /^gitdir:\s*(.+)$/m.exec(text)
  if (!m) {
    warn(`malformed worktree pointer (no gitdir: line): ${path}`)
    return null
  }
  // trim: the line may carry CRLF or trailing spaces; a relative gitdir
  // resolves against the worktree root, as git itself interprets it.
  return resolve(dir, m[1].trim())
}

/** `<origin>/.git/worktrees/<name>` → `<origin>`; a bare `<origin>/.git`
 *  gitdir also resolves to its repo root. */
function originRootOf(gitdir) {
  let root = gitdir
  if (basename(dirname(root)) === 'worktrees') root = dirname(dirname(root))
  if (basename(root) === '.git') root = dirname(root)
  return root
}

/** Build a CLAUDE.md chain reader. `configDir` and `fsRoot` are test seams:
 *  `fsRoot` bounds both upward walks so fixture tests never read real
 *  ancestors above their tmpdirs. `warn` receives skip/failure diagnostics. */
export function createClaudeMemoryReader(deps = {}) {
  const warn = deps.warn ?? (() => {})
  const statFile = deps.statFile ?? stat
  const readTextFile = deps.readFile ?? readFile
  // Per-instance (path → mtimeMs+size+content) cache: a turn-boundary re-read
  // re-stats every candidate but only re-reads files that actually changed.
  const cache = new Map()

  /** Load one candidate into `out`; returns 'loaded' | 'absent' | 'unavailable'.
   *  stat (not lstat) so a symlinked CLAUDE.md pointing at a regular file
   *  loads. Missing files skip silently as absent; other failures and over-cap
   *  files also record an unavailable candidate so the host keeps last-good
   *  state. An unavailable candidate still claims its repo-relative key so an
   *  origin copy cannot silently take its place. */
  async function loadOne(out, unavailable, path, scope, maxSourceBytes) {
    let st
    try {
      st = await statFile(path)
    } catch (err) {
      if (!isAbsent(err)) {
        warn(`memory file stat failed: ${path}: ${err.message}`)
        unavailable.push({ path, scope })
        return 'unavailable'
      }
      return 'absent'
    }
    if (!st.isFile()) return 'absent'
    if (st.size > maxSourceBytes) {
      warn(`memory file over ${maxSourceBytes}-byte cap, skipped: ${path} (${st.size} bytes)`)
      unavailable.push({ path, scope })
      return 'unavailable'
    }
    const hit = cache.get(path)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      out.push({ path, scope, content: hit.content })
      return 'loaded'
    }
    let content
    try {
      content = await readTextFile(path, 'utf8')
    } catch (err) {
      if (!isAbsent(err)) {
        warn(`memory file read failed: ${path}: ${err.message}`)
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
    async read(cwd, extraDirs = [], options = {}) {
      const out = []
      const unavailable = []
      const configDir = deps.configDir ?? claudeConfigDir()
      const fsRoot = deps.fsRoot ? resolve(deps.fsRoot) : null
      const maxSourceBytes = typeof options.maxSourceBytes === 'number'
        && Number.isFinite(options.maxSourceBytes)
        && options.maxSourceBytes > 0
        ? options.maxSourceBytes
        : MAX_FILE_BYTES
      // Host candidate lists filter the per-directory project candidates; the
      // user-global CLAUDE.md is a fixed source convention and stays unaffected.
      const projectCandidates = Array.isArray(options.candidates)
        ? [...new Set(options.candidates)].filter((candidate) => PROJECT_CANDIDATES.includes(candidate))
        : PROJECT_CANDIDATES
      await loadOne(out, unavailable, join(configDir, 'CLAUDE.md'), 'user', maxSourceBytes)

      // Phase 1: cwd upward. A normal `.git` directory records the repo root
      // but the walk continues (CLI parity — ancestors above the repo load
      // too). A `.git` pointer file ends the walk at the worktree root.
      const chain1 = []
      let current = resolve(cwd)
      let worktreeRoot = null
      let repoRoot = null
      let originRoot = null
      for (;;) {
        if (fsRoot && !isAtOrBelow(current, fsRoot)) break
        chain1.push(current)
        const marker = await gitMarker(current, statFile)
        if (marker === 'file') {
          worktreeRoot = current
          const gitdir = await readPointer(current, readTextFile, warn)
          if (gitdir) originRoot = originRootOf(gitdir)
          break
        }
        if (marker === 'dir') repoRoot = current
        const up = dirname(current)
        if (up === current) break
        current = up
      }

      // Phase 2 (worktree only): the origin root upward to the walk boundary,
      // following nested pointer files the same way (bounded hops, visited-set
      // cycle guard). Emitted origin-first.
      const chain2 = []
      if (worktreeRoot && originRoot) {
        const visited = new Set([worktreeRoot])
        let cur = originRoot
        let hops = 0
        for (;;) {
          if (fsRoot && !isAtOrBelow(cur, fsRoot)) break
          if (visited.has(cur)) break
          visited.add(cur)
          chain2.push(cur)
          const marker = await gitMarker(cur, statFile)
          if (marker === 'file') {
            const gitdir = await readPointer(cur, readTextFile, warn)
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
      const seen = new Map()
      async function collect(dirs, base) {
        for (const dir of dirs) {
          for (const candidate of projectCandidates) {
            const path = join(dir, candidate)
            const scope = candidate === 'CLAUDE.local.md' ? 'local' : 'project'
            const key = base && isAtOrBelow(dir, base) ? relative(base, path) : path
            const prior = seen.get(key)
            if (prior === 'loaded') continue
            if (prior === 'unavailable') {
              // The higher-precedence copy was unreadable: hold the shadowed
              // candidate's directory group too instead of treating it removed.
              if (!unavailable.some((entry) => entry.path === path && entry.scope === scope)) {
                unavailable.push({ path, scope })
              }
              continue
            }
            const status = await loadOne(out, unavailable, path, scope, maxSourceBytes)
            if (status !== 'absent') seen.set(key, status)
          }
        }
      }
      await collect([...chain1].reverse(), worktreeRoot ?? repoRoot)
      await collect(chain2, originRoot)
      // Nested instruction scopes (touched/active descendant directories):
      // probe the same per-directory candidates; `seen` skips dirs already
      // covered by the ancestor chains.
      for (const dir of extraDirs ?? []) {
        await collect([resolve(dir)], worktreeRoot ?? repoRoot)
      }

      return {
        files: out,
        isGitRepo: worktreeRoot !== null || repoRoot !== null,
        ...(unavailable.length > 0 ? { unavailable } : {}),
      }
    },
  }
}

const service = {
  activate(ctx) {
    const reader = createClaudeMemoryReader({ warn: (message) => ctx.log.warn(message) })
    ctx.memory.register('claude-md', {
      read: ({ cwd, dirs, candidates, maxSourceBytes }) => reader.read(cwd, dirs, { candidates, maxSourceBytes }),
    })
    // The CLI's project auto-memory store: read-only, provided to the host's
    // audit panel. The plugin owns both the path convention and the title;
    // core only sees an external store id.
    if (ctx.memoryStores) {
      ctx.memoryStores.register('claude', {
        resolve: (cwd) => join(claudeConfigDir(), 'projects', projectSlug(cwd), 'memory'),
      })
    }
  },
}

export default service
