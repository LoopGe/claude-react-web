// Git execution + porcelain parsing for the /api/git/* surface.
//
// Two design rules drive this file:
//
//   1. NEVER spawn git through a shell. We use child_process.execFile with
//      a fixed argv; cwd / path / limit values from the request are passed
//      as positional args, never interpolated into a command string. This
//      eliminates the entire shell-injection class even if a caller pulls
//      the cwd from somewhere user-influenced.
//
//   2. Path arguments are double-fenced: callers must already have proven
//      `path` is a relative form with no `..`, AND we always prefix the
//      path with `--` when handing it to git so a path that happens to
//      look like a ref ("HEAD", "main") cannot be reinterpreted.
//
// Output handling: stdout is read into a buffer up to MAX_BUFFER_BYTES;
// individual diff bodies are line-truncated to MAX_DIFF_LINES so the wire
// payload stays manageable even on huge file rewrites.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, promises as fsPromises } from 'node:fs'
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { HttpError } from './errors.js'
import { createLogger } from './log.js'
import type {
  GitBranch,
  GitCommit,
  GitCommitResponse,
  GitDiff,
  GitFileEntry,
  GitFileStatus,
  GitLinkedWorktree,
  GitRangeFile,
  GitRepoState,
  GitStashEntry,
  GitStatus,
  GitStatusResponse,
} from '../shared/git-types.js'

const log = createLogger('git')
const execFileAsync = promisify(execFile)

const DEFAULT_TIMEOUT_MS = 10_000
import {
  MAX_BUFFER_BYTES,
  MAX_DIFF_LINES,
  MAX_DIFF_BYTES,
  MAX_DIFF_LINE_CHARS,
  ERROR_DETAIL_CAP,
} from './constants.js'
/** Server-side log limit ceiling, regardless of what the client asks for. */
const MAX_LOG_LIMIT = 100

// ── Availability probe ──────────────────────────────────────────────

let gitAvailableCache: Promise<boolean> | null = null

/** Probe whether the `git` executable is reachable from PATH. Result is
 *  cached for the lifetime of the process — git doesn't get installed or
 *  uninstalled mid-run in any realistic scenario.
 *
 *  We invoke `git --version` with no cwd dependency; failures (ENOENT,
 *  non-zero exit) are normalised to `false` rather than thrown so callers
 *  can surface a friendly "git not installed" message. */
export function isGitAvailable(): Promise<boolean> {
  if (!gitAvailableCache) {
    gitAvailableCache = execFileAsync('git', ['--version'], { timeout: 5_000 })
      .then(() => true)
      .catch((err) => {
        log.warn('git not available:', err instanceof Error ? err.message : err)
        return false
      })
  }
  return gitAvailableCache
}

// ── Low-level exec wrapper ──────────────────────────────────────────

interface RunGitOpts {
  timeoutMs?: number
  maxBuffer?: number
  /** Allowed non-zero exit codes — we'll resolve normally when git exits
   *  with one of these instead of treating it as an error. Used for
   *  commands like `rev-parse --is-inside-work-tree` where exit 128 is
   *  the documented "no repo" signal. */
  allowExitCodes?: ReadonlySet<number>
  /** Resolve with ANY numeric exit code instead of throwing (spawn-level
   *  failures — ENOENT, timeout, maxBuffer — still throw). For callers
   *  that branch on the exit code themselves (`check-ignore` 0/1, the
   *  snapshot module's probes). */
  allowAnyExitCode?: boolean
  /** Run with `GIT_OPTIONAL_LOCKS=0` so a read-only command (`status`,
   *  `diff --numstat`, …) never takes `index.lock` to opportunistically
   *  refresh the index — a background snapshot read must not make the
   *  agent's own concurrent `git add` / `git commit` fail on the lock.
   *  The env is built per call from the live `process.env`. */
  noOptionalLocks?: boolean
  /** Written to the child's stdin, which is then closed. EPIPE from a git
   *  that exits before draining stdin is swallowed — the exit code is the
   *  real signal. */
  stdin?: string
}

interface RunGitResult {
  stdout: string
  stderr: string
  exitCode: number
}

/** Hard cap (bytes) on the stderr text embedded in a `git exited N: …`
 *  error message. Kept at the pre-existing 500 so wire sizes do not grow. */
const GIT_ERROR_CAP = 500

/** SGR colour-code matcher for hook output. Built via fromCharCode(27)
 *  and 91 for the literal [ the SGR payload starts with — so this source
 *  file never embeds a raw control byte or an unescaped bracket. */
const ANSI_SGR_RE = new RegExp(String.fromCharCode(27, 91) + '[0-9;]*m', 'g')

/** Bound a failed git command's stderr for the `git exited N: …` error.
 *  Head+tail trim with an elision marker — same family as trimDiffToCap —
 *  because hook output LEADS with noise and puts the diagnosis at the TAIL:
 *  commitlint echoes the entire commit message before its verdict, so the
 *  old head-only slice(0, 500) kept 500 chars of our own message echo and
 *  discarded the verdict entirely (the MCP git_commit tool then explained
 *  nothing). Also strips SGR colour codes: hooks keep colour when piped
 *  (FORCE_COLOR), and raw ESC bytes both eat the cap and garble plain-text
 *  error surfaces. */
export function trimGitErrorOutput(raw: string): string {
  const clean = raw.replace(ANSI_SGR_RE, '')
  const bytes = Buffer.byteLength(clean, 'utf8')
  if (bytes <= GIT_ERROR_CAP) return clean
  const ELISION = '\n... [stderr truncated] ...\n'
  const headBytes = Math.floor(GIT_ERROR_CAP * 0.6)
  const tailBytes = GIT_ERROR_CAP - headBytes - ELISION.length
  const buf = Buffer.from(clean, 'utf8')
  // Snap to UTF-8 codepoint boundaries (same helpers as trimDiffToCap)
  // so the seam never lands mid-sequence and emits U+FFFD.
  const headEnd = snapDownToCodepoint(buf, headBytes)
  const tailStart = snapUpToCodepoint(buf, bytes - tailBytes)
  return buf.subarray(0, headEnd).toString('utf8') + ELISION + buf.subarray(tailStart).toString('utf8')
}

/** The single git-execution choke point every caller in this module goes
 *  through. Exported so the error paths are unit-testable. */
export async function runGit(cwd: string, args: readonly string[], opts: RunGitOpts = {}): Promise<RunGitResult> {
  if (!(await isGitAvailable())) {
    throw new HttpError(503, 'git executable not found in PATH')
  }
  try {
    const p = execFileAsync('git', [...args], {
      cwd,
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: opts.maxBuffer ?? MAX_BUFFER_BYTES,
      // Force UTF-8 output on Windows; -c core.quotepath=false keeps unicode
      // paths human-readable instead of \nnn-octal-escaped.
      encoding: 'utf8',
      windowsHide: true,
      ...(opts.noOptionalLocks ? { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } } : {}),
    })
    if (opts.stdin !== undefined) {
      // Ignore EPIPE from git exiting early — the exit code (handled
      // below) already reports the real outcome.
      p.child.stdin?.on('error', () => {})
      p.child.stdin?.end(opts.stdin)
    }
    const { stdout, stderr } = await p
    return { stdout, stderr, exitCode: 0 }
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { code?: string | number; stdout?: string; stderr?: string; killed?: boolean }
    // execFile rejection: `code` is a number when git exited non-zero,
    // a string like 'ENOENT' / 'ETIMEDOUT' for spawn-level failures.
    if (typeof e.code === 'number') {
      if (opts.allowAnyExitCode || opts.allowExitCodes?.has(e.code)) {
        return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', exitCode: e.code }
      }
      const msg = trimGitErrorOutput((e.stderr || e.message || '').trim())
      throw new HttpError(500, `git exited ${e.code}: ${msg}`)
    }
    if (e.code === 'ENOENT') {
      // Reset the availability cache so subsequent calls re-probe.
      gitAvailableCache = null
      throw new HttpError(503, 'git executable not found in PATH')
    }
    if (e.code === 'ENOBUFS' || e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      // execFile killed the child because stdout/stderr exceeded maxBuffer —
      // an output-size failure, NOT a timeout. Older Node reports it as
      // ENOBUFS with killed=true (which the timeout arm below would
      // misreport as a 504); newer Node uses
      // ERR_CHILD_PROCESS_STDIO_MAXBUFFER with no killed flag. Either way
      // Node attaches the partial output collected so far — surface its
      // stderr (tail-trimmed) so a hook verdict printed before the flood
      // still reaches the user.
      const partial = trimGitErrorOutput((e.stderr || e.message || '').trim())
      throw new HttpError(500, `git output exceeded maxBuffer: ${partial}`)
    }
    if (e.killed) {
      throw new HttpError(504, 'git command timed out')
    }
    throw new HttpError(500, `git failed: ${e.message}`)
  }
}

