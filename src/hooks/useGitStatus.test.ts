import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import type { WsGitSnapshot } from '../../shared/ws-protocol.js'
import type {
  GitDiff,
  GitRangeDiffResponse,
  GitStatus,
  GitStatusResponse,
} from '../../shared/git-types.js'

const mockGet = vi.fn()
vi.mock('./useApi', () => ({
  api: { get: (...args: unknown[]) => mockGet(...args), post: vi.fn() },
}))

// WS hub mock: capture the session listener so tests can emit frames.
let sessionListener: ((frame: unknown) => void) | null = null
const subscribe = vi.fn(() => () => {})
vi.mock('./useWsHub', () => ({
  useWsHub: () => ({
    subscribe,
    addSessionListener: (_id: string, fn: (frame: unknown) => void) => {
      sessionListener = fn
      return () => { sessionListener = null }
    },
  }),
}))

import {
  useGitStatus,
  useGitDiff,
  useGitRangeDiff,
  useGitRangeDiffFile,
  gitDiffQuery,
  gitRangeDiffFileQuery,
  gitCommitDiffFileQuery,
} from './useGitStatus'

function makeStatus(repoRoot = '/repo'): GitStatusResponse {
  return {
    isRepo: true, repoRoot, branch: 'main', detached: false, ahead: 0, behind: 0,
    upstream: null, state: 'clean', linkedWorktrees: [], staged: [], unstaged: [], untracked: [],
  }
}

function makeFrame(repoRoot = '/repo', cwd = '/repo'): WsGitSnapshot {
  return {
    kind: 'git-snapshot', sessionId: 's1', cwd, repoRoot,
    status: makeStatus(repoRoot), branches: [{ name: 'main', current: true, upstream: null }], stashes: [],
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  sessionListener = null
  mockGet.mockResolvedValue(makeStatus())
})
afterEach(() => vi.restoreAllMocks())

