// Lazy fetches for the Context tab's Raw inspector:
//   - useContextRawIndex: the wire-order part index (with prompt texts)
//   - useContextRawPart:  one part's bounded text / tool sections / previews
//
// Both are live-only REST reads. The part cache is a small module-level LRU
// (text-only parts; entries with image payloads are not cached).

import { useEffect, useRef, useState } from 'react'
import { api } from './useApi'
import type { ContextPartText, ContextRawInfo, ContextRef } from '../../shared/context-usage'

const PART_CACHE_MAX = 8
const partCache = new Map<string, ContextPartText>()

function cachePart(key: string, value: ContextPartText): void {
  partCache.set(key, value)
  while (partCache.size > PART_CACHE_MAX) {
    const oldest = partCache.keys().next().value
    if (oldest === undefined) break
    partCache.delete(oldest)
  }
}

/** Test seam: clear the module-level raw part cache. */
export function __clearContextRawCache(): void {
  partCache.clear()
}

export interface ContextRawIndexState {
  raw: ContextRawInfo | null
  loading: boolean
  error: boolean
  retry: () => void
}

/** Fetch the wire-order raw context index while `enabled`. */
export function useContextRawIndex(sessionId: string, enabled: boolean): ContextRawIndexState {
  const [raw, setRaw] = useState<ContextRawInfo | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const seqRef = useRef(0)
  const [nonce, setNonce] = useState(0)
  useEffect(() => {
    if (!enabled) return
    const ac = new AbortController()
    const seq = ++seqRef.current
    const t = setTimeout(() => {
      setLoading(true)
      setError(false)
      api
        .get<{ raw: ContextRawInfo }>(`/sessions/${sessionId}/context-usage/raw?includePrompt=1`, { signal: ac.signal })
        .then((r) => {
          if (seq !== seqRef.current) return
          setRaw(r.raw)
          setError(false)
        })
        .catch(() => {
          if (seq !== seqRef.current) return
          if (ac.signal.aborted) return
          setError(true)
        })
        .finally(() => {
          if (seq === seqRef.current) setLoading(false)
        })
    }, 0)
    return () => {
      clearTimeout(t)
      ac.abort()
    }
  }, [sessionId, enabled, nonce])
  return { raw, loading, error, retry: () => setNonce((n) => n + 1) }
}

export interface ContextRawPartState {
  part: ContextPartText | null
  loading: boolean
  error: boolean
  retry: () => void
}

/** Fetch one raw part's text/sections/previews on demand. */
export function useContextRawPart(
  sessionId: string,
  ref: ContextRef | null,
  enabled: boolean,
): ContextRawPartState {
  const key = ref ? `${sessionId}:${JSON.stringify(ref)}` : ''
  const [state, setState] = useState<{ key: string; part: ContextPartText | null; loading: boolean; error: boolean }>({
    key: '',
    part: null,
    loading: false,
    error: false,
  })
  const seqRef = useRef(0)
  const [nonce, setNonce] = useState(0)
  useEffect(() => {
    if (!enabled || !ref || key === '') return
    const cached = partCache.get(key)
    if (cached) {
      const t = setTimeout(() => setState({ key, part: cached, loading: false, error: false }), 0)
      return () => clearTimeout(t)
    }
    const ac = new AbortController()
    const seq = ++seqRef.current
    const t = setTimeout(() => {
      setState({ key, part: null, loading: true, error: false })
      const encoded = encodeURIComponent(JSON.stringify(ref))
      api
        .get<{ part: ContextPartText }>(`/sessions/${sessionId}/context-usage/raw/part?ref=${encoded}`, { signal: ac.signal })
        .then((r) => {
          if (seq !== seqRef.current) return
          const part = r.part
          if (part?.ok && !(part.images && part.images.length > 0)) cachePart(key, part)
          setState({ key, part, loading: false, error: false })
        })
        .catch(() => {
          if (seq !== seqRef.current) return
          if (ac.signal.aborted) return
          setState({ key, part: null, loading: false, error: true })
        })
    }, 0)
    return () => {
      clearTimeout(t)
      ac.abort()
    }
  }, [key, enabled, sessionId, nonce]) // eslint-disable-line react-hooks/exhaustive-deps -- `ref` is represented by `key`
  const matches = state.key === key
  return {
    part: matches ? state.part : null,
    loading: matches ? state.loading : enabled && ref !== null && key !== '',
    error: matches ? state.error : false,
    retry: () => {
      if (key !== '') partCache.delete(key)
      setNonce((n) => n + 1)
    },
  }
}
