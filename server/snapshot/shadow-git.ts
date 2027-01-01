import { promises as fs } from 'node:fs'
import { join, relative, sep, isAbsolute } from 'node:path'
import { createLogger } from '../log.js'
import { runGit, parseNumstatZ } from '../git.js'
import { MAX_DIFF_LINES, DEFAULT_MAX_UNTRACKED_BYTES } from '../constants.js'
import type { TurnDiffOptions } from '../../shared/turn-changes.js'

const log = createLogger('snapshot-git')

/** Shadow-repo commands get a longer budget than runGit's 10 s default:
 *  the first `add` of a big scope can hash a lot of files. */
const SHADOW_GIT_TIMEOUT_MS = 30_000

export interface ShadowRepo {
  gitDir: string
  worktree: string
  /** session cwd relative to worktree, posix separators; '.' when cwd === worktree */
  scope: string
}

const BASE_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ['core.autocrlf', 'false'],
  ['core.longpaths', 'true'],
  ['core.symlinks', 'true'],
  ['core.fsmonitor', 'false'],
  ['feature.manyFiles', 'true'],
  ['index.version', '4'],
  ['index.threads', 'true'],
  ['core.untrackedCache', 'true'],
]

/** posix-style relative scope; '.' when cwd === worktree. Rejects escapes.
 *  Normalises both paths to forward-slash so `relative()` is not confused
 *  by mixed separators (e.g. git `--show-toplevel` returns `C:/…` while
 *  Node `mkdtemp` returns `C:\…` on Windows). */
export function scopeFromCwd(worktree: string, cwd: string): string | null {
  const normWt = worktree.split(sep).join('/')
  const normCwd = cwd.split(sep).join('/')
  const rel = relative(normWt, normCwd).split(sep).join('/')
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return null
  return rel || '.'
}

function args(repo: ShadowRepo, cmd: string[]): string[] {
  return ['--git-dir', repo.gitDir, '--work-tree', repo.worktree, ...cmd]
}

/** Thin adapter over runGit (the single git choke point, see AGENTS.md).
 *  A non-allowed non-zero exit throws runGit's HttpError(500, 'git exited
 *  N: <head+tail-trimmed stderr>') — the tail trim keeps the offending rev
 *  of a `bad revision` error visible. */
async function run(cwd: string, argv: string[], opts?: { allowExit?: ReadonlySet<number> }) {
  const r = await runGit(cwd, argv, {
    timeoutMs: SHADOW_GIT_TIMEOUT_MS,
    allowExitCodes: opts?.allowExit,
    // Shadow commands are serialized by SnapshotService; read-only probes and
    // write-tree must not take optional index locks against the user's repo
    // or each other (the shadow index is updated only by explicit add/rm).
    noOptionalLocks: true,
  })
  return { stdout: r.stdout, stderr: r.stderr, code: r.exitCode }
}

/** runGit with `stdin` piped in; resolves on ANY numeric exit code (callers
 *  branch on it — `check-ignore` uses 0/1). Spawn-level failures throw. */
async function runStdin(cwd: string, argv: string[], stdin: string) {
  const r = await runGit(cwd, argv, {
    timeoutMs: SHADOW_GIT_TIMEOUT_MS,
    allowAnyExitCode: true,
    stdin,
    noOptionalLocks: true,
  })
  return { stdout: r.stdout, stderr: r.stderr, code: r.exitCode }
}

