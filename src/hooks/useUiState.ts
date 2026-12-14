// Server-synced UI state hook: session groups, group/sidebar order, collapsed
// groups.
//
// The server stores one shared document used by the web and desktop hosts.
// Mutations are sent as explicit ops (never a full snapshot) so the store can
// merge concurrent edits; an op batch queued while a request is in flight is
// replayed on top of the canonical response. A `settings-changed` event for
// `ui-state` means the other host (or a flush merge) changed the document.
//
// The returned setters accept functional updaters `(prev => next)` just like
// useLocalStorage, so callers don't need to change their code.

import { useCallback, useEffect, useRef, useState } from 'react'
import { apiRequest, type ApiError } from './useApi.js'
import type { SessionGroup } from '../types.js'
import {
  applyUiStateOps,
  arrayEqual,
  coerceUiState,
  diffCollapsedOps,
  diffGroupOps,
  type UiStateOp,
  type UiStateSnapshot,
} from '../../shared/ui-state'
import { subscribeSettingsChanged } from '../utils/settings-sync'

// Legacy localStorage keys — read for migration, then cleared.
const LEGACY_KEYS = {
  groups: 'claude-react-web:session-groups',
  order: 'claude-react-web:session-order',
  collapsed: 'claude-react-web:collapsed-groups',
} as const

const EMPTY: UiStateSnapshot = { groups: [], sidebarOrder: [], collapsedGroups: {} }
const FLUSH_DEBOUNCE_MS = 500

function readLegacy(): UiStateSnapshot | null {
  if (typeof window === 'undefined') return null
  let hasData = false
  const result: UiStateSnapshot = { groups: [], sidebarOrder: [], collapsedGroups: {} }
  try {
    const g = window.localStorage.getItem(LEGACY_KEYS.groups)
    if (g) {
      const parsed = JSON.parse(g)
      if (Array.isArray(parsed) && parsed.length > 0) {
        result.groups = parsed
        hasData = true
      }
    }
  } catch { /* ignore */ }
  try {
    const o = window.localStorage.getItem(LEGACY_KEYS.order)
    if (o) {
      const parsed = JSON.parse(o)
      if (Array.isArray(parsed) && parsed.length > 0) {
        result.sidebarOrder = parsed
        hasData = true
      }
    }
  } catch { /* ignore */ }
  try {
    const c = window.localStorage.getItem(LEGACY_KEYS.collapsed)
    if (c) {
      const parsed = JSON.parse(c)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
        result.collapsedGroups = parsed
        hasData = true
      }
    }
  } catch { /* ignore */ }
  return hasData ? result : null
}

function clearLegacy(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(LEGACY_KEYS.groups)
    window.localStorage.removeItem(LEGACY_KEYS.order)
    window.localStorage.removeItem(LEGACY_KEYS.collapsed)
  } catch { /* ignore */ }
}