// ── Repo discovery ──────────────────────────────────────────────────

/** Lightweight check: is `cwd` inside a git work tree? Returns false for
 *  every non-error reason the cwd might not be one (cwd missing, no .git,
 *  exited 128, bare repo without a worktree). Throws only on infrastructure
 *  errors (timeout, executable missing). We don't pre-check existence with
 *  fs.existsSync — git itself returns exit 128 for a non-existent cwd, and
 *  the extra syscall is wasted on the WS-driven refetch hot path. */
export async function isInsideWorkTree(cwd: string): Promise<boolean> {
  if (!isAbsolute(cwd)) return false
  const r = await runGit(cwd, ['rev-parse', '--is-inside-work-tree'], {
    allowExitCodes: new Set([128]),
  })
  return r.exitCode === 0 && r.stdout.trim() === 'true'
}

/** Cheap local pre-check before spawning git for a repo-discovery-dependent
 *  read: does `cwd` (or an ancestor of its real path) contain a `.git` entry
 *  (directory, or the worktree/submodule pointer file)? An explicit
 *  `GIT_DIR` / `GIT_WORK_TREE` env or an unreadable / realpath-failing path
 *  returns true so git itself decides. False means standard discovery would
 *  report "not a git repository", letting callers skip a tens-of-ms spawn
 *  (notably on Windows) and go straight to their non-repo fallback. */
