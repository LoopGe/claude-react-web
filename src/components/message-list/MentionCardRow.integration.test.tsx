// @vitest-environment happy-dom
// Integration: the REAL provider hook composed with the REAL rows, mounted
// parent-first exactly as MessageList mounts them (useMentionStatValue in the
// parent → MentionStatCtx.Provider → MentionCardRow). Per-unit stubs cannot
// see commit-order effects: React flushes child passive effects before the
// parent's, so a parent reset that runs in the passive phase lands AFTER the
// rows enqueued their first batch and swallows it (review Critical: 0 fetches
// on fresh mount). React 19's testing-library does not double-invoke effects
// (no StrictMode), so this file is the first honest mount-path test of the
// pair — it pins (a) fresh mount → exactly ONE fetch and (b) session switch →
// old state dropped + fresh probe.

import { StrictMode } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render } from '@testing-library/react'
import { useMentionStatValue } from '../../hooks/useMentionStat'
import { MentionStatCtx } from './mention-stat-context'
import { MentionCardRow, type MentionRef } from './MentionCardRow'

// Stable hub identity, same shape as useMentionStat.test.ts (both accessors,
// mirroring the real module's export set).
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
vi.mock('../../hooks/useWsHub', () => ({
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

async function tick(ms = 60) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

function Harness({ sessionId, mentions }: { sessionId: string; mentions: MentionRef[] }) {
  const stat = useMentionStatValue(sessionId)
  return (
    <MentionStatCtx.Provider value={stat}>
      <MentionCardRow mentions={mentions} />
    </MentionStatCtx.Provider>
  )
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.useFakeTimers()
  hubState.listeners.clear()
  fetchMock = vi.fn((_url: string, init?: RequestInit): Promise<unknown> => {
    const { paths } = JSON.parse(String(init?.body)) as { paths: string[] }
    return Promise.resolve(
      jsonResponse({ stats: paths.map((p) => ({ path: p, exists: true, isDir: false })) }),
    )
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function pathsSent(callIndex: number): string[] {
  const init = fetchMock.mock.calls[callIndex]![1] as RequestInit
  return (JSON.parse(String(init.body)) as { paths: string[] }).paths
}

describe('MentionCardRow + real useMentionStatValue integration', () => {
  it('fresh mount with real rows probes exactly once — not zero (swallowed batch), not double', async () => {
    const mentions: MentionRef[] = [{ path: 'a.md', dir: false }, { path: 'b.md', dir: true }]
    const { container, rerender } = render(<Harness sessionId="s1" mentions={mentions} />)
    // Rows paint the unknown-state fallback before any probe lands.
    expect(container.querySelectorAll('.mention-card')).toHaveLength(2)
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/api/sessions/s1/mention-stat')
    expect(pathsSent(0)).toEqual(['a.md', 'b.md'])
    // A re-render with a FRESH array identity over the same paths (stats now
    // landed) must not spend a second window.
    rerender(<Harness sessionId="s1" mentions={[{ path: 'a.md', dir: false }, { path: 'b.md', dir: true }]} />)
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('session switch drops the old session state and re-probes the same path fresh under the new id', async () => {
    // s1 answers x.md as a DIRECTORY → the dir state class proves the s1 stats
    // landed; after the switch the fallback (unknown state) must return first.
    // (The glyph itself is no longer a state proxy: FileGlyph draws an svg for
    // every common format, so only the row's state class distinguishes.)
    fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
      const { paths } = JSON.parse(String(init?.body)) as { paths: string[] }
      return Promise.resolve(jsonResponse({ stats: paths.map((p) => ({ path: p, exists: true, isDir: true })) }))
    })
    const { container, rerender } = render(<Harness sessionId="s1" mentions={[{ path: 'x.md', dir: false }]} />)
    await tick()
    expect(container.querySelector('.mention-card')!.className).toContain('mention-card-dir') // s1 state landed

    rerender(<Harness sessionId="s2" mentions={[{ path: 'x.md', dir: false }]} />)
    await tick()
    // The known s1 dir hint is GONE (reset): fallback = unknown state, no dir class.
    expect(container.querySelector('.mention-card')!.className).not.toContain('mention-card-dir')
    // The null-check and the count-of-2 falsify JOINTLY: the null-check is read
    // BEFORE the re-probe resolves (afterwards a fresh non-dir answer masks a
    // leaked s1 hint), and the count is what proves the batch actually fired
    // instead of deduping against stale known/inFlight. Neither alone covers
    // the other's defect class. And s2 fetches FRESH.
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [url] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(url).toContain('/api/sessions/s2/mention-stat')
    expect(pathsSent(1)).toEqual(['x.md'])
  })

  it('dev StrictMode double-mount does not strand the queue — rows in the hook mount commit still probe', async () => {
    // StrictMode's simulated unmount runs the hook's unmount effect once before
    // the mount settles. That cleanup kills the debounce timer; if it leaves the
    // ref dangling non-null (clearTimeout without nulling), the second register
    // pass finds every path already queued — the request dedupe means nothing is
    // "new" — and a queued-flag-only arm condition would never re-arm. Result:
    // permanent queue starvation, ZERO fetches. RED→GREEN pin of the unmount
    // nulling + queue-based re-arm in useMentionStat.ts.
    const mentions: MentionRef[] = [{ path: 'a.md', dir: false }, { path: 'b.md', dir: true }]
    render(
      <StrictMode>
        <Harness sessionId="s1" mentions={mentions} />
      </StrictMode>,
    )
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(pathsSent(0)).toEqual(['a.md', 'b.md'])
    // And the settled batch merges exactly once (the double mount must not
    // double-dispatch: one timer, one window, one POST).
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('git-snapshot still invalidates through the layout-phase listener (mount-order fix must not drop the feed)', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      const { paths } = JSON.parse(String(init?.body)) as { paths: string[] }
      return Promise.resolve(jsonResponse({ stats: paths.map((p) => ({ path: p, exists: true, isDir: true })) }))
    })
    const { container } = render(<Harness sessionId="s1" mentions={[{ path: 'docs', dir: false }]} />)
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.mention-card')!.className).toContain('mention-card-dir')

    act(() => {
      hubState.listeners.get('s1')?.({ kind: 'git-snapshot' })
    })
    await tick()
    // Cache cleared → rows re-register on their next effect pass → fresh probe.
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [url] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(url).toContain('/api/sessions/s1/mention-stat')
  })
})