export function useUiState(): {
  groups: SessionGroup[]
  setGroups: (fn: (prev: SessionGroup[]) => SessionGroup[]) => void
  sidebarOrder: string[]
  setSidebarOrder: (fn: (prev: string[]) => string[]) => void
  collapsedGroups: Record<string, boolean>
  setCollapsedGroups: (fn: (prev: Record<string, boolean>) => Record<string, boolean>) => void
  loading: boolean
} {
  const [state, setState] = useState<UiStateSnapshot>(EMPTY)
  const [loading, setLoading] = useState(true)
  const stateRef = useRef(state)
  const pendingOps = useRef<UiStateOp[]>([])
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mounted = useRef(true)
  const flushing = useRef(false)
  const refreshing = useRef(false)
  const wantsRefresh = useRef(false)
  const failures = useRef(0)
  /** Only the newest GET/PUT may commit its response; an older in-flight
   *  request (e.g. the mount GET racing a settings refresh) must not win. */
  const requestGen = useRef(0)
  const flushRef = useRef<() => Promise<void>>(async () => undefined)
  const refreshRef = useRef<() => Promise<void>>(async () => undefined)

  const commitState = useCallback((next: UiStateSnapshot) => {
    stateRef.current = next
    setState(next)
  }, [])

  const scheduleFlush = useCallback((delay = FLUSH_DEBOUNCE_MS) => {
    if (!mounted.current) return
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      void flushRef.current()
    }, delay)
  }, [])

  const flush = useCallback(async () => {
    if (!mounted.current) return
    if (refreshing.current) {
      // Wait for the in-flight GET; its response already replays the queue.
      scheduleFlush()
      return
    }
    if (flushing.current || pendingOps.current.length === 0) return
    flushing.current = true
    const gen = ++requestGen.current
    const batch = pendingOps.current
    pendingOps.current = []
    try {
      const res = await apiRequest<{ uiState: UiStateSnapshot }>('/ui-state', {
        method: 'PUT',
        body: JSON.stringify({ ops: batch }),
      })
      if (!mounted.current || gen !== requestGen.current) return
      failures.current = 0
      // Anything queued while the PUT was in flight is replayed on the
      // canonical response; those ops are still unsent.
      commitState(applyUiStateOps(coerceUiState(res.uiState), pendingOps.current))
    } catch (err) {
      if (!mounted.current) return
      const status = (err as ApiError).status
      if (status === 400) {
        // The server rejected the batch (a client bug, not a transient
        // failure). Drop it and refetch the canonical state.
        failures.current = 0
        wantsRefresh.current = true
        console.warn('[useUiState] server rejected ops:', (err as Error).message)
      } else {
        pendingOps.current = [...batch, ...pendingOps.current]
        failures.current += 1
        console.warn('[useUiState] sync failed:', (err as Error).message)
        // Back off on repeated failures; the optimistic state stays visible.
        scheduleFlush(Math.min(FLUSH_DEBOUNCE_MS * 2 ** Math.min(failures.current, 4), 8_000))
      }
    } finally {
      flushing.current = false
      if (mounted.current) {
        if (pendingOps.current.length > 0 && !timerRef.current) scheduleFlush()
        if (wantsRefresh.current) {
          wantsRefresh.current = false
          void refreshRef.current()
        }
      }
    }
  }, [commitState, scheduleFlush])

  const refresh = useCallback(async () => {
    if (!mounted.current) return
    if (flushing.current) {
      wantsRefresh.current = true
      return
    }
    if (refreshing.current) return
    refreshing.current = true
    const gen = ++requestGen.current
    try {
      const res = await apiRequest<{ uiState: UiStateSnapshot }>('/ui-state')
      if (!mounted.current || gen !== requestGen.current) return
      commitState(applyUiStateOps(coerceUiState(res.uiState), pendingOps.current))
      if (pendingOps.current.length > 0) scheduleFlush()
    } catch {
      // Keep the current optimistic state; the next event or mutation retries.
    } finally {
      refreshing.current = false
    }
  }, [commitState, scheduleFlush])

  useEffect(() => {
    flushRef.current = flush
  }, [flush])
  useEffect(() => {
    refreshRef.current = refresh
  }, [refresh])

  // Load from server on mount, with one-time localStorage migration.
  useEffect(() => {
    mounted.current = true
    let cancelled = false
    const gen = ++requestGen.current
    const current = (): boolean => !cancelled && gen === requestGen.current
    const applyServer = (uiState: unknown): void => {
      if (!current()) return
      commitState(applyUiStateOps(coerceUiState(uiState), pendingOps.current))
    }
    void (async () => {
      try {
        const res = await apiRequest<{ uiState: UiStateSnapshot }>('/ui-state')
        if (!current()) return
        const serverState = coerceUiState(res.uiState)
        const isEmpty = serverState.groups.length === 0
          && serverState.sidebarOrder.length === 0
          && Object.keys(serverState.collapsedGroups).length === 0

        if (isEmpty) {
          // Server has no data — try migrating from localStorage
          const legacy = readLegacy()
          if (legacy) {
            try {
              await apiRequest<{ applied: boolean }>('/ui-state/import', {
                method: 'POST',
                body: JSON.stringify(legacy),
              })
              // Only clear localStorage after successful import
              clearLegacy()
              if (!current()) return
              // Re-read from server to get the canonical state
              const fresh = await apiRequest<{ uiState: UiStateSnapshot }>('/ui-state')
              if (current()) applyServer(fresh.uiState)
            } catch {
              // Import failed — use legacy data locally so it's not lost
              if (current()) applyServer(legacy)
            }
          }
          // else: truly empty, nothing to migrate
        } else {
          applyServer(serverState)
          // Server has data — clear any leftover localStorage
          clearLegacy()
        }
      } catch {
        // Server unreachable — try localStorage as fallback
        const legacy = readLegacy()
        if (legacy && current()) applyServer(legacy)
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
      mounted.current = false
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [commitState])

  // The other host changed the shared document (or a flush merge rewrote it).
  useEffect(
    () => subscribeSettingsChanged('ui-state', () => { void refreshRef.current() }),
    [],
  )

  const setGroups = useCallback((fn: (prev: SessionGroup[]) => SessionGroup[]) => {
    const prev = stateRef.current
    const groups = fn(prev.groups)
    if (groups === prev.groups) return
    commitState({ ...prev, groups })
    const ops = diffGroupOps(prev.groups, groups)
    if (ops.length > 0) {
      pendingOps.current.push(...ops)
      scheduleFlush()
    }
  }, [commitState, scheduleFlush])

  const setSidebarOrder = useCallback((fn: (prev: string[]) => string[]) => {
    const prev = stateRef.current
    const next = fn(prev.sidebarOrder)
    if (arrayEqual(next, prev.sidebarOrder)) return
    commitState({ ...prev, sidebarOrder: next })
    pendingOps.current.push({ type: 'sidebar.order', ids: [...next] })
    scheduleFlush()
  }, [commitState, scheduleFlush])

  const setCollapsedGroups = useCallback(
    (fn: (prev: Record<string, boolean>) => Record<string, boolean>) => {
      const prev = stateRef.current
      const next = fn(prev.collapsedGroups)
      if (next === prev.collapsedGroups) return
      commitState({ ...prev, collapsedGroups: next })
      const ops = diffCollapsedOps(prev.collapsedGroups, next)
      if (ops.length > 0) {
        pendingOps.current.push(...ops)
        scheduleFlush()
      }
    },
    [commitState, scheduleFlush],
  )

  return {
    groups: state.groups,
    setGroups,
    sidebarOrder: state.sidebarOrder,
    setSidebarOrder,
    collapsedGroups: state.collapsedGroups,
    setCollapsedGroups,
    loading,
  }
}