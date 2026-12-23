// Team worktree delivery loop: derived status, lead-side merge and discard for
// worktree-isolated teammates.
//
// Everything here is derived on demand from git + the session metadata passed
// in (nothing is persisted). Read-only inspection never takes optional git
// locks (GIT_OPTIONAL_LOCKS=0) and bounds git concurrency; mutations run under
// the process-wide git write queue keyed on the repo's common git dir, so they
// serialize with GitGateway writes, and worktree add/remove nested inside the
// per-common-dir repo lock shared with session-worktree.ts.
//
// Session-layer actions (sleeping a live idle member, patching the member
// meta back to the shared workspace, broadcasting) are injected as callbacks —
// this module owns only the git semantics and throws TeamError codes.

import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { globalGitWriteQueue } from './git/gateway.js'
import {
  branchExists,
  commitChanges,
  getGitCommonDir,
  getRangeDiffFiles,
  listWorktrees,
  probeRepo,
  removeWorktreeDir,
  runGit,
  trimGitErrorOutput,
  worktreeIsDirty,
} from './git.js'
import { withRepoLock, worktreePathOf } from './session-worktree.js'
import { TeamError } from './team-error.js'
import type { WorktreeInfo } from '../shared/session-info.js'
import type { GitRangeFile } from '../shared/git-types.js'
import {
  TEAM_WORKTREE_DIRTY_FILES_MAX,
  TEAM_WORKTREE_FILES_MAX,
  TEAM_WORKTREE_MESSAGE_MAX,
  type TeamWorktreeDelivery,
  type TeamWorktreeDirty,
  type TeamWorktreeDiffSummary,
  type TeamWorktreeDiscardResult,
  type TeamWorktreeMergeResult,
  type TeamWorktreeStatus,
  type TeamWorktreeTarget,
} from '../shared/team.js'

/** Max members inspected in parallel (each runs a small sequence of git reads). */
const INSPECT_CONCURRENCY = 4
const GIT_READ_TIMEOUT_MS = 15_000
const GIT_WRITE_TIMEOUT_MS = 120_000

/** Branch names provisioned for worktree-isolated sessions (see
 *  session-worktree.ts branchFor / branchForUnique): `crw/<member id 8 hex>`
 *  with an optional `-<timestamp>` collision suffix. A branch must also match
 *  THIS member's id prefix — anything else is a tampered/legacy meta and must
 *  never be merged or deleted as a team branch. */
const MANAGED_BRANCH_RE = /^crw\/([0-9a-f]{8})(-\d+)?$/

function isManagedBranch(branch: string, memberId: string): boolean {
  const match = MANAGED_BRANCH_RE.exec(branch)
  return match !== null && match[1] === memberId.slice(0, 8)
}

export interface TeamWorktreeLeadInput {
  sessionId: string
  /** Session launch cwd (the lead's shared workspace). */
  cwd?: string
  /** Active EnterWorktree path, when the lead currently works in its own
   *  worktree — the merge target then is that path. */
  activeWorktreePath?: string
}

export interface TeamWorktreeMemberInput {
  id: string
  name: string
  /** Session launch cwd (the worktree root for an isolated member). */
  cwd?: string
  /** Present only for worktree-isolated members. */
  worktree?: WorktreeInfo
  busy: boolean
  /** Live busy re-probe read inside the git write queue, so a member that
   *  starts a turn while the call waits for the queue is still refused. */
  isBusy?: () => boolean | Promise<boolean>
}

/** The workspace a merge lands in: an active EnterWorktree path wins over the
 *  lead's launch cwd. */
export function teamWorktreeTargetCwd(lead: TeamWorktreeLeadInput): string | undefined {
  return lead.activeWorktreePath ?? lead.cwd
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      out[index] = await fn(items[index]!)
    }
  })
  await Promise.all(workers)
  return out
}

async function canonicalPath(p: string): Promise<string> {
  try {
    return await realpath(p)
  } catch {
    return resolve(p)
  }
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
  return norm(a) === norm(b)
}

async function busyNow(member: TeamWorktreeMemberInput): Promise<boolean> {
  if (member.busy) return true
  if (!member.isBusy) return false
  try {
    return (await member.isBusy()) === true
  } catch {
    // A probe failure must not be mistaken for "idle" when a mutation depends
    // on it — treat unreadable state as busy.
    return true
  }
}

function requireWorktreeInfo(member: TeamWorktreeMemberInput): WorktreeInfo {
  const wt = member.worktree
  if (!wt || !wt.mainRepoPath || !wt.branch || !wt.baseSha) {
    throw new TeamError(
      'TEAM_WORKTREE_UNAVAILABLE',
      `teammate "${member.name}" does not have an isolated worktree`,
      409,
    )
  }
  if (!isManagedBranch(wt.branch, member.id)) {
    throw new TeamError(
      'TEAM_WORKTREE_UNAVAILABLE',
      `teammate "${member.name}"'s worktree branch "${wt.branch}" is not a managed team branch`,
      409,
    )
  }
  return wt
}

