// Session-aware Git gateway.
//
// Every HTTP route, MCP tool, and plugin call goes through this object. It owns
// the invariants that must not drift between surfaces:
//   - resolve cwd from a session id (never accept a plugin-supplied cwd)
//   - permission assertion (plugin / MCP only; HTTP is app-auth)
//   - confirm policy from the shared operation registry
//   - per-repo write serialization
//   - post-write snapshot scopes + one change event
//   - audit event (never commit-message content)

import { GitService } from './service.js'
import { RepoWriteQueue } from './locks.js'
import { asGitError, GitError } from './errors.js'
import {
  GIT_OPERATION_SPECS,
  operationRequiresConfirm,
  type GitMutationResult,
  type GitOperationId,
  type GitRepoProbe,
  type GitSnapshot,
  type SessionGitApi,
} from '../../shared/git-api.js'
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

export interface GitSessionSource {
  get(id: string): { cwd?: string } | undefined
}

export type GitPrincipal =
  | { kind: 'http'; sessionId: string }
  | { kind: 'mcp'; sessionId: string; pluginId: string; toolName: string }
  | { kind: 'plugin'; sessionId: string; pluginId: string }

export interface PermissionAsserter {
  assert(permission: 'git.read' | 'git.write' | 'git.sync', params?: { operation?: GitOperationId }): void
}

export interface GitChangeEvent {
  sessionId: string
  operation: GitOperationId
  snapshot: Partial<GitSnapshot>
}

export interface GitChangeSink {
  publish(event: GitChangeEvent): void
}

export interface GitAuditEvent {
  sessionId: string
  operation: GitOperationId
  principal: GitPrincipal['kind']
  pluginId?: string
  toolName?: string
  pathsCount?: number
  confirmed: boolean
  ok: boolean
  errorCode?: string
  durationMs: number
}

export interface GitAuditSink {
  record(event: GitAuditEvent): void
}

export interface GitGatewayDeps {
  sessions: GitSessionSource
  service?: GitService
  queue?: RepoWriteQueue
  changeSink?: GitChangeSink
  auditSink?: GitAuditSink
}

/** Process-wide queue so two plugin gateways and the HTTP gateway serialize
 *  against the same repo instead of each maintaining an independent tail. */
export const globalGitWriteQueue = new RepoWriteQueue()

interface WriteInput {
  confirm?: true
  amend?: boolean
  force?: boolean
  paths?: string[]
  message?: string
  includeUntracked?: boolean
  index?: number
  name?: string
  checkout?: boolean
  autoStash?: boolean
  path?: string
  branch?: string
  baseRef?: string
  newBranch?: boolean
}

export class GitGateway {
  private readonly service: GitService
  private readonly queue: RepoWriteQueue

  constructor(private readonly deps: GitGatewayDeps) {
    this.service = deps.service ?? new GitService()
    this.queue = deps.queue ?? globalGitWriteQueue
  }

  getService(): GitService {
    return this.service
  }

  forHttp(sessionId: string): SessionGitApi {
    return new GatewaySessionApi(this, sessionId, { kind: 'http', sessionId }, undefined)
  }

  forPlugin(sessionId: string, pluginId: string, checker: PermissionAsserter): SessionGitApi {
    return new GatewaySessionApi(this, sessionId, { kind: 'plugin', sessionId, pluginId }, checker)
  }

  forMcp(sessionId: string, pluginId: string, toolName: string, checker: PermissionAsserter): SessionGitApi {
    return new GatewaySessionApi(this, sessionId, { kind: 'mcp', sessionId, pluginId, toolName }, checker)
  }

  resolveSessionCwd(sessionId: string): string {
    const s = this.deps.sessions.get(sessionId)
    if (!s || !s.cwd) throw new GitError('not-found', `session not found or has no cwd: ${sessionId}`)
    return s.cwd
  }

  async runRead<T>(
    sessionId: string,
    operation: GitOperationId,
    principal: GitPrincipal,
    checker: PermissionAsserter | undefined,
    fn: (cwd: string) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    void principal
    if (signal?.aborted) throw new GitError('busy', 'git read aborted')
    checker?.assert('git.read', { operation })
    const cwd = this.resolveSessionCwd(sessionId)
    try {
      return await fn(cwd)
    } catch (err) {
      throw asGitError(err)
    }
  }

