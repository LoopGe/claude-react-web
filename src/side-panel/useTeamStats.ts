// Per-member session stats for the Team page, sourced from the existing
// `GET /sessions/:id/stats` route. No new WS frames: the page fetches once per
// roster member, caches by session id, and refetches only when a member's
// activity signature moves, the Team snapshot revision changes, or the window
// regains focus — debounced and coalesced so a burst of updates issues one
// request per member, never a polling loop. A dormant/terminated session may
// have no readable log (or the route may 404): that settles to `null` and the
// row falls back to the muted placeholder.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SessionInfo } from '../types'
import type { SessionStats } from '../../shared/session-stats'
import { api } from '../hooks/useApi'
import type { TeamStatsMap } from './team-stats'

/** Coalescing window for activity/rev/focus-driven refetches. */
export const TEAM_STATS_DEBOUNCE_MS = 300

interface CacheEntry {
  stats: SessionStats | null
  /** Member activity signature the request was issued under. */
  signature: string
}

/** Fields whose movement means the durable stats fold may have advanced. */
function activitySignature(session: SessionInfo): string {
  return [
    session.lastActivityAt,
    session.workingSince ?? '',
    session.phase,
    session.running ? '1' : '0',
    session.working ? '1' : '0',
    session.messageCount,
  ].join(':')
}

function parseStatsResponse(res: unknown): SessionStats | null {
  if (res == null || typeof res !== 'object') return null
  const stats = (res as { stats?: unknown }).stats
  return stats != null && typeof stats === 'object' ? (stats as SessionStats) : null
}

export function useTeamStats(roster: readonly SessionInfo[], teamRev: number | null): TeamStatsMap {
  const [statsById, setStatsById] = useState<TeamStatsMap>({})
  const cacheRef = useRef(new Map<string, CacheEntry>())
  const wantedRef = useRef(new Map<string, string>())
  const inFlightRef = useRef(new Map<string, string>())
  const retryRef = useRef(new Map<string, boolean>())
  const dueRef = useRef(new Map<string, boolean>())
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const aliveRef = useRef(true)
  const prevRevRef = useRef<number | null>(teamRev)
  const scheduleRef = useRef<(id: string, force: boolean) => void>(() => {})
  const fetchNowRef = useRef<(id: string, force: boolean) => void>(() => {})
  const refreshAllRef = useRef<() => void>(() => {})

  const wanted = useMemo(() => {
    const map = new Map<string, string>()
    for (const member of roster) map.set(member.id, activitySignature(member))
    return map
  }, [roster])

  const publish = useCallback(() => {
    if (!aliveRef.current) return
    const next: TeamStatsMap = {}
    for (const [id, entry] of cacheRef.current) next[id] = entry.stats
    setStatsById(next)
  }, [])

  // Engine: one debounce timer and one request per member at a time, for the
  // lifetime of the mounted Team page.
  useEffect(() => {
    aliveRef.current = true

    function schedule(id: string, force: boolean) {
      dueRef.current.set(id, (dueRef.current.get(id) ?? false) || force)
      if (timerRef.current !== null) return
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        const due = [...dueRef.current.entries()]
        dueRef.current.clear()
        for (const [dueId, dueForce] of due) {
          const wantedSig = wantedRef.current.get(dueId)
          if (wantedSig === undefined) continue
          const cached = cacheRef.current.get(dueId)
          if (!dueForce && cached !== undefined && cached.signature === wantedSig) continue
          fetchNow(dueId, dueForce)
        }
      }, TEAM_STATS_DEBOUNCE_MS)
    }

    function fetchNow(id: string, force: boolean) {
      if (!aliveRef.current) return
      const wantedSig = wantedRef.current.get(id)
      if (wantedSig === undefined) return
      const existing = inFlightRef.current.get(id)
      if (existing !== undefined) {
        // At most one trailing refetch: needed when the in-flight response
        // would be stale (activity moved) or a forced refresh was requested.
        if (force || existing !== wantedSig) {
          retryRef.current.set(id, (retryRef.current.get(id) ?? false) || force)
        }
        return
      }
      inFlightRef.current.set(id, wantedSig)
      api
        .get<{ stats: SessionStats | null }>(`/sessions/${encodeURIComponent(id)}/stats`)
        .then((res) => {
          if (!aliveRef.current || !wantedRef.current.has(id)) return
          cacheRef.current.set(id, { stats: parseStatsResponse(res), signature: wantedSig })
          publish()
        })
        .catch(() => {
          if (!aliveRef.current || !wantedRef.current.has(id)) return
          // Dormant/terminated sessions without a readable log, or a route
          // failure: settle to null so the row shows the muted placeholder.
          cacheRef.current.set(id, { stats: null, signature: wantedSig })
          publish()
        })
        .finally(() => {
          inFlightRef.current.delete(id)
          if (!aliveRef.current) return
          if (!wantedRef.current.has(id)) {
            retryRef.current.delete(id)
            return
          }
          const queued = retryRef.current.get(id)
          retryRef.current.delete(id)
          const currentSig = wantedRef.current.get(id)
          if (currentSig === undefined) return
          if (queued !== undefined) {
            if (queued || cacheRef.current.get(id)?.signature !== currentSig) schedule(id, queued)
          } else if (cacheRef.current.get(id)?.signature !== currentSig) {
            schedule(id, false)
          }
        })
    }

    scheduleRef.current = schedule
    fetchNowRef.current = fetchNow
    refreshAllRef.current = () => {
      for (const id of wantedRef.current.keys()) schedule(id, true)
    }

    const onFocus = () => refreshAllRef.current()
    window.addEventListener('focus', onFocus)
    return () => {
      aliveRef.current = false
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      window.removeEventListener('focus', onFocus)
      scheduleRef.current = () => {}
      fetchNowRef.current = () => {}
      refreshAllRef.current = () => {}
    }
  }, [publish])

  // Roster changes: prune departed members, load new ones immediately, and
  // debounce refetches for members whose activity or the Team rev moved.
  useEffect(() => {
    wantedRef.current = wanted

    let pruned = false
    for (const id of [...cacheRef.current.keys()]) {
      if (!wanted.has(id)) {
        cacheRef.current.delete(id)
        dueRef.current.delete(id)
        retryRef.current.delete(id)
        pruned = true
      }
    }
    if (pruned) publish()

    const prevRev = prevRevRef.current
    prevRevRef.current = teamRev
    const forced = prevRev !== null && teamRev !== null && prevRev !== teamRev

    for (const [id, sig] of wanted) {
      const cached = cacheRef.current.get(id)
      if (cached === undefined) {
        fetchNowRef.current(id, false)
      } else if (forced || cached.signature !== sig) {
        scheduleRef.current(id, forced)
      }
    }
  }, [wanted, teamRev, publish])

  return statsById
}
