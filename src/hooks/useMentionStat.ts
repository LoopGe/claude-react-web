import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from './useApi'
import { useWsHub } from './useWsHub'

export type MentionStat = { exists: boolean; isDir: boolean }

export interface MentionStatValue {
  readonly stats: ReadonlyMap<string, MentionStat>
  request: (paths: readonly string[]) => void
}

const DEBOUNCE_MS = 50

/**
 * Session-level coalescer for the mention card row. Paths requested inside one
 * DEBOUNCE_MS window (and not yet known/in flight/parked) go out as ONE POST
 * to /sessions/:id/mention-stat. A `git-snapshot` frame — the broadcast that
 * follows every Bash/Edit/Write mutation — clears the map; rows re-register
 * on their next effect run. A failed batch parks its paths until the next
 * invalidation or fresh mount, so a downed endpoint never becomes a loop.
 */
export function useMentionStatValue(sessionId: string | undefined): MentionStatValue {
  const hub = useWsHub()
  const [stats, setStats] = useState<ReadonlyMap<string, MentionStat>>(() => new Map())
  // Mirrors the LAST value passed to setStats, updated at every write site
  // before the setState — so request() never dedupes against a stale map, and
  // no ref is touched during render (react-hooks/refs forbids that).
  const statsRef = useRef(stats)
  const inFlight = useRef<Set<string>>(new Set())
  const parked = useRef<Set<string>>(new Set())
  const queue = useRef<Set<string>>(new Set())
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const flush = useCallback(() => {
    timer.current = null
    const batch = [...queue.current]
    queue.current.clear()
    if (batch.length === 0 || !sessionId) return
    batch.forEach((p) => inFlight.current.add(p))
    void api
      .post<{ stats: Array<{ path: string; exists: boolean; isDir: boolean }> }>(
        `/sessions/${encodeURIComponent(sessionId)}/mention-stat`,
        { paths: batch },
      )
      .then((res) => {
        const next = new Map(statsRef.current)
        for (const row of res.stats) {
          inFlight.current.delete(row.path)
          next.set(row.path, { exists: row.exists, isDir: row.isDir })
        }
        statsRef.current = next
        setStats(next)
      })
      .catch(() => {
        // Park: no re-render retry until the next invalidation or a fresh mount.
        for (const p of batch) {
          inFlight.current.delete(p)
          parked.current.add(p)
        }
      })
  }, [sessionId])

  const request = useCallback((paths: readonly string[]) => {
    let queued = false
    for (const p of paths) {
      if (statsRef.current.has(p) || inFlight.current.has(p) || parked.current.has(p) || queue.current.has(p)) continue
      queue.current.add(p)
      queued = true
    }
    if (queued && timer.current === null) timer.current = setTimeout(flush, DEBOUNCE_MS)
  }, [flush])

  // git-snapshot sink — same listener pattern as useGitStatus.ts (subscribe +
  // addSessionListener, cleanup on unmount). The callback touches only refs and
  // setStats, so no per-render closure churns the subscription.
  useEffect(() => {
    if (!sessionId) return
    const offSub = hub.subscribe(sessionId)
    const offListener = hub.addSessionListener(sessionId, (frame) => {
      if (frame.kind !== 'git-snapshot') return
      parked.current.clear()
      statsRef.current = new Map()
      setStats(statsRef.current)
      // Rows re-request on their next effect; anything still mounted that
      // changed its path KEY flushes through the normal queue.
    })
    return () => { offSub(); offListener() }
  }, [hub, sessionId])

  // Clear the pending timer on unmount; in-flight results are harmless.
  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current) }, [])

  return useMemo(() => ({ stats, request }), [stats, request])
}