/** Seed alternates + copy source index so first add does not rehash the world. */
export async function initShadowRepo(opts: {
  gitDir: string
  worktree: string
  scope: string
  sourceCommonDir: string
  /** Per-worktree .git dir (may differ from commonDir in linked worktrees). */
  sourceGitDir?: string
}): Promise<void> {
  await fs.mkdir(opts.gitDir, { recursive: true })
  const exists = await fs
    .access(join(opts.gitDir, 'HEAD'))
    .then(() => true)
    .catch(() => false)
  if (!exists) {
    // Must pass --git-dir and --work-tree to init so git creates the repo
    // at the correct location (not in worktree/.git).
    await run(opts.worktree, ['--git-dir', opts.gitDir, '--work-tree', opts.worktree, 'init'])
    for (const [k, v] of BASE_CONFIG) {
      await run(opts.worktree, ['--git-dir', opts.gitDir, 'config', k, v]).catch(() => {})
    }
  }
  const objectsInfo = join(opts.gitDir, 'objects', 'info')
  await fs.mkdir(objectsInfo, { recursive: true })
  const alternates: string[] = []
  const sourceObjects = join(opts.sourceCommonDir, 'objects')
  alternates.push(sourceObjects)
  try {
    const chained = await fs.readFile(join(sourceObjects, 'info', 'alternates'), 'utf8')
    for (const line of chained.split('\n')) {
      const t = line.trim()
      if (!t) continue
      await fs
        .access(t)
        .then(() => alternates.push(t))
        .catch(() => {})
    }
  } catch {
    /* no chained alternates */
  }
  await fs.writeFile(join(objectsInfo, 'alternates'), alternates.join('\n') + '\n', 'utf8')
  // Copy the per-worktree index (sourceGitDir) when available — linked
  // worktrees have their own index that diverges from the common dir.
  // Fall back to the common dir index for the primary worktree.
  const indexSrc = opts.sourceGitDir
    ? join(opts.sourceGitDir, 'index')
    : join(opts.sourceCommonDir, 'index')
  try {
    await fs.copyFile(indexSrc, join(opts.gitDir, 'index'))
  } catch {
    // If sourceGitDir/index doesn't exist (e.g. unborn HEAD), try commonDir
    if (opts.sourceGitDir) {
      try {
        await fs.copyFile(join(opts.sourceCommonDir, 'index'), join(opts.gitDir, 'index'))
      } catch { /* seed index optional */ }
    }
  }
  log.debug(`shadow repo ready gitDir=${opts.gitDir} scope=${opts.scope}`)
}

