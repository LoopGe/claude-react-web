// Global Agents pane for the Extensions page.
//
// YAML presets are app-wide (one catalog shared by every session), so the
// catalog lives beside the other capability surfaces rather than in Global
// Settings. The editor's skill catalog needs the server default cwd; `/config`
// carries it without pulling the full settings payload.
import { useEffect, useState } from 'react'
import { api } from '../../hooks/useApi'
import { AgentDefinitionsTab } from '../agent-definitions/AgentDefinitionsTab'

export function AgentsPane() {
  const [cwd, setCwd] = useState('')
  useEffect(() => {
    let alive = true
    api.get<{ defaults?: { cwd?: string } }>('/config')
      .then((cfg) => {
        if (alive) setCwd(cfg.defaults?.cwd ?? '')
      })
      .catch((e) => {
        // The catalog still works without a project cwd; only the editor's
        // project-skill catalog depends on it.
        console.error('Failed to read defaults.cwd for the Agents pane:', e)
      })
    return () => { alive = false }
  }, [])
  return <AgentDefinitionsTab cwd={cwd} />
}