/** Is `worktreePath` safe for a team discard to delete? Two trusted shapes:
 *  a directory strictly inside `<stateDir>/worktrees`, or a linked worktree
 *  git itself registers for the repo (covers a relocated state dir whose
 *  recorded path still lives under the OLD root — and rejects a tampered or
 *  legacy meta path pointing anywhere else). Canonical compare, Windows
 *  case-insensitive. */
async function isManagedWorktreePath(
  stateDir: string,
  mainRepoPath: string,
  worktreePath: string,
): Promise<boolean> {
  const canonical = await canonicalPath(worktreePath)
  const root = await canonicalPath(join(stateDir, 'worktrees'))
  const inside = process.platform === 'win32'
    ? canonical.toLowerCase().startsWith(root.toLowerCase() + sep)
    : canonical.startsWith(root + sep)
  if (inside) return true
  let listed: Awaited<ReturnType<typeof listWorktrees>>
  try {
    listed = await listWorktrees(mainRepoPath)
  } catch {
    return false
  }
  for (const entry of listed) {
    if (samePath(await canonicalPath(entry.path), canonical)) return true
  }
  return false
}

/** Read the lead target workspace (active EnterWorktree path ?? cwd). Null when
 *  there is no cwd, the directory is missing, or it is not a git work tree. */
async function readTarget(lead: TeamWorktreeLeadInput): Promise<TeamWorktreeTarget | null> {
  const cwd = teamWorktreeTargetCwd(lead)
  if (!cwd) return null
  // A non-work-tree cwd answers null (the lead has no git target); any real
  // git failure (timeout, missing git, unreadable status) propagates instead
  // of masquerading as a clean/absent target. Exit 1/128 mean detached/unborn
  // HEAD (a legitimate state), not an infrastructure failure.
  const probe = await probeRepo(cwd)
  if (!probe) return null
  const branchRes = await runGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'], {
    noOptionalLocks: true,
    timeoutMs: GIT_READ_TIMEOUT_MS,
    allowExitCodes: new Set([1, 128]),
  })
  const branch = branchRes.exitCode === 0 ? (branchRes.stdout.trim() || null) : null
  const headRes = await runGit(cwd, ['rev-parse', '--verify', 'HEAD'], {
    noOptionalLocks: true,
    timeoutMs: GIT_READ_TIMEOUT_MS,
    allowExitCodes: new Set([1, 128]),
  })
  const headSha = headRes.exitCode === 0 ? (headRes.stdout.trim() || null) : null
  const dirty = await worktreeIsDirty(cwd)
  return { sessionId: lead.sessionId, cwd, branch, headSha, dirty }
}

/** Throwing variant used by merge: the lead target must be a repo on an
 *  attached branch with a HEAD commit. */
async function resolveTargetForWrite(lead: TeamWorktreeLeadInput): Promise<{
  cwd: string
  branch: string
  headSha: string
  gitDir: string
  commonDir: string
}> {
  const cwd = teamWorktreeTargetCwd(lead)
  if (!cwd) {
    throw new TeamError(
      'TEAM_WORKTREE_UNAVAILABLE',
      `lead session ${lead.sessionId} has no working directory to merge into`,
      409,
    )
  }
  // probeRepo answers null for a non-work-tree; infrastructure failures
  // (git missing, timeout, unreadable repo) propagate instead of being
  // reported as "not a git repository".
  const probe = await probeRepo(cwd)
  if (!probe) {
    throw new TeamError(
      'TEAM_WORKTREE_UNAVAILABLE',
      `the lead workspace ${cwd} is not a git repository`,
      409,
    )
  }
  const branchRes = await runGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'], {
    noOptionalLocks: true,
    timeoutMs: GIT_READ_TIMEOUT_MS,
    allowExitCodes: new Set([1, 128]),
  })
  const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : ''
  if (!branch) {
    throw new TeamError(
      'TEAM_WORKTREE_TARGET_DETACHED',
      'the lead workspace is on a detached HEAD — check out a branch before merging a teammate worktree',
      409,
    )
  }
  const headRes = await runGit(cwd, ['rev-parse', '--verify', 'HEAD'], {
    noOptionalLocks: true,
    timeoutMs: GIT_READ_TIMEOUT_MS,
    allowExitCodes: new Set([1, 128]),
  })
  const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : ''
  if (!headSha) {
    throw new TeamError(
      'TEAM_WORKTREE_UNAVAILABLE',
      'the lead workspace has no HEAD commit to merge into',
      409,
    )
  }
  return { cwd, branch, headSha, gitDir: probe.gitDir, commonDir: probe.gitCommonDir }
}

/** Branch tip + commit counts relative to the lead target HEAD (or, when the
 *  target has no usable HEAD, relative to the fork `baseSha`). `known` is false
 *  when the count command failed, so callers never mistake an unreadable range
 *  for "already merged". */