export async function hasGitDirMarker(cwd: string): Promise<boolean> {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return true
  let dir: string
  try {
    dir = await fsPromises.realpath(cwd)
  } catch {
    return true
  }
  for (;;) {
    try {
      await fsPromises.lstat(join(dir, '.git'))
      return true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return true
    }
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

/** Throwing variant for routes that require a real repo. */
export async function ensureGitRepo(cwd: string): Promise<void> {
  if (!(await isInsideWorkTree(cwd))) {
    throw new HttpError(404, 'Not a git repository')
  }
}

/** Everything a status read needs to know about the repo around `cwd`,
 *  from ONE `git rev-parse`. */
export interface RepoProbe {
  /** Work-tree top level as git prints it (forward slashes on Windows). */
  toplevel: string
  /** This work tree's git dir — `<common>/worktrees/<name>` in a linked
   *  worktree. In-progress markers (MERGE_HEAD, rebase-*) live here. */
  gitDir: string
  /** The repo-wide git dir shared by every worktree. `worktrees/` lives
   *  here, whichever worktree `cwd` is in. */
  gitCommonDir: string
}

/** One-spawn repo probe: `rev-parse --is-inside-work-tree --show-toplevel
 *  --git-dir --git-common-dir`. Null for every "not a work tree" reason
 *  (relative cwd, missing cwd / no repo → exit 128, inside `.git` or a
 *  bare repo → `false` + exit 128). Throws only on infrastructure errors
 *  (timeout, git missing), like isInsideWorkTree. The two git dirs may be
 *  printed relative to `cwd` (e.g. `../.git` from a subdirectory), so they
 *  are resolved against it. */
export async function probeRepo(cwd: string): Promise<RepoProbe | null> {
  if (!isAbsolute(cwd)) return null
  const r = await runGit(cwd, ['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--git-dir', '--git-common-dir'], {
    allowExitCodes: new Set([128]),
  })
  if (r.exitCode !== 0) return null
  const [inside, toplevel, gitDir, gitCommonDir] = r.stdout.split('\n').map((l) => l.trim())
  if (inside !== 'true' || !toplevel || !gitDir || !gitCommonDir) return null
  return { toplevel, gitDir: resolve(cwd, gitDir), gitCommonDir: resolve(cwd, gitCommonDir) }
}

/** Detect in-progress merge/rebase/cherry-pick/etc by looking for the
 *  marker files git drops in $GIT_DIR. The order matters slightly —
 *  rebase markers can coexist with cherry-pick markers, and we surface
 *  whichever the user is most likely to need to abort first.
 *
 *  REBASE_HEAD is deliberately NOT checked: it can linger after a rebase
 *  is aborted or its process is killed, and git itself only reports a
 *  rebase in progress via the rebase-apply/ or rebase-merge/ dirs — a
 *  lone REBASE_HEAD is stale residue, not an active rebase. */
async function detectInProgressState(gitDir: string): Promise<GitRepoState | null> {
  // Use async fs.access instead of sync existsSync to avoid blocking the
  // event loop. Check all markers in parallel for speed.
  const check = async (file: string, state: GitRepoState): Promise<GitRepoState | null> => {
    try { await fsPromises.access(join(gitDir, file)); return state } catch { return null }
  }
  const results = await Promise.all([
    check('rebase-apply', 'rebasing'),
    check('rebase-merge', 'rebasing'),
    check('MERGE_HEAD', 'merging'),
    check('CHERRY_PICK_HEAD', 'cherry-picking'),
    check('REVERT_HEAD', 'reverting'),
    check('BISECT_LOG', 'bisecting'),
  ])
  return results.find((r): r is GitRepoState => r !== null) ?? null
}

// ── Status ──────────────────────────────────────────────────────────

/** Parse the `## branch...upstream [ahead N, behind M]` header line. */
function parseBranchHeader(line: string): {
  branch: string | null
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
} {
  // Detached: "## HEAD (no branch)"
  if (line.startsWith('## HEAD (no branch)') || line.startsWith('## (no branch)')) {
    return { branch: null, detached: true, upstream: null, ahead: 0, behind: 0 }
  }
  // Strip the leading "## ".
  const body = line.replace(/^##\s*/, '')
  // Split into "<local>...<upstream> [ahead 2, behind 1]" or just "<local>".
  const tracking = body.match(/^(.+?)(?:\.\.\.(\S+))?(?:\s+\[(.+)\])?$/)
  if (!tracking) {
    // Defensive — never seen in practice.
    return { branch: body || null, detached: false, upstream: null, ahead: 0, behind: 0 }
  }
  const branch = (tracking[1] ?? '').trim() || null
  const upstream = tracking[2] ?? null
  const meta = tracking[3] ?? ''
  let ahead = 0
  let behind = 0
  if (meta) {
    const a = meta.match(/ahead\s+(\d+)/)
    const b = meta.match(/behind\s+(\d+)/)
    if (a) ahead = Number(a[1]) || 0
    if (b) behind = Number(b[1]) || 0
  }
  return { branch, detached: false, upstream, ahead, behind }
}

/** Map a single-character porcelain code to our normalised enum. The
 *  `' '` slot in either column means "no change in this column" and is
 *  filtered out before reaching here. */
function statusChar(c: string): GitFileStatus {
  switch (c) {
    case 'M': return 'M'
    case 'A': return 'A'
    case 'D': return 'D'
    case 'R': return 'R'
    case 'C': return 'C'
    case 'U': return 'U'
    case 'T': return 'T' // typechange (e.g. file → symlink)
    case '?': return '?'
    case '!': return '!'
    default: return 'M' // unknown → treat as modified rather than crash
  }
}

/** Build the public API response from a parsed list of file entries.
 *  Each entry can land in one or two of the three buckets (staged,
 *  unstaged, untracked) depending on which columns are non-blank. */
function bucketFiles(entries: GitFileEntry[]): {
  staged: GitFileEntry[]
  unstaged: GitFileEntry[]
  untracked: GitFileEntry[]
} {
  const staged: GitFileEntry[] = []
  const unstaged: GitFileEntry[] = []
  const untracked: GitFileEntry[] = []
  for (const e of entries) {
    if (e.status === '?') untracked.push(e)
    else if (e.status === '!') continue // ignored — never returned
    else {
      if (e.staged) staged.push(e)
      if (e.unstaged) unstaged.push(e)
    }
  }
  return { staged, unstaged, untracked }
}

// ── Numstat helpers ─────────────────────────────────────────────────

interface NumstatEntry {
  insertions: number
  deletions: number
}

/** Parse `git diff --numstat` stdout into a path→counts map.
 *  Binary files produce `-\t-\tpath` which we map to {0, 0}. */
function parseNumstatOutput(stdout: string): Map<string, NumstatEntry> {
  const map = new Map<string, NumstatEntry>()
  for (const line of stdout.split('\n')) {
    if (!line) continue
    const tab1 = line.indexOf('\t')
    if (tab1 === -1) continue
    const tab2 = line.indexOf('\t', tab1 + 1)
    if (tab2 === -1) continue
    const path = line.slice(tab2 + 1)
    map.set(path, {
      insertions: parseInt(line.slice(0, tab1), 10) || 0,
      deletions: parseInt(line.slice(tab1 + 1, tab2), 10) || 0,
    })
  }
  return map
}

/** Run `git diff --numstat [--cached]` and return a map from path to
 *  insertion/deletion counts. */
async function getNumstatMap(
  cwd: string,
  cached: boolean,
): Promise<Map<string, NumstatEntry>> {
  const args = ['-c', 'core.quotepath=false', 'diff', '--numstat']
  if (cached) args.push('--cached')
  const { stdout } = await runGit(cwd, args, { noOptionalLocks: true })
  return parseNumstatOutput(stdout)
}

/** Attach insertion/deletion counts to entries that match a numstat map. */
function applyNumstat(
  entries: GitFileEntry[],
  map: Map<string, NumstatEntry>,
): void {
  for (const e of entries) {
    const stats = map.get(e.path)
    if (stats) {
      e.insertions = stats.insertions
      e.deletions = stats.deletions
    }
  }
}

export async function getStatus(cwd: string): Promise<GitStatusResponse> {
  const probe = await probeRepo(cwd)
  if (!probe) return { isRepo: false }
  return getStatusInRepo(cwd, probe)
}

/** Variant of getStatus for callers that already proved the cwd is a
 *  repo (e.g. via the per-route ensureGitRepo() that ran before the write
 *  itself). With a `probe` (getStatus) it spawns no rev-parse at all;
 *  without one it runs the single probeRepo for the top level + git dirs. */
export async function getStatusInRepo(cwd: string, probe?: RepoProbe): Promise<GitStatus> {
  // Work-tree top level. Status paths below are relative to THIS, not to
  // `cwd`, so clients that resolve an absolute path (the FileViewer's
  // readFile) need it. getStatusInRepo implies inside a work tree, so the
  // probe should always succeed; the cwd fallback is pure defensiveness —
  // worst case the client anchors against cwd, the pre-existing behaviour.
  const repo = probe ?? (await probeRepo(cwd).catch(() => null))
  const repoRoot = repo?.toplevel || cwd

  const { stdout } = await runGit(cwd, [
    '-c', 'core.quotepath=false',
    'status', '--porcelain=v1', '--branch', '-z',
  ], { noOptionalLocks: true })

  // With -z, every record (including the branch line) is NUL-terminated.
  // For renames/copies the source path is its OWN NUL-terminated record
  // immediately after the entry, so we walk the array linearly.
  const records = stdout.split('\0')
  // Drop the trailing empty record produced by the final NUL.
  if (records.length && records[records.length - 1] === '') records.pop()

  let branch: string | null = null
  let detached = false
  let upstream: string | null = null
  let ahead = 0
  let behind = 0

  const entries: GitFileEntry[] = []

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (rec.startsWith('##')) {
      const h = parseBranchHeader(rec)
      branch = h.branch
      detached = h.detached
      upstream = h.upstream
      ahead = h.ahead
      behind = h.behind
      continue
    }
    if (rec.length < 3) continue

    const xRaw = rec[0]
    const yRaw = rec[1]
    // Format is "XY path" — bytes 0/1 are status, byte 2 is a literal
    // space, the remainder is the path.
    const path = rec.slice(3)

    // Untracked / ignored files have '??' / '!!' and are never renames.
    if (xRaw === '?') {
      entries.push({ path, status: '?', staged: false, unstaged: true })
      continue
    }
    if (xRaw === '!') {
      // Ignored — drop in bucketFiles, but still consume.
      entries.push({ path, status: '!', staged: false, unstaged: false })
      continue
    }

    // Renames/copies in either column consume the *next* record as the
    // original path. R-in-index is by far the common case.
    let renamedFrom: string | undefined
    if (xRaw === 'R' || xRaw === 'C' || yRaw === 'R' || yRaw === 'C') {
      const next = records[i + 1]
      if (next !== undefined) {
        renamedFrom = next
        i++
      }
    }

    const stagedCol = xRaw !== ' '
    const unstagedCol = yRaw !== ' '
    // Effective single-axis status: prefer the staged column when present.
    const status = statusChar(stagedCol ? xRaw : yRaw)

    entries.push({
      path,
      status,
      staged: stagedCol,
      unstaged: unstagedCol,
      ...(renamedFrom ? { renamedFrom } : {}),
    })
  }

  const buckets = bucketFiles(entries)

  // Fetch per-file line counts in parallel (staged via --cached, unstaged via default).
  // Untracked files have no diff — they get no counts.
  const [stagedNumstat, unstagedNumstat] = await Promise.all([
    buckets.staged.length > 0 ? getNumstatMap(cwd, true) : Promise.resolve(new Map<string, NumstatEntry>()),
    buckets.unstaged.length > 0 ? getNumstatMap(cwd, false) : Promise.resolve(new Map<string, NumstatEntry>()),
  ])
  applyNumstat(buckets.staged, stagedNumstat)
  applyNumstat(buckets.unstaged, unstagedNumstat)

  const inProgress = repo ? await detectInProgressState(repo.gitDir) : null
  const dirty =
    buckets.staged.length > 0 ||
    buckets.unstaged.length > 0 ||
    buckets.untracked.length > 0
  const state: GitRepoState = inProgress ?? (dirty ? 'dirty' : 'clean')

  // Only spawn `git worktree list --porcelain` when the repo actually has
  // linked worktrees. The common case (no worktrees) would otherwise pay an
  // extra git subprocess on every status fetch — a debounce-hot path. The
  // COMMON git dir's `worktrees/` holds every linked worktree for the whole
  // repo regardless of which worktree `cwd` lives in, so one readdir is
  // enough. (Not `<repoRoot>/.git/worktrees`: inside a linked worktree
  // `<repoRoot>/.git` is a FILE, so that stat was always false there.) An
  // empty dir — left behind by `git worktree prune` — counts as none.
  const hasLinkedWorktrees = repo
    ? await fsPromises
      .readdir(join(repo.gitCommonDir, 'worktrees'))
      .then((entries) => entries.length > 0)
      .catch(() => false)
    : false

  return {
    isRepo: true,
    repoRoot,
    branch,
    detached,
    ahead,
    behind,
    upstream,
    state,
    linkedWorktrees: hasLinkedWorktrees ? await listWorktrees(cwd) : [],
    ...buckets,
  }
}

// ── Worktrees ────────────────────────────────────────────────────────

/** Resolve `git worktree list --porcelain` into structured entries. The
 *  first entry is always the primary checkout; linked worktrees (e.g.
 *  `.claude/worktrees/<name>` created by EnterWorktree) follow. Parsed so
 *  callers can reconcile an agent EnterWorktree intent against the git
 *  fact (does the branch exist? is it locked, and by whom?). */
export async function listWorktrees(cwd: string): Promise<GitLinkedWorktree[]> {
  const { stdout } = await runGit(cwd, ['worktree', 'list', '--porcelain'], { noOptionalLocks: true })
  const out: GitLinkedWorktree[] = []
  for (const record of stdout.split('\n\n')) {
    if (!record.trim()) continue
    let path = ''
    let branch: string | null = null
    let detached = false
    let locked = false
    let lockMessage: string | null = null
    for (const line of record.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length)
      else if (line.startsWith('branch ')) branch = line.slice('branch refs/heads/'.length)
      else if (line === 'detached') detached = true
      // `git worktree lock` prints a bare `locked` when no --reason was
      // given, or `locked <reason>` when one was — match both.
      else if (line === 'locked' || line.startsWith('locked ')) {
        locked = true
        lockMessage = line === 'locked' ? null : line.slice('locked '.length)
      }
      // `bare` and `prunable` records are ignored for the UI's purposes.
    }
    out.push({ path, branch: detached ? null : branch, locked, lockMessage })
  }
  return out
}

/** Absolute path of the shared git dir (common dir) for the repo that `cwd`
 *  lives in — for a linked worktree this is the MAIN repo's .git, which is
 *  where `worktrees/`, refs and packed-refs.lock live. Concurrency on
 *  worktree add/remove/prune must be keyed on THIS, not on the worktree
 *  path. Older git prints a relative path — resolve against cwd. */
export async function getGitCommonDir(cwd: string): Promise<string> {
  const r = await runGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const p = r.stdout.trim()
  return isAbsolute(p) ? p : join(cwd, p)
}

/** Does a local branch with this exact name exist? */
export async function branchExists(cwd: string, branch: string): Promise<boolean> {
  validateRef(branch)
  // Exit 1 = missing ref, the documented "no" signal — let it resolve.
  const r = await runGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
    allowAnyExitCode: true,
  })
  return r.exitCode === 0
}

