// Git domain service.
//
// This is the single implementation surface used by GitGateway. It deliberately
// wraps the existing server/git.ts helpers instead of moving 67 KB of tested
// command construction in one step: the helpers keep their exact validation and
// git argv behaviour, while this class gives the rest of the app one typed
// object to depend on. A later mechanical split can move their bodies here
// without changing callers.

import {
  abortMerge,
  abortRebase,
  branchExists,
  checkoutBranch,
  commitChanges,
  createBranch,
  createWorktree,
  discardTracked,
  discardUntracked,
  getCommitDiffFile,
  getCommitFiles,
  getDiff,
  getGitSnapshot,
  getLog,
  getRangeDiffFile,
  getRangeDiffFiles,
  getStagedDiff,
  getStatus,
  listBranches,
  listStashes,
  listWorktrees,
  probeRepo,
  pruneWorktrees,
  pullFromRemote,
  pushToRemote,
  removeWorktreeDir,
  stageFiles,
  stashCreate,
  stashDrop,
  stashPop,
  unstageFiles,
  validateBranchName,
  validateCommitHash,
  validateRef,
  validateRepoRelativePath,
} from '../git.js'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { existsSync, realpathSync } from 'node:fs'
import { GitError } from './errors.js'
import type {
  GitBranch,
  GitCommit,
  GitCommitResponse,
  GitDiff,
  GitLinkedWorktree,
  GitRangeFile,
  GitStashEntry,
  GitStatusResponse,
} from '../../shared/git-types.js'
import type {
  GitBranchCreateParams,
  GitCheckoutParams,
  GitCommitDiffFileParams,
  GitCommitFilesParams,
  GitCommitParams,
  GitDiffParams,
  GitDiscardParams,
  GitLogParams,
  GitPushParams,
  GitRangeFileParams,
  GitRangeParams,
  GitRepoProbe,
  GitSnapshot,
  GitSnapshotScope,
  GitStageParams,
  GitStashCreateParams,
  GitStashDropParams,
  GitStashPopParams,
  GitWorktreeCreateParams,
  GitWorktreeRemoveParams,
} from '../../shared/git-api.js'

const MAX_PATHS_PER_REQUEST = 1000

export class GitService {
  async probe(cwd: string): Promise<GitRepoProbe | null> {
    return probeRepo(cwd)
  }

  async status(cwd: string): Promise<GitStatusResponse> {
    return getStatus(cwd)
  }

  async snapshot(cwd: string): Promise<GitSnapshot> {
    const base = await getGitSnapshot(cwd)
    const isRepo = 'isRepo' in base.status && base.status.isRepo
    const worktrees = isRepo ? await listWorktrees(cwd) : []
    return {
      status: base.status,
      branches: base.branches,
      stashes: base.stashes,
      worktrees,
    }
  }

  async refresh(cwd: string, scopes: readonly GitSnapshotScope[]): Promise<Partial<GitSnapshot>> {
    const out: Partial<GitSnapshot> = {}
    const tasks: Promise<void>[] = []
    if (scopes.includes('status')) {
      tasks.push(this.status(cwd).then((status) => { out.status = status }))
    }
    if (scopes.includes('branches')) {
      tasks.push(this.branches(cwd).then((branches) => { out.branches = branches }))
    }
    if (scopes.includes('stashes')) {
      tasks.push(this.stashes(cwd).then((stashes) => { out.stashes = stashes }))
    }
    if (scopes.includes('worktrees')) {
      tasks.push(this.worktrees(cwd).then((worktrees) => { out.worktrees = worktrees }))
    }
    await Promise.all(tasks)
    return out
  }

  async diff(cwd: string, params: GitDiffParams): Promise<GitDiff> {
    const path = validateRepoRelativePath(params.path)
    return getDiff(cwd, path, params.staged === true, { full: params.full })
  }

  async stagedDiff(cwd: string): Promise<{ text: string; truncated: boolean }> {
    return getStagedDiff(cwd)
  }

  async diffRange(cwd: string, params: GitRangeParams): Promise<GitRangeFile[]> {
    validateRef(params.from)
    validateRef(params.to)
    return getRangeDiffFiles(cwd, params.from, params.to, params.mergeBase === true)
  }

  async diffRangeFile(cwd: string, params: GitRangeFileParams): Promise<GitDiff> {
    validateRef(params.from)
    validateRef(params.to)
    const path = validateRepoRelativePath(params.path)
    return getRangeDiffFile(cwd, params.from, params.to, path, params.mergeBase === true, { full: params.full })
  }

  async log(cwd: string, params?: GitLogParams): Promise<GitCommit[]> {
    return getLog(cwd, params?.limit ?? 20)
  }

  async commitFiles(cwd: string, params: GitCommitFilesParams): Promise<GitCommitResponse> {
    validateCommitHash(params.hash)
    return getCommitFiles(cwd, params.hash)
  }

  async commitDiffFile(cwd: string, params: GitCommitDiffFileParams): Promise<GitDiff> {
    validateCommitHash(params.hash)
    const path = validateRepoRelativePath(params.path)
    return getCommitDiffFile(cwd, params.hash, path, { full: params.full })
  }

  async branches(cwd: string): Promise<GitBranch[]> {
    return listBranches(cwd)
  }

  async branchExists(cwd: string, name: string): Promise<boolean> {
    return branchExists(cwd, name)
  }

  async stashes(cwd: string): Promise<GitStashEntry[]> {
    return listStashes(cwd)
  }

  async worktrees(cwd: string): Promise<GitLinkedWorktree[]> {
    return listWorktrees(cwd)
  }

