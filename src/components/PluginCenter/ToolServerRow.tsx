// One server row shared by the global Tool servers tab and each plugin detail.
import { StatusBadge } from '../StatusBadge'
import { useT } from '../../i18n/useT'
import type { ToolServerDiagnostic } from './tool-server-diagnostics'
import { toolServerFqn } from './tool-server-diagnostics'

export function ToolServerList({
  servers,
  emptyText,
}: {
  servers: ToolServerDiagnostic[]
  emptyText: string
}) {
  if (servers.length === 0) return <p className="app-plugins-empty">{emptyText}</p>
  return (
    <ul className="app-plugins-list">
      {servers.map((server) => <ToolServerRow key={server.id} server={server} />)}
    </ul>
  )
}

export function ToolServerRow({ server }: { server: ToolServerDiagnostic }) {
  const tStatus = useT('status')
  return (
    <li className="app-plugins-row">
      <div className="app-plugins-card">
        <div className="app-plugins-card-main">
          <div className="app-plugins-row-head">
            <span className="app-plugins-name">{server.title}</span>
            <StatusBadge tone="muted">
              {server.source === 'bundled' ? tStatus('toolServer.bundled') : tStatus('toolServer.installed')}
            </StatusBadge>
            <StatusBadge tone={server.active ? 'accent' : 'warn'}>
              {server.active ? tStatus('toolServer.active') : tStatus('toolServer.inactive')}
            </StatusBadge>
            {server.requiresCwd && <StatusBadge tone="warn">{tStatus('toolServer.requiresCwd')}</StatusBadge>}
          </div>
          <div className="app-plugins-meta">
            <code>{server.id}</code>
            {server.description && <span>— {server.description}</span>}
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
      </div>
    </li>
  )
}