/** Does a commit object with this sha exist in the object store? */
export async function commitExists(cwd: string, sha: string): Promise<boolean> {
  // Exit 128 for malformed / missing objects — still just "no".
  const r = await runGit(cwd, ['cat-file', '-e', `${sha}^{commit}`], {
    allowAnyExitCode: true,
  })
  return r.exitCode === 0
}

/** Create a linked worktree. `newBranch=true` → `worktree add -b <branch> <path> <baseRef>`;
 *  `false` → check out the EXISTING branch (`worktree add <path> <branch>`, baseRef ignored). */
export async function createWorktree(
  mainRepoCwd: string,
  worktreePath: string,
  branch: string,
  baseRef: string,
  newBranch: boolean,
): Promise<void> {
  validateRef(branch)
  const args = newBranch
    ? ['worktree', 'add', '-b', branch, worktreePath, baseRef]
    : ['worktree', 'add', worktreePath, branch]
  // runGit throws (HttpError with trimmed stderr) when git exits non-zero.
  // 30s (vs the 10s default): `worktree add` checks out the whole tree, so a
  // large repo can legitimately approach the default timeout.
  await runGit(mainRepoCwd, args, { timeoutMs: 30_000 })
}

/** Remove a linked worktree (force — the delete-session flow has already
 *  confirmed the loss of uncommitted changes). Branch is NOT touched.
 *
 *  Git first (it owns the registration bookkeeping), with paced retries:
 *  on Windows the dir can stay locked a few hundred ms after the owning
 *  processes exit and a single `git worktree remove` dies with "failed to
 *  delete …: Permission denied" (exit 255) — typically AFTER unregistering
 *  the worktree and leaving the tree half-deleted. So whatever git says, the
 *  dir remnants are cleared with a paced fs.rm and a `worktree prune` cleans
 *  any stale registration. A failure here throws — the caller's contract is
 *  best-effort-and-log, with the orphan sweep as the long-term backstop. */
export async function removeWorktreeDir(mainRepoCwd: string, worktreePath: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await runGit(mainRepoCwd, ['worktree', 'remove', '--force', worktreePath], { timeoutMs: 30_000 })
      break
    } catch (err) {
      // 'is not a working tree' = a prior partial attempt already
      // unregistered it — nothing left for git to do.
      if (String(err).includes('not a working tree') || attempt >= 3) break
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)))
    }
  }
  if (existsSync(worktreePath)) {
    await fsPromises.rm(worktreePath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    await runGit(mainRepoCwd, ['worktree', 'prune']).catch(() => { /* registration cleanup is best-effort */ })
  }
}

/** Clear stale worktree registrations — entries whose directory was deleted
 *  out-of-band (e.g. a user `rm -rf` of the worktree). Without this,
 *  re-adding a worktree at the same path fails with
 *  "missing but already registered worktree". Only prunes registrations
 *  whose directory is gone; live worktrees are untouched. */
export async function pruneWorktrees(mainRepoCwd: string, opts: { timeoutMs?: number } = {}): Promise<void> {
  await runGit(mainRepoCwd, ['worktree', 'prune'], opts)
}

/** Any uncommitted (staged, unstaged or untracked) change in the work tree
 *  that `cwd` belongs to? */
export async function worktreeIsDirty(cwd: string): Promise<boolean> {
  const r = await runGit(cwd, ['status', '--porcelain'], { noOptionalLocks: true })
  return r.stdout.trim().length > 0
}

// ── Snapshot ─────────────────────────────────────────────────────────

/** The three lists that make up one pushed `git-snapshot` frame. */
export interface GitSnapshotPayload {
  status: GitStatusResponse
  branches: GitBranch[]
  stashes: GitStashEntry[]
}

/** Compute one git snapshot for `cwd`, reusing whatever `partial` already
 *  carries (write routes pass the status / branches / stashes they just
 *  computed) so no field is git-spawned twice. Exactly one rev-parse runs
 *  (getStatus's probe; none when `partial.status` is given): branches and
 *  stashes use the InRepo variants because the status already proved
 *  repo-ness. Every read runs with GIT_OPTIONAL_LOCKS=0. */
export async function getGitSnapshot(cwd: string, partial?: Partial<GitSnapshotPayload>): Promise<GitSnapshotPayload> {
  const status = partial?.status ?? (await getStatus(cwd))
  const isRepo = 'isRepo' in status && status.isRepo
  const [branches, stashes] = isRepo
    ? await Promise.all([
      partial?.branches ?? listBranchesInRepo(cwd),
      partial?.stashes ?? listStashesInRepo(cwd),
    ])
    : [partial?.branches ?? [], partial?.stashes ?? []]
  return { status, branches, stashes }
}

// ── Diff ────────────────────────────────────────────────────────────

/** Validate a path argument coming from the request. Rejects absolute
 *  paths, anything with `..` segments, and anything that resolves outside
 *  the cwd. The repo-relative form is what git expects after `--`. */
export function validateRepoRelativePath(path: string): string {
  if (!path) throw new HttpError(400, 'path required')
  if (isAbsolute(path)) throw new HttpError(400, 'path must be relative to repo root')
  // Normalize handles ./ and collapses //, but leaves ../ in place so we
  // can reject it explicitly. Use posix-style separator for the check
  // since git always emits forward slashes.
  const normalized = normalize(path).split(sep).join('/')
  if (normalized.split('/').some((seg) => seg === '..')) {
    throw new HttpError(400, 'path may not contain ".." segments')
  }
  if (normalized.startsWith('/')) throw new HttpError(400, 'path must be relative')
  return normalized
}

/** Clip a unified-diff body to the preview budget and report the original
 *  line count. Three independent caps, any of which sets `truncated`:
 *    - MAX_DIFF_LINE_CHARS per line (content past the cap is dropped, the
 *      line keeps its +/-/space marker so numbering survives; the cut is
 *      marked with a trailing `…`).
 *    - MAX_DIFF_LINES total lines.
 *    - MAX_DIFF_BYTES total size.
 *  The head is kept (headers + earliest hunks), the tail is dropped. This is
 *  a PREVIEW contract — `full: true` skips it entirely and returns the
 *  complete body. */
function truncateDiff(text: string): { text: string; truncated: boolean; totalLines: number } {
  const lines = text.split('\n')
  const totalLines = lines.length
  let truncated = false

  // Single pass over the lines: clip width as we go, stop at whichever of
  // the line / byte budgets binds first. A pre-pass over every line would
  // visit and re-allocate the whole pathological body just to keep ≤500 of
  // it. Bytes of the joined prefix is what the wire costs, so accumulate
  // the per-line size (content + the '\n' joiner).
  const kept: string[] = []
  let bytes = 0
  for (const line of lines) {
    if (kept.length >= MAX_DIFF_LINES || bytes + 1 > MAX_DIFF_BYTES) {
      truncated = true
      break
    }
    // Width clip keeps the first character (the diff marker) so
    // parseUnifiedDiff still classifies add/del/ctx; only the payload past
    // MAX_DIFF_LINE_CHARS is lost.
    let keptLine = line
    if (line.length > MAX_DIFF_LINE_CHARS) {
      truncated = true
      keptLine = line.slice(0, MAX_DIFF_LINE_CHARS - 1) + '…'
    }
    const lineBytes = Buffer.byteLength(keptLine, 'utf8')
    if (bytes + lineBytes > MAX_DIFF_BYTES) {
      truncated = true
      break
    }
    kept.push(keptLine)
    // +1 for the '\n' joiner that follows (upper bound; the final line has
    // none — one byte of slack is irrelevant against a 256 KB budget).
    bytes += lineBytes + 1
  }

  return { text: kept.join('\n'), truncated, totalLines }
}