  async stage(cwd: string, params: GitStageParams): Promise<null> {
    await stageFiles(cwd, this.paths(params.paths))
    return null
  }

  async unstage(cwd: string, params: GitStageParams): Promise<null> {
    await unstageFiles(cwd, this.paths(params.paths))
    return null
  }

  async discard(cwd: string, params: GitDiscardParams): Promise<null> {
    const paths = this.paths(params.paths)
    if (params.untracked === true) await discardUntracked(cwd, paths)
    else await discardTracked(cwd, paths)
    return null
  }

  async commit(cwd: string, params: GitCommitParams): Promise<null> {
    if (typeof params.message !== 'string' || params.message.trim() === '') {
      throw new GitError('invalid-argument', 'commit message must not be empty')
    }
    if (Buffer.byteLength(params.message, 'utf8') > 8192) {
      throw new GitError('invalid-argument', 'commit message is too long (max 8192 bytes)')
    }
    await commitChanges(cwd, params.message, params.amend === true)
    return null
  }

  async abortMerge(cwd: string): Promise<null> {
    await abortMerge(cwd)
    return null
  }

  async abortRebase(cwd: string): Promise<null> {
    await abortRebase(cwd)
    return null
  }

  async stashCreate(cwd: string, params: GitStashCreateParams): Promise<null> {
    try {
      await stashCreate(cwd, params.message, params.includeUntracked)
    } catch (err) {
      if (err instanceof Error && /no local changes to (stash|save)/i.test(err.message)) {
        throw new GitError('nothing-to-stash', 'No local changes to stash')
      }
      throw err
    }
    return null
  }

  async stashPop(cwd: string, params: GitStashPopParams): Promise<null> {
    await stashPop(cwd, params.index ?? 0)
    return null
  }

  async stashDrop(cwd: string, params: GitStashDropParams): Promise<null> {
    await stashDrop(cwd, params.index)
    return null
  }

  async branchCreate(cwd: string, params: GitBranchCreateParams): Promise<{ stashed: boolean }> {
    await validateBranchName(params.name)
    return createBranch(cwd, params.name, params.checkout === true, params.autoStash === true)
  }

  async checkoutBranch(cwd: string, params: GitCheckoutParams): Promise<{ stashed: boolean }> {
    await validateBranchName(params.name)
    return checkoutBranch(cwd, params.name, params.autoStash === true)
  }

  async pull(cwd: string): Promise<{ updated: boolean }> {
    return pullFromRemote(cwd)
  }

  async push(cwd: string, params?: GitPushParams): Promise<null> {
    await pushToRemote(cwd, params?.force === true)
    return null
  }

  async worktreeCreate(cwd: string, params: GitWorktreeCreateParams): Promise<null> {
    validateRef(params.branch)
    validateRef(params.baseRef)
    this.assertWorktreePathAllowed(cwd, params.path)
    await createWorktree(cwd, params.path, params.branch, params.baseRef, params.newBranch)
    return null
  }

  async worktreeRemove(cwd: string, params: GitWorktreeRemoveParams): Promise<null> {
    // Only a worktree git itself knows about may be removed. This blocks a
    // plugin from passing an arbitrary directory to the force-remove path.
    const known = await listWorktrees(cwd)
    const target = this.canonicalPath(params.path)
    if (!known.some((w) => this.canonicalPath(w.path) === target)) {
      throw new GitError('invalid-path', `not a registered worktree of this repo: ${params.path}`)
    }
    await removeWorktreeDir(cwd, params.path)
    return null
  }

  async worktreePrune(cwd: string): Promise<null> {
    await pruneWorktrees(cwd)
    return null
  }

  /** Worktrees may only be created beside the session workspace (its parent
   *  directory), never at an arbitrary filesystem location. Symlinked parents
   *  are canonicalized before the containment check. */
  private assertWorktreePathAllowed(cwd: string, target: string): void {
    if (!isAbsolute(target)) {
      throw new GitError('invalid-path', 'worktree path must be absolute')
    }
    const root = this.canonicalPath(dirname(cwd))
    const resolved = this.canonicalPath(target)
    const rel = relative(root, resolved)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new GitError('invalid-path', `worktree path must be inside ${root}`)
    }
    // Creating a worktree inside the current work tree would nest repos.
    const fromRepo = relative(this.canonicalPath(cwd), resolved)
    if (fromRepo !== '' && !fromRepo.startsWith('..') && !isAbsolute(fromRepo)) {
      throw new GitError('invalid-path', 'worktree path must not be inside the current work tree')
    }
  }

  /** Resolve symlinks on the longest existing prefix so a symlinked parent
   *  cannot escape the allowed root. */
  private canonicalPath(path: string): string {
    let p = resolve(path)
    const tail: string[] = []
    while (!existsSync(p)) {
      const parent = dirname(p)
      if (parent === p) break
      tail.unshift(p.slice(parent.length).replace(/^[\\/]/, ''))
      p = parent
    }
    try {
      p = realpathSync.native(p)
    } catch {
      /* keep resolved p */
    }
    return resolve(p, ...tail)
  }

  private paths(paths: readonly string[]): string[] {
    if (!Array.isArray(paths) || paths.length === 0) {
      throw new GitError('invalid-argument', 'paths must be a non-empty array')
    }
    if (paths.length > MAX_PATHS_PER_REQUEST) {
      throw new GitError('invalid-argument', 'too many paths in one request')
    }
    return paths.map((p) => validateRepoRelativePath(p))
  }
}
