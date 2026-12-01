import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api } from './useApi'
import { useOptionalWsHub } from './useWsHub'

export type MentionStat = { exists: boolean; isDir: boolean }

export interface MentionStatValue {
  readonly stats: ReadonlyMap<string, MentionStat>
  request: (paths: readonly string[]) => void
}

const DEBOUNCE_MS = 50
// Mirror of the server's per-request cap (routes/sessions.ts mention-stat:
// >200 paths is a 400). The queue is sliced into chunks of this size so a
// snapshot wave over 200 distinct paths dispatches several POSTs instead of
// one guaranteed-rejected batch.
const MAX_PATHS_PER_REQUEST = 200

/**
 * Session-level coalescer for the mention card row. Paths requested inside one
 * DEBOUNCE_MS window (and not yet known/in flight/parked) go out as batched
 * POSTs to /sessions/:id/mention-stat, chunked to the server's 200-path cap.
 * A `git-snapshot` frame — the broadcast that follows every Bash/Edit/Write
 * mutation — clears the map; the re-probe is issued by the hook itself (see
 * the fence re-queue below), not left to chance on the rows' next effect run.
 * A failed batch parks its paths until the next invalidation or fresh mount,
 * so a downed endpoint never becomes a loop.
 *
 * Invalidation is generation-fenced: every snapshot bumps a counter and each
 * batch stamps it at dispatch. A batch that settles after the generation
 * advanced (success OR failure) is stale by construction — its rows describe a
 * superseded filesystem state, so they are dropped, never merged (clearing
 * `inFlight` alone would not fence this: the late `.then` still merges the
 * pre-mutation rows into the post-clear map, and can clobber a fresher
 * re-probe that landed first). Dropping is NOT enough on its own either: the
 * rows' own re-registration runs while the stale batch still holds the paths
 * inFlight, so their request dedupes to nothing and the snapshot re-probe
 * would wait for the NEXT external event. Each fence branch therefore
 * re-queues its paths (and arms the debounce if idle) so the fresh-generation
 * probe always goes out.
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
  // Indirection so the fence re-queue (inside flush) can re-arm the debounce
  // without self-referencing the flush const in its own initializer
  // (react-hooks/immutability). Kept current by the layout effect below.
  const flushRef = useRef<() => void>(() => {})
  // Bumped by every git-snapshot; batches stamp it at dispatch and their
  // continuations no-op once it has advanced (see the fence in flush).
  const generation = useRef(0)
  // The CURRENT session id, read from batch continuations (whose own closures
  // are stale by definition). The fence re-queue uses it to tell "same session,
  // snapshot landed" (re-queue — rows are still mounted and need the probe)
  // from "session switched" (drop — the old batch's paths belong to the old
  // transcript's cwd and must not auto-probe against the new one).
  const sessionIdRef = useRef(sessionId)

  const flush = useCallback(() => {
    timer.current = null
    const batch = [...queue.current]
    queue.current.clear()
    if (batch.length === 0 || !sessionId) return
    const gen = generation.current
    // Re-queue a fence-dropped chunk so the snapshot's re-probe goes out on its
    // own: queue is a Set (a row re-register concurrently is idempotent), and
    // the single pending-timer slot means at most one more debounce window.
    const requeue = (paths: string[]) => {
      for (const p of paths) queue.current.add(p)
      if (timer.current === null) timer.current = setTimeout(() => flushRef.current(), DEBOUNCE_MS)
    }
    // Chunk to the server's cap: each ≤200-path chunk is its own POST and
    // releases/fences/parks/re-queues on its OWN path set, so one rejected
    // chunk never cages (or parks) the others.
    for (let i = 0; i < batch.length; i += MAX_PATHS_PER_REQUEST) {
      const chunk = batch.slice(i, i + MAX_PATHS_PER_REQUEST)
      chunk.forEach((p) => inFlight.current.add(p))
      void api
        .post<{ stats: Array<{ path: string; exists: boolean; isDir: boolean }> }>(
          `/sessions/${encodeURIComponent(sessionId)}/mention-stat`,
          { paths: chunk },
        )
        .then((res) => {
          for (const p of chunk) inFlight.current.delete(p)
          // Fence: a snapshot landed while this chunk was in flight, so these
          // rows are pre-mutation truth — dropped, never merged, and RE-QUEUED
          // (same session) so the re-probe is guaranteed by the hook, not only
          // by a row re-register that raced this still-live inFlight membership.
          // A session switch also bumps the generation; those paths are dropped
          // for good (the switch reset cleared the queue precisely because the
          // old transcript is gone).
          if (gen !== generation.current) {
            if (sessionIdRef.current === sessionId) requeue(chunk)
            return
          }
          const next = new Map(statsRef.current)
          for (const row of res.stats) next.set(row.path, { exists: row.exists, isDir: row.isDir })
          statsRef.current = next
          setStats(next)
        })
        .catch(() => {
          for (const p of chunk) inFlight.current.delete(p)
          // Same fence on failure: parking a gen-stale failure would re-cage
          // the paths the snapshot just freed — re-queue (same session) instead.
          // Only a failure at the CURRENT generation parks (no re-render retry
          // until the next invalidation or a fresh mount).
          if (gen !== generation.current) {
            if (sessionIdRef.current === sessionId) requeue(chunk)
            return
          }
          for (const p of chunk) parked.current.add(p)
        })
    }
  }, [sessionId])

  const request = useCallback((paths: readonly string[]) => {
    for (const p of paths) {
      if (statsRef.current.has(p) || inFlight.current.has(p) || parked.current.has(p) || queue.current.has(p)) continue
      queue.current.add(p)
    }
    // Arm on PENDING QUEUE WORK, not only on paths this call added: a dev
    // StrictMode double-mount re-runs the row effects after the unmount-sim
    // cleanup killed the timer — every path is still queued and dedupes, so a
    // queued-only check would never re-arm (the MentionCardRow.integration
    // StrictMode case pins this; the unmount effect nulling the ref is its
    // other half).
    if (timer.current === null && queue.current.size > 0) {
      timer.current = setTimeout(flush, DEBOUNCE_MS)
    }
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
  // generation so the old session's still in-flight batches are fenced
  // (clearing inFlight alone would let a late response merge pre-switch rows
  // into the new map).
  // Gated on an ACTUAL id change (not just an effect re-run) because the
  // state is keyed to sessionId, not to the hub — a hub identity blip must
  // not fence fresh results. The setStats is gated on a non-empty map so the
  // mount pass and empty-cache switches never churn a render. Switch-fenced
  // batches DROP for good: the fence re-queue is guarded on the session id
  // being unchanged (see flush), so an old transcript's paths never
  // auto-probe against the new cwd — the new session's rows queue their own.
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
    flushRef.current = flush
    sessionIdRef.current = sessionId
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
      // Rows re-register HERE (the setStats churns the context identity) —
      // unless a batch is still in flight, in which case their request dedupes
      // against its membership and the FENCE RE-QUEUE at settle time (see
      // flush) is what guarantees the re-probe.
    })
    return () => { offListener() }
    // flush joins the deps only for the ref keep-alive above; its identity
    // changes exactly when sessionId does ([sessionId] deps), so this never
    // re-subscribes on an unrelated re-render.
  }, [hub, sessionId, flush])

  // Clear the pending timer on unmount AND null the ref — a killed-but-
  // dangling id blocks every future re-arm forever. Dev StrictMode runs this
  // cleanup during the mount itself (simulated unmount before the real mount
  // settles), and the rows' second registration pass dedupes against the
  // still-queued paths, so a non-null-only clear starves the queue for the
  // component's whole life (MentionCardRow.integration pins the fetch happens;
  // the queue-based arm in request is this nulling's other half). In-flight
  // results stay harmless — the fence governs them.
  useEffect(() => () => {
    if (timer.current !== null) {
      clearTimeout(timer.current)
      timer.current = null
    }
  }, [])

  return useMemo(() => ({ stats, request }), [stats, request])
}