async function readBranchProgress(
  cwd: string,
  wt: WorktreeInfo,
  targetHeadSha: string | undefined,
): Promise<{ headSha?: string; ahead: number; behind: number; known: boolean }> {
  if (!existsSync(cwd)) return { ahead: 0, behind: 0, known: false }
  let headSha: string | undefined
  try {
    const headRes = await runGit(cwd, ['rev-parse', '--verify', `refs/heads/${wt.branch}`], {
      noOptionalLocks: true,
      timeoutMs: GIT_READ_TIMEOUT_MS,
      allowAnyExitCode: true,
    })
    if (headRes.exitCode === 0) headSha = headRes.stdout.trim() || undefined
  } catch {
    headSha = undefined
  }
  if (headSha === undefined) return { ahead: 0, behind: 0, known: false }
  try {
    if (targetHeadSha !== undefined) {
      const r = await runGit(cwd, ['rev-list', '--left-right', '--count', `refs/heads/${wt.branch}...${targetHeadSha}`], {
        noOptionalLocks: true,
        timeoutMs: GIT_READ_TIMEOUT_MS,
        allowAnyExitCode: true,
      })
      if (r.exitCode !== 0) return { headSha, ahead: 0, behind: 0, known: false }
      const [left, right] = r.stdout.trim().split(/\s+/).map((n) => Number(n) || 0)
      return { headSha, ahead: left ?? 0, behind: right ?? 0, known: true }
    }
    const r = await runGit(cwd, ['rev-list', '--count', `${wt.baseSha}..refs/heads/${wt.branch}`], {
      noOptionalLocks: true,
      timeoutMs: GIT_READ_TIMEOUT_MS,
      allowAnyExitCode: true,
    })
    if (r.exitCode !== 0) return { headSha, ahead: 0, behind: 0, known: false }
    return { headSha, ahead: Number(r.stdout.trim()) || 0, behind: 0, known: true }
  } catch {
    return { headSha, ahead: 0, behind: 0, known: false }
  }
}

/** Porcelain v1 (`-z`) parser: staged / unstaged / untracked counts + the
 *  bounded path list. Renames/copies are one entry (their orig-path record is
 *  consumed with them) and count as staged. `total` is the number of changed
 *  paths (the file list may be capped). */
async function collectWorktreeDirty(cwd: string): Promise<TeamWorktreeDirty> {
  const { stdout } = await runGit(cwd, ['-c', 'core.quotepath=false', 'status', '--porcelain', '-z'], {
    noOptionalLocks: true,
    timeoutMs: GIT_READ_TIMEOUT_MS,
  })
  const records = stdout.split('\0')
  let staged = 0
  let unstaged = 0
  let untracked = 0
  let total = 0
  const files: string[] = []
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!
    if (!rec) continue
    const x = rec[0] ?? ' '
    const y = rec[1] ?? ' '
    const path = rec.slice(3)
    if (x === '?' && y === '?') {
      untracked++
    } else {
      if (x !== ' ') staged++
      if (y !== ' ') unstaged++
      if (x === 'R' || x === 'C') i++ // skip the orig-path record
    }
    total++
    if (files.length < TEAM_WORKTREE_DIRTY_FILES_MAX && path) files.push(path)
  }
  return { staged, unstaged, untracked, total, files }
}

/** Parse `git merge-tree --write-tree --name-only` conflict output: tree OID on
 *  line 1, then the conflicted file names up to the first blank line. */
function parseMergeTreeConflicts(stdout: string): string[] {
  const lines = stdout.split(/\r?\n/)
  const out: string[] = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!
    if (line === '') break
    if (/^(CONFLICT \(|Auto-merging |hint:)/.test(line)) break
    out.push(line)
  }
  return out
}

/** Read-only conflict preview against the lead target HEAD. Null when the
 *  local git does not support `merge-tree --write-tree` or any command fails. */
async function previewConflicts(cwd: string, targetHeadSha: string, branch: string): Promise<string[] | null> {
  try {
    const r = await runGit(
      cwd,
      ['-c', 'core.quotepath=false', 'merge-tree', '--write-tree', '--name-only', targetHeadSha, `refs/heads/${branch}`],
      {
        noOptionalLocks: true,
        timeoutMs: GIT_READ_TIMEOUT_MS,
        allowExitCodes: new Set([1]),
      },
    )
    if (r.exitCode === 0) return []
    return parseMergeTreeConflicts(r.stdout)
  } catch {
    return null
  }
}

async function listUnmergedFiles(cwd: string): Promise<string[]> {
  try {
    const r = await runGit(cwd, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U'], {
      noOptionalLocks: true,
      timeoutMs: GIT_READ_TIMEOUT_MS,
      allowAnyExitCode: true,
    })
    if (r.exitCode !== 0) return []
    return r.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)
  } catch {
    return []
  }
}

