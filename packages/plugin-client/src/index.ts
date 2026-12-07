// @claude-react-web/plugin-client
//
// Typed, session-scoped client for the Git HTTP API a client plugin may call:
// `/api/sessions/:id/git/*`. It deliberately mirrors `shared/git-types.ts`
// instead of importing a host-internal path, so the published package is
// self-contained. Keep the two in sync when the wire shape changes.
//
// There is no `cwd` parameter anywhere: every call is bound to one session and
// the host resolves the work tree. `baseUrl` defaults to the current origin;
// pass it only when the plugin bundle runs elsewhere.
//
// Snapshot pushes are not part of this client. The host hands a client panel a
// `services.watchGitSnapshot` callback; `watchGitSnapshots` below binds that
// bridge and types the frames.

// ── Shared Git wire types (mirror of shared/git-types.ts) ─────────────

/** Two-letter porcelain v1 status code, projected onto a single axis. */
export type GitFileStatus = 'M' | 'A' | 'D' | 'R' | 'C' | 'U' | 'T' | '?' | '!'

export interface GitFileEntry {
  /** Path relative to the repo root, forward-slash separated. */
  path: string
  /** Effective status (index column when cleanly staged, else worktree). */
  status: GitFileStatus
  /** True iff the index column shows a change. */
  staged: boolean
  /** True iff the worktree column shows a change. */
  unstaged: boolean
  /** Original path for renames/copies. */
  renamedFrom?: string
  /** Lines added (`git diff --numstat`); undefined for untracked files. */
  insertions?: number
  /** Lines deleted (`git diff --numstat`); undefined for untracked files. */
  deletions?: number
}

export interface GitLinkedWorktree {
  /** Absolute worktree directory (primary = repo top level). */
  path: string
  /** Checked-out head branch, or null when detached. */
  branch: string | null
  locked: boolean
  lockMessage: string | null
}

export type GitRepoState =
  | 'clean'
  | 'dirty'
  | 'merging'
  | 'rebasing'
  | 'cherry-picking'
  | 'reverting'
  | 'bisecting'

export interface GitStatus {
  isRepo: true
  /** Absolute work-tree top level; status paths are relative to this. */
  repoRoot: string
  branch: string | null
  detached: boolean
  ahead: number
  behind: number
  upstream: string | null
  state: GitRepoState
  linkedWorktrees: GitLinkedWorktree[]
  staged: GitFileEntry[]
  unstaged: GitFileEntry[]
  untracked: GitFileEntry[]
}

/** `isRepo: false` is a normal session state, not an error. */
export interface GitNotARepo {
  isRepo: false
}

export type GitStatusResponse = GitStatus | GitNotARepo

export interface GitRangeFile {
  path: string
  status: GitFileStatus
  insertions: number
  deletions: number
  renamedFrom?: string
}

export interface GitRangeDiffResponse {
  from: string
  to: string
  files: GitRangeFile[]
}

export interface GitDiff {
  path: string
  staged: boolean
  /** The preview body was clipped; fetch again with `full: true`. */
  truncated: boolean
  totalLines: number
  /** Unified diff text; empty when `isBinary` is true. */
  text: string
  isBinary: boolean
}

export interface GitCommit {
  hash: string
  shortHash: string
  author: string
  /** Committer date, unix milliseconds. */
  date: number
  subject: string
}

export interface GitCommitDetail {
  hash: string
  shortHash: string
  author: string
  date: number
  subject: string
  /** Rest of the commit message, trimmed. */
  body: string
}

export interface GitCommitResponse {
  commit: GitCommitDetail
  files: GitRangeFile[]
}

export interface GitStashEntry {
  /** Stack index for `stash pop <index>` / `drop <index>`. */
  index: number
  /** Symbolic ref, e.g. `stash@{0}`. */
  ref: string
  message: string
  date: number
}

export interface GitBranch {
  name: string
  current: boolean
  upstream: string | null
}

/** `GET /snapshot` — the full session Git state in one read. Note that the
 *  pushed `git-snapshot` frame carries everything here EXCEPT `worktrees`. */
export interface GitSnapshot {
  status: GitStatusResponse
  branches: GitBranch[]
  stashes: GitStashEntry[]
  worktrees: GitLinkedWorktree[]
}

// ── Request shapes ────────────────────────────────────────────────────

export interface GitDiffParams {
  path: string
  staged?: boolean
  /** Return the complete body instead of the clipped preview. */
  full?: boolean
}

export interface GitRangeParams {
  from: string
  to: string
  /** Diff against the merge base instead of the tip of `from`. */
  mergeBase?: boolean
}

export interface GitLogParams {
  limit?: number
}

export interface GitStageParams {
  paths: string[]
}

