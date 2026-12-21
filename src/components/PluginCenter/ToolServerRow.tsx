// One server row shared by the global Tool servers tab and each plugin detail.
// Rows use the same row-list surface as the Installed plugins: fixed trailing
// switch column, one entity per row.
import { StatusBadge } from '../StatusBadge'
import { Switch } from '../Switch'
import { IconWorkflow } from '../icons/ToolIcons'
import { useLocalizedText } from '../../i18n/localizedText'
import { useT } from '../../i18n/useT'
import type { ToolServerDiagnostic } from './tool-server-diagnostics'
import { toolServerFqn } from './tool-server-diagnostics'
import { usePluginRegistry } from '../../app-plugins/usePluginRegistry'
import { PluginAssetIcon } from './PluginIcon'
import { toolServerIconSrc } from './plugin-icon-url'

/** The global-default enable map read from `/config` (`firstPartyTools`). A
 *  server absent from the map falls back to its registry `defaultEnabled`;
 *  per-session overrides live in the session and are not edited here. */
export type ToolServerDefaults = Record<string, { enabled: boolean }>

export function ToolServerList({
  servers,
  emptyText,
  defaults,
  onToggleDefault,
  busyServerId,
}: {
  servers: ToolServerDiagnostic[]
  emptyText: string
  defaults?: ToolServerDefaults
  onToggleDefault?: (serverId: string, enabled: boolean) => void
  busyServerId?: string | null
}) {
  if (servers.length === 0) return <p className="app-plugins-empty">{emptyText}</p>
  // Every switch locks while ANY default write is in flight: the write carries
  // the whole map, so two overlapping writes could drop one of the changes.
  const busy = busyServerId != null
  return (
    <ul className="app-plugins-list">
      {servers.map((server) => (
        <ToolServerRow
          key={server.id}
          server={server}
          defaultEnabled={defaults?.[server.id]?.enabled}
          onToggleDefault={onToggleDefault}
          busy={busy}
        />
      ))}
    </ul>
  )
}

export function ToolServerRow({
  server,
  defaultEnabled,
  onToggleDefault,
  busy,
}: {
  server: ToolServerDiagnostic
  /** Global default the host will use when a session carries no override. */
  defaultEnabled?: boolean
  onToggleDefault?: (serverId: string, enabled: boolean) => void
  busy?: boolean
}) {
  const tStatus = useT('status')
  const text = useLocalizedText()
  const registry = usePluginRegistry()
  const title = text(server.title) ?? server.id
  const description = text(server.description)
  const enabled = defaultEnabled ?? server.defaultEnabled
  const iconSrc = toolServerIconSrc(registry.get(server.pluginId), server)
  return (
    <li className="app-plugins-row">
      <div className="app-plugins-card app-tool-server-card">
        <span className="app-plugins-card-icon" aria-hidden="true">
          <PluginAssetIcon src={iconSrc} fallback={<IconWorkflow size={20} />} />
        </span>
        <div className="app-plugins-card-main">
          <div className="app-plugins-row-head">
            <div className="app-plugins-row-toggle">
              <span className="app-plugins-name">{title}</span>
              <StatusBadge tone="muted">
                {server.source === 'bundled' ? tStatus('toolServer.bundled') : tStatus('toolServer.installed')}
              </StatusBadge>
              <StatusBadge tone={server.active ? 'accent' : 'warn'}>
                {server.active ? tStatus('toolServer.active') : tStatus('toolServer.inactive')}
              </StatusBadge>
              {server.requiresCwd && <StatusBadge tone="warn">{tStatus('toolServer.requiresCwd')}</StatusBadge>}
            </div>
          </div>
          {description && <p className="app-plugins-desc">{description}</p>}
          <div className="app-plugins-meta">
            <code>{server.id}</code>
          </div>
          <ul className="app-tool-server-tools">
            {server.tools.map((tool) => (
              <li key={tool.name}>
                <code>{toolServerFqn(server, tool.name)}</code>
                {tool.readOnly && <StatusBadge tone="accent">{tStatus('toolServer.readOnly')}</StatusBadge>}
                {tool.destructive && <StatusBadge tone="danger">{tStatus('toolServer.destructive')}</StatusBadge>}
              </li>
            ))}
            {server.tools.length === 0 && <li>{tStatus('toolServer.none')}</li>}
          </ul>
        </div>
        {onToggleDefault && (
          <div className="app-plugins-row-actions">
            <Switch
              checked={enabled}
              onChange={(next) => onToggleDefault(server.id, next)}
              label={tStatus('toolServer.toggleDefault', { name: title })}
              disabled={busy}
            />
          </div>
        )}
      </div>
    </li>
  )
}
