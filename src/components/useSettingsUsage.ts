// Usage data for SettingsPanel: lazy detailed context-usage read for the
// Skills tab (with retry/reload invalidation and superseded-request abort) plus
// the pull-only session-usage fetch for the Usage tab.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../hooks/useApi'
import { useSessionUsage, type UseSessionUsageApi } from '../hooks/useSessionUsage'
import type { TFunction } from '../i18n/useT'
import type { ContextUsage } from '../types/context-usage'
import type { SessionInfo } from '../types'
import type { useToast } from '../hooks/useToast'
import type { SettingsTab } from './settings/settings-tab'

export interface UseSettingsUsageOptions {
  session: SessionInfo
  tab: SettingsTab
  contextUsage?: ContextUsage | null
  onSkillsReloaded?: () => void
  toast: ReturnType<typeof useToast>
  tRuntime: TFunction<'runtime'>
}

export interface UseSettingsUsageResult {
  sessionUsage: UseSessionUsageApi
  detailedUsage: ContextUsage | null
  usage: ContextUsage | null
  usageError: boolean
  loadingUsage: boolean
  reloadingSkills: boolean
  loadDetailedUsage: () => void
  reloadSkills: () => Promise<void>
}

export function useSettingsUsage({
  session,
  tab,
  contextUsage,
  onSkillsReloaded,
  toast,
  tRuntime,
}: UseSettingsUsageOptions): UseSettingsUsageResult {
  // Full context-usage breakdown from the (blocking) REST endpoint. Null
  // until it is fetched — now automatic when the Skills tab opens (see the
  // effect near loadDetailedUsage()).
  const [detailedUsage, setDetailedUsage] = useState<ContextUsage | null>(null)
  // True when the last detailed-fetch attempt failed — the Skills tab offers
  // a retry link. Cleared on the next successful read.
  const [usageError, setUsageError] = useState(false)
  const [loadingUsage, setLoadingUsage] = useState(false)
  // One-shot guard so switching away from and back to the Skills tab doesn't
  // re-fire the request.
  const usageFetchedRef = useRef(false)
  // Session usage (cost / duration / rate limits) — pull-only, fetched on
  // demand when the Usage tab mounts (UsagePanel's mount effect calls
  // refresh()). The hook itself never fires a request by itself.
  const sessionUsage = useSessionUsage(session.id)

  // Lazy-load the detailed context-usage breakdown (the Skills tab reads
  // its `skills` section). This is the BLOCKING SDK control request we
  // deliberately keep off the panel-open path; it fires when the user opens
  // the Skills tab (see the effect below). Fetched once per panel mount.
  // Monotonic token for the detailed fetch. reloadSkills re-arms the
  // one-shot guard mid-flight, so two GETs CAN overlap (retry link / reload
  // are independent entry points); only the LATEST request may write state —
  // a stale pre-reload response landing last must not silently overwrite
  // fresh numbers.
  const usageFetchSeqRef = useRef(0)
  // The GET is a blocking SDK control request serialized on the CLI
  // subprocess — a superseded request is aborted, not just ignored, so it
  // can't hold the control channel and delay its replacement.
  const usageAbortRef = useRef<AbortController | null>(null)
  // Panel unmount (session switch / close) releases an in-flight read too.
  useEffect(() => () => { usageAbortRef.current?.abort() }, [])
  const loadDetailedUsage = useCallback(() => {
    if (usageFetchedRef.current || !session.running) return
    usageFetchedRef.current = true
    usageAbortRef.current?.abort()
    const ac = new AbortController()
    usageAbortRef.current = ac
    const seq = ++usageFetchSeqRef.current
    setLoadingUsage(true)
    api
      .get<{ usage: unknown }>(`/sessions/${session.id}/context-usage`, { signal: ac.signal })
      .then((r) => {
        if (seq !== usageFetchSeqRef.current) return // superseded
        setDetailedUsage(r.usage as ContextUsage)
        setUsageError(false)
      })
      .catch(() => {
        if (seq !== usageFetchSeqRef.current) return // superseded / aborted
        usageFetchedRef.current = false /* allow retry */
        setUsageError(true)
      })
      .finally(() => {
        if (seq === usageFetchSeqRef.current) setLoadingUsage(false)
      })
  }, [session.id, session.running])

  // Opening the Skills tab IS the request for the breakdown. The one-shot
  // guard above makes this idempotent. Deferred through setTimeout so the
  // synchronous setLoadingUsage inside loadDetailedUsage never runs during
  // the effect body (react-hooks/set-state-in-effect).
  useEffect(() => {
    if (tab !== 'skills') return
    if (!session.running || session.terminated) return
    const t = setTimeout(() => loadDetailedUsage(), 0)
    return () => clearTimeout(t)
  }, [tab, session.running, session.terminated, loadDetailedUsage])

  // Merge: WS-pushed lite usage keeps tracking every turn; the detailed REST
  // payload (when loaded) supplies the skills breakdown for the Skills tab.
  // We spread detailedUsage FIRST and contextUsage LAST so the live lite
  // fields (totalTokens/maxTokens/percentage/model) always win — otherwise
  // the one-shot detailed snapshot would shadow the live prop and freeze the
  // numbers at the moment the user first opened the Skills tab. Memoized on
  // identity: a fresh literal every render would re-render every consumer on
  // unrelated panel state changes (e.g. title typing).
  const usage: ContextUsage | null = useMemo(
    () => (detailedUsage || contextUsage ? { ...detailedUsage, ...contextUsage } : null),
    [detailedUsage, contextUsage],
  )

  const [reloadingSkills, setReloadingSkills] = useState(false)
  const reloadSkills = useCallback(async () => {
    if (reloadingSkills) return
    setReloadingSkills(true)
    try {
      await api.post(`/sessions/${session.id}/skills/reload`)
      onSkillsReloaded?.()
      // Refresh the token breakdown too: the 'Skills: X/Y loaded' summary
      // and per-skill rows sit directly beside this button and read from
      // the detailed usage snapshot — without a re-fetch they would keep
      // mount-time numbers until the panel remounts. Re-arm the one-shot
      // guard first (loadDetailedUsage early-returns while it is set).
      usageFetchedRef.current = false
      loadDetailedUsage()
    } catch (e) {
      toast.error(tRuntime('settings.skillsReloadFailed', { message: (e as Error).message }))
    } finally {
      setReloadingSkills(false)
    }
  }, [reloadingSkills, session.id, onSkillsReloaded, loadDetailedUsage, toast, tRuntime])

  return {
    sessionUsage,
    detailedUsage,
    usage,
    usageError,
    loadingUsage,
    reloadingSkills,
    loadDetailedUsage,
    reloadSkills,
  }
}