/** Stage scope changes into the shadow index and write-tree. Returns TreeID or null. */
export async function captureTree(
  repo: ShadowRepo,
  opts?: { maxUntrackedBytes?: number; sourceGitDir?: string },
): Promise<string | null> {
  const pathspec = repo.scope === '.' ? '.' : repo.scope
  // List candidates
  const [diffFiles, others] = await Promise.all([
    run(repo.worktree, args(repo, ['diff-files', '--name-only', '-z', '--', pathspec])),
    run(repo.worktree, args(repo, ['ls-files', '--others', '--exclude-standard', '-z', '--', pathspec])),
  ])
  const candidates = Array.from(
    new Set(
      [...diffFiles.stdout.split('\0'), ...others.stdout.split('\0')].filter(Boolean),
    ),
  )
  if (candidates.length > 0) {
    // Track which candidates are untracked (from ls-files --others) vs
    // tracked-but-modified (from diff-files). The size check only applies
    // to untracked files — tracked files are always captured regardless
    // of size.
    const untracked = new Set(others.stdout.split('\0').filter(Boolean))

    // Query the SOURCE repo's tracked set for the scope. Files that are
    // tracked in the source (e.g. committed or git-added mid-session) but
    // untracked in the shadow index should NOT be size-dropped or ignore-
    // dropped — they are real tracked files, just not yet in the shadow.
    let sourceTracked = new Set<string>()
    if (opts?.sourceGitDir && untracked.size > 0) {
      const st = await run(
        repo.worktree,
        ['--git-dir', opts.sourceGitDir, '--work-tree', repo.worktree, 'ls-files', '-z', '--', pathspec],
      ).catch(() => null)
      if (st) {
        sourceTracked = new Set(st.stdout.split('\0').filter(Boolean))
      }
    }

    // Ignore filter against SOURCE repo rules when available.
    // Only check files that are truly untracked in BOTH repos — files
    // tracked in the source (committed/git-added mid-session) bypass
    // both ignore and size checks.
    const trulyUntracked = new Set([...untracked].filter((f) => !sourceTracked.has(f)))
    let ignored = new Set<string>()
    if (opts?.sourceGitDir && trulyUntracked.size > 0) {
      const check = await runStdin(
        repo.worktree,
        ['--git-dir', opts.sourceGitDir, '--work-tree', repo.worktree, 'check-ignore', '--no-index', '--stdin', '-z'],
        [...trulyUntracked].join('\0') + '\0',
      ).catch(() => null)
      if (check && (check.code === 0 || check.code === 1)) {
        ignored = new Set(check.stdout.split('\0').filter(Boolean))
      }
    }
    const max = opts?.maxUntrackedBytes ?? DEFAULT_MAX_UNTRACKED_BYTES
    const oversized: string[] = []
    for (const c of candidates) {
      // Source-tracked files bypass size checks — they are real tracked
      // files that just haven't been added to the shadow index yet.
      if (ignored.has(c) || !trulyUntracked.has(c)) continue
      try {
        const st = await fs.stat(join(repo.worktree, c))
        if (st.isFile() && st.size > max) oversized.push(c)
      } catch {
        /* ignore */
      }
    }
    // rm --cached: drop ignored files AND oversized truly-untracked files
    // from the shadow index. Source-tracked and diff-files tracked files
    // are never dropped.
    const drop = [...ignored, ...oversized]
    if (drop.length) {
      await runStdin(
        repo.worktree,
        args(repo, ['rm', '--cached', '-f', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul']),
        drop.join('\0') + '\0',
      ).catch(() => {})
    }
    const allow = candidates.filter((c) => !ignored.has(c) && !oversized.includes(c))
    if (allow.length) {
      await runStdin(
        repo.worktree,
        args(repo, ['add', '--all', '--sparse', '--pathspec-from-file=-', '--pathspec-file-nul']),
        allow.map((f) => `:(top,literal)${f}`).join('\0') + '\0',
      )
    }
  }
  const wt = await run(repo.worktree, args(repo, ['write-tree']))
  const tree = wt.stdout.trim()
  return tree || null
}

export async function nameOnlyDiff(repo: ShadowRepo, from: string, to: string): Promise<string[]> {
  const r = await run(repo.worktree, args(repo, ['diff', '--name-only', '-z', '--no-renames', from, to, '--']))
  return r.stdout.split('\0').filter(Boolean)
}

/** Name-status diff: returns a map of file → status code (A/M/D/etc.).
 *  Uses NUL-delimited `-z` output so filenames with special chars work. */
export async function nameStatusDiff(repo: ShadowRepo, from: string, to: string): Promise<Map<string, string>> {
  const r = await run(repo.worktree, args(repo, ['diff', '--name-status', '-z', '--no-renames', from, to, '--']))
  return parseNameStatusZ(r.stdout)
}

export async function treeHasPath(repo: ShadowRepo, tree: string, relPath: string): Promise<boolean> {
  const r = await run(repo.worktree, args(repo, ['ls-tree', '-z', tree, '--', `:(top,literal)${relPath}`]), {
    allowExit: new Set([0, 128]),
  })
  return r.stdout.replace(/\0$/, '').length > 0
}

export async function restorePaths(repo: ShadowRepo, tree: string, relPaths: string[]): Promise<void> {
  if (!relPaths.length) return
  // --force: overwrite untracked files that would otherwise abort the
  // checkout. Batching avoids argv-length limits on large restores.
  const BATCH = 50
  for (let i = 0; i < relPaths.length; i += BATCH) {
    const batch = relPaths.slice(i, i + BATCH)
    await run(
      repo.worktree,
      args(repo, ['checkout', '--force', tree, '--', ...batch.map((p) => `:(top,literal)${p}`)]),
    )
  }
}

export async function deletePaths(_repo: ShadowRepo, absPaths: string[]): Promise<void> {
  for (const p of absPaths) {
    try {
      const st = await fs.lstat(p)
      if (!st.isFile()) {
        log.warn(`deletePaths: skipping non-file ${p} (type=${st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'symlink' : 'other'})`)
        continue
      }
    } catch {
      // lstat failed — file already gone; nothing to do.
      continue
    }
    await fs.rm(p, { force: true })
  }
}

/** Max number of files to process in structuredDiff. Prevents unbounded
 *  per-file patch spawns when the diff is very large. (The per-file patch
 *  line cap is the shared MAX_DIFF_LINES from constants.ts.) */
const MAX_DIFF_FILES = 200

/** A file changed between two snapshot trees, with git's line counts. */
export interface TreeDiffEntry {
  /** Path relative to the repository root, slash-separated. */
  path: string
  status: 'added' | 'deleted' | 'modified'
  additions: number
  deletions: number
  binary: boolean
}

/**
 * Per-file line counts between two snapshot trees. Two bulk spawns
 * (name-status + numstat); renames are deliberately not detected, matching
 * the rest of the shadow-repo helpers.
 * @param repo - addressed shadow repository.
 * @param from - earlier tree id.
 * @param to - later tree id.
 * @returns changed files relative to the repository root.
 */
export async function treeDiff(repo: ShadowRepo, from: string, to: string): Promise<TreeDiffEntry[]> {
  if (from === to) return []
  const [statusBulk, numstatBulk] = await Promise.all([
    run(repo.worktree, args(repo, ['diff', '--name-status', '-z', '--no-renames', from, to, '--'])),
    run(repo.worktree, args(repo, ['diff', '--numstat', '-z', '--no-renames', from, to, '--'])),
  ])
  const statusMap = parseNameStatusZ(statusBulk.stdout)
  const numstatMap = parseNumstatZ(numstatBulk.stdout)
  const out: TreeDiffEntry[] = []
  for (const [path, code] of statusMap) {
    const num = numstatMap.get(path)
    const binary = num?.a === '-' || num?.d === '-'
    out.push({
      path,
      status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified',
      additions: binary ? 0 : Number(num?.a) || 0,
      deletions: binary ? 0 : Number(num?.d) || 0,
      binary,
    })
  }
  return out
}

/** Git accepts a signed 32-bit context count. The maximum value requests every
 *  available context line without a second pair of blob-reading subprocesses. */
const FULL_FILE_CONTEXT_LINES = 2_147_483_647

/**
 * Unified diff for one path between two snapshot trees.
 * @param repo - addressed shadow repository.
 * @param from - earlier tree id.
 * @param to - later tree id.
 * @param repoPath - path relative to the repository root.
 * @param opts.full - when true, do not clip at MAX_DIFF_LINES.
 * @param opts.view - three context lines or the complete file.
 * @returns the patch body and its clip state.
 */
export async function filePatch(
  repo: ShadowRepo,
  from: string,
  to: string,
  repoPath: string,
  opts?: TurnDiffOptions,
): Promise<{ patch: string; truncated: boolean; totalLines: number }> {
  const contextLines = opts?.view === 'full-file' ? FULL_FILE_CONTEXT_LINES : 3
  const r = await run(repo.worktree, args(repo, [
    'diff', `--unified=${contextLines}`, '--no-renames', from, to, '--', `:(top,literal)${repoPath}`,
  ]))
  const lines = r.stdout.split('\n')
  if (lines.length === 1 && lines[0] === '') return { patch: '', truncated: false, totalLines: 0 }
  const kept = opts?.full === true ? lines : lines.slice(0, MAX_DIFF_LINES)
  return { patch: kept.join('\n'), truncated: kept.length < lines.length, totalLines: lines.length }
}

/** Parse NUL-delimited name-status output (`-z`): STATUS\0FILE\0 pairs. */
function parseNameStatusZ(raw: string): Map<string, string> {
  const map = new Map<string, string>()
  const parts = raw.split('\0').filter(Boolean)
  for (let i = 0; i + 1 < parts.length; i += 2) {
    map.set(parts[i + 1], parts[i])
  }
  return map
}

/** Lighter diff that returns only aggregate stats (no per-file patches).
 *  Uses 2 bulk spawns (name-status -z + numstat -z) — no per-file patch
 *  spawns. Suitable for dryRun/rewind where patches are not needed. */
export async function diffStats(
  repo: ShadowRepo,
  from: string,
  to: string,
): Promise<{ files: string[]; insertions: number; deletions: number }> {
  const names = await nameOnlyDiff(repo, from, to)
  if (names.length === 0) return { files: [], insertions: 0, deletions: 0 }

  // Only numstat is needed for aggregate stats — the file list comes from
  // nameOnlyDiff and name-status is not used here (unlike structuredDiff
  // which needs per-file status codes for added/deleted/modified).
  const numstatBulk = await run(repo.worktree, args(repo, ['diff', '--numstat', '-z', '--no-renames', from, to, '--']))
  const numstatMap = parseNumstatZ(numstatBulk.stdout)

  let insertions = 0
  let deletions = 0
  for (const file of names) {
    const num = numstatMap.get(file)
    const a = num?.a ?? '0'
    const d = num?.d ?? '0'
    if (a !== '-') insertions += Number(a) || 0
    if (d !== '-') deletions += Number(d) || 0
  }
  return { files: names, insertions, deletions }
}

/** Structured per-file diffs between two trees (Review / GET snapshot-diff).
 *  Uses 2 bulk spawns (name-status -z + numstat -z) plus per-file unified
 *  patch spawns, truncated at MAX_PATCH_LINES. */
export async function structuredDiff(
  repo: ShadowRepo,
  from: string,
  to: string,
): Promise<Array<{ file: string; status: 'added'|'deleted'|'modified'; additions: number; deletions: number; patch?: string }>> {
  const names = await nameOnlyDiff(repo, from, to)
  if (names.length === 0) return []

  // Cap the number of files processed to prevent unbounded per-file patch
  // spawns on very large diffs. Sort for deterministic truncation.
  const capped = names.length > MAX_DIFF_FILES
  const processNames = capped ? names.sort().slice(0, MAX_DIFF_FILES) : names
  if (capped) {
    log.warn(`structuredDiff: ${names.length} files exceeds cap ${MAX_DIFF_FILES}, processing first ${MAX_DIFF_FILES}`)
  }

  // Two bulk passes: name-status and numstat for all files at once.
  const [statusBulk, numstatBulk] = await Promise.all([
    run(repo.worktree, args(repo, ['diff', '--name-status', '-z', '--no-renames', from, to, '--'])),
    run(repo.worktree, args(repo, ['diff', '--numstat', '-z', '--no-renames', from, to, '--'])),
  ])

  const statusMap = parseNameStatusZ(statusBulk.stdout)
  const numstatMap = parseNumstatZ(numstatBulk.stdout)

  const out: Array<{ file: string; status: 'added'|'deleted'|'modified'; additions: number; deletions: number; patch?: string }> = []
  for (const file of processNames) {
    const code = statusMap.get(file) ?? 'M'
    const status = code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified'
    const num = numstatMap.get(file)
    const a = num?.a ?? '0'
    const d = num?.d ?? '0'
    const binary = a === '-' || d === '-'
    let patch: string | undefined
    if (!binary) {
      const p = await run(
        repo.worktree,
        args(repo, ['diff', '--unified=3', '--no-renames', from, to, '--', `:(top,literal)${file}`]),
      )
      const lines = p.stdout.split('\n')
      if (lines.length > MAX_DIFF_LINES) {
        patch = lines.slice(0, MAX_DIFF_LINES).join('\n') + '\n... (truncated)'
      } else {
        patch = p.stdout
      }
    }
    out.push({
      file,
      status,
      additions: binary ? 0 : Number(a) || 0,
      deletions: binary ? 0 : Number(d) || 0,
      patch,
    })
  }
  return out
}
