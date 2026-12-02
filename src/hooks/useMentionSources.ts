// Declared plugin mention sources (`@<prefix><id>`), fetched once per session.
//
// An affordance, not a contract: the send path re-resolves the token from the
// text, so a stale list can only produce a token that stays literal. Under the
// mentions kill switch the server answers an empty list and the menu shows
// nothing extra.

import { useEffect, useRef, useState } from 'react'
import { api } from './useApi'

export interface MentionSourceInfo {
  id: string
  prefix: string
  title: string
  icon?: string
}

const EMPTY: MentionSourceInfo[] = []

export function useMentionSources(sessionId: string | null, enabled: boolean): MentionSourceInfo[] {
  const [sources, setSources] = useState<MentionSourceInfo[]>(EMPTY)
  const loadedFor = useRef<string | null>(null)

  useEffect(() => {
    if (!enabled || sessionId === null) return
    if (loadedFor.current === sessionId) return
    loadedFor.current = sessionId
    let cancelled = false
    api
      .get<{ sources: MentionSourceInfo[] }>(`/sessions/${encodeURIComponent(sessionId)}/mention-sources`)
      .then((res) => {
        if (cancelled) return
        setSources(Array.isArray(res.sources) ? res.sources : EMPTY)
      })
      .catch(() => {
        // Retry on the next mount instead of caching the failure.
        if (!cancelled) loadedFor.current = null
      })
    return () => {
      cancelled = true
    }
  }, [enabled, sessionId])

  return sources
}