async function inspectMember(input: {
  stateDir: string
  member: TeamWorktreeMemberInput
  target: TeamWorktreeTarget | null
}): Promise<TeamWorktreeDelivery> {
  const { stateDir, member, target } = input
  const wt = member.worktree!
  const path = worktreePathOf(stateDir, member.id, wt, member.cwd)
  const worktreeExists = existsSync(path)
  const mainRepoOk = existsSync(wt.mainRepoPath)
  const delivery: TeamWorktreeDelivery = {
    memberId: member.id,
    name: member.name,
    branch: wt.branch,
    path,
    baseSha: wt.baseSha,
    ahead: 0,
    behind: 0,
    merged: false,
    available: false,
    known: false,
    worktreeExists,
    dirty: null,
    diff: null,
    files: [],
    filesTruncated: false,
    conflicts: null,
    busy: member.busy,
  }
  if (!mainRepoOk) return delivery

  let available = false
  let branchProbeFailed = false
  try {
    // Exit 1 = the branch is confirmed missing; any other non-zero exit
    // (repo unreadable/corrupt) is a probe failure, not a deleted branch.
    const r = await runGit(wt.mainRepoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${wt.branch}`], {
      noOptionalLocks: true,
      timeoutMs: GIT_READ_TIMEOUT_MS,
      allowExitCodes: new Set([1]),
    })
    available = r.exitCode === 0
  } catch {
    available = false
    branchProbeFailed = true
  }
  const progress: { headSha?: string; ahead: number; behind: number; known: boolean } = available
    ? await readBranchProgress(wt.mainRepoPath, wt, target?.headSha ?? undefined)
    : { ahead: 0, behind: 0, known: false }
  const headSha = progress.headSha
  const ahead = progress.ahead
  const behind = progress.behind
  // A confirmed-missing branch is a known state (nothing to merge; safe to
  // clean up when the worktree is also clean). Only an unreadable branch
  // probe or unreadable progress leaves `known` false.
  const known = branchProbeFailed ? false : available ? progress.known : true
  const merged = available
    && progress.known
    && headSha !== undefined
    && ahead === 0
    && headSha !== wt.baseSha

  let dirty: TeamWorktreeDirty | null = null
  if (worktreeExists) {
    try {
      dirty = await collectWorktreeDirty(path)
    } catch {
      dirty = null
    }
  }

  let files: GitRangeFile[] = []
  let filesTruncated = false
  let diff: TeamWorktreeDiffSummary | null = null
  if (available) {
    try {
      const all = await getRangeDiffFiles(wt.mainRepoPath, wt.baseSha, `refs/heads/${wt.branch}`, true)
      filesTruncated = all.length > TEAM_WORKTREE_FILES_MAX
      files = all.slice(0, TEAM_WORKTREE_FILES_MAX)
      diff = {
        files: all.length,
        insertions: all.reduce((sum, file) => sum + file.insertions, 0),
        deletions: all.reduce((sum, file) => sum + file.deletions, 0),
      }
    } catch {
      files = []
      filesTruncated = false
      diff = null
    }
  }

  let conflicts: string[] | null = null
  if (available && ahead > 0 && !merged && target?.headSha) {
    conflicts = await previewConflicts(wt.mainRepoPath, target.headSha, wt.branch)
  }

  return {
    ...delivery,
    ...(headSha !== undefined ? { headSha } : {}),
    ahead,
    behind,
    merged,
    available,
    known,
    dirty,
    diff,
    files,
    filesTruncated,
    conflicts,
  }
}

/** Derived delivery status for every worktree-isolated member, relative to the
 *  lead's current workspace HEAD. Read-only; never mutates the repository. */
export async function inspectTeamWorktrees(input: {
  stateDir: string
  lead: TeamWorktreeLeadInput
  members: readonly TeamWorktreeMemberInput[]
}): Promise<TeamWorktreeStatus> {
  const target = await readTarget(input.lead)
  const isolated = input.members.filter((member) => member.worktree !== undefined)
  const worktrees = await mapLimit(isolated, INSPECT_CONCURRENCY, (member) =>
    inspectMember({ stateDir: input.stateDir, member, target }))
  return { target, worktrees }
}

export interface TeamWorktreeMergeParams {
  stateDir: string
  lead: TeamWorktreeLeadInput
  member: TeamWorktreeMemberInput
  commitUncommitted?: boolean
  message?: string
  /** Fresh lead workspace resolver read INSIDE the git write queue: the caller's
   *  initial `lead` snapshot can be stale by the time the queue grants access
   *  (EnterWorktree/exit or a workspace change while waiting). */
  resolveLead?: () => TeamWorktreeLeadInput
}

/** Lead-side merge of one isolated member's branch into the lead's current
 *  workspace with `git merge --no-ff`. A dirty target, detached target, busy
 *  member, cross-repo mismatch, missing branch, dirty member (unless
 *  commitUncommitted) and conflicts are all refused before the lead workspace
 *  is left changed. Conflicts abort the merge and throw TEAM_WORKTREE_CONFLICT. */
export async function mergeMemberWorktree(params: TeamWorktreeMergeParams): Promise<TeamWorktreeMergeResult> {
  const { stateDir, lead, member } = params
  const wt = requireWorktreeInfo(member)
  if (params.message !== undefined && typeof params.message !== 'string') {
    throw new TeamError('TEAM_WORKTREE_INVALID', 'message must be a string', 400)
  }
  const message = params.message?.trim() ?? ''
  if (Buffer.byteLength(message, 'utf8') > TEAM_WORKTREE_MESSAGE_MAX) {
    throw new TeamError('TEAM_WORKTREE_INVALID', `message exceeds ${TEAM_WORKTREE_MESSAGE_MAX} UTF-8 bytes`, 400)
  }
  if (params.commitUncommitted !== undefined && typeof params.commitUncommitted !== 'boolean') {
    throw new TeamError('TEAM_WORKTREE_INVALID', 'commitUncommitted must be a boolean', 400)
  }
  const commitUncommitted = params.commitUncommitted === true

  if (await busyNow(member)) {
    throw new TeamError(
      'TEAM_WORKTREE_BUSY',
      `teammate "${member.name}" is busy — wait for its turn to finish before merging`,
      409,
    )
  }
  const target = await resolveTargetForWrite(lead)
  if (!existsSync(wt.mainRepoPath)) {
    throw new TeamError(
      'TEAM_WORKTREE_UNAVAILABLE',
      `the repository for teammate "${member.name}"'s worktree no longer exists`,
      409,
    )
  }
  let mainCommonDir: string
  try {
    mainCommonDir = await getGitCommonDir(wt.mainRepoPath)
  } catch {
    throw new TeamError(
      'TEAM_WORKTREE_UNAVAILABLE',
      `cannot inspect the repository for teammate "${member.name}"'s worktree`,
      409,
    )
  }
  const [leadCommon, memberCommon] = await Promise.all([
    canonicalPath(target.commonDir),
    canonicalPath(mainCommonDir),
  ])
  if (!samePath(leadCommon, memberCommon)) {
    throw new TeamError(
      'TEAM_WORKTREE_UNAVAILABLE',
      `teammate "${member.name}"'s worktree belongs to a different repository than the lead workspace`,
      409,
    )
  }
  const branchOk = await branchExists(wt.mainRepoPath, wt.branch)
  if (!branchOk) {
    throw new TeamError(
      'TEAM_WORKTREE_UNAVAILABLE',
      `teammate "${member.name}"'s branch "${wt.branch}" no longer exists`,
      409,
    )
  }
  const worktreePath = worktreePathOf(stateDir, member.id, wt, member.cwd)
  // Same key form as GitGateway (probeRepo's resolved common dir, not
  // realpath) so worktree writes serialize with ordinary git writes; the
  // canonical paths above are only for the same-repo equality check.
  const queueKey = target.commonDir

  return globalGitWriteQueue.run(queueKey, async () => {
    if (await busyNow(member)) {
      throw new TeamError(
        'TEAM_WORKTREE_BUSY',
        `teammate "${member.name}" is busy — wait for its turn to finish before merging`,
        409,
      )
    }
    // Re-resolve inside the queue: the lead workspace, target branch/HEAD may
    // have moved, or the lead may have switched to a detached HEAD while we
    // waited (resolveLead reads the live workspace; `lead` is the stale
    // snapshot from call entry).
    const freshLead = params.resolveLead?.() ?? lead
    const freshTarget = await resolveTargetForWrite(freshLead)
    if (!samePath(await canonicalPath(freshTarget.commonDir), memberCommon)) {
      throw new TeamError(
        'TEAM_WORKTREE_UNAVAILABLE',
        `teammate "${member.name}"'s worktree belongs to a different repository than the lead workspace`,
        409,
      )
    }
    const freshBranchOk = await branchExists(wt.mainRepoPath, wt.branch)
    if (!freshBranchOk) {
      throw new TeamError(
        'TEAM_WORKTREE_UNAVAILABLE',
        `teammate "${member.name}"'s branch "${wt.branch}" no longer exists`,
        409,
      )
    }
    const assertTargetClean = async (): Promise<void> => {
      let targetDirty = false
      try {
        targetDirty = await worktreeIsDirty(freshTarget.cwd)
      } catch {
        throw new TeamError(
          'TEAM_WORKTREE_UNAVAILABLE',
          `cannot read the lead workspace status (${freshTarget.cwd})`,
          409,
        )
      }
      if (targetDirty) {
        throw new TeamError(
          'TEAM_WORKTREE_TARGET_DIRTY',
          'the lead workspace has uncommitted changes — commit or stash them before merging a teammate worktree',
          409,
        )
      }
    }

    // Member uncommitted changes: refused by default, or auto-committed on the
    // member's branch first when commitUncommitted is requested.
    let dirtyResult: TeamWorktreeDirty | null = null
    if (existsSync(worktreePath)) {
      let dirtyRead: TeamWorktreeDirty
      try {
        dirtyRead = await collectWorktreeDirty(worktreePath)
      } catch (err) {
        throw new TeamError(
          'TEAM_WORKTREE_UNAVAILABLE',
          `cannot read teammate "${member.name}"'s worktree status: ${err instanceof Error ? err.message : String(err)}`,
          409,
        )
      }
      if (dirtyRead.total > 0) dirtyResult = dirtyRead
    }
    let committedFiles = 0
    if (dirtyResult) {
      const { files, total } = dirtyResult
      if (!commitUncommitted) {
        const listed = files.slice(0, 10).join(', ')
        const more = total > files.slice(0, 10).length ? ', …' : ''
        throw new TeamError(
          'TEAM_WORKTREE_DIRTY',
          `teammate "${member.name}"'s worktree has ${total} uncommitted change(s)`
            + `${listed ? ` (${listed}${more})` : ''} — commit them, or merge with commitUncommitted: true`,
          409,
        )
      }
      // Check the target before the auto-commit so a dirty lead workspace
      // cannot leave a just-created commit on the member branch as a side
      // effect of a refused merge.
      await assertTargetClean()
      try {
        await runGit(worktreePath, ['add', '-A'], { timeoutMs: GIT_WRITE_TIMEOUT_MS })
        await commitChanges(worktreePath, message || `team: ${member.name} worktree`, false)
      } catch (err) {
        throw new TeamError(
          'TEAM_WORKTREE_UNAVAILABLE',
          `failed to commit teammate "${member.name}"'s uncommitted changes: ${err instanceof Error ? err.message : String(err)}`,
          409,
        )
      }
      committedFiles = total
    }

    const progress = await readBranchProgress(wt.mainRepoPath, wt, freshTarget.headSha)
    if (progress.headSha === undefined || !progress.known) {
      throw new TeamError(
        'TEAM_WORKTREE_UNAVAILABLE',
        `cannot read teammate "${member.name}"'s branch "${wt.branch}"`,
        409,
      )
    }
    const ahead = progress.ahead
    const merged = ahead === 0 && progress.headSha !== wt.baseSha
    if (merged) {
      return {
        merged: false,
        alreadyMerged: true,
        memberId: member.id,
        branch: wt.branch,
        targetBranch: freshTarget.branch,
        headSha: freshTarget.headSha,
        files: 0,
        insertions: 0,
        deletions: 0,
        ...(committedFiles > 0 ? { committedFiles } : {}),
      }
    }
    if (ahead === 0) {
      throw new TeamError(
        'TEAM_WORKTREE_EMPTY',
        `teammate "${member.name}"'s branch "${wt.branch}" has no commits to merge`,
        409,
      )
    }
    // An already-merged branch stays an idempotent no-op even when the lead
    // workspace has since become dirty; only a real merge requires a clean target.
    if (!dirtyResult) await assertTargetClean()

    const mergeMessage = `Merge team branch ${wt.branch} into ${freshTarget.branch}`
    const mergeRes = await runGit(
      freshTarget.cwd,
      ['merge', '--no-ff', '-m', mergeMessage, `refs/heads/${wt.branch}`],
      { allowAnyExitCode: true, timeoutMs: GIT_WRITE_TIMEOUT_MS },
    )
    if (mergeRes.exitCode !== 0) {
      const conflicts = await listUnmergedFiles(freshTarget.cwd)
      // Only unmerged paths mean a merge conflict. Any other non-zero exit
      // (e.g. a rejecting pre-merge-commit hook exiting 1 with no unmerged
      // files) is a plain git failure. Abort a merge git actually started
      // (MERGE_HEAD exists) or left unmerged entries behind, and track whether
      // the abort worked instead of pretending the workspace is clean.
      let abortAttempted = false
      let abortOk = true
      if (conflicts.length > 0 || existsSync(join(freshTarget.gitDir, 'MERGE_HEAD'))) {
        abortAttempted = true
        try {
          const abortRes = await runGit(freshTarget.cwd, ['merge', '--abort'], {
            allowAnyExitCode: true,
            timeoutMs: GIT_WRITE_TIMEOUT_MS,
          })
          abortOk = abortRes.exitCode === 0
        } catch {
          abortOk = false
        }
      }
      const abortFailure = 'automatic `git merge --abort` failed; the lead workspace may still be mid-merge'
        + ' — run `git merge --abort` manually'
      if (conflicts.length > 0) {
        const listed = conflicts.slice(0, 20).join(', ')
        const more = conflicts.length > 20 ? ', …' : ''
        const outcome = abortOk
          ? 'the merge was aborted and the lead workspace was left unchanged'
          : abortFailure
        throw new TeamError(
          'TEAM_WORKTREE_CONFLICT',
          `merging teammate "${member.name}"'s branch "${wt.branch}" into "${freshTarget.branch}" conflicts`
            + `${listed ? `: ${listed}${more}` : ''} — ${outcome}`,
          409,
          { conflicts: conflicts.slice(0, 20), abortFailed: !abortOk },
        )
      }
      const detail = trimGitErrorOutput((mergeRes.stderr || mergeRes.stdout || '').trim())
        || `git merge exited ${mergeRes.exitCode}`
      const tail = abortAttempted
        ? abortOk
          ? ' (the merge was aborted; the lead workspace was left unchanged)'
          : ` (${abortFailure})`
        : ''
      throw new TeamError('TEAM_WORKTREE_UNAVAILABLE', `git merge failed: ${detail}${tail}`, 409)
    }

    const afterRes = await runGit(freshTarget.cwd, ['rev-parse', '--verify', 'HEAD'], {
      timeoutMs: GIT_READ_TIMEOUT_MS,
      allowAnyExitCode: true,
    })
    const headShaAfter = afterRes.exitCode === 0 ? afterRes.stdout.trim() : ''
    if (!headShaAfter) {
      throw new TeamError(
        'TEAM_WORKTREE_UNAVAILABLE',
        'merge completed but the lead HEAD could not be read back',
        409,
      )
    }
    let summary: TeamWorktreeDiffSummary = { files: 0, insertions: 0, deletions: 0 }
    try {
      const mergedFiles = await getRangeDiffFiles(wt.mainRepoPath, wt.baseSha, `refs/heads/${wt.branch}`, true)
      summary = {
        files: mergedFiles.length,
        insertions: mergedFiles.reduce((sum, file) => sum + file.insertions, 0),
        deletions: mergedFiles.reduce((sum, file) => sum + file.deletions, 0),
      }
    } catch {
      // Diff summary is informational; the merge already landed.
    }
    return {
      merged: true,
      alreadyMerged: false,
      memberId: member.id,
      branch: wt.branch,
      targetBranch: freshTarget.branch,
      headSha: headShaAfter,
      files: summary.files,
      insertions: summary.insertions,
      deletions: summary.deletions,
      ...(committedFiles > 0 ? { committedFiles } : {}),
    }
  })
}

