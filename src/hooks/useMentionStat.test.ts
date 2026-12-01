// Tests for useMentionStatValue — the session-level mention-existence
// coalescer behind the mention file cards.
//
// The fetch stub sits at globalThis.fetch, so the REAL useApi → transport →
// fetch path runs: api.post builds the RequestInit, transport/web.ts adds the
// /api prefix, sniffs res.headers.get('content-type') before res.json(), and
// checks res.ok. A plain { ok, json } object would fail the headers sniff —
// the stub mirrors what webRequest actually consumes (see useApi.test.ts's
// mockFetch for the same shape).
//
// The hub mock keeps the useGitStatus.ts:47-68 listener shape: subscribe +
// addSessionListener return cleanups; the captured callback is fired directly
// to deliver a `git-snapshot` frame.

import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useMentionStatValue } from './useMentionStat'

// The hub object is a STABLE identity (built once), mirroring the real
// useWsHub contract (useWsHub.ts:597 memoizes exactly so status flips don't
// change the hub's identity and churn subscribers).
const hubState = vi.hoisted(() => {
  const listeners = new Map<string, (frame: { kind: string }) => void>()
  const hub = {
    subscribe: () => () => {},
    addSessionListener: (id: string, cb: (frame: { kind: string }) => void) => {
      listeners.set(id, cb)
      return () => listeners.delete(id)
    },
  }
  return { listeners, hub }
})
// Mirrors the real module's primary export shape (both accessors; the hook
// consumes useOptionalWsHub).
vi.mock('./useWsHub', () => ({
  useOptionalWsHub: () => hubState.hub,
  useWsHub: () => hubState.hub,
}))

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
  }
}

/** Default transport: echo every requested path as { exists: true, isDir: false }. */
function makeFetchMock() {
  return vi.fn((_url: string, init?: RequestInit): Promise<unknown> => {
    const { paths } = JSON.parse(String(init?.body)) as { paths: string[] }
    return Promise.resolve(
      jsonResponse({ stats: paths.map((p) => ({ path: p, exists: true, isDir: false })) }),
    )
  })
}

let fetchMock: ReturnType<typeof makeFetchMock>

/** Advance the fake clock past the 50 ms debounce window, flushing both the
 *  timer and the promise chain it starts (repo idiom: act + async advance). */
async function tick(ms = 60) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

function fireGitSnapshot(sessionId = 's1') {
  act(() => {
    hubState.listeners.get(sessionId)?.({ kind: 'git-snapshot' })
  })
}

function sentPaths(callIndex: number): string[] {
  const [, init] = fetchMock.mock.calls[callIndex] as [string, RequestInit]
  return (JSON.parse(String(init.body)) as { paths: string[] }).paths
}

beforeEach(() => {
  vi.useFakeTimers()
  hubState.listeners.clear()
  fetchMock = makeFetchMock()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('useMentionStatValue', () => {
  it('batches paths requested in one 50 ms window into ONE POST', async () => {
    const { result } = renderHook(() => useMentionStatValue('s1'))
    act(() => {
      result.current.request(['a.md'])
      result.current.request(['b.txt'])
    })
    await tick()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/api/sessions/s1/mention-stat')
    expect(init.method).toBe('POST')
    expect(sentPaths(0)).toEqual(['a.md', 'b.txt'])
  })

  it('re-requesting a known path fires no fetch', async () => {
    const { result } = renderHook(() => useMentionStatValue('s1'))
    act(() => result.current.request(['a.md']))
    await tick()
    expect(result.current.stats.get('a.md')).toEqual({ exists: true, isDir: false })

    const before = fetchMock.mock.calls.length
    act(() => result.current.request(['a.md']))
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(before)
    expect(result.current.stats.get('a.md')).toEqual({ exists: true, isDir: false })
  })

  it('in-flight paths coalesce — a second request while a batch is pending adds no duplicate', async () => {
    fetchMock.mockImplementationOnce(() => new Promise(() => {})) // holds, never resolves
    const { result } = renderHook(() => useMentionStatValue('s1'))
    act(() => result.current.request(['a.md']))
    await tick() // flush fires; the batch is in flight (result never lands)

    act(() => result.current.request(['a.md']))
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sentPaths(0)).toEqual(['a.md'])
  })

  it('failed POST parks its paths until invalidation or a fresh mount', async () => {
    fetchMock.mockRejectedValueOnce(new Error('down'))
    const { result, unmount } = renderHook(() => useMentionStatValue('s1'))
    act(() => result.current.request(['a.md']))
    await tick() // rejection settles → path parked

    act(() => result.current.request(['a.md']))
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(1) // parked: no re-fetch loop

    // A fresh mount drops the per-instance parked set → fetch happens.
    unmount()
    const second = renderHook(() => useMentionStatValue('s1'))
    act(() => second.result.current.request(['a.md']))
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // git-snapshot invalidation clears the park on the live instance.
    fetchMock.mockRejectedValueOnce(new Error('down'))
    act(() => second.result.current.request(['b.md']))
    await tick()
    act(() => second.result.current.request(['b.md']))
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(3) // b.md parked, no retry

    fireGitSnapshot('s1')
    act(() => second.result.current.request(['b.md']))
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(4) // un-parked → fetched
  })

  it('git-snapshot frame clears the cache', async () => {
    const { result } = renderHook(() => useMentionStatValue('s1'))
    act(() => result.current.request(['a.md']))
    await tick()
    expect(result.current.stats.get('a.md')).toBeDefined()

    fireGitSnapshot()
    expect(result.current.stats.size).toBe(0)
  })

  it('git-snapshot fences an in-flight batch: stale rows discarded, the re-probe re-queues itself', async () => {
    let settle!: (v: unknown) => void
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve }))
    const { result } = renderHook(() => useMentionStatValue('s1'))
    act(() => result.current.request(['a.md']))
    await tick() // dispatched (generation N), response held open

    fireGitSnapshot() // invalidate mid-flight — a.md was deleted pre-snapshot
    expect(result.current.stats.size).toBe(0)

    // The stale (pre-deletion) response arrives AFTER the clear.
    await act(async () => { settle!(jsonResponse({ stats: [{ path: 'a.md', exists: true, isDir: false }] })) })
    expect(result.current.stats.size).toBe(0) // fenced: no stale resurrection

    // No manual request(), no remount, no rows: the fence branch re-queued the
    // batch and armed the debounce, so advancing time alone fires the
    // production re-probe. The FRESH answer (file gone → exists:false) lands.
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({ stats: [{ path: 'a.md', exists: false, isDir: false }] }),
    )
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(sentPaths(1)).toEqual(['a.md'])
    expect(result.current.stats.get('a.md')).toEqual({ exists: false, isDir: false })
  })

  it('a pre-snapshot batch failure does not park past the invalidation — it re-queues', async () => {
    let reject!: (e?: unknown) => void
    fetchMock.mockImplementationOnce(() => new Promise((_resolve, r) => { reject = r }))
    const { result } = renderHook(() => useMentionStatValue('s1'))
    act(() => result.current.request(['a.md']))
    await tick() // dispatched (generation N), request held open

    fireGitSnapshot() // invalidate while in flight
    await act(async () => { reject!(new Error('down')) }) // failure belongs to gen N

    // Not parked (the failure is fenced), and — without any manual request —
    // the fence branch re-queued it: advancing time alone fires the re-probe
    // at the fresh generation and the answer lands.
    expect(result.current.stats.size).toBe(0)
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(sentPaths(1)).toEqual(['a.md'])
    expect(result.current.stats.get('a.md')).toEqual({ exists: true, isDir: false })
  })

  it('result rows land keyed by the echoed path', async () => {
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({ stats: [{ path: 'a.md', exists: false, isDir: false }] }),
    )
    const { result } = renderHook(() => useMentionStatValue('s1'))
    act(() => result.current.request(['a.md']))
    await tick()
    expect(result.current.stats.get('a.md')).toEqual({ exists: false, isDir: false })
  })

  it('a >200-path wave splits into ≤200-path POSTs; nothing parks', async () => {
    const { result } = renderHook(() => useMentionStatValue('s1'))
    const paths = Array.from({ length: 210 }, (_, i) => `f${i}.md`)
    act(() => result.current.request(paths))
    await tick()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(sentPaths(0)).toHaveLength(200)
    expect(sentPaths(1)).toHaveLength(10)
    // Both chunks merge (sequential .then's read the statsRef mirror, so the
    // second never clobbers the first).
    expect(result.current.stats.size).toBe(210)
    // Nothing parked: re-requesting the whole wave costs zero fetches.
    const before = fetchMock.mock.calls.length
    act(() => result.current.request(paths))
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(before)
  })

  it('a rejected first chunk parks only its own paths; the tail chunk still lands', async () => {
    fetchMock.mockRejectedValueOnce(new Error('down')) // head chunk (200 paths)
    const { result } = renderHook(() => useMentionStatValue('s1'))
    const paths = Array.from({ length: 210 }, (_, i) => `f${i}.md`)
    act(() => result.current.request(paths))
    await tick()

    expect(fetchMock).toHaveBeenCalledTimes(2) // tail dispatched despite the head rejection
    expect(result.current.stats.size).toBe(10) // tail merged; head parked as a unit
    act(() => result.current.request(paths))
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(2) // parked head + known tail: no retry loop

    // The park is per-chunk, not per-wave: invalidation unparks the head and a
    // fresh wave goes out.
    fireGitSnapshot()
    act(() => result.current.request(paths.slice(0, 200)))
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(sentPaths(2)).toHaveLength(200)
    expect(result.current.stats.size).toBe(200)
  })

  it('session switch resets ALL state: cached stats drop, an in-flight s1 batch is fenced, and the same paths re-probe under s2', async () => {
    // MessageList is memo'd per-panel and does NOT remount when the panel
    // swaps sessions (panel-cache keys are bare paths — cross-cwd same-name
    // paths would otherwise carry stale state across the switch).
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useMentionStatValue(id),
      { initialProps: { id: 's1' } },
    )
    act(() => result.current.request(['a.md']))
    await tick()
    expect(result.current.stats.get('a.md')).toEqual({ exists: true, isDir: false })

    // A second batch under s1 stays IN FLIGHT across the switch.
    let settle!: (v: unknown) => void
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve }))
    act(() => result.current.request(['b.md']))
    await tick() // dispatched (held response)

    rerender({ id: 's2' })
    expect(result.current.stats.size).toBe(0) // cached stats reset

    // The stale s1 response lands AFTER the switch — fenced, never merged.
    await act(async () => { settle!(jsonResponse({ stats: [{ path: 'b.md', exists: true, isDir: false }] })) })
    expect(result.current.stats.size).toBe(0)

    // Same paths under s2 must fetch FRESH — no dedupe against s1's known or
    // in-flight entries.
    act(() => result.current.request(['a.md', 'b.md']))
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const [url] = fetchMock.mock.calls[2] as [string, RequestInit]
    expect(url).toContain('/api/sessions/s2/mention-stat')
    expect(sentPaths(2)).toEqual(['a.md', 'b.md'])
    expect(result.current.stats.get('a.md')).toEqual({ exists: true, isDir: false })
  })

  it('request identity is stable across re-renders (rerender twice → one window)', () => {
    const { result, rerender } = renderHook(() => useMentionStatValue('s1'))
    const first = result.current.request
    rerender()
    rerender()
    expect(result.current.request).toBe(first)
  })
})
