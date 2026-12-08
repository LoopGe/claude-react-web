// Per-plugin live Tool Provider section.
//
// The global tab reads every registered server; this section narrows the same
// `/tool-servers` snapshot to the plugin whose detail page is open. It keeps
// the loading/error/empty wording aligned with ToolServersPane. The per-server
// switch edits the GLOBAL default (`config.firstPartyTools`); a session
// override, where one exists, still wins for that session.
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import { useT } from '../../i18n/useT'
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
  const t = useT('pluginCenter')
  const declared = plugin.contributions.toolServers
  const live = state.status === 'ready'
    ? state.servers.filter((server) => server.pluginId === plugin.id)
    : []
  const activeCount = live.filter((server) => server.active).length
  const emptyText = declared.length === 0
    ? t('toolServers.noContribution')
    : t('toolServers.noLive', {
        ids: declared.map((server) => server.id).join(', '),
      })

  return (
    <section className="settings-group">
      <div className="settings-group-head">
        <h4>{t('toolServers.title')}</h4>
        <span className="settings-group-desc">
          {state.status === 'ready'
            ? t('toolServers.count', {
                count: live.length,
                servers: t.plural('toolServers.server', live.length),
                active: activeCount,
              })
            : t('toolServers.liveDesc')}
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
