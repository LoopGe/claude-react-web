// Global automation list state for the Automations modal.
//
// Hydrates from REST on mount (the always-on WS snapshot is only sent on
// connection, not when a listener attaches later) and then merges the global
// `automation-changed` frames. A local 1s clock drives countdowns and the
// trigger preview while the modal is open.

import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './useApi'
import { useOptionalWsHub } from './useWsHub'
import type {
  AutomationCreateInput,
  AutomationUpdateInput,
  AutomationView,
} from '../../shared/automation'

export interface AutomationsApi {
  automations: AutomationView[]
  now: number
  loading: boolean
  error: string | null
  clearError: () => void
  refresh: () => Promise<void>
  create: (input: AutomationCreateInput) => Promise<AutomationView>
  update: (id: string, input: AutomationUpdateInput) => Promise<AutomationView>
  pause: (id: string) => Promise<void>
  resume: (id: string) => Promise<void>
  run: (id: string) => Promise<void>
  remove: (id: string) => Promise<void>
}

function upsert(list: AutomationView[], next: AutomationView): AutomationView[] {
  const idx = list.findIndex((a) => a.id === next.id)
  if (idx < 0) return [...list, next]
  const copy = list.slice()
  copy[idx] = next
  return copy
}

export function useAutomations(enabled: boolean): AutomationsApi {
  const hub = useOptionalWsHub()
  const [automations, setAutomations] = useState<AutomationView[]>([])
  const [now, setNow] = useState(() => Date.now())
  const [loading, setLoading] = useState(enabled)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    try {
      const res = await api.get<{ automations: AutomationView[] }>('/automations')
      if (mountedRef.current) setAutomations(res.automations)
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void (async () => {
      await refresh()
      if (!cancelled) setLoading(false)
    })()
    return () => {
      cancelled = true
    }
  }, [enabled, refresh])

  useEffect(() => {
    if (!enabled || !hub) return
    return hub.addListener((frame) => {
      if (frame.kind === 'automations-snapshot') {
        setAutomations(frame.automations)
        setNow(frame.now)
        setError(null)
      } else if (frame.kind === 'automation-changed') {
        setNow(frame.now)
        if (frame.action === 'removed') {
          setAutomations((prev) => prev.filter((a) => a.id !== frame.id))
        } else if (frame.automation) {
          const next = frame.automation
          setAutomations((prev) => upsert(prev, next))
        }
      }
    })
  }, [enabled, hub])

  useEffect(() => {
    if (!enabled) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [enabled])

  const request = useCallback(async <T,>(run: () => Promise<T>): Promise<T> => {
    try {
      const out = await run()
      if (mountedRef.current) setError(null)
      return out
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (mountedRef.current) setError(message)
      throw err
    }
  }, [])

  const create = useCallback(
    async (input: AutomationCreateInput) =>
      request(async () => {
        const res = await api.post<{ automation: AutomationView }>('/automations', input)
        if (mountedRef.current) setAutomations((prev) => upsert(prev, res.automation))
        return res.automation
      }),
    [request],
  )

  const update = useCallback(
    async (id: string, input: AutomationUpdateInput) =>
      request(async () => {
        const res = await api.patch<{ automation: AutomationView }>(`/automations/${id}`, input)
        if (mountedRef.current) setAutomations((prev) => upsert(prev, res.automation))
        return res.automation
      }),
    [request],
  )

  const pause = useCallback(
    async (id: string) => {
      await request(async () => {
        const res = await api.post<{ automation: AutomationView }>(`/automations/${id}/pause`)
        if (mountedRef.current) setAutomations((prev) => upsert(prev, res.automation))
      })
    },
    [request],
  )

  const resume = useCallback(
    async (id: string) => {
      await request(async () => {
        const res = await api.post<{ automation: AutomationView }>(`/automations/${id}/resume`)
        if (mountedRef.current) setAutomations((prev) => upsert(prev, res.automation))
      })
    },
    [request],
  )

  const run = useCallback(
    async (id: string) => {
      await request(async () => {
        const res = await api.post<{ automation: AutomationView }>(`/automations/${id}/run`)
        if (mountedRef.current) setAutomations((prev) => upsert(prev, res.automation))
      })
    },
    [request],
  )

  const remove = useCallback(
    async (id: string) => {
      await request(async () => {
        await api.delete(`/automations/${id}`)
        if (mountedRef.current) setAutomations((prev) => prev.filter((a) => a.id !== id))
      })
    },
    [request],
  )

  const clearError = useCallback(() => setError(null), [])

  return { automations, now, loading, error, clearError, refresh, create, update, pause, resume, run, remove }
}
