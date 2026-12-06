// React hooks for the session-scoped `/api/sessions/:id/git/*` surface.
//
// Reads are bound to a session, never to an arbitrary cwd. `cwd` remains a
// caller-side gate (no workspace → no request) and a repo-root guard for
// pushed snapshots; it is never sent to the server.
//
// Three families of hooks cover status, branches/stashes, and diff/log.
//
// Status, branches, and stashes are **git-snapshot sinks**: the server
// pushes complete `WsGitSnapshot` frames (status + branches + stashes)
// fanned out by repo group. Each hook fetches once on mount (or cwd
// change) for ground truth, then applies incoming frames directly —
// zero refetch. Manual refresh() still hits HTTP.
//
// Diff, range-diff, range-diff-file, commit, and log hooks have no WS
// channel; callers invoke their `refresh()` imperatively when they want
// a re-fetch (e.g. accordion expand).
//
// Each hook owns an AbortController so a fast cwd switch / unmount
// doesn't leave a stale response in flight that resolves into an
// unmounted setter.

import { useCallback, useEffect, useRef } from 'react'
import { api } from './useApi'
import { useGitQuery } from './useGitQuery'
import { useWsHub } from './useWsHub'
import type {
  GitBranch,
  GitDiff,
  GitStatusResponse,
  GitCommit,
  GitCommitResponse,
  GitStashEntry,
  GitRangeDiffResponse,
} from '../../shared/git-types'
import type { WsGitSnapshot } from '../../shared/ws-protocol'

interface BaseFetchState<T> {
  data: T | null
  loading: boolean
  error: string | null
}

/** Session-scoped Git base path. Every read below uses this; there is no cwd
 *  query parameter on the wire. */
function sessionGitBase(sessionId: string): string {
  return `/sessions/${encodeURIComponent(sessionId)}/git`
}

// ── WS git-snapshot listener ────────────────────────────────────────
//
// Subscribes to a session's channel and invokes `onFrame` for each
// `git-snapshot` frame (server pushes these fanned out by repo group).
// The onFrame ref pattern keeps the effect independent of callback
// identity so per-render closures don't churn the subscription.

function useGitSnapshotListener(
  sessionId: string | undefined,
  enabled: boolean,
  onFrame: (frame: WsGitSnapshot) => void,
): void {
  const hub = useWsHub()
  const onFrameRef = useRef(onFrame)
  useEffect(() => {
    onFrameRef.current = onFrame
  })
  useEffect(() => {
    if (!enabled || !sessionId) return
    const offSub = hub.subscribe(sessionId)
    const offListener = hub.addSessionListener(sessionId, (frame) => {
      if (frame.kind === 'git-snapshot') onFrameRef.current(frame)
    })
    return () => {
      offSub()
      offListener()
    }
  }, [enabled, sessionId, hub])
}

// ── useGitStatus ──────────────────────────────────────────────────────

/** Cheap structural equality for GitStatusResponse. Used to short-circuit
 *  setData on WS-triggered refetches when nothing actually changed —
 *  most Edit/Write tool runs land in node_modules / non-tracked files
 *  and produce identical status snapshots. JSON.stringify is fine here:
 *  the payload tops out at ~hundreds of file entries, and serialising
 *  it is orders of magnitude cheaper than the React render cascade we
 *  avoid (the header chip + every open DiffView). */
