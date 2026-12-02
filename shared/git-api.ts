// Shared Git capability contract.
//
// This file is the single source of truth for the operation ids, permission
// mapping, confirmation policy, refresh scope, and public request shapes used
// by the server Git gateway, HTTP routes, agent tool provider, and plugin SDK.
// It intentionally contains no implementation: server/git/service.ts owns the
// actual git calls.

import type {
  GitBranch,
  GitCommit,
  GitCommitResponse,
  GitDiff,
  GitLinkedWorktree,
  GitRangeFile,
  GitStashEntry,
  GitStatusResponse,
} from './git-types.js'

export type GitOperationId =
  | 'probe'
  | 'status'
  | 'snapshot'
  | 'diff'
  | 'staged-diff'
  | 'diff-range'
  | 'diff-range-file'
  | 'log'
  | 'commit-files'
  | 'commit-diff-file'
  | 'branches'
  | 'branch-exists'
  | 'stashes'
  | 'worktrees'
  | 'stage'
  | 'unstage'
  | 'discard'
  | 'commit'
  | 'amend'
  | 'abort-merge'
  | 'abort-rebase'
  | 'stash-create'
  | 'stash-pop'
  | 'stash-drop'
  | 'branch-create'
  | 'checkout'
  | 'pull'
  | 'push'
  | 'force-push'
  | 'worktree-create'
  | 'worktree-remove'
  | 'worktree-prune'

export type GitPermission = 'git.read' | 'git.write' | 'git.sync'
export type GitRisk = 'read' | 'mutate' | 'destructive' | 'network'
export type GitSnapshotScope = 'status' | 'branches' | 'stashes' | 'worktrees'

export interface GitCallOptions {
  signal?: AbortSignal
}

export interface GitRepoProbe {
  /** Work-tree top level as git prints it. */
  toplevel: string
  /** This work tree's git dir. */
  gitDir: string
  /** Repo-wide git dir shared by every worktree. */
  gitCommonDir: string
}

export interface GitSnapshot {
  status: GitStatusResponse
  branches: GitBranch[]
  stashes: GitStashEntry[]
  worktrees: GitLinkedWorktree[]
}

export interface GitMutationResult<T> {
  data: T
  snapshot: Partial<GitSnapshot>
}

export interface GitDiffParams {
  path: string
  staged?: boolean
  full?: boolean
}

export interface GitRangeParams {
  from: string
  to: string
  mergeBase?: boolean
}

export interface GitRangeFileParams extends GitRangeParams {
  path: string
  full?: boolean
}

export interface GitLogParams {
  limit?: number
}

export interface GitCommitFilesParams {
  hash: string
}

export interface GitCommitDiffFileParams {
  hash: string
  path: string
  full?: boolean
}

export interface GitStageParams {
  paths: string[]
}

export interface GitDiscardParams {
  paths: string[]
  untracked?: boolean
  confirm?: true
}

export interface GitCommitParams {
  message: string
  amend?: boolean
  confirm?: true
}

export interface GitStashCreateParams {
  message?: string
  includeUntracked?: boolean
}

export interface GitStashPopParams {
  index?: number
}

export interface GitStashDropParams {
  index: number
  confirm?: true
}

export interface GitBranchCreateParams {
  name: string
  checkout?: boolean
  autoStash?: boolean
}

export interface GitCheckoutParams {
  name: string
  autoStash?: boolean
}

export interface GitPushParams {
  force?: boolean
  confirm?: true
}

export interface GitWorktreeCreateParams {
  path: string
  branch: string
  baseRef: string
  newBranch: boolean
}

export interface GitWorktreeRemoveParams {
  path: string
  confirm?: true
}

export interface GitWorktreePruneParams {
  confirm?: true
}

/** The session-bound Git surface exposed to plugins and tool providers. */
export interface SessionGitApi {
  readonly sessionId: string

