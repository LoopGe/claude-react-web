// React hooks for the session-scoped `/api/sessions/:id/git/*` surface.
//
// Reads are bound to a session, never to an arbitrary cwd. `cwd` remains a
// caller-side gate (no workspace → no request) and a repo-root guard for
// pushed snapshots; it is never sent to the server.
//
// Two families remain: `useGitStatus` (a **git-snapshot sink** — the server
// pushes complete `WsGitSnapshot` frames fanned out by repo group; the hook
// fetches once on mount for ground truth, then applies frames directly with
// zero refetch, and `refresh()` still hits HTTP) and the diff / range-diff /
// range-diff-file reads (no WS channel; callers invoke their `refresh()`
// imperatively when they want a re-fetch). The branches / stashes / log /
// commit-detail hooks were the core panel's data layer — the git-panel plugin
// owns that UI and its own client, so they were retired in Phase H.
//
// Each hook owns an AbortController so a fast cwd switch / unmount
// doesn't leave a stale response in flight that resolves into an
// unmounted setter.

import { useCallback, useEffect, useRef } from 'react'
import { api } from './useApi'
import { useGitQuery } from './useGitQuery'
import { useWsHub } from './useWsHub'
import type {
  GitDiff,
  GitRangeDiffResponse,
  GitStatusResponse,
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