function sameStatus(a: GitStatusResponse | null, b: GitStatusResponse): boolean {
  if (a === null) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

export interface UseGitStatusReturn extends BaseFetchState<GitStatusResponse> {
  refresh: () => void
}

/** Fetch the session's Git status. The hook is a no-op when `cwd` is
 *  undefined (no session cwd configured), `sessionId` is missing, or
 *  `enabled` is false (e.g. session not yet running). The returned
 *  `refresh()` is stable and bumps an internal counter so callers can
 *  imperatively re-fetch (e.g. from a "⟳" button).
 *
 *  The hook is a git-snapshot sink: it fetches once on mount for
 *  ground truth, then applies `git-snapshot` WS frames directly —
 *  zero refetch. A repoRoot guard ensures frames from a different
 *  repo (e.g. a linked worktree) are dropped once the data is
 *  authoritative. */
export function useGitStatus(
  cwd: string | undefined,
  sessionId: string | undefined,
  opts?: { enabled?: boolean },
): UseGitStatusReturn {
  const enabled = opts?.enabled !== false
  const queryKey = `${sessionId ?? ''}|${cwd ?? ''}`
  const load = useCallback(
    (signal: AbortSignal) =>
      api.get<GitStatusResponse>(`${sessionGitBase(sessionId!)}/status`, { signal }),
    [sessionId],
  )
  const q = useGitQuery<GitStatusResponse>({
    enabled: enabled && !!cwd && !!sessionId,
    queryKey,
    load,
    // Skip a setData when the HTTP response is structurally identical to
    // the current state — most WS-triggered refetches see no change (Claude
    // edited a file outside the repo, the watcher coalesced bursts, etc.)
    // and we don't want to cascade a render through the panel + every open
    // DiffView for nothing. A JSON-string compare is cheaper than the
    // avoided React work.
    equalOnLoad: sameStatus,
  })

  // Sink: apply pushed snapshots directly — zero refetch. Guard once the
  // data is authoritative (isRepo with repoRoot, from mount fetch): only
  // same-repo frames apply, so a WorktreeChanges overlay (hook cwd =
  // worktree path, subscribed to the main session's channel) never
  // receives main-repo state. Pre-authoritative (first frame beats the
  // mount fetch, or isRepo:false): match on cwd/repoRoot equality; a
  // mismatched frame is a full no-op (data/loading/error/token unchanged,
  // in-flight HTTP not aborted). The accept guard and data commit run in
  // a single pure setState updater via applyExternal, so a rejected frame
  // never half-clears loading/error the way the old listener did.
  useGitSnapshotListener(sessionId, enabled, (frame) => {
    q.applyExternal(frame.status, {
      accept: (prev) => {
        if (prev && prev.isRepo) return prev.repoRoot === frame.repoRoot
        return frame.cwd === cwd || frame.repoRoot === cwd
      },
      equal: (prev, next) => sameStatus(prev, next),
    })
  })

  return { data: q.data, loading: q.loading, error: q.error, refresh: q.refresh }
}

// ── useGitDiff ────────────────────────────────────────────────────────

export interface UseGitDiffReturn extends BaseFetchState<GitDiff> {
  refresh: () => void
}

/** URL for a session-scoped file diff. The one spelling of the diff-fetch
 *  contract, shared by the preview hook and the FullDiffViewer escape
 *  hatch (`full: true` → untruncated body). */
export function gitDiffQuery(
  sessionId: string,
  path: string,
  staged: boolean,
  opts?: { full?: boolean },
): string {
  const qs = new URLSearchParams({ path, staged: staged ? '1' : '0' })
  if (opts?.full) qs.set('full', '1')
  return `${sessionGitBase(sessionId)}/diff?${qs.toString()}`
}

/** Fetch a single file's diff. Pass `enabled: false` to keep the hook
 *  inert until the caller (e.g. an accordion row) flips it on. The diff
 *  endpoint is comparatively expensive — one git invocation per file —
 *  so we don't even spend the request unless the user has expanded the
 *  row. */
export function useGitDiff(
  cwd: string | undefined,
  sessionId: string | undefined,
  path: string | undefined,
  staged: boolean,
  enabled: boolean,
): UseGitDiffReturn {
  const queryKey = `${sessionId ?? ''}|${cwd ?? ''}|${path ?? ''}|${staged}`
  const load = useCallback(
    (signal: AbortSignal) =>
      api.get<GitDiff>(gitDiffQuery(sessionId!, path!, staged), { signal }),
    [sessionId, path, staged],
  )
  const q = useGitQuery<GitDiff>({
    enabled: enabled && !!cwd && !!sessionId && !!path,
    queryKey,
    load,
  })
  return { data: q.data, loading: q.loading, error: q.error, refresh: q.refresh }
}

// ── useGitRangeDiff ───────────────────────────────────────────────────

export interface UseGitRangeDiffReturn extends BaseFetchState<GitRangeDiffResponse> {
  refresh: () => void
}

/** Fetch the per-file change list between two refs (`/git/diff-range`).
 *  Used by the Worktree-changes view to show what an isolated worktree
 *  branch did. Lazy via `enabled`, like useGitDiff — only fetched once
 *  the branch-range tab is actually opened. */
export function useGitRangeDiff(
  cwd: string | undefined,
  sessionId: string | undefined,
  from: string | undefined,
  to: string | undefined,
  mergeBase: boolean,
  enabled: boolean,
): UseGitRangeDiffReturn {
  const queryKey = `${sessionId ?? ''}|${cwd ?? ''}|${from ?? ''}|${to ?? ''}|${mergeBase}`
  const load = useCallback(
    (signal: AbortSignal) => {
      const qs = new URLSearchParams({
        from: from!, to: to!,
        ...(mergeBase ? { mode: 'mergeBase' } : {}),
      })
      return api.get<GitRangeDiffResponse>(`${sessionGitBase(sessionId!)}/diff-range?${qs.toString()}`, { signal })
    },
    [sessionId, from, to, mergeBase],
  )
  const q = useGitQuery<GitRangeDiffResponse>({
    enabled: enabled && !!cwd && !!sessionId && !!from && !!to,
    queryKey,
    load,
  })
  return { data: q.data, loading: q.loading, error: q.error, refresh: q.refresh }
}

export interface UseGitRangeDiffFileReturn extends BaseFetchState<GitDiff> {
  refresh: () => void
}

/** URL for `/sessions/:id/git/diff-range-file`. Same contract as
 *  `gitDiffQuery`, for the Worktree-changes rows. */
export function gitRangeDiffFileQuery(
  sessionId: string,
  from: string,
  to: string,
  mergeBase: boolean,
  path: string,
  opts?: { full?: boolean },
): string {
  const qs = new URLSearchParams({ from, to, path, ...(mergeBase ? { mode: 'mergeBase' } : {}) })
  if (opts?.full) qs.set('full', '1')
  return `${sessionGitBase(sessionId)}/diff-range-file?${qs.toString()}`
}

/** Fetch ONE file's unified diff across a ref range, lazily on row expand.
 *  Mirrors useGitDiff but with `from`/`to` refs instead of staged/unstaged. */
export function useGitRangeDiffFile(
  cwd: string | undefined,
  sessionId: string | undefined,
  from: string | undefined,
  to: string | undefined,
  mergeBase: boolean,
  path: string | undefined,
  enabled: boolean,
): UseGitRangeDiffFileReturn {
  const queryKey = `${sessionId ?? ''}|${cwd ?? ''}|${from ?? ''}|${to ?? ''}|${mergeBase}|${path ?? ''}`
  const load = useCallback(
    (signal: AbortSignal) =>
      api.get<GitDiff>(gitRangeDiffFileQuery(sessionId!, from!, to!, mergeBase, path!), { signal }),
    [sessionId, from, to, mergeBase, path],
  )
  const q = useGitQuery<GitDiff>({
    enabled: enabled && !!cwd && !!sessionId && !!from && !!to && !!path,
    queryKey,
    load,
  })
  return { data: q.data, loading: q.loading, error: q.error, refresh: q.refresh }
}

// ── useGitLog ─────────────────────────────────────────────────────────

export interface UseGitLogReturn extends BaseFetchState<GitCommit[]> {
  refresh: () => void
}

/** Fetch the most recent N commits. Like useGitDiff, the lazy `enabled`
 *  flag exists so we don't spend a `git log` call unless the user has
 *  the Recent commits section open. */
export function useGitLog(
  cwd: string | undefined,
  sessionId: string | undefined,
  limit: number,
  enabled: boolean,
): UseGitLogReturn {
  const queryKey = `${sessionId ?? ''}|${cwd ?? ''}|${limit}`
  const load = useCallback(
    (signal: AbortSignal) =>
      api
        .get<{ commits: GitCommit[] }>(
          `${sessionGitBase(sessionId!)}/log?limit=${limit}`,
          { signal },
        )
        .then((res) => res.commits),
    [sessionId, limit],
  )
  const q = useGitQuery<GitCommit[]>({
    enabled: enabled && !!cwd && !!sessionId,
    queryKey,
    load,
  })
  return { data: q.data, loading: q.loading, error: q.error, refresh: q.refresh }
}

// ── Commit detail (per-commit file list + per-file diff) ─────────────

export interface UseGitCommitFilesReturn extends BaseFetchState<GitCommitResponse> {
  refresh: () => void
}

/** Fetch one commit plus the files it changed (`/git/commit`). Lazy via
 *  `enabled`, like useGitDiff — only fetched once the caller actually
 *  wants the commit's detail (e.g. a log row is expanded). */
export function useGitCommitFiles(
  cwd: string | undefined,
  sessionId: string | undefined,
  hash: string | undefined,
  enabled: boolean,
): UseGitCommitFilesReturn {
  const queryKey = `${sessionId ?? ''}|${cwd ?? ''}|${hash ?? ''}`
  const load = useCallback(
    (signal: AbortSignal) => {
      const qs = new URLSearchParams({ hash: hash! })
      return api.get<GitCommitResponse>(`${sessionGitBase(sessionId!)}/commit?${qs.toString()}`, { signal })
    },
    [sessionId, hash],
  )
  const q = useGitQuery<GitCommitResponse>({
    enabled: enabled && !!cwd && !!sessionId && !!hash,
    queryKey,
    load,
  })
  return { data: q.data, loading: q.loading, error: q.error, refresh: q.refresh }
}

export interface UseGitCommitDiffFileReturn extends BaseFetchState<GitDiff> {
  refresh: () => void
}

/** URL for `/sessions/:id/git/commit-file`. Same contract as
 *  `gitDiffQuery`, for a commit's file rows (plus the FullDiffViewer
 *  escape hatch via `full: true`). */
export function gitCommitDiffFileQuery(
  sessionId: string,
  hash: string,
  path: string,
  opts?: { full?: boolean },
): string {
  const qs = new URLSearchParams({ hash, path })
  if (opts?.full) qs.set('full', '1')
  return `${sessionGitBase(sessionId)}/commit-file?${qs.toString()}`
}

/** Fetch ONE file's unified diff for a commit, lazily on row expand.
 *  Mirrors useGitRangeDiffFile but with `hash` instead of a from/to range. */
export function useGitCommitDiffFile(
  cwd: string | undefined,
  sessionId: string | undefined,
  hash: string | undefined,
  path: string | undefined,
  enabled: boolean,
): UseGitCommitDiffFileReturn {
  const queryKey = `${sessionId ?? ''}|${cwd ?? ''}|${hash ?? ''}|${path ?? ''}`
  const load = useCallback(
    (signal: AbortSignal) =>
      api.get<GitDiff>(gitCommitDiffFileQuery(sessionId!, hash!, path!), { signal }),
    [sessionId, hash, path],
  )
  const q = useGitQuery<GitDiff>({
    enabled: enabled && !!cwd && !!sessionId && !!hash && !!path,
    queryKey,
    load,
  })
  return { data: q.data, loading: q.loading, error: q.error, refresh: q.refresh }
}

/** `useGitCommitFiles` with a caller-owned cache. `cache` maps hash →
 *  response so collapsing an accordion row (or unmounting) and
 *  re-expanding never refetches a commit we already have. The fetch is
 *  skipped entirely on a cache hit; the write-through happens once the
 *  inner hook yields data that belongs to `hash` (skipped if a
 *  concurrent writer won the race). While `hash` is undefined nothing is
 *  fetched and all fields are null. */
export function useCachedCommitFiles(
  cwd: string | undefined,
  sessionId: string | undefined,
  hash: string | undefined,
  expanded: boolean,
  cache: Map<string, GitCommitResponse>,
): BaseFetchState<GitCommitResponse> {
  const enabled = expanded && hash !== undefined && !cache.has(hash)
  const inner = useGitCommitFiles(cwd, sessionId, hash, enabled)
  // Write-through, attributed by content: cache `hash` only when the
  // response's own commit.hash is that hash or an abbreviation of it (git
  // abbreviations are prefixes of the full SHA). Attribution must not
  // rely on timing — a fetch started for a previous hash can deliver its
  // response into a render where `hash` has already moved on (its .then
  // landing in the same batch as the switch, or before the abort cleanup
  // flushes), and that response must not be written under the new key.
  // Symbolic refs ('HEAD', branch names) never prefix-match a SHA, so
  // they are never cached — the safe direction, since a ref can move.
  useEffect(() => {
    if (hash === undefined || !inner.data) return
    const fetchedHash = inner.data.commit.hash
    if (fetchedHash !== hash && !fetchedHash.startsWith(hash)) return
    if (!cache.has(hash)) cache.set(hash, inner.data)
  }, [inner.data, hash, cache])
  if (hash === undefined) {
    return { data: null, loading: false, error: null }
  }
  return {
    data: cache.get(hash) ?? inner.data,
    loading: cache.has(hash) ? false : inner.loading,
    error: cache.has(hash) ? null : inner.error,
  }
}

// ── Branches & stashes ────────────────────────────────────────────────
//
// Both hooks are git-snapshot sinks: they fetch once on enable via the
// cwd-scoped read routes, then apply incoming `git-snapshot` WS frames
// directly (no guard — branches/stashes only run inside GitPanel where
// hook cwd == session cwd, and the server only fans out same-group
// frames).

export interface UseGitBranchesReturn extends BaseFetchState<GitBranch[]> {
  refresh: () => void
}

export function useGitBranches(
  cwd: string | undefined,
  sessionId: string | undefined,
  enabled: boolean,
): UseGitBranchesReturn {
  const queryKey = `${sessionId ?? ''}|${cwd ?? ''}`
  const load = useCallback(
    (signal: AbortSignal) =>
      api
        .get<{ branches: GitBranch[] }>(`${sessionGitBase(sessionId!)}/branches`, { signal })
        .then((res) => res.branches),
    [sessionId],
  )
  const q = useGitQuery<GitBranch[]>({
    enabled: enabled && !!cwd && !!sessionId,
    queryKey,
    load,
  })

  // No guard: branches/stashes only run inside GitPanel where hook cwd ==
  // session cwd, and the server only fans out same-group frames. HTTP
  // success adopts the new reference unconditionally (no equalOnLoad); WS
  // frames use JSON equality so a structurally identical snapshot retains
  // the reference and avoids a render cascade.
  useGitSnapshotListener(sessionId, enabled, (frame) => {
    q.applyExternal(frame.branches, {
      equal: (prev, next) => JSON.stringify(prev) === JSON.stringify(next),
    })
  })

  return { data: q.data, loading: q.loading, error: q.error, refresh: q.refresh }
}

export interface UseGitStashesReturn extends BaseFetchState<GitStashEntry[]> {
  refresh: () => void
}

export function useGitStashes(
  cwd: string | undefined,
  sessionId: string | undefined,
  enabled: boolean,
): UseGitStashesReturn {
  const queryKey = `${sessionId ?? ''}|${cwd ?? ''}`
  const load = useCallback(
    (signal: AbortSignal) =>
      api
        .get<{ stashes: GitStashEntry[] }>(`${sessionGitBase(sessionId!)}/stashes`, { signal })
        .then((res) => res.stashes),
    [sessionId],
  )
  const q = useGitQuery<GitStashEntry[]>({
    enabled: enabled && !!cwd && !!sessionId,
    queryKey,
    load,
  })

  // No guard: branches/stashes only run inside GitPanel where hook cwd ==
  // session cwd, and the server only fans out same-group frames. HTTP
  // success adopts the new reference unconditionally (no equalOnLoad); WS
  // frames use JSON equality so a structurally identical snapshot retains
  // the reference and avoids a render cascade.
  useGitSnapshotListener(sessionId, enabled, (frame) => {
    q.applyExternal(frame.stashes, {
      equal: (prev, next) => JSON.stringify(prev) === JSON.stringify(next),
    })
  })

  return { data: q.data, loading: q.loading, error: q.error, refresh: q.refresh }
}

