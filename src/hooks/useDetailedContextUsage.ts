// Lazy fetch of the DETAILED context-usage breakdown (structured buckets +
// legacy categories) for the Context tab, ContextOrb popover and Settings
// Context tab.
//
// The WS-pushed lite snapshot carries no breakdown — that only exists on the
// blocking `GET /sessions/:id/context-usage` read. The fetch fires only while
// a consumer is enabled (tab open / popover open). A per-session TTL cache
// keeps repeated open/close cycles from re-fetching; every open still paints
// instantly from cache when warm.
//
// Callers may also pass `refreshSignature` (e.g. a combination of live lite
// totals + running state). A changed signature re-fetches after a short trailing
// debounce so rapid mid-turn updates coalesce into one call; the same signature
// reuses the cached payload. Concurrent fetches are deduped by sequence and a
// cleanup aborts the in-flight request.
//
// Merge semantics live at the call site (`{ ...detailed, ...liveLite }`) — the
// live lite fields win while the structured breakdown survives.

import { useEffect, useRef, useState } from 'react'
import { api } from './useApi'
import type { ContextUsage } from '../types/context-usage'

/** How long a fetched breakdown may serve the same signature without a fresh
 *  control round-trip. Context shifts between turns, so this bounds staleness
 *  rather than being a session-long cache. */
const DETAILED_CACHE_TTL_MS = 60_000

/** Trailing debounce for signature-driven refreshes (coalesces mid-turn lite
 *  updates into one request; a stopped turn flushes shortly after settling). */
const REFRESH_DEBOUNCE_MS = 350

const cache = new Map<string, { usage: ContextUsage; at: number; sig?: string }>()

/** Test seam: the cache is module-level by design (survives popover
 *  unmount/remount); tests that need a cold start clear it. */
export function __clearDetailedContextUsageCache(): void {
  cache.clear()
}

export interface DetailedContextUsageState {
  /** The detailed payload from the last successful fetch, or null. */
  detailed: ContextUsage | null
  /** True while a fetch is in flight. */
  loading: boolean
  /** True when the last fetch failed (aborted-by-close does NOT count). */
  error: boolean
  /** Re-run the fetch (error hint's retry link) — always bypasses the cache. */
  retry: () => void
}

export function useDetailedContextUsage(
  sessionId: string,
  enabled: boolean,
  refreshSignature?: string,
): DetailedContextUsageState {
  const [detailed, setDetailed] = useState<ContextUsage | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  // Monotonic token: only the LATEST request may write state — a superseded
  // response landing last must not overwrite fresh numbers.
  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const forceRef = useRef(false)
  // Last signature scheduled per session: a cold cache still coalesces
  // mid-turn signature changes behind the trailing debounce, while a session's
  // first mount fetches immediately.
  const lastSigRef = useRef<{ sessionId: string; sig: string } | null>(null)
  // Retry re-arms the effect by bumping the nonce into its deps.
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    if (!enabled) return
    abortRef.current?.abort()
    const ac = new AbortController()
    abortRef.current = ac
    const seq = ++seqRef.current
    const force = forceRef.current
    forceRef.current = false
    const hit = cache.get(sessionId)
    const freshEnough = hit !== undefined && Date.now() - hit.at < DETAILED_CACHE_TTL_MS
    const sameSignature = refreshSignature === undefined || hit?.sig === refreshSignature
    // Track the last signature seen per session before the early return so a
    // later change is recognised even when this mount was served from cache.
    const sigKey = refreshSignature !== undefined ? `${sessionId}\u0000${refreshSignature}` : null
    const signatureChanged = sigKey !== null
      && lastSigRef.current !== null
      && lastSigRef.current.sessionId === sessionId
      && lastSigRef.current.sig !== sigKey
    if (sigKey !== null) lastSigRef.current = { sessionId, sig: sigKey }
    if (!force && freshEnough && sameSignature) {
      const t = setTimeout(() => {
        setDetailed(hit.usage)
        setError(false)
        setLoading(false)
      }, 0)
      return () => {
        clearTimeout(t)
        ac.abort()
      }
    }
    // Paint any cached payload immediately; only a signature change driven by
    // live updates rides the trailing debounce (a session's first mount and a
    // TTL refresh fetch at once).
    const paint = hit !== undefined ? setTimeout(() => setDetailed(hit.usage), 0) : null
    const delay = !force && refreshSignature !== undefined && signatureChanged
      ? REFRESH_DEBOUNCE_MS
      : 0
    const t = setTimeout(() => {
      setLoading(true)
      api
        .get<{ usage: unknown }>(`/sessions/${sessionId}/context-usage`, { signal: ac.signal })
        .then((r) => {
          if (seq !== seqRef.current) return
          const fetched = r.usage as ContextUsage | null
          if (fetched) cache.set(sessionId, { usage: fetched, at: Date.now(), ...(refreshSignature !== undefined ? { sig: refreshSignature } : {}) })
          setDetailed(fetched)
          setError(false)
        })
        .catch(() => {
          if (seq !== seqRef.current) return
          if (ac.signal.aborted) return // closed/unmounted — not a failure
          setError(true)
        })
        .finally(() => {
          if (seq === seqRef.current) setLoading(false)
        })
    }, delay)
    return () => {
      if (paint !== null) clearTimeout(paint)
      clearTimeout(t)
      ac.abort()
    }
  }, [sessionId, enabled, nonce, refreshSignature])

  useEffect(
    () => () => {
      abortRef.current?.abort()
    },
    [],
  )

  return {
    detailed,
    loading,
    error,
    retry: () => {
      forceRef.current = true
      setNonce((n) => n + 1)
    },
  }
}
