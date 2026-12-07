// Per-plugin live Tool Provider section.
//
// The global tab reads every registered server; this section narrows the same
// `/tool-servers` snapshot to the plugin whose detail page is open. It keeps
// the loading/error/empty wording aligned with ToolServersPane. The per-server
// switch edits the GLOBAL default (`config.firstPartyTools`); a session
// override, where one exists, still wins for that session.
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import type { ToolServersState } from './tool-server-diagnostics'
import { ToolServerList, type ToolServerDefaults } from './ToolServerRow'
import { ToolServersError, ToolServersLoading } from './ToolServersPane'

export function ToolServersSection({
  plugin,
  state,
  onRetry,
  defaults,
  onToggleDefault,
  busyServerId,
}: {
  plugin: AppPluginClientInfo
  state: ToolServersState
  onRetry?: () => void
  defaults?: ToolServerDefaults
  onToggleDefault?: (serverId: string, enabled: boolean) => void
  busyServerId?: string | null
}) {
  const declared = plugin.contributions.toolServers
  const live = state.status === 'ready'
    ? state.servers.filter((server) => server.pluginId === plugin.id)
    : []
  const activeCount = live.filter((server) => server.active).length
  const emptyText = declared.length === 0
    ? 'This plugin declares no Tool Provider contribution.'
    : `No live Tool Provider is registered for ${declared.map((server) => server.id).join(', ')}. `
      + 'The plugin may be disabled or failed to activate.'

  return (
    <section className="settings-group">
      <div className="settings-group-head">
        <h4>Tool servers</h4>
        <span className="settings-group-desc">
          {state.status === 'ready'
            ? `${live.length} server${live.length === 1 ? '' : 's'} · ${activeCount} active`
            : 'Live Tool Provider registrations owned by this plugin.'}
        </span>
      </div>
      <div className="settings-group-body">
        {state.status === 'loading' && <ToolServersLoading />}
        {state.status === 'error' && (
          <ToolServersError message={state.message} onRetry={onRetry} />
        )}
        {state.status === 'ready' && (
          <ToolServerList
            servers={live}
            emptyText={emptyText}
            defaults={defaults}
            onToggleDefault={onToggleDefault}
            busyServerId={busyServerId}
          />
        )}
      </div>
    </section>
  )
}