/** The complete, unclipped body shape shared by the `full=1` escape hatch
 *  of every diff surface. */
function untruncatedResult(
  path: string,
  staged: boolean,
  stdout: string,
): GitDiff {
  return {
    path,
    staged,
    text: stdout,
    truncated: false,
    totalLines: stdout.split('\n').length,
    isBinary: false,
  }
}

export async function getDiff(
  cwd: string,
  path: string,
  staged: boolean,
  opts?: { full?: boolean },
): Promise<GitDiff> {
  await ensureGitRepo(cwd)
  const safePath = validateRepoRelativePath(path)

  // First peek at numstat: a binary file produces "-\t-\t<path>".
  const numArgs = ['-c', 'core.quotepath=false', 'diff', '--numstat']
  if (staged) numArgs.push('--cached')
  numArgs.push('--', safePath)
  const numRes = await runGit(cwd, numArgs, { noOptionalLocks: true })
  const isBinary = /^-\s+-\s+/.test(numRes.stdout.trim())

  if (isBinary) {
    return { path: safePath, staged, truncated: false, totalLines: 0, text: '', isBinary: true }
  }

  const diffArgs = ['-c', 'core.quotepath=false', 'diff', '--no-color']
  if (staged) diffArgs.push('--cached')
  diffArgs.push('--', safePath)
  const { stdout } = await runGit(cwd, diffArgs, { noOptionalLocks: true })
  if (opts?.full) return untruncatedResult(safePath, staged, stdout)
  const trunc = truncateDiff(stdout)
  return { path: safePath, staged, ...trunc, isBinary: false }
}

// ── Branch range diff ────────────────────────────────────────────────
// Used by the Worktree-changes view to answer "what did the isolated
// worktree branch do": the per-file list (numstat + name-status) and a
// lazily-fetched per-file unified body. `from`/`to` are refs resolved
// inside the worktree's repo (the confining `.claude/worktrees/<name>`
// worktree or `main`), passed as positional execFile args — never a shell.

/** Parse `git diff --numstat -z` into a path→{a,d} map of the RAW add/delete
 *  fields (binary files keep their literal `-`). Keyed by the destination
 *  path. The -z encoding differs for a single file vs a rename/copy
 *  (verified against real git output):
 *
 *    modified  a.txt →  `<adds>\t<dels>\ta.txt\0`          (one NUL token)
 *    renamed   a→b   →  `<adds>\t<dels>\t\0a\0b\0`        (empty path slot,
 *                          then each path as its own NUL token)
 *
 *  For the inline encoding the path is everything after the SECOND tab, so
 *  paths that themselves contain tabs survive intact. An empty inline slot
 *  signals the rename/copy encoding: the old path and the destination then
 *  follow as whole NUL tokens, and the destination (last) is the key.
 *  Callers that cannot surface renames pass `--no-renames` and only ever
 *  hit the inline encoding. Shared with the snapshot shadow-git module. */
export function parseNumstatZ(stdout: string): Map<string, { a: string; d: string }> {
  const toks = stdout.split('\0')
  const out = new Map<string, { a: string; d: string }>()
  let i = 0
  while (i < toks.length && toks[i] !== '') {
    const header = toks[i++]
    const t1 = header.indexOf('\t')
    if (t1 < 0) continue
    const t2 = header.indexOf('\t', t1 + 1)
    if (t2 < 0) continue
    const a = header.slice(0, t1)
    const d = header.slice(t1 + 1, t2)
    let path = header.slice(t2 + 1)
    if (path === '') {
      // Rename/copy encoding: consume the old path, key by the destination.
      const oldPath = toks[i++]
      if (!oldPath) continue
      path = toks[i++] ?? ''
    }
    if (path) out.set(path, { a, d })
  }
  return out
}

/** Guard a ref (branch name or SHA) passed as a positional execFile arg.
 *  Since args never hit a shell, injection isn't the concern — we only
 *  reject refs that git would misread as options (leading `-`) or that
 *  contain whitespace/control (which would split args or hang us). Real
 *  checked-out branch names (`@`, unicode, dots, slashes) are all legal. */
export function validateRef(ref: string): void {
  if (!ref || ref.startsWith('-') || /\s/.test(ref)) {
    throw new HttpError(400, `invalid ref: ${ref.slice(0, 64)}`)
  }
}

/** Build the git ref-arg pair. `mergeBase` selects three-dot semantics
 *  (`A...B` = changes on B since it diverged from A — "what the worktree
 *  branch did"); tip uses two-dot (`A..B` = full head-to-head diff). */
function rangeRefArgs(from: string, to: string, mergeBase: boolean): string[] {
  if (mergeBase) return [`${from}...${to}`]
  return [from, to]
}

/** Per-file change summary between two refs (`git diff <from> <to>`).
 *  Mirrors the status/diff surface but across a commit range, so the
 *  Worktree-changes view can list what the worktree branch introduced. */
export async function getRangeDiffFiles(cwd: string, from: string, to: string, mergeBase = false): Promise<GitRangeFile[]> {
  validateRef(from)
  validateRef(to)
  await ensureGitRepo(cwd)

  const refs = rangeRefArgs(from, to, mergeBase)
  const [numRes, stRes] = await Promise.all([
    runGit(cwd, ['-c', 'core.quotepath=false', 'diff', '--numstat', '-z', ...refs], { noOptionalLocks: true }),
    runGit(cwd, ['-c', 'core.quotepath=false', 'diff', '--name-status', '-z', ...refs], { noOptionalLocks: true }),
  ])
  const counts = parseNumstatZ(numRes.stdout)

  const out: GitRangeFile[] = []
  const toks = stRes.stdout.split('\0')
  let i = 0
  while (i < toks.length && toks[i] !== '') {
    const field = toks[i].trim()
    i++
    const status = (field[0] || 'M') as GitFileStatus
    const isRename = field[0] === 'R' || field[0] === 'C'
    const p1 = toks[i]
    i++
    const renamedFrom = isRename ? p1 : undefined
    const path = isRename ? toks[i++] : p1
    const c = counts.get(path)
    out.push({
      path,
      status,
      insertions: Number(c?.a) || 0,
      deletions: Number(c?.d) || 0,
      ...(renamedFrom ? { renamedFrom } : {}),
    })
  }
  return out
}

/** Unified diff body for ONE file across a range, clipped at the preview
 *  budget (MAX_DIFF_LINES / MAX_DIFF_BYTES / MAX_DIFF_LINE_CHARS).
 *  Returns an empty body with isBinary when git flags the file binary. */
export async function getRangeDiffFile(
  cwd: string,
  from: string,
  to: string,
  path: string,
  mergeBase = false,
  opts?: { full?: boolean },
): Promise<GitDiff> {
  validateRef(from)
  validateRef(to)
  await ensureGitRepo(cwd)
  const safePath = validateRepoRelativePath(path)
  const refs = rangeRefArgs(from, to, mergeBase)

  const numRes = await runGit(cwd, ['-c', 'core.quotepath=false', 'diff', '--numstat', ...refs, '--', safePath], { noOptionalLocks: true })
  const isBinary = /^-\s+-\s+/.test(numRes.stdout.trim())
  if (isBinary) {
    return { path: safePath, staged: false, truncated: false, totalLines: 0, text: '', isBinary: true }
  }

  const { stdout } = await runGit(cwd, ['-c', 'core.quotepath=false', 'diff', '--no-color', ...refs, '--', safePath], { noOptionalLocks: true })
  if (opts?.full) return untruncatedResult(safePath, false, stdout)
  const trunc = truncateDiff(stdout)
  return { path: safePath, staged: false, ...trunc, isBinary: false }
}

// ── Log ─────────────────────────────────────────────────────────────

/** Use 0x1f (ASCII Unit Separator) between fields and 0x1e (Record
 *  Separator) between commits. Both characters cannot appear in commit
 *  metadata (git rejects them in author names; subjects are the first
 *  message line, which has no newline-or-control-char surprises beyond
 *  what we'd already mishandle with simpler delimiters). */
const LOG_FORMAT = '%H%x1f%h%x1f%an%x1f%ct%x1f%s'