  async runWrite<T>(
    sessionId: string,
    operation: GitOperationId,
    principal: GitPrincipal,
    checker: PermissionAsserter | undefined,
    input: WriteInput | undefined,
    fn: (cwd: string) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<GitMutationResult<T>> {
    const spec = GIT_OPERATION_SPECS[operation]
    checker?.assert(spec.permission, { operation })
    if (operationRequiresConfirm(operation, input) && input?.confirm !== true) {
      throw new GitError('confirm-required', `${operation} requires confirm:true`)
    }
    if (signal?.aborted) throw new GitError('busy', 'git write aborted')

    const cwd = this.resolveSessionCwd(sessionId)
    const probe = await this.service.probe(cwd)
    if (!probe) throw new GitError('not-a-repo', 'Not a git repository')

    const started = Date.now()
    let ok = false
    let errorCode: string | undefined
    try {
      const result = await this.queue.run(
        probe.gitCommonDir,
        async () => {
          const data = await fn(cwd)
          // Refresh inside the queue so the next write cannot interleave and
          // produce a snapshot that mixes two operations' effects.
          const snapshot = spec.refresh.length > 0 ? await this.service.refresh(cwd, spec.refresh) : {}
          return { data, snapshot }
        },
        { timeoutMs: spec.timeoutMs, signal },
      )
      ok = true
      this.deps.changeSink?.publish({ sessionId, operation, snapshot: result.snapshot })
      return result
    } catch (err) {
      const gitErr = asGitError(err)
      errorCode = gitErr.code
      throw gitErr
    } finally {
      this.deps.auditSink?.record({
        sessionId,
        operation,
        principal: principal.kind,
        pluginId: 'pluginId' in principal ? principal.pluginId : undefined,
        toolName: 'toolName' in principal ? principal.toolName : undefined,
        pathsCount: input?.paths?.length,
        confirmed: input?.confirm === true,
        ok,
        errorCode,
        durationMs: Date.now() - started,
      })
    }
  }
}

class GatewaySessionApi implements SessionGitApi {
  constructor(
    private readonly gateway: GitGateway,
    readonly sessionId: string,
    private readonly principal: GitPrincipal,
    private readonly checker: PermissionAsserter | undefined,
  ) {}

  private readWithOpts<T>(
    op: GitOperationId,
    opts: { signal?: AbortSignal } | undefined,
    fn: (cwd: string) => Promise<T>,
  ): Promise<T> {
    return this.gateway.runRead(this.sessionId, op, this.principal, this.checker, fn, opts?.signal)
  }

  private write<T>(
    op: GitOperationId,
    input: WriteInput | undefined,
    fn: (cwd: string) => Promise<T>,
    opts?: { signal?: AbortSignal },
  ): Promise<GitMutationResult<T>> {
    return this.gateway.runWrite(this.sessionId, op, this.principal, this.checker, input, fn, opts?.signal)
  }

  private svc(): GitService {
    return this.gateway.getService()
  }

  probe(opts?: { signal?: AbortSignal }): Promise<GitRepoProbe | null> {
    return this.readWithOpts('probe', opts, (cwd) => this.svc().probe(cwd))
  }

  status(opts?: { signal?: AbortSignal }): Promise<GitStatusResponse> {
    return this.readWithOpts('status', opts, (cwd) => this.svc().status(cwd))
  }

  snapshot(opts?: { signal?: AbortSignal }): Promise<GitSnapshot> {
    return this.readWithOpts('snapshot', opts, (cwd) => this.svc().snapshot(cwd))
  }

  diff(params: { path: string; staged?: boolean; full?: boolean }, opts?: { signal?: AbortSignal }): Promise<GitDiff> {
    return this.readWithOpts('diff', opts, (cwd) => this.svc().diff(cwd, params))
  }

  stagedDiff(opts?: { signal?: AbortSignal }): Promise<{ text: string; truncated: boolean }> {
    return this.readWithOpts('staged-diff', opts, (cwd) => this.svc().stagedDiff(cwd))
  }

  diffRange(params: { from: string; to: string; mergeBase?: boolean }, opts?: { signal?: AbortSignal }): Promise<GitRangeFile[]> {
    return this.readWithOpts('diff-range', opts, (cwd) => this.svc().diffRange(cwd, params))
  }

  diffRangeFile(
    params: { from: string; to: string; path: string; mergeBase?: boolean; full?: boolean },
    opts?: { signal?: AbortSignal },
  ): Promise<GitDiff> {
    return this.readWithOpts('diff-range-file', opts, (cwd) => this.svc().diffRangeFile(cwd, params))
  }

  log(params?: { limit?: number }, opts?: { signal?: AbortSignal }): Promise<GitCommit[]> {
    return this.readWithOpts('log', opts, (cwd) => this.svc().log(cwd, params))
  }

