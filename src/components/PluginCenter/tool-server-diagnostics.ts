// Shared live Tool Provider diagnostics for the Plugin Center.
//
// `/tool-servers` reads the ToolServerRegistry rather than plugin manifests, so
// detail pages and the global diagnostics tab can show whether a declared
// server actually registered, its active lease state and the tool FQNs the
// agent sees.
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../hooks/useApi'
import type { LocalizedText } from '../../../shared/app-plugins/localized-text.js'

export interface ToolServerDiagnostic {
  id: string
  pluginId: string
  source: 'bundled' | 'installed'
  /** `ToolServerInfo.title/description` are LocalizedText — a manifest may
   *  declare a language map. Render sites resolve them with
   *  `useLocalizedText` (plain strings pass through untouched). */
  title: LocalizedText
  description?: LocalizedText
  defaultEnabled: boolean
  requiresCwd: boolean
  active: boolean
  tools: Array<{ name: string; description: string; readOnly: boolean; destructive: boolean }>
}

export type ToolServersState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; servers: ToolServerDiagnostic[] }

export function toolServerFqn(server: ToolServerDiagnostic, toolName: string): string {
  return `mcp__${server.id}__${toolName}`
}

/** Loads the registry once per open, then on demand after mutations. */
export function useToolServerDiagnostics(active: boolean) {
  const [state, setState] = useState<ToolServersState>({ status: 'loading' })
  const requestSeq = useRef(0)

  const reload = useCallback(async (quiet = false) => {
    const seq = ++requestSeq.current
    if (!quiet) setState({ status: 'loading' })
    try {
      const res = await api.get<{ servers?: ToolServerDiagnostic[] }>('/tool-servers')
      if (seq === requestSeq.current) {
        setState({ status: 'ready', servers: res.servers ?? [] })
      }
    } catch (error) {
      if (seq === requestSeq.current) {
        setState({
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }, [])

  useEffect(() => {
    if (!active) return
    // Defer past the effect body: loading is a render-visible transition, and
    // calling it synchronously here would cascade an extra render on open.
    const timer = setTimeout(() => {
      void reload()
    }, 0)
    return () => clearTimeout(timer)
  }, [active, reload])

  return { state, reload }
}