export interface GitDiscardParams {
  paths: string[]
  /** Delete untracked files instead of restoring tracked ones. */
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
  index: number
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
  branch: string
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

// ── Response shapes for writes ────────────────────────────────────────

export interface GitStageResponse {
  status: GitStatus
}

export interface GitStashMutationResponse {
  status: GitStatus
  stashes: GitStashEntry[]
}

export interface GitStashDropResponse {
  stashes: GitStashEntry[]
}

export interface GitBranchMutationResponse {
  status: GitStatus
  branches: GitBranch[]
  /** True when the server auto-stashed dirty changes to finish the switch. */
  stashed: boolean
}

export interface GitPullResponse {
  status: GitStatus
  branches: GitBranch[]
  updated: boolean
}

export interface GitPushResponse {
  status: GitStatus
  branches: GitBranch[]
}

export interface GitWorktreeMutationResponse {
  worktrees: GitLinkedWorktree[]
}

export interface GitWorktreeCreateResponse extends GitWorktreeMutationResponse {
  status: GitStatus
}

export interface GitCommitMessageResponse {
  message: string
  /** True when AI generation failed and the server used a local fallback. */
  fallback?: boolean
}

// ── Client ────────────────────────────────────────────────────────────

export interface GitClientOptions {
  /** The session every call is bound to. */
  sessionId: string
  /** Origin prefix, default `''` (same origin). */
  baseUrl?: string
  /** Injectable for tests; defaults to the global `fetch`. */
  fetch?: typeof globalThis.fetch
  /** Extra headers (for a non-browser shell that carries an auth token). */
  headers?: Record<string, string>
}

export interface GitClient {
  readonly sessionId: string

  status(): Promise<GitStatusResponse>
  snapshot(): Promise<GitSnapshot>
  diff(params: GitDiffParams): Promise<GitDiff>
  stagedDiff(): Promise<{ text: string; truncated: boolean }>
  diffRange(params: GitRangeParams): Promise<GitRangeDiffResponse>
  diffRangeFile(params: GitRangeParams & { path: string; full?: boolean }): Promise<GitDiff>
  log(params?: GitLogParams): Promise<GitCommit[]>
  commitFiles(params: { hash: string }): Promise<GitCommitResponse>
  commitDiffFile(params: { hash: string; path: string; full?: boolean }): Promise<GitDiff>
  branches(): Promise<GitBranch[]>
  branchExists(params: { name: string }): Promise<boolean>
  stashes(): Promise<GitStashEntry[]>
  worktrees(): Promise<GitLinkedWorktree[]>

  stage(params: GitStageParams): Promise<GitStageResponse>
  unstage(params: GitStageParams): Promise<GitStageResponse>
  discard(params: GitDiscardParams): Promise<GitStageResponse>
  commit(params: GitCommitParams): Promise<GitStageResponse>
  abortMerge(params?: { confirm?: true }): Promise<GitStageResponse>
  abortRebase(params?: { confirm?: true }): Promise<GitStageResponse>
  stashCreate(params?: GitStashCreateParams): Promise<GitStashMutationResponse>
  stashPop(params: GitStashPopParams): Promise<GitStashMutationResponse>
  stashDrop(params: GitStashDropParams): Promise<GitStashDropResponse>
  branchCreate(params: GitBranchCreateParams): Promise<GitBranchMutationResponse>
  checkout(params: GitCheckoutParams): Promise<GitBranchMutationResponse>
  commitMessage(): Promise<GitCommitMessageResponse>
  pull(): Promise<GitPullResponse>
  push(params?: GitPushParams): Promise<GitPushResponse>
  worktreeCreate(params: GitWorktreeCreateParams): Promise<GitWorktreeCreateResponse>
  worktreeRemove(params: GitWorktreeRemoveParams): Promise<GitWorktreeMutationResponse>
  worktreePrune(params?: { confirm?: true }): Promise<GitWorktreeMutationResponse>
}

/** A failed Git call. The server's error body is kept verbatim. */
export class GitClientError extends Error {
  readonly status: number
  readonly code?: string
  readonly operation?: string
  readonly body: unknown

  constructor(status: number, message: string, body: unknown, code?: string, operation?: string) {
    super(message)
    this.name = 'GitClientError'
    this.status = status
    this.body = body
    this.code = code
    this.operation = operation
  }
}

interface ErrorBody {
  error?: string | { code?: string; message?: string; operation?: string }
}

function queryString(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === false) continue
    search.set(key, value === true ? '1' : String(value))
  }
  const encoded = search.toString()
  return encoded ? `?${encoded}` : ''
}