  commitFiles(params: { hash: string }, opts?: { signal?: AbortSignal }): Promise<GitCommitResponse> {
    return this.readWithOpts('commit-files', opts, (cwd) => this.svc().commitFiles(cwd, params))
  }

  commitDiffFile(
    params: { hash: string; path: string; full?: boolean },
    opts?: { signal?: AbortSignal },
  ): Promise<GitDiff> {
    return this.readWithOpts('commit-diff-file', opts, (cwd) => this.svc().commitDiffFile(cwd, params))
  }

  branches(opts?: { signal?: AbortSignal }): Promise<GitBranch[]> {
    return this.readWithOpts('branches', opts, (cwd) => this.svc().branches(cwd))
  }

  branchExists(params: { name: string }, opts?: { signal?: AbortSignal }): Promise<boolean> {
    return this.readWithOpts('branch-exists', opts, (cwd) => this.svc().branchExists(cwd, params.name))
  }

  stashes(opts?: { signal?: AbortSignal }): Promise<GitStashEntry[]> {
    return this.readWithOpts('stashes', opts, (cwd) => this.svc().stashes(cwd))
  }

  worktrees(opts?: { signal?: AbortSignal }): Promise<GitLinkedWorktree[]> {
    return this.readWithOpts('worktrees', opts, (cwd) => this.svc().worktrees(cwd))
  }

  stage(params: { paths: string[] }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<null>> {
    return this.write('stage', params, (cwd) => this.svc().stage(cwd, params), opts)
  }

  unstage(params: { paths: string[] }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<null>> {
    return this.write('unstage', params, (cwd) => this.svc().unstage(cwd, params), opts)
  }

  discard(params: { paths: string[]; untracked?: boolean; confirm?: true }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<null>> {
    return this.write('discard', params, (cwd) => this.svc().discard(cwd, params), opts)
  }

  commit(params: { message: string; amend?: boolean; confirm?: true }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<null>> {
    const operation = params.amend === true ? 'amend' : 'commit'
    return this.write(operation, params, (cwd) => this.svc().commit(cwd, params), opts)
  }

  abortMerge(params: { confirm?: true }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<null>> {
    return this.write('abort-merge', params, (cwd) => this.svc().abortMerge(cwd), opts)
  }

  abortRebase(params: { confirm?: true }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<null>> {
    return this.write('abort-rebase', params, (cwd) => this.svc().abortRebase(cwd), opts)
  }

  stashCreate(params: { message?: string; includeUntracked?: boolean }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<null>> {
    return this.write('stash-create', params, (cwd) => this.svc().stashCreate(cwd, params), opts)
  }

  stashPop(params: { index?: number }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<null>> {
    return this.write('stash-pop', params, (cwd) => this.svc().stashPop(cwd, params), opts)
  }

  stashDrop(params: { index: number; confirm?: true }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<null>> {
    return this.write('stash-drop', params, (cwd) => this.svc().stashDrop(cwd, params), opts)
  }

  branchCreate(params: { name: string; checkout?: boolean; autoStash?: boolean }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<{ stashed: boolean }>> {
    return this.write('branch-create', params, (cwd) => this.svc().branchCreate(cwd, params), opts)
  }

  checkoutBranch(params: { name: string; autoStash?: boolean }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<{ stashed: boolean }>> {
    return this.write('checkout', params, (cwd) => this.svc().checkoutBranch(cwd, params), opts)
  }

  pull(opts?: { signal?: AbortSignal }): Promise<GitMutationResult<{ updated: boolean }>> {
    return this.write('pull', undefined, (cwd) => this.svc().pull(cwd), opts)
  }

  push(params?: { force?: boolean; confirm?: true }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<null>> {
    const operation = params?.force === true ? 'force-push' : 'push'
    return this.write(operation, params, (cwd) => this.svc().push(cwd, params), opts)
  }

  worktreeCreate(params: { path: string; branch: string; baseRef: string; newBranch: boolean }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<null>> {
    return this.write('worktree-create', params, (cwd) => this.svc().worktreeCreate(cwd, params), opts)
  }

  worktreeRemove(params: { path: string; confirm?: true }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<null>> {
    return this.write('worktree-remove', params, (cwd) => this.svc().worktreeRemove(cwd, params), opts)
  }

  worktreePrune(params: { confirm?: true }, opts?: { signal?: AbortSignal }): Promise<GitMutationResult<null>> {
    return this.write('worktree-prune', params, (cwd) => this.svc().worktreePrune(cwd), opts)
  }
}