export async function getLog(cwd: string, limitRaw: number): Promise<GitCommit[]> {
  await ensureGitRepo(cwd)
  const limit = Math.max(1, Math.min(MAX_LOG_LIMIT, Math.floor(limitRaw)))
  const { stdout } = await runGit(cwd, [
    '-c', 'core.quotepath=false',
    'log', `-${limit}`, `--pretty=format:${LOG_FORMAT}%x1e`, '--no-color',
  ], {
    // log can be repo-shaped: 30 commits with full SHAs is well under our
    // buffer, but keep the timeout snug to defend against pathological
    // cases (e.g. shallow-converting a huge repo on demand).
    timeoutMs: 8_000,
    noOptionalLocks: true,
  })

  const out: GitCommit[] = []
  // Split on RS, drop trailing empty chunk, and split each on US.
  // git's `format:` adds separator newlines between commits, so the
  // chunk following the first %x1e starts with `\n` — strip leading
  // newlines before parsing.
  for (const rawChunk of stdout.split('\x1e')) {
    const chunk = rawChunk.replace(/^[\r\n]+/, '')
    if (!chunk) continue
    const fields = chunk.split('\x1f')
    if (fields.length < 5) continue
    const [hash, shortHash, author, ctSec, subject] = fields
    const seconds = Number(ctSec)
    out.push({
      hash,
      shortHash,
      author,
      date: Number.isFinite(seconds) ? seconds * 1000 : 0,
      subject,
    })
  }
  return out
}

// ── Commit detail ─────────────────────────────────────────────────────
// One commit's metadata + the files it changed / one file's unified body.
// The diff base is the commit's first parent, or EMPTY_TREE_SHA for a root
// commit; the range layer (getRangeDiffFiles / getRangeDiffFile) does the
// actual diffing, truncation and binary handling.

/** Git's well-known empty tree object, SHA-1. */
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** Guard a commit hash from a request. Hex only, 7–40 chars — keeps
 *  revisions like `HEAD`, `main~1` and option-lookalikes (`--foo`) away
 *  from git entirely. */
export function validateCommitHash(hash: string): void {
  if (!/^[0-9a-f]{7,40}$/i.test(hash)) {
    throw new HttpError(400, 'invalid commit hash')
  }
}

/** Same \x1f field convention as LOG_FORMAT, extended with %P
 *  (space-separated parent SHAs) and %b (message body). */
const COMMIT_META_FORMAT = '%H%x1f%h%x1f%an%x1f%ct%x1f%s%x1f%P%x1f%b'

/** One commit's metadata + parents, via a single `git log -1`.
 *  `date` is committer time (%ct), matching getLog. */
async function getCommitMeta(cwd: string, hash: string): Promise<{
  hash: string; shortHash: string; author: string; date: number;
  subject: string; body: string; parents: string[]
}> {
  // Probe existence first so an unknown commit is a 404 — one extra spawn
  // keeps git's exit 128 from ever surfacing as a 500.
  const probe = await runGit(cwd, ['rev-parse', '--verify', '--quiet', `${hash}^{commit}`], {
    allowAnyExitCode: true,
  })
  if (probe.exitCode !== 0) throw new HttpError(404, 'unknown commit')

  const { stdout } = await runGit(cwd, [
    '-c', 'core.quotepath=false',
    'log', '-1', `--pretty=format:${COMMIT_META_FORMAT}`, '--no-color', hash,
  ], { noOptionalLocks: true })

  const [fullHash, shortHash, author, ctSec, subject, parentsRaw = '', bodyRaw = ''] = stdout.split('\x1f')
  const seconds = Number(ctSec)
  const parents = parentsRaw.trim()
  return {
    hash: fullHash,
    shortHash,
    author,
    date: Number.isFinite(seconds) ? seconds * 1000 : 0,
    subject,
    body: bodyRaw.trim(),
    parents: parents ? parents.split(/\s+/) : [],
  }
}

/** Changed-file list for one commit. Diff base = first parent, or
 *  EMPTY_TREE_SHA for a root commit. */
export async function getCommitFiles(cwd: string, hash: string): Promise<GitCommitResponse> {
  validateCommitHash(hash)
  await ensureGitRepo(cwd)
  const meta = await getCommitMeta(cwd, hash)
  const base = meta.parents[0] ?? EMPTY_TREE_SHA
  return {
    commit: {
      hash: meta.hash,
      shortHash: meta.shortHash,
      author: meta.author,
      date: meta.date,
      subject: meta.subject,
      body: meta.body,
    },
    files: await getRangeDiffFiles(cwd, base, hash),
  }
}

/** One file's unified body for one commit. Same contract as getRangeDiffFile. */
export async function getCommitDiffFile(
  cwd: string,
  hash: string,
  path: string,
  opts?: { full?: boolean },
): Promise<GitDiff> {
  validateCommitHash(hash)
  await ensureGitRepo(cwd)
  const meta = await getCommitMeta(cwd, hash)
  const base = meta.parents[0] ?? EMPTY_TREE_SHA
  return getRangeDiffFile(cwd, base, hash, path, false, opts)
}

// ── Write operations ──────────────────────────────────────────────────
//
// Every write function:
//   1. ensures the cwd is a real git work tree
//   2. validates each path argument through validateRepoRelativePath
//   3. invokes git via runGit (no shell, fixed argv) with path args
//      always introduced by `--` so a path can never be reinterpreted
//      as a refspec
//   4. throws HttpError for user-fixable failures (4xx) or 500 for
//      internal git errors. Never silently swallows.
//
// The route layer is responsible for confirm-token validation; these
// functions trust their callers to have authorised the action.

const MAX_COMMIT_MESSAGE_BYTES = 8_192

function joinPaths(paths: readonly string[]): string[] {
  if (paths.length === 0) throw new HttpError(400, 'paths must not be empty')
  return paths.map(validateRepoRelativePath)
}

export async function stageFiles(cwd: string, paths: readonly string[]): Promise<void> {
  await ensureGitRepo(cwd)
  const safe = joinPaths(paths)
  // `git add --` works for both new files and modifications. We don't
  // pass -A or -u so a path that resolves to nothing fails with a clear
  // message rather than silently affecting unrelated files.
  await runGit(cwd, ['-c', 'core.quotepath=false', 'add', '--', ...safe])
}

export async function unstageFiles(cwd: string, paths: readonly string[]): Promise<void> {
  await ensureGitRepo(cwd)
  const safe = joinPaths(paths)
  // `git restore --staged` is the modern equivalent of `git reset HEAD --`
  // and works the same on empty repos (where HEAD might not exist).
  // Use exit-code-aware runGit so an unborn HEAD doesn't throw.
  await runGit(cwd, ['-c', 'core.quotepath=false', 'restore', '--staged', '--', ...safe])
}

export async function discardTracked(cwd: string, paths: readonly string[]): Promise<void> {
  await ensureGitRepo(cwd)
  const safe = joinPaths(paths)
  // `git checkout HEAD -- <paths>` resets the worktree to HEAD's version
  // for tracked paths only. Untracked paths produce a warning on stderr
  // ("did not match any file") but git doesn't fail — the caller should
  // route untracked discard through discardUntracked() instead.
  await runGit(cwd, ['-c', 'core.quotepath=false', 'checkout', 'HEAD', '--', ...safe])
}

export async function discardUntracked(cwd: string, paths: readonly string[]): Promise<void> {
  await ensureGitRepo(cwd)
  const safe = joinPaths(paths)
  // `git clean -f -- <paths>` removes untracked files. We deliberately
  // do NOT pass -d (no directories) or -x (don't ignore .gitignore) so
  // the blast radius stays minimal: only loose untracked files in the
  // listed paths get removed. This still honours .gitignore boundaries.
  await runGit(cwd, ['-c', 'core.quotepath=false', 'clean', '-f', '--', ...safe])
}

export async function commitChanges(cwd: string, message: string, amend: boolean): Promise<void> {
  await ensureGitRepo(cwd)
  if (typeof message !== 'string') throw new HttpError(400, 'commit message required')
  const trimmed = message.trim()
  if (!trimmed && !amend) throw new HttpError(400, 'commit message required')
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_COMMIT_MESSAGE_BYTES) {
    throw new HttpError(400, `commit message too long (max ${MAX_COMMIT_MESSAGE_BYTES} bytes)`)
  }
  const args = ['-c', 'core.quotepath=false', 'commit', '-m', trimmed]
  if (amend) args.push('--amend')
  // --no-verify is intentionally NOT set — we want hooks to fire. If
  // the hook fails, runGit translates the non-zero exit into an
  // HttpError(500) the route layer will surface as a JSON error.
  // --allow-empty stays off; an empty commit with --amend would silently
  // overwrite the prior message with itself, which is rarely desired.
  await runGit(cwd, args)
}