describe('useGitStatus', () => {
  it('fetches once on mount, then applies git-snapshot frames with zero refetch', async () => {
    const { result } = renderHook(() => useGitStatus('/repo', 's1'))
    await waitFor(() => expect(result.current.data?.isRepo).toBe(true))
    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(mockGet).toHaveBeenCalledWith('/sessions/s1/git/status', expect.anything())

    const next = makeFrame()
    ;(next.status as { branch: string }).branch = 'dev'
    act(() => { sessionListener?.(next) })
    await waitFor(() => expect((result.current.data as GitStatus).branch).toBe('dev'))
    expect(mockGet).toHaveBeenCalledTimes(1) // zero refetch
  })

  it('drops frames whose repoRoot mismatches once repo data is authoritative', async () => {
    const { result } = renderHook(() => useGitStatus('/repo', 's1'))
    await waitFor(() => expect(result.current.data?.isRepo).toBe(true))
    act(() => { sessionListener?.(makeFrame('/elsewhere')) })
    await new Promise((r) => setTimeout(r, 10))
    expect((result.current.data as GitStatus).repoRoot).toBe('/repo') // not overwritten
  })

  it('pre-first-fetch: applies only when frame cwd or repoRoot matches', async () => {
    let resolveGet: (v: GitStatusResponse) => void = () => {}
    mockGet.mockReturnValue(new Promise((r) => { resolveGet = r }))
    const { result } = renderHook(() => useGitStatus('/repo', 's1'))
    // Frame arrives before mount fetch completes: cwd mismatch -> dropped
    act(() => { sessionListener?.(makeFrame('/other', '/other')) })
    await new Promise((r) => setTimeout(r, 10))
    expect(result.current.data).toBeNull()
    // Matching frame -> applied
    act(() => { sessionListener?.(makeFrame('/repo', '/repo')) })
    await waitFor(() => expect(result.current.data?.isRepo).toBe(true))
    resolveGet(makeStatus())
  })

  it('manual refresh still hits HTTP', async () => {
    const { result } = renderHook(() => useGitStatus('/repo', 's1'))
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1))
    act(() => { result.current.refresh() })
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2))
  })

  it('does nothing without cwd or when disabled', async () => {
    renderHook(() => useGitStatus(undefined, 's1'))
    renderHook(() => useGitStatus('/repo', 's1', { enabled: false }))
    await new Promise((r) => setTimeout(r, 10))
    expect(mockGet).not.toHaveBeenCalled()
  })

  // ── Behavior change: disabled mid-flight must clear loading ──────
  //
  // The old hand-rolled effect's disabled path set data/error to null but
  // did NOT call setLoading(false), so loading lingered after a mid-flight
  // disable. The unified core contract requires loading=false.

  it('disabled mid-flight: loading clears, data null, late response no-op', async () => {
    let resolveGet!: (v: GitStatusResponse) => void
    mockGet.mockReturnValue(new Promise<GitStatusResponse>((r) => { resolveGet = r }))
    const { result, rerender } = renderHook(
      ({ e }) => useGitStatus('/repo', 's1', { enabled: e }),
      { initialProps: { e: true } },
    )
    await waitFor(() => expect(result.current.loading).toBe(true))
    rerender({ e: false })
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
    expect(result.current.error).toBeNull()
    await act(async () => { resolveGet(makeStatus()); await Promise.resolve() })
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  // ── Characterization: HTTP + WS sameStatus reference retention ───
  //
  // sameStatus (JSON.stringify compare) is applied on both the HTTP success
  // path (equalOnLoad) and the WS accept path (equal) so a structurally
  // identical snapshot doesn't cascade a render through GitPanel + DiffView.

  it('HTTP refresh with same content retains data reference (sameStatus)', async () => {
    mockGet.mockResolvedValue(makeStatus())
    const { result } = renderHook(() => useGitStatus('/repo', 's1'))
    await waitFor(() => expect(result.current.data?.isRepo).toBe(true))
    const firstRef = result.current.data
    act(() => result.current.refresh())
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.data).toBe(firstRef))
  })

  it('WS frame with same status content retains data reference', async () => {
    mockGet.mockResolvedValue(makeStatus())
    const { result } = renderHook(() => useGitStatus('/repo', 's1'))
    await waitFor(() => expect(result.current.data?.isRepo).toBe(true))
    const firstRef = result.current.data
    act(() => { sessionListener?.(makeFrame('/repo', '/repo')) })
    expect(result.current.data).toBe(firstRef)
  })

  // ── Behavior change: rejected frame is a full no-op ──────────────
  //
  // On the old impl the WS listener unconditionally called setLoading(false)
  // and setError(null) AFTER the setData guard — so a rejected frame still
  // cleared loading/error (a "half no-op"). The unified core's accept guard
  // makes the entire event a no-op: data/loading/error/token all unchanged,
  // the in-flight HTTP is NOT aborted, and it can still complete normally.

  it('rejected pre-authoritative frame: data/loading/error unchanged, HTTP completes', async () => {
    let resolveGet!: (v: GitStatusResponse) => void
    mockGet.mockReturnValue(new Promise<GitStatusResponse>((r) => { resolveGet = r }))
    const { result } = renderHook(() => useGitStatus('/repo', 's1'))
    await waitFor(() => expect(result.current.loading).toBe(true))
    // Mismatched frame while pre-authoritative (prev is null): both cwd and
    // repoRoot differ from the hook's cwd '/repo' → accept guard rejects.
    act(() => { sessionListener?.(makeFrame('/other', '/other')) })
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(true)
    expect(result.current.error).toBeNull()
    // HTTP completes normally after a rejected external update.
    await act(async () => { resolveGet(makeStatus()); await Promise.resolve() })
    expect(result.current.data?.isRepo).toBe(true)
    expect(result.current.loading).toBe(false)
  })

  // ── Behavior change: accepted snapshot survives stale HTTP ───────
  //
  // On the old impl the WS listener did not abort the in-flight HTTP, so a
  // late HTTP response could overwrite the accepted snapshot. The core's
  // external token invalidates the old HTTP before the abort effect runs,
  // so even if the response lands between commit and abort it's discarded.

  it('accepted snapshot: stale HTTP cannot overwrite, zero extra GET', async () => {
    let resolveGet!: (v: GitStatusResponse) => void
    mockGet.mockReturnValue(new Promise<GitStatusResponse>((r) => { resolveGet = r }))
    const { result } = renderHook(() => useGitStatus('/repo', 's1'))
    await waitFor(() => expect(result.current.loading).toBe(true))
    expect(mockGet).toHaveBeenCalledTimes(1)
    // Frame arrives and is accepted (cwd matches) → snapshot adopted.
    const snap = makeFrame('/repo', '/repo')
    ;(snap.status as { branch: string }).branch = 'dev'
    act(() => { sessionListener?.(snap) })
    expect((result.current.data as GitStatus).branch).toBe('dev')
    expect(result.current.loading).toBe(false)
    // Stale HTTP resolves → must not overwrite the snapshot.
    await act(async () => { resolveGet(makeStatus()); await Promise.resolve() })
    expect((result.current.data as GitStatus).branch).toBe('dev')
    expect(mockGet).toHaveBeenCalledTimes(1) // zero extra GET
  })

  it('does not expose applyExternal', () => {
    const { result } = renderHook(() => useGitStatus('/repo', 's1'))
    expect('applyExternal' in result.current).toBe(false)
  })
})

