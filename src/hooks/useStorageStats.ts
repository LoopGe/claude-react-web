import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './useApi'
import type { StorageStatsSnapshot } from '../../shared/storage-stats.js'
import { formatError } from '../utils/format-error'

// The server scan walks the conversation folders on disk; a large snapshots
// tree measured ~14s, so give the request a longer ceiling than the 30s
// default. The server caches the snapshot and `refresh=1` bypasses that cache.
const SCAN_TIMEOUT_MS = 180_000

/** Fetch the conversation storage statistics. Fetches on mount (cached server
 *  result when fresh) and on demand via `refresh` (forces a rescan). */
export function useStorageStats() {
  const [data, setData] = useState<StorageStatsSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  const load = useCallback(async (force: boolean) => {
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setLoading(true)
    setError(null)
    try {
      const res = await api.get<StorageStatsSnapshot>(
        `/storage-stats${force ? '?refresh=1' : ''}`,
        { signal: ctrl.signal, timeoutMs: SCAN_TIMEOUT_MS },
      )
      if (!ctrl.signal.aborted && mountedRef.current) setData(res)
    } catch (e) {
      if (!ctrl.signal.aborted && mountedRef.current) setError(formatError(e))
    } finally {
      if (!ctrl.signal.aborted && mountedRef.current) setLoading(false)
    }
  }, [])

  const refresh = useCallback(() => load(true), [load])

  useEffect(() => {
    mountedRef.current = true
    // Defer to a microtask so the effect body performs no synchronous
    // setState (react-hooks/set-state-in-effect). Skip if cleanup already ran.
    void Promise.resolve().then(() => {
      if (mountedRef.current) void load(false)
    })
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
    }
  }, [load])

  return { data, loading, error, refresh }
}
