// The composer's action-mention candidates (`@agent:` / `$skill` /
// `@plugin:`), fetched once per session and cached in memory.
//
// The picker is an affordance, not a contract: the server still validates the
// token against the live catalog at send time, so a stale list can only insert
// a token that stays literal — never an error. A failed fetch degrades to an
// empty catalog and is retried the next time the picker opens.

import { useEffect, useRef, useState } from 'react'
import { api } from './useApi'

export interface MentionCatalog {
  agents: string[]
  skills: string[]
  plugins: string[]
  /** One-line description per plugin name (phase 7.8). Optional: the server
   *  omits entries it cannot describe, and a stale response simply means the
   *  picker shows its kind label. */
  pluginDescriptions?: Record<string, string>
  /** MCP server names per plugin (phase 7.9), names only. Same optionality. */
  pluginMcpServers?: Record<string, string[]>
  /** One-line description per skill name (phase 7.9). Same optionality. */
  skillDescriptions?: Record<string, string>
}

const EMPTY: MentionCatalog = { agents: [], skills: [], plugins: [] }

export function useMentionCatalog(sessionId: string | null, enabled: boolean): MentionCatalog {
  const [catalog, setCatalog] = useState<MentionCatalog>(EMPTY)
  const loadedFor = useRef<string | null>(null)

  useEffect(() => {
    if (!enabled || sessionId === null) return
    if (loadedFor.current === sessionId) return
    loadedFor.current = sessionId
    let cancelled = false
    api
      .get<MentionCatalog>(`/sessions/${encodeURIComponent(sessionId)}/mention-catalog`)
      .then((res) => {
        if (cancelled) return
        setCatalog({
          agents: res.agents ?? [],
          skills: res.skills ?? [],
          plugins: res.plugins ?? [],
          ...(res.pluginDescriptions === undefined ? {} : { pluginDescriptions: res.pluginDescriptions }),
          ...(res.pluginMcpServers === undefined ? {} : { pluginMcpServers: res.pluginMcpServers }),
          ...(res.skillDescriptions === undefined ? {} : { skillDescriptions: res.skillDescriptions }),
        })
      })
      .catch(() => {
        // Drop the marker so a later open retries instead of caching the failure.
        if (!cancelled) loadedFor.current = null
      })
    return () => {
      cancelled = true
    }
  }, [enabled, sessionId])

  return catalog
}