  probe(opts?: GitCallOptions): Promise<GitRepoProbe | null>
  status(opts?: GitCallOptions): Promise<GitStatusResponse>
  snapshot(opts?: GitCallOptions): Promise<GitSnapshot>

  diff(params: GitDiffParams, opts?: GitCallOptions): Promise<GitDiff>
  stagedDiff(opts?: GitCallOptions): Promise<{ text: string; truncated: boolean }>
  diffRange(params: GitRangeParams, opts?: GitCallOptions): Promise<GitRangeFile[]>
  diffRangeFile(params: GitRangeFileParams, opts?: GitCallOptions): Promise<GitDiff>

  log(params?: GitLogParams, opts?: GitCallOptions): Promise<GitCommit[]>
  commitFiles(params: GitCommitFilesParams, opts?: GitCallOptions): Promise<GitCommitResponse>
  commitDiffFile(params: GitCommitDiffFileParams, opts?: GitCallOptions): Promise<GitDiff>

  branches(opts?: GitCallOptions): Promise<GitBranch[]>
  branchExists(params: { name: string }, opts?: GitCallOptions): Promise<boolean>
  stashes(opts?: GitCallOptions): Promise<GitStashEntry[]>
  worktrees(opts?: GitCallOptions): Promise<GitLinkedWorktree[]>

  stage(params: GitStageParams, opts?: GitCallOptions): Promise<GitMutationResult<null>>
  unstage(params: GitStageParams, opts?: GitCallOptions): Promise<GitMutationResult<null>>
  discard(params: GitDiscardParams, opts?: GitCallOptions): Promise<GitMutationResult<null>>
  commit(params: GitCommitParams, opts?: GitCallOptions): Promise<GitMutationResult<null>>
  abortMerge(params: { confirm?: true }, opts?: GitCallOptions): Promise<GitMutationResult<null>>
  abortRebase(params: { confirm?: true }, opts?: GitCallOptions): Promise<GitMutationResult<null>>
  stashCreate(params: GitStashCreateParams, opts?: GitCallOptions): Promise<GitMutationResult<null>>
  stashPop(params: GitStashPopParams, opts?: GitCallOptions): Promise<GitMutationResult<null>>
  stashDrop(params: GitStashDropParams, opts?: GitCallOptions): Promise<GitMutationResult<null>>
  branchCreate(params: GitBranchCreateParams, opts?: GitCallOptions): Promise<GitMutationResult<{ stashed: boolean }>>
  checkoutBranch(params: GitCheckoutParams, opts?: GitCallOptions): Promise<GitMutationResult<{ stashed: boolean }>>
  pull(opts?: GitCallOptions): Promise<GitMutationResult<{ updated: boolean }>>
  push(params?: GitPushParams, opts?: GitCallOptions): Promise<GitMutationResult<null>>
  worktreeCreate(params: GitWorktreeCreateParams, opts?: GitCallOptions): Promise<GitMutationResult<null>>
  worktreeRemove(params: GitWorktreeRemoveParams, opts?: GitCallOptions): Promise<GitMutationResult<null>>
  worktreePrune(params: GitWorktreePruneParams, opts?: GitCallOptions): Promise<GitMutationResult<null>>
}

/** Declarative policy attached to every public Git operation. */
export interface GitOperationSpec {
  id: GitOperationId
  permission: GitPermission
  risk: GitRisk
  /** `true` = always requires confirm; `false` = never; `'amend'` / `'force'`
   *  = conditional on the request. */
  confirm: boolean | 'amend' | 'force'
  refresh: readonly GitSnapshotScope[]
  lock: 'none' | 'repo'
  timeoutMs: number
}

const READ = (id: GitOperationId, timeoutMs = 10_000): GitOperationSpec => ({
  id,
  permission: 'git.read',
  risk: 'read',
  confirm: false,
  refresh: [],
  lock: 'none',
  timeoutMs,
})

