// Tool Provider diagnostics for the Plugin Center.
//
// Reads the live ToolServerRegistry (not the manifest) so a server that is
// declared but failed to register is visibly missing, and a registered server
// shows its owning plugin, lease state and tool list.
import { useEffect, useState } from 'react'
import { api } from '../../hooks/useApi'
import { StatusBadge } from '../StatusBadge'

export interface ToolServerDiagnostic {
  id: string
  pluginId: string
  source: 'bundled' | 'installed'
  title: string
  description?: string
  defaultEnabled: boolean
  requiresCwd: boolean
  active: boolean
  tools: Array<{ name: string; description: string; readOnly: boolean; destructive: boolean }>
}

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; servers: ToolServerDiagnostic[] }

export function ToolServersPane() {
  const [state, setState] = useState<LoadState>({ status: 'loading' })

  useEffect(() => {
    let alive = true
    void api
      .get<{ servers: ToolServerDiagnostic[] }>('/tool-servers')
      .then((res) => {
        if (alive) setState({ status: 'ready', servers: res.servers ?? [] })
      })
      .catch((error: unknown) => {
        if (alive) setState({ status: 'error', message: error instanceof Error ? error.message : String(error) })
      })
    return () => {
      alive = false
    }
  }, [])

  if (state.status === 'loading') {
    return <p className="app-plugins-empty">Reading tool servers…</p>
  }
  if (state.status === 'error') {
    return <div className="modal-error">Failed to read tool servers: {state.message}</div>
  }

  const byPlugin = new Map<string, ToolServerDiagnostic[]>()
  for (const server of state.servers) {
    const list = byPlugin.get(server.pluginId) ?? []
    list.push(server)
    byPlugin.set(server.pluginId, list)
  }

  if (state.servers.length === 0) {
    return (
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>Tool servers</h4>
          <span className="settings-group-desc">
            No Tool Provider is registered. A plugin that declares
            <code> contributes.toolServers </code> but is disabled or failed to activate appears here
            only after it registers.
          </span>
        </div>
      </section>
    )
  }

  return (
    <div className="settings-stack">
      {[...byPlugin.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([pluginId, servers]) => (
        <section className="settings-group" key={pluginId}>
          <div className="settings-group-head">
            <h4>{pluginId}</h4>
            <span className="settings-group-desc">
              {servers.length} server{servers.length === 1 ? '' : 's'} · {servers.filter((s) => s.active).length} active
            </span>
          </div>
          <div className="settings-group-body">
            <ul className="app-plugins-list">
              {servers.map((server) => (
                <li className="app-plugins-row" key={server.id}>
                  <div className="app-plugins-card">
                    <div className="app-plugins-card-main">
                      <div className="app-plugins-row-head">
                        <span className="app-plugins-name">{server.title}</span>
                        <StatusBadge tone="muted">
                          {server.source === 'bundled' ? 'Bundled' : 'Installed'}
                        </StatusBadge>
                        <StatusBadge tone={server.active ? 'accent' : 'warn'}>
                          {server.active ? 'Active' : 'Inactive'}
                        </StatusBadge>
                        {server.requiresCwd && <StatusBadge tone="warn">Requires cwd</StatusBadge>}
                      </div>
                      <div className="app-plugins-meta">
                        <code>{server.id}</code>
                        {server.description && <> — {server.description}</>}
                      </div>
                      <ul className="app-tool-server-tools">
                        {server.tools.map((tool) => (
                          <li key={tool.name}>
                            <code>mcp__{server.id}__{tool.name}</code>
                            {tool.readOnly && <StatusBadge tone="accent">read-only</StatusBadge>}
                            {tool.destructive && <StatusBadge tone="danger">destructive</StatusBadge>}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </section>
      ))}
    </div>
  )
}