export async function abortMerge(cwd: string): Promise<void> {
  await ensureGitRepo(cwd)
  await runGit(cwd, ['merge', '--abort'])
}

export async function abortRebase(cwd: string): Promise<void> {
  await ensureGitRepo(cwd)
  await runGit(cwd, ['rebase', '--abort'])
}

// ── Stash ────────────────────────────────────────────────────────────

export async function listStashes(cwd: string): Promise<GitStashEntry[]> {
  await ensureGitRepo(cwd)
  return listStashesInRepo(cwd)
}

/** listStashes without the ensureGitRepo probe — for callers that already
 *  proved `cwd` is a work tree (getGitSnapshot, after its status probe). */
export async function listStashesInRepo(cwd: string): Promise<GitStashEntry[]> {
  // Output one stash per record, NUL-separated. Field separator is the
  // ASCII Unit Separator (0x1f) — git's stash messages don't contain
  // control chars, so this round-trips cleanly.
  const fmt = '%gd%x1f%gs%x1f%ct'
  const { stdout } = await runGit(cwd, [
    '-c', 'core.quotepath=false',
    'stash', 'list', `--format=${fmt}%x00`,
  ], { noOptionalLocks: true })
  const entries: GitStashEntry[] = []
  const records = stdout.split('\0')
  if (records.length && records[records.length - 1] === '') records.pop()
  for (const rec of records) {
    if (!rec) continue
    const fields = rec.split('\x1f')
    if (fields.length < 3) continue
    const [ref, message, ctSec] = fields
    // ref looks like `stash@{N}` — pull N out for the index.
    const idxMatch = ref.match(/^stash@\{(\d+)\}$/)
    const index = idxMatch ? Number(idxMatch[1]) : NaN
    if (!Number.isFinite(index)) continue
    const seconds = Number(ctSec)
    entries.push({
      index,
      ref,
      message,
      date: Number.isFinite(seconds) ? seconds * 1000 : 0,
    })
  }
  return entries
}

export async function stashCreate(cwd: string, message?: string, includeUntracked?: boolean): Promise<void> {
  await ensureGitRepo(cwd)
  const args = ['stash', 'push']
  if (includeUntracked) args.push('-u')
  if (message && message.trim()) {
    args.push('-m', message.trim())
  }
  // git stash push exits 0 even when there's nothing to stash; it just
  // prints "No local changes to save" to stdout. We surface that as
  // HttpError(400) so the UI can prompt the user appropriately.
  const r = await runGit(cwd, args)
  if (/No local changes to save/i.test(r.stdout + r.stderr)) {
    throw new HttpError(400, 'No local changes to stash')
  }
}

export async function stashPop(cwd: string, index: number): Promise<void> {
  await ensureGitRepo(cwd)
  if (!Number.isInteger(index) || index < 0) throw new HttpError(400, 'index must be a non-negative integer')
  await runGit(cwd, ['stash', 'pop', `stash@{${index}}`])
}

export async function stashDrop(cwd: string, index: number): Promise<void> {
  await ensureGitRepo(cwd)
  if (!Number.isInteger(index) || index < 0) throw new HttpError(400, 'index must be a non-negative integer')
  await runGit(cwd, ['stash', 'drop', `stash@{${index}}`])
}

// ── Branches ─────────────────────────────────────────────────────────

/** Validate a branch name by deferring to git's own ref-format checker.
 *  This catches the long list of forbidden characters / shapes (../, @{,
 *  trailing dot, leading dash, etc.) without us re-implementing them. */
export async function validateBranchName(name: string): Promise<void> {
  if (typeof name !== 'string' || !name.trim()) {
    throw new HttpError(400, 'branch name required')
  }
  if (name.length > 200) {
    throw new HttpError(400, 'branch name too long')
  }
  // No cwd needed: this command doesn't touch a repo.
  // It exits non-zero on invalid names, which runGit translates to HttpError.
  // Run via execFile directly so we're not bound to a cwd.
  try {
    await execFileAsync('git', ['check-ref-format', '--branch', name], {
      timeout: 5_000,
      windowsHide: true,
    })
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { code?: string | number; stderr?: string }
    if (typeof e.code === 'number') {
      throw new HttpError(400, `invalid branch name: ${(e.stderr ?? '').trim() || name}`)
    }
    throw new HttpError(500, `branch name validation failed: ${e.message}`)
  }
}

export async function listBranches(cwd: string): Promise<GitBranch[]> {
  await ensureGitRepo(cwd)
  return listBranchesInRepo(cwd)
}

/** listBranches without the ensureGitRepo probe — for callers that already
 *  proved `cwd` is a work tree (getGitSnapshot, after its status probe). */
export async function listBranchesInRepo(cwd: string): Promise<GitBranch[]> {
  // for-each-ref with custom format is more reliable than parsing
  // `git branch` output (which has presentation noise like the leading
  // asterisk for current branch). %(HEAD) is '*' for HEAD's branch and
  // ' ' otherwise; %(upstream:short) is empty when no upstream.
  const fmt = '%(refname:short)%00%(HEAD)%00%(upstream:short)'
  const { stdout } = await runGit(cwd, [
    'for-each-ref',
    `--format=${fmt}`,
    'refs/heads',
  ], { noOptionalLocks: true })
  const branches: GitBranch[] = []
  for (const line of stdout.split('\n')) {
    if (!line) continue
    const [name, headFlag, upstream] = line.split('\0')
    if (!name) continue
    branches.push({
      name,
      current: headFlag === '*',
      upstream: upstream || null,
    })
  }
  // Stable order: current first, then alphabetical. Easier to scan in a
  // dropdown than the for-each-ref default order.
  branches.sort((a, b) => {
    if (a.current && !b.current) return -1
    if (!a.current && b.current) return 1
    return a.name.localeCompare(b.name)
  })
  return branches
}

export async function createBranch(
  cwd: string,
  name: string,
  checkout: boolean,
  autoStash = false,
): Promise<{ stashed: boolean }> {
  await ensureGitRepo(cwd)
  await validateBranchName(name)
  if (!checkout) {
    await runGit(cwd, ['branch', name])
    return { stashed: false }
  }
  // Mirror checkoutBranch's conflict handling: when the user has
  // uncommitted changes, git checkout -b exits 1 with a "would be
  // overwritten" message. Surface as 409 so the client can offer
  // auto-stash instead of showing a raw error toast.
  const first = await runGit(cwd, ['checkout', '-b', name], { allowExitCodes: new Set([1, 128]) })
  if (first.exitCode === 0) return { stashed: false }
  const msg = (first.stderr || first.stdout || '').trim()
  if (!/would be overwritten|local changes/i.test(msg)) {
    throw new HttpError(500, `git checkout -b failed: ${msg.slice(0, GIT_ERROR_CAP)}`)
  }
  if (!autoStash) {
    throw new HttpError(409, 'uncommitted changes block checkout — commit, stash, or pass autoStash')
  }
  // Auto-stash, retry. If checkout still fails, keep the stash so
  // the user's work isn't lost (same safety net as checkoutBranch).
  await runGit(cwd, ['stash', 'push', '-u', '-m', `auto-stash before creating ${name}`])
  const second = await runGit(cwd, ['checkout', '-b', name], { allowExitCodes: new Set([1, 128]) })
  if (second.exitCode !== 0) {
    throw new HttpError(
      500,
      `branch creation still failed after auto-stash — your changes are saved as stash@{0}, ` +
      `pop manually with stash-pop. Underlying error: ${(second.stderr || second.stdout).trim().slice(0, ERROR_DETAIL_CAP)}`,
    )
  }
  return { stashed: true }
}

