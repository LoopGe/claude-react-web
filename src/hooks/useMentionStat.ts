import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api } from './useApi'
import { useOptionalWsHub } from './useWsHub'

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
 *
 * Invalidation is generation-fenced: every snapshot bumps a counter and each
 * batch stamps it at dispatch. A batch that settles after the generation
 * advanced (success OR failure) is stale by construction — its rows describe a
 * superseded filesystem state, so they are dropped, never merged. Clearing
 * `inFlight` alone would not fence this: the late `.then` still merges the
 * pre-mutation rows into the post-clear map (and can clobber a fresher
 * re-probe that landed first).
 */
export function useMentionStatValue(sessionId: string | undefined): MentionStatValue {
  // Optional: production always runs under WsHubProvider (the real hub);
  // provider-less harnesses get null → fetch-only cache, no git-snapshot feed.
  const hub = useOptionalWsHub()
  const [stats, setStats] = useState<ReadonlyMap<string, MentionStat>>(() => new Map())
  // Mirrors the LAST value passed to setStats, updated at every write site
  // before the setState — so request() never dedupes against a stale map, and
  // no ref is touched during render (react-hooks/refs forbids that).
  const statsRef = useRef(stats)
  const inFlight = useRef<Set<string>>(new Set())
  const parked = useRef<Set<string>>(new Set())
  const queue = useRef<Set<string>>(new Set())
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Bumped by every git-snapshot; batches stamp it at dispatch and their
  // continuations no-op once it has advanced (see the fence in flush).
  const generation = useRef(0)

  const flush = useCallback(() => {
    timer.current = null
    const batch = [...queue.current]
    queue.current.clear()
    if (batch.length === 0 || !sessionId) return
    batch.forEach((p) => inFlight.current.add(p))
    const gen = generation.current
    void api
      .post<{ stats: Array<{ path: string; exists: boolean; isDir: boolean }> }>(
        `/sessions/${encodeURIComponent(sessionId)}/mention-stat`,
        { paths: batch },
      )
      .then((res) => {
        for (const p of batch) inFlight.current.delete(p)
        // Fence: a snapshot landed while this batch was in flight, so these
        // rows are pre-mutation truth. Drop-only — no re-queue: the snapshot
        // already returned these paths to the requestable state (stats/parked
        // cleared, inFlight released here), and rows re-register on their next
        // effect run, flowing through the normal queue. Merging would
        // resurrect the stale hint until the NEXT (possibly unbounded) invalidation.
        if (gen !== generation.current) return
        const next = new Map(statsRef.current)
        for (const row of res.stats) next.set(row.path, { exists: row.exists, isDir: row.isDir })
        statsRef.current = next
        setStats(next)
      })
      .catch(() => {
        for (const p of batch) inFlight.current.delete(p)
        // Same fence on failure: parking a gen-stale failure would re-cage the
        // paths the snapshot just freed. Only a failure at the CURRENT
        // generation parks (no re-render retry until the next invalidation or
        // a fresh mount).
        if (gen !== generation.current) return
        for (const p of batch) parked.current.add(p)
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

  // git-snapshot sink — the addSessionListener half of the useGitStatus.ts
  // pattern (no channel subscribe of our own — see the note in the effect).
  // The callback touches only refs and setStats, so no per-render closure
  // churns the subscription.
  //
  // This same effect is the SESSION-SWITCH reset point: MessageList is memo'd
  // per-panel and does NOT remount when the panel swaps sessions (the
  // panel-cache keys are bare paths, so cross-cwd same-name paths would carry
  // stale state), so a sessionId change must clear everything the old session
  // owned — stats, inFlight, parked, queue, pending timer — and bump the
  // generation so the old session's still in-flight batches are fenced (the
  // same drop-only mechanism as git-snapshot invalidation; clearing inFlight
  // alone would let a late response merge pre-switch rows into the new map).
  // Gated on an ACTUAL id change (not just an effect re-run) because the
  // state is keyed to sessionId, not to the hub — a hub identity blip must
  // not fence fresh results. The setStats is gated on a non-empty map so the
  // mount pass and empty-cache switches never churn a render.
  //
  // LAYOUT phase, and that is load-bearing: React flushes PASSIVE effects
  // child-first, so in the passive phase this parent's reset would run AFTER
  // the MentionCardRow effects of the same commit had already enqueued their
  // paths — clearing queue + cancelling the timer would silently swallow the
  // first (often only) probe batch of every mount and every switch commit.
  // All layout effects complete before any passive effect of the commit, so
  // the reset lands BEFORE the children register.
  // MentionCardRow.integration.test.tsx pins exactly this (fresh mount →
  // one fetch, not zero).
  const prevSessionRef = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    if (prevSessionRef.current !== sessionId) {
      prevSessionRef.current = sessionId
      generation.current += 1
      if (timer.current !== null) {
        clearTimeout(timer.current)
        timer.current = null
      }
      queue.current.clear()
      inFlight.current.clear()
      parked.current.clear()
      if (statsRef.current.size > 0) {
        statsRef.current = new Map()
        setStats(statsRef.current)
      }
    }
    if (!sessionId || !hub) return
    // Deliberately addSessionListener WITHOUT hub.subscribe: server-side
    // git-snapshot fan-out rides the per-connection channel that the panel
    // hosting this MessageList already holds (useChatStream / the
    // session-synchronizer — ChatPanel.side-chat.test pins that the
    // synchronizer OWNS the subscribe count, so a redundant ref-count bump
    // from here would violate it). The session listener map is independent of
    // the channel's existence, so an already-subscribed session delivers
    // frames here directly.
    const offListener = hub.addSessionListener(sessionId, (frame) => {
      if (frame.kind !== 'git-snapshot') return
      generation.current += 1 // fences any batch still in flight
      parked.current.clear()
      statsRef.current = new Map()
      setStats(statsRef.current)
      // Rows re-request on their next effect; anything still mounted that
      // changed its path KEY flushes through the normal queue.
    })
    return () => { offListener() }
  }, [hub, sessionId])

  // Clear the pending timer on unmount; in-flight results are harmless.
  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current) }, [])

  return useMemo(() => ({ stats, request }), [stats, request])
}