const WRITE = (
  id: GitOperationId,
  refresh: readonly GitSnapshotScope[],
  confirm: GitOperationSpec['confirm'] = false,
  timeoutMs = 30_000,
): GitOperationSpec => ({
  id,
  permission: 'git.write',
  risk: confirm === true ? 'destructive' : 'mutate',
  confirm,
  refresh,
  lock: 'repo',
  timeoutMs,
})

const SYNC = (
  id: GitOperationId,
  refresh: readonly GitSnapshotScope[],
  confirm: GitOperationSpec['confirm'] = false,
): GitOperationSpec => ({
  id,
  permission: 'git.sync',
  risk: confirm === true ? 'destructive' : 'network',
  confirm,
  refresh,
  lock: 'repo',
  timeoutMs: 60_000,
})

export const GIT_OPERATION_SPECS: Record<GitOperationId, GitOperationSpec> = {
  probe: READ('probe', 5_000),
  status: READ('status'),
  snapshot: READ('snapshot'),
  diff: READ('diff'),
  'staged-diff': READ('staged-diff'),
  'diff-range': READ('diff-range'),
  'diff-range-file': READ('diff-range-file'),
  log: READ('log'),
  'commit-files': READ('commit-files'),
  'commit-diff-file': READ('commit-diff-file'),
  branches: READ('branches'),
  'branch-exists': READ('branch-exists'),
  stashes: READ('stashes'),
  worktrees: READ('worktrees'),

  stage: WRITE('stage', ['status']),
  unstage: WRITE('unstage', ['status']),
  discard: WRITE('discard', ['status'], true),
  commit: WRITE('commit', ['status']),
  amend: WRITE('amend', ['status'], true),
  'abort-merge': WRITE('abort-merge', ['status'], true),
  'abort-rebase': WRITE('abort-rebase', ['status'], true),
  'stash-create': WRITE('stash-create', ['status', 'stashes']),
  'stash-pop': WRITE('stash-pop', ['status', 'stashes']),
  'stash-drop': WRITE('stash-drop', ['stashes'], true),
  'branch-create': WRITE('branch-create', ['status', 'branches']),
  checkout: WRITE('checkout', ['status', 'branches']),
  pull: SYNC('pull', ['status', 'branches']),
  push: SYNC('push', ['status', 'branches']),
  'force-push': SYNC('force-push', ['status', 'branches'], true),
  'worktree-create': WRITE('worktree-create', ['worktrees', 'status']),
  'worktree-remove': WRITE('worktree-remove', ['worktrees'], true),
  'worktree-prune': WRITE('worktree-prune', ['worktrees'], true),
}

export const GIT_OPERATION_IDS = Object.keys(GIT_OPERATION_SPECS) as GitOperationId[]

export const GIT_WRITE_OPERATIONS: readonly GitOperationId[] = GIT_OPERATION_IDS.filter(
  (id) => GIT_OPERATION_SPECS[id].permission === 'git.write',
)

export const GIT_SYNC_OPERATIONS: readonly GitOperationId[] = GIT_OPERATION_IDS.filter(
  (id) => GIT_OPERATION_SPECS[id].permission === 'git.sync',
)

/** Resolve the concrete operation for a request whose behaviour depends on an
 *  input flag (amend / force). */
export function resolveGitOperation(
  base: 'commit' | 'push',
  input?: { amend?: boolean; force?: boolean },
): GitOperationId {
  if (base === 'commit' && input?.amend === true) return 'amend'
  if (base === 'push' && input?.force === true) return 'force-push'
  return base
}

export function operationRequiresConfirm(
  id: GitOperationId,
  input?: { amend?: boolean; force?: boolean },
): boolean {
  const spec = GIT_OPERATION_SPECS[id]
  if (spec.confirm === true) return true
  if (spec.confirm === 'amend') return input?.amend === true
  if (spec.confirm === 'force') return input?.force === true
  return false
}