export function createGitClient(options: GitClientOptions): GitClient {
  const { sessionId } = options
  if (!sessionId) throw new Error('createGitClient requires a sessionId')
  const fetchImpl = options.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('createGitClient requires fetch')
  const base = `${options.baseUrl ?? ''}/api/sessions/${encodeURIComponent(sessionId)}/git`
  const extraHeaders = options.headers ?? {}

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers)
    for (const [name, value] of Object.entries(extraHeaders)) {
      if (!headers.has(name)) headers.set(name, value)
    }
    if (init?.body != null && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
    const res = await fetchImpl(`${base}${path}`, { ...init, headers })
    const text = await res.text()
    let payload: unknown
    if (text) {
      try {
        payload = JSON.parse(text)
      } catch {
        payload = text
      }
    }
    if (!res.ok) {
      const failure = payload as ErrorBody | undefined
      const detail = typeof failure?.error === 'string' ? failure.error : failure?.error?.message
      const structured = typeof failure?.error === 'object' ? failure.error : undefined
      throw new GitClientError(
        res.status,
        detail || `Git request failed (HTTP ${res.status})`,
        payload,
        structured?.code,
        structured?.operation,
      )
    }
    return payload as T
  }

  const get = <T>(path: string): Promise<T> => request<T>(path)
  const post = <T>(path: string, body: unknown = {}): Promise<T> =>
    request<T>(path, { method: 'POST', body: JSON.stringify(body) })

  const client: GitClient = {
    sessionId,

    status: () => get('/status'),
    snapshot: () => get('/snapshot'),
    diff: (params) =>
      get(`/diff${queryString({ path: params.path, staged: params.staged, full: params.full })}`),
    stagedDiff: () => get('/staged-diff'),
    diffRange: (params) =>
      get(
        `/diff-range${queryString({ from: params.from, to: params.to, mode: params.mergeBase ? 'mergeBase' : undefined })}`,
      ),
    diffRangeFile: (params) =>
      get(
        `/diff-range-file${queryString({
          from: params.from,
          to: params.to,
          path: params.path,
          mode: params.mergeBase ? 'mergeBase' : undefined,
          full: params.full,
        })}`,
      ),
    // The list routes answer `{ commits }` / `{ branches }` / `{ stashes }` /
    // `{ worktrees }` / `{ exists }`; the client unwraps them so a panel gets
    // the plain value (the same shape `SessionGitApi` promises server-side).
    log: async (params) =>
      (await get<{ commits: GitCommit[] }>(`/log${queryString({ limit: params?.limit })}`)).commits,
    commitFiles: (params) => get(`/commit${queryString({ hash: params.hash })}`),
    commitDiffFile: (params) =>
      get(`/commit-file${queryString({ hash: params.hash, path: params.path, full: params.full })}`),
    branches: async () => (await get<{ branches: GitBranch[] }>('/branches')).branches,
    branchExists: async (params) =>
      (await get<{ exists: boolean }>(`/branch-exists${queryString({ name: params.name })}`)).exists,
    stashes: async () => (await get<{ stashes: GitStashEntry[] }>('/stashes')).stashes,
    worktrees: async () => (await get<{ worktrees: GitLinkedWorktree[] }>('/worktrees')).worktrees,

    stage: (params) => post('/stage', params),
    unstage: (params) => post('/unstage', params),
    discard: (params) => post('/discard', params),
    commit: (params) => post('/commit', params),
    abortMerge: (params) => post('/abort-merge', params),
    abortRebase: (params) => post('/abort-rebase', params),
    stashCreate: (params) => post('/stash', params),
    stashPop: (params) => post('/stash-pop', params),
    stashDrop: (params) => post('/stash-drop', params),
    branchCreate: (params) => post('/branch', params),
    checkout: (params) => post('/checkout', params),
    commitMessage: () => post('/commit-message'),
    pull: () => post('/pull'),
    push: (params) => post('/push', params),
    worktreeCreate: (params) => post('/worktree', params),
    worktreeRemove: (params) => post('/worktree-remove', params),
    worktreePrune: (params) => post('/worktree-prune', params),
  }

  return client
}

// ── Pushed snapshots ──────────────────────────────────────────────────

/** One `git-snapshot` frame as delivered by the host's WS bridge. */
export interface GitSnapshotFrame {
  kind: 'git-snapshot'
  sessionId: string
  cwd: string
  repoRoot: string
  status: GitStatusResponse
  branches: GitBranch[]
  stashes: GitStashEntry[]
}

/** The slice of a panel's host services that carries pushed Git snapshots. */
export interface GitSnapshotHostServices {
  watchGitSnapshot?(listener: (frame: GitSnapshotFrame) => void): () => void
}

/**
 * Subscribe to the host's pushed `git-snapshot` frames. The transport is the
 * host's WebSocket bridge, not SSE, and it is already session-scoped; the
 * host may legitimately expose no channel (older host / test harness), in
 * which case this returns a no-op unsubscribe.
 */
export function watchGitSnapshots(
  services: GitSnapshotHostServices | undefined,
  listener: (frame: GitSnapshotFrame) => void,
): () => void {
  const watch = services?.watchGitSnapshot
  return watch ? watch(listener) : () => {}
}

export function isGitSnapshotFrame(value: unknown): value is GitSnapshotFrame {
  return typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'git-snapshot'
}