export interface TeamWorktreeDiscardParams {
  stateDir: string
  lead: TeamWorktreeLeadInput
  member: TeamWorktreeMemberInput
  confirm: boolean
  /** Fresh lead workspace resolver read INSIDE the git write queue (see
   *  TeamWorktreeMergeParams.resolveLead). */
  resolveLead?: () => TeamWorktreeLeadInput
  /** Sleep a live idle member session before its worktree is removed. */
  sleepIfLiveIdle?: () => Promise<void>
  /** Patch the member session metadata back to the shared workspace; returns
   *  the new cwd, or null when the member session no longer exists. */
  repointToShared?: (cwd: string) => Promise<string | null>
}

/** Remove an isolated member's worktree directory and delete its branch, then
 *  return the member to the lead's shared workspace. Already-merged branches
 *  are cleanup (no commits lost); unmerged branches discard their commits.
 *  Requires confirm === true; refused while the member is busy. */
export async function discardMemberWorktree(params: TeamWorktreeDiscardParams): Promise<TeamWorktreeDiscardResult> {
  const { stateDir, lead, member } = params
  if (params.confirm !== true) {
    throw new TeamError(
      'TEAM_WORKTREE_CONFIRM_REQUIRED',
      `discarding teammate "${member.name}"'s worktree requires confirm: true`,
      400,
    )
  }
  const wt = requireWorktreeInfo(member)
  if (await busyNow(member)) {
    throw new TeamError(
      'TEAM_WORKTREE_BUSY',
      `teammate "${member.name}" is busy — wait for its turn to finish before discarding its worktree`,
      409,
    )
  }
  if (!existsSync(wt.mainRepoPath)) {
    throw new TeamError(
      'TEAM_WORKTREE_UNAVAILABLE',
      `the repository for teammate "${member.name}"'s worktree no longer exists`,
      409,
    )
  }
  let commonDir: string
  try {
    commonDir = await getGitCommonDir(wt.mainRepoPath)
  } catch {
    throw new TeamError(
      'TEAM_WORKTREE_UNAVAILABLE',
      `cannot inspect the repository for teammate "${member.name}"'s worktree`,
      409,
    )
  }
  // Queue key in the same form GitGateway and mergeMemberWorktree use — the
  // probeRepo-resolved common dir (not realpath, not the raw getGitCommonDir
  // output, which on Windows can differ in path spelling). `commonDir` itself
  // stays the withRepoLock key shared with session-worktree.ts.
  let queueKey = resolve(commonDir)
  try {
    const probe = await probeRepo(wt.mainRepoPath)
    if (probe) queueKey = probe.gitCommonDir
  } catch {
    // Keep the resolved common-dir fallback.
  }
  const worktreePath = worktreePathOf(stateDir, member.id, wt, member.cwd)

  return globalGitWriteQueue.run(queueKey, async () => {
    if (await busyNow(member)) {
      throw new TeamError(
        'TEAM_WORKTREE_BUSY',
        `teammate "${member.name}" is busy — wait for its turn to finish before discarding its worktree`,
        409,
      )
    }
    // Read the lead target inside the queue (fresh workspace via resolveLead)
    // so a just-landed merge is seen and the lead's current branch is known.
    const freshLead = params.resolveLead?.() ?? lead
    const target = await readTarget(freshLead)
    if (target?.cwd) {
      let leadCommon: string
      let memberCommon: string
      try {
        [leadCommon, memberCommon] = await Promise.all([
          getGitCommonDir(target.cwd),
          getGitCommonDir(wt.mainRepoPath),
        ])
      } catch {
        throw new TeamError(
          'TEAM_WORKTREE_UNAVAILABLE',
          `cannot compare repositories for teammate "${member.name}"'s worktree`,
          409,
        )
      }
      if (!samePath(await canonicalPath(leadCommon), await canonicalPath(memberCommon))) {
        throw new TeamError(
          'TEAM_WORKTREE_UNAVAILABLE',
          `teammate "${member.name}"'s worktree belongs to a different repository than the lead workspace`,
          409,
        )
      }
    }
    if (target?.branch === wt.branch) {
      throw new TeamError(
        'TEAM_WORKTREE_UNAVAILABLE',
        `refusing to delete branch "${wt.branch}": the lead workspace currently has it checked out`,
        409,
      )
    }
    if (params.sleepIfLiveIdle) {
      try {
        await params.sleepIfLiveIdle()
      } catch (err) {
        if (err instanceof TeamError && err.code === 'TEAM_MEMBER_NOT_IDLE') {
          throw new TeamError(
            'TEAM_WORKTREE_BUSY',
            `teammate "${member.name}" is busy — wait for its turn to finish before discarding its worktree`,
            409,
          )
        }
        throw err
      }
    }
    // Snapshot the branch state BEFORE removal so the result can report what
    // was discarded (merged cleanup vs unmerged commits) and dirty files.
    const progress = await readBranchProgress(wt.mainRepoPath, wt, target?.headSha ?? undefined)
    const merged = progress.known
      && progress.headSha !== undefined
      && progress.ahead === 0
      && progress.headSha !== wt.baseSha
    const worktreeExists = existsSync(worktreePath)
    if (worktreeExists && !(await isManagedWorktreePath(stateDir, wt.mainRepoPath, worktreePath))) {
      throw new TeamError(
        'TEAM_WORKTREE_UNAVAILABLE',
        `refusing to remove unmanaged directory ${worktreePath} for teammate "${member.name}"`,
        409,
      )
    }
    let discardedDirtyFiles = 0
    if (worktreeExists) {
      try {
        discardedDirtyFiles = (await collectWorktreeDirty(worktreePath)).total
      } catch (err) {
        throw new TeamError(
          'TEAM_WORKTREE_UNAVAILABLE',
          `cannot read teammate "${member.name}"'s worktree status: ${err instanceof Error ? err.message : String(err)}`,
          409,
        )
      }
    }
    let worktreeRemoved = false
    if (worktreeExists) {
      try {
        await withRepoLock(commonDir, () => removeWorktreeDir(wt.mainRepoPath, worktreePath))
        worktreeRemoved = true
      } catch (err) {
        throw new TeamError(
          'TEAM_WORKTREE_UNAVAILABLE',
          `failed to remove the worktree ${worktreePath}: ${err instanceof Error ? err.message : String(err)}`,
          409,
        )
      }
    }
    const branchOk = await branchExists(wt.mainRepoPath, wt.branch)
    let branchDeleted = false
    if (branchOk) {
      const del = await runGit(wt.mainRepoPath, ['-c', 'core.quotepath=false', 'branch', '-D', wt.branch], {
        allowAnyExitCode: true,
        timeoutMs: GIT_WRITE_TIMEOUT_MS,
      })
      if (del.exitCode !== 0) {
        const detail = trimGitErrorOutput((del.stderr || del.stdout || '').trim()) || `git branch exited ${del.exitCode}`
        throw new TeamError(
          'TEAM_WORKTREE_UNAVAILABLE',
          `failed to delete branch "${wt.branch}": ${detail}`,
          409,
        )
      }
      branchDeleted = true
    }
    const sharedCwd = teamWorktreeTargetCwd(freshLead) ?? wt.mainRepoPath
    const cwd = params.repointToShared ? await params.repointToShared(sharedCwd) : sharedCwd
    return {
      memberId: member.id,
      branch: wt.branch,
      branchDeleted,
      worktreeRemoved,
      merged,
      // Unknown branch progress must not claim a committed loss count.
      discardedCommits: progress.known ? (merged ? 0 : progress.ahead) : 0,
      discardedDirtyFiles,
      cwd,
    }
  })
}