export async function checkoutBranch(
  cwd: string,
  name: string,
  autoStash: boolean,
): Promise<{ stashed: boolean }> {
  await ensureGitRepo(cwd)
  await validateBranchName(name)
  // First attempt — exit 1 on uncommitted-changes conflict, which
  // we'll handle below. Other non-zero exits are real errors.
  const first = await runGit(cwd, ['checkout', name], { allowExitCodes: new Set([1, 128]) })
  if (first.exitCode === 0) return { stashed: false }
  // git's stderr for the conflict case mentions "would be overwritten"
  // or "Your local changes". Anything else is a different kind of
  // failure (unknown branch, etc.) and shouldn't trigger auto-stash.
  const conflict = /would be overwritten|local changes/i.test(first.stderr || first.stdout)
  if (!conflict) {
    throw new HttpError(409, `git checkout failed: ${(first.stderr || first.stdout).trim().slice(0, GIT_ERROR_CAP)}`)
  }
  if (!autoStash) {
    throw new HttpError(409, 'uncommitted changes block checkout — commit, stash, or pass autoStash:true')
  }
  // Stash including untracked. If stash itself fails (rare), bail out
  // BEFORE attempting checkout so we don't half-state.
  const stashMsg = `auto-stash before switching to ${name}`
  await runGit(cwd, ['stash', 'push', '-u', '-m', stashMsg])
  // Retry checkout. If this still fails, the stash succeeded but the
  // checkout didn't — keep the stash so the user's work isn't lost.
  // Surface a 500 with explicit guidance.
  const second = await runGit(cwd, ['checkout', name], { allowExitCodes: new Set([1, 128]) })
  if (second.exitCode !== 0) {
    throw new HttpError(
      500,
      `checkout still failed after auto-stash — your changes are saved as stash@{0}, ` +
      `pop manually with stash-pop. Underlying error: ${(second.stderr || second.stdout).trim().slice(0, ERROR_DETAIL_CAP)}`,
    )
  }
  return { stashed: true }
}

// ── Remote operations ─────────────────────────────────────────────────

/** Pull from the tracked remote using fast-forward only. Returns
 *  `{ updated: true }` when HEAD moved (new commits were fetched and
 *  applied). If the local branch has diverged from upstream, `--ff-only`
 *  causes git to exit non-zero instead of creating a merge commit. */
export async function pullFromRemote(cwd: string): Promise<{ updated: boolean }> {
  await ensureGitRepo(cwd)
  const before = (await runGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim()
  await runGit(cwd, ['pull', '--ff-only'], { timeoutMs: 60_000 })
  const after = (await runGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim()
  return { updated: before !== after }
}

/** Push to the tracked remote. When `force` is true the caller MUST have
 *  obtained explicit user confirmation (the route enforces `confirm:true`).
 *  Uses `--force-with-lease` which is safer than bare `--force`: it
 *  refuses to push when the remote branch has commits we haven't seen. */
export async function pushToRemote(cwd: string, force?: boolean): Promise<void> {
  await ensureGitRepo(cwd)
  const args = ['push']
  if (force) args.push('--force-with-lease')
  await runGit(cwd, args, { timeoutMs: 60_000 })
}

// ── Session anchor + session-scope diff ──────────────────────────────

/** Hard cap on diff bytes we feed to the AI commit-message model. The
 *  diff is base64-free plain text; the limit is set well below typical
 *  Anthropic input token windows so even a lavishly-priced model gets a
 *  bounded request. Beyond this we head+tail-trim with an elided marker. */
const MAX_AI_DIFF_BYTES = 16 * 1024

/** Best-effort HEAD SHA capture — used at session spawn to anchor the
 *  "This session" view. Returns undefined for every reason a session
 *  might not have a valid HEAD: cwd isn't a repo, HEAD is unborn (no
 *  commits yet), git isn't installed, the rev-parse process times out,
 *  etc. Never throws; the caller always gets `string | undefined` and
 *  treats undefined as "no anchor — hide the section". */
export async function tryCaptureGitHead(cwd: string): Promise<string | undefined> {
  try {
    if (!(await isInsideWorkTree(cwd))) return undefined
    const r = await runGit(cwd, ['rev-parse', 'HEAD'], {
      // 128 = unborn HEAD (fresh `git init` with no commits yet). Treat
      // as a soft no — there's nothing to anchor to but it's not an error.
      allowExitCodes: new Set([128]),
      timeoutMs: 5_000,
    })
    if (r.exitCode !== 0) return undefined
    const sha = r.stdout.trim()
    // Sanity check: HEAD must be a 40-char hex SHA. Defensive against an
    // unexpected git output format on some platforms / CRLF issues.
    if (!/^[0-9a-f]{40}$/i.test(sha)) return undefined
    return sha
  } catch {
    // runGit's HttpError, timeout, ENOENT — all collapse to "no anchor".
    return undefined
  }
}

/** Best-effort work-tree top-level capture — the absolute path git
 *  reports for the repository root (`git rev-parse --show-toplevel`).
 *  Used at session spawn as the git-snapshot fan-out group key: two
 *  sessions whose cwds sit in the same repo (including different
 *  subdirectories) share one snapshot. Windows output is forward-slashed
 *  (D:/codes/repo) — both sessions capture through this same command, so
 *  the keys are consistently normalized. Returns undefined for every
 *  failure (not a repo, git missing, timeout, empty output); callers
 *  fall back to cwd string equality. Never throws. */
export async function tryCaptureRepoRoot(cwd: string): Promise<string | undefined> {
  try {
    if (!(await isInsideWorkTree(cwd))) return undefined
    const r = await runGit(cwd, ['rev-parse', '--show-toplevel'], { timeoutMs: 5_000 })
    if (r.exitCode !== 0) return undefined
    const root = r.stdout.trim()
    return root || undefined
  } catch {
    return undefined
  }
}

/** Unified diff of the staged area (`git diff --cached`), capped at
 *  MAX_AI_DIFF_BYTES with the same head+tail trim used elsewhere.
 *  Feeds the Generate-commit-message flow in the Commit section. Returns
 *  an empty string when nothing is staged — callers should refuse to
 *  generate a message in that case. */
export async function getStagedDiff(cwd: string): Promise<{ text: string; truncated: boolean }> {
  await ensureGitRepo(cwd)
  const { stdout } = await runGit(cwd, [
    '-c', 'core.quotepath=false',
    'diff', '--no-color', '--cached',
  ], { noOptionalLocks: true })
  return trimDiffToCap(stdout)
}

/** Cap a diff string at MAX_AI_DIFF_BYTES with a head+tail trim. Reserve
 *  ~60% of the cap for the head (more useful — function signatures,
 *  types, top-of-file changes); the rest for the tail. The middle gets
 *  an elision marker so the model knows there's content it can't see. */
function trimDiffToCap(text: string): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= MAX_AI_DIFF_BYTES) {
    return { text, truncated: false }
  }
  const ELISION = '\n\n... [diff truncated to keep request size bounded] ...\n\n'
  const headBytes = Math.floor(MAX_AI_DIFF_BYTES * 0.6)
  const tailBytes = MAX_AI_DIFF_BYTES - headBytes - ELISION.length
  const buf = Buffer.from(text, 'utf8')
  // Slice on UTF-8 codepoint boundaries — a raw byte slice in the
  // middle of a multi-byte sequence (CJK, emoji, accented chars) would
  // emit U+FFFD replacement chars at the seam, garbling the context
  // we send to the LLM. snapToCodepoint walks back/forward to a leading
  // byte (a byte whose top bits are NOT 10).
  const headEnd = snapDownToCodepoint(buf, headBytes)
  const tailStart = snapUpToCodepoint(buf, bytes - tailBytes)
  const head = buf.subarray(0, headEnd).toString('utf8')
  const tail = buf.subarray(tailStart).toString('utf8')
  return { text: head + ELISION + tail, truncated: true }
}

/** Snap a byte offset down to the nearest UTF-8 codepoint boundary
 *  (i.e. a byte that is NOT a continuation byte 10xxxxxx). Used as the
 *  exclusive end of a head slice. */
function snapDownToCodepoint(buf: Buffer, offset: number): number {
  let i = Math.min(offset, buf.length)
  // A continuation byte has its top two bits = 10 (0x80..=0xBF). Walk
  // backward until we land on a leading byte (or the start).
  while (i > 0 && (buf[i] & 0xc0) === 0x80) i--
  return i
}

/** Snap a byte offset up to the nearest UTF-8 codepoint boundary. Used
 *  as the inclusive start of a tail slice. */
function snapUpToCodepoint(buf: Buffer, offset: number): number {
  let i = Math.max(0, Math.min(offset, buf.length))
  while (i < buf.length && (buf[i] & 0xc0) === 0x80) i++
  return i
}

