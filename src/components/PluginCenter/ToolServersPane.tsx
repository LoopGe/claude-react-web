// Tool Provider diagnostics for the Plugin Center.
//
// The page owns the `/tool-servers` fetch so the global tab and every plugin
// detail read the same snapshot. This file only renders that snapshot, grouped
// by plugin, using the same ToolServerRow as the detail section. Host built-in
// servers group under a synthetic owner id rendered as "Built-in".
import { HOST_TOOL_PLUGIN_ID } from '../../../shared/first-party.js'
import { useT } from '../../i18n/useT'
import type { ToolServerDiagnostic, ToolServersState } from './tool-server-diagnostics'
import { ToolServerList, type ToolServerDefaults } from './ToolServerRow'

export function ToolServersLoading() {
  return <p className="app-plugins-empty" role="status">Reading tool servers…</p>
}

export function ToolServersError({
  message,
  onRetry,
}: {
  message: string
  onRetry?: () => void
}) {
  return (
    <div className="modal-error" role="alert">
      Failed to read tool servers: {message}
      {onRetry && (
        <button className="btn btn-sm" type="button" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  )
}

export function ToolServersPane({
  state,
  onRetry,
  defaults,
  onToggleDefault,
  busyServerId,
}: {
  state: ToolServersState
  onRetry?: () => void
  defaults?: ToolServerDefaults
  onToggleDefault?: (serverId: string, enabled: boolean) => void
  busyServerId?: string | null
}) {
  const tStatus = useT('status')
  if (state.status === 'loading') return <ToolServersLoading />
  if (state.status === 'error') return <ToolServersError message={state.message} onRetry={onRetry} />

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

  const byPlugin = new Map<string, ToolServerDiagnostic[]>()
  for (const server of state.servers) {
    const list = byPlugin.get(server.pluginId) ?? []
    list.push(server)
    byPlugin.set(server.pluginId, list)
  }

  return (
    <div className="settings-stack">
      {[...byPlugin.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([pluginId, servers]) => (
        <section className="settings-group" key={pluginId}>
          <div className="settings-group-head">
            <h4>{pluginId === HOST_TOOL_PLUGIN_ID ? tStatus('toolServer.builtinGroup') : pluginId}</h4>
            <span className="settings-group-desc">
              {servers.length} server{servers.length === 1 ? '' : 's'} · {servers.filter((s) => s.active).length} active
            </span>
          </div>
          <div className="settings-group-body">
            <ToolServerList
              servers={servers}
              emptyText="No servers registered."
              defaults={defaults}
              onToggleDefault={onToggleDefault}
              busyServerId={busyServerId}
            />
          </div>
        </section>
      ))}
    </div>
  )
}