describe('useGitDiff', () => {
  const diffPayload: GitDiff = {
    path: 'src/x.ts', staged: false, truncated: false, totalLines: 2,
    text: '@@ -1 +1 @@\n-x\n+y\n', isBinary: false,
  }

  it('fetches /git/diff with cwd/path/staged=0', async () => {
    mockGet.mockResolvedValue(diffPayload)
    const { result } = renderHook(() => useGitDiff('/repo', 's1', 'src/x.ts', false, true))
    await waitFor(() => expect(result.current.data).toEqual(diffPayload))
    expect(mockGet).toHaveBeenCalledWith(
      '/sessions/s1/git/diff?path=src%2Fx.ts&staged=0', expect.anything(),
    )
  })

  it('staged=true sends staged=1', async () => {
    mockGet.mockResolvedValue({ ...diffPayload, staged: true })
    renderHook(() => useGitDiff('/repo', 's1', 'src/x.ts', true, true))
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith(
      '/sessions/s1/git/diff?path=src%2Fx.ts&staged=1', expect.anything(),
    ))
  })

  it('disabled from start: no fetch, {data:null, loading:false, error:null}', () => {
    const { result } = renderHook(() => useGitDiff('/repo', 's1', 'src/x.ts', false, false))
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
    expect(result.current.error).toBeNull()
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('disabled mid-flight: loading clears and late response is a no-op', async () => {
    // Catches the lingering-loading bug: the old disabled path did NOT
    // call setLoading(false), so loading stayed true after a mid-flight
    // disable. The unified contract requires loading=false.
    let resolveGet!: (v: GitDiff) => void
    mockGet.mockReturnValue(new Promise<GitDiff>((r) => { resolveGet = r }))
    const { result, rerender } = renderHook(
      ({ e }) => useGitDiff('/repo', 's1', 'src/x.ts', false, e),
      { initialProps: { e: true } },
    )
    await waitFor(() => expect(result.current.loading).toBe(true))
    rerender({ e: false })
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
    expect(result.current.error).toBeNull()
    await act(async () => { resolveGet(diffPayload); await Promise.resolve() })
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  it('path change retains old data while the new path loads', async () => {
    mockGet.mockResolvedValue(diffPayload)
    const { result, rerender } = renderHook(
      ({ p }) => useGitDiff('/repo', 's1', p, false, true),
      { initialProps: { p: 'src/x.ts' } },
    )
    await waitFor(() => expect(result.current.data).toEqual(diffPayload))
    const diffB = { ...diffPayload, path: 'src/y.ts', text: '@@ -1 +1 @@\n-a\n+b\n' }
    mockGet.mockResolvedValue(diffB)
    rerender({ p: 'src/y.ts' })
    expect(result.current.data).toEqual(diffPayload)
    expect(mockGet).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(result.current.data).toEqual(diffB))
  })

  it('refresh retains old data and bumps request count', async () => {
    mockGet.mockResolvedValue(diffPayload)
    const { result } = renderHook(() => useGitDiff('/repo', 's1', 'src/x.ts', false, true))
    await waitFor(() => expect(result.current.data).toEqual(diffPayload))
    act(() => result.current.refresh())
    expect(result.current.data).toEqual(diffPayload)
    expect(mockGet).toHaveBeenCalledTimes(2)
  })

  it('failure sets error, clears data and loading', async () => {
    mockGet.mockRejectedValue(new Error('diff boom'))
    const { result } = renderHook(() => useGitDiff('/repo', 's1', 'src/x.ts', false, true))
    await waitFor(() => expect(result.current.error).toBe('diff boom'))
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  it('does not expose applyExternal', () => {
    const { result } = renderHook(() => useGitDiff('/repo', 's1', 'src/x.ts', false, false))
    expect('applyExternal' in result.current).toBe(false)
  })
})

describe('useGitRangeDiff', () => {
  const rangePayload: GitRangeDiffResponse = {
    from: 'main', to: 'feature', files: [],
  }

  it('fetches /git/diff-range with cwd/from/to', async () => {
    mockGet.mockResolvedValue(rangePayload)
    const { result } = renderHook(() => useGitRangeDiff('/repo', 's1', 'main', 'feature', false, true))
    await waitFor(() => expect(result.current.data).toEqual(rangePayload))
    expect(mockGet).toHaveBeenCalledWith(
      '/sessions/s1/git/diff-range?from=main&to=feature', expect.anything(),
    )
  })

  it('mergeBase=true adds mode=mergeBase', async () => {
    mockGet.mockResolvedValue(rangePayload)
    renderHook(() => useGitRangeDiff('/repo', 's1', 'main', 'feature', true, true))
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith(
      '/sessions/s1/git/diff-range?from=main&to=feature&mode=mergeBase', expect.anything(),
    ))
  })

  it('disabled from start: no fetch, all null/false', () => {
    const { result } = renderHook(() => useGitRangeDiff('/repo', 's1', 'main', 'feature', false, false))
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
    expect(result.current.error).toBeNull()
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('disabled mid-flight: loading clears and late response is a no-op', async () => {
    let resolveGet!: (v: GitRangeDiffResponse) => void
    mockGet.mockReturnValue(new Promise<GitRangeDiffResponse>((r) => { resolveGet = r }))
    const { result, rerender } = renderHook(
      ({ e }) => useGitRangeDiff('/repo', 's1', 'main', 'feature', false, e),
      { initialProps: { e: true } },
    )
    await waitFor(() => expect(result.current.loading).toBe(true))
    rerender({ e: false })
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
    expect(result.current.error).toBeNull()
    await act(async () => { resolveGet(rangePayload); await Promise.resolve() })
    expect(result.current.data).toBeNull()
  })

  it('from/to change retains old data while the new range loads', async () => {
    mockGet.mockResolvedValue(rangePayload)
    const { result, rerender } = renderHook(
      ({ f }) => useGitRangeDiff('/repo', 's1', f, 'feature', false, true),
      { initialProps: { f: 'main' } },
    )
    await waitFor(() => expect(result.current.data).toEqual(rangePayload))
    const rangeB = { ...rangePayload, from: 'dev' }
    mockGet.mockResolvedValue(rangeB)
    rerender({ f: 'dev' })
    expect(result.current.data).toEqual(rangePayload)
    expect(mockGet).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(result.current.data).toEqual(rangeB))
  })

  it('refresh retains old data and bumps request count', async () => {
    mockGet.mockResolvedValue(rangePayload)
    const { result } = renderHook(() => useGitRangeDiff('/repo', 's1', 'main', 'feature', false, true))
    await waitFor(() => expect(result.current.data).toEqual(rangePayload))
    act(() => result.current.refresh())
    expect(result.current.data).toEqual(rangePayload)
    expect(mockGet).toHaveBeenCalledTimes(2)
  })

  it('failure sets error, clears data and loading', async () => {
    mockGet.mockRejectedValue(new Error('range boom'))
    const { result } = renderHook(() => useGitRangeDiff('/repo', 's1', 'main', 'feature', false, true))
    await waitFor(() => expect(result.current.error).toBe('range boom'))
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  it('does not expose applyExternal', () => {
    const { result } = renderHook(() => useGitRangeDiff('/repo', 's1', 'main', 'feature', false, false))
    expect('applyExternal' in result.current).toBe(false)
  })
})

describe('useGitRangeDiffFile', () => {
  const diffPayload: GitDiff = {
    path: 'src/x.ts', staged: false, truncated: false, totalLines: 2,
    text: '@@ -1 +1 @@\n-x\n+y\n', isBinary: false,
  }

  it('fetches /git/diff-range-file with cwd/from/to/path', async () => {
    mockGet.mockResolvedValue(diffPayload)
    const { result } = renderHook(() =>
      useGitRangeDiffFile('/repo', 's1', 'main', 'feature', false, 'src/x.ts', true),
    )
    await waitFor(() => expect(result.current.data).toEqual(diffPayload))
    expect(mockGet).toHaveBeenCalledWith(
      '/sessions/s1/git/diff-range-file?from=main&to=feature&path=src%2Fx.ts', expect.anything(),
    )
  })

  it('mergeBase=true adds mode=mergeBase', async () => {
    mockGet.mockResolvedValue(diffPayload)
    renderHook(() => useGitRangeDiffFile('/repo', 's1', 'main', 'feature', true, 'src/x.ts', true))
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith(
      '/sessions/s1/git/diff-range-file?from=main&to=feature&path=src%2Fx.ts&mode=mergeBase',
      expect.anything(),
    ))
  })

  it('disabled from start: no fetch, all null/false', () => {
    const { result } = renderHook(() =>
      useGitRangeDiffFile('/repo', 's1', 'main', 'feature', false, 'src/x.ts', false),
    )
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
    expect(result.current.error).toBeNull()
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('disabled mid-flight: loading clears and late response is a no-op', async () => {
    let resolveGet!: (v: GitDiff) => void
    mockGet.mockReturnValue(new Promise<GitDiff>((r) => { resolveGet = r }))
    const { result, rerender } = renderHook(
      ({ e }) => useGitRangeDiffFile('/repo', 's1', 'main', 'feature', false, 'src/x.ts', e),
      { initialProps: { e: true } },
    )
    await waitFor(() => expect(result.current.loading).toBe(true))
    rerender({ e: false })
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
    expect(result.current.error).toBeNull()
    await act(async () => { resolveGet(diffPayload); await Promise.resolve() })
    expect(result.current.data).toBeNull()
  })

  it('path change retains old data while the new file loads', async () => {
    mockGet.mockResolvedValue(diffPayload)
    const { result, rerender } = renderHook(
      ({ p }) => useGitRangeDiffFile('/repo', 's1', 'main', 'feature', false, p, true),
      { initialProps: { p: 'src/x.ts' } },
    )
    await waitFor(() => expect(result.current.data).toEqual(diffPayload))
    const diffB = { ...diffPayload, path: 'src/y.ts', text: '@@ -1 +1 @@\n-a\n+b\n' }
    mockGet.mockResolvedValue(diffB)
    rerender({ p: 'src/y.ts' })
    expect(result.current.data).toEqual(diffPayload)
    expect(mockGet).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(result.current.data).toEqual(diffB))
  })

  it('refresh retains old data and bumps request count', async () => {
    mockGet.mockResolvedValue(diffPayload)
    const { result } = renderHook(() =>
      useGitRangeDiffFile('/repo', 's1', 'main', 'feature', false, 'src/x.ts', true),
    )
    await waitFor(() => expect(result.current.data).toEqual(diffPayload))
    act(() => result.current.refresh())
    expect(result.current.data).toEqual(diffPayload)
    expect(mockGet).toHaveBeenCalledTimes(2)
  })

  it('failure sets error, clears data and loading', async () => {
    mockGet.mockRejectedValue(new Error('range-file boom'))
    const { result } = renderHook(() =>
      useGitRangeDiffFile('/repo', 's1', 'main', 'feature', false, 'src/x.ts', true),
    )
    await waitFor(() => expect(result.current.error).toBe('range-file boom'))
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  it('does not expose applyExternal', () => {
    const { result } = renderHook(() =>
      useGitRangeDiffFile('/repo', 's1', 'main', 'feature', false, 'src/x.ts', false),
    )
    expect('applyExternal' in result.current).toBe(false)
  })
})

describe('gitDiffQuery', () => {
  it('builds the query string, including full=1', () => {
    expect(gitDiffQuery('s1', 'src/x.ts', false))
      .toBe('/sessions/s1/git/diff?path=src%2Fx.ts&staged=0')
    expect(gitDiffQuery('s1', 'src/x.ts', true, { full: true })).toContain('full=1')
  })
})

describe('gitRangeDiffFileQuery', () => {
  it('builds the query string, including full=1', () => {
    expect(gitRangeDiffFileQuery('s1', 'main', 'feature', false, 'src/x.ts'))
      .toBe('/sessions/s1/git/diff-range-file?from=main&to=feature&path=src%2Fx.ts')
    expect(gitRangeDiffFileQuery('s1', 'main', 'feature', true, 'src/x.ts', { full: true })).toContain('full=1')
  })
})

describe('gitCommitDiffFileQuery', () => {
  it('builds the query string, including full=1', () => {
    expect(gitCommitDiffFileQuery('s1', 'a'.repeat(40), 'src/x.ts'))
      .toBe(`/sessions/s1/git/commit-file?hash=${'a'.repeat(40)}&path=src%2Fx.ts`)
    expect(gitCommitDiffFileQuery('s1', 'a'.repeat(40), 'src/x.ts', { full: true })).toContain('full=1')
  })
})
