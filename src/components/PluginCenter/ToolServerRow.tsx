// One server row shared by the global Tool servers tab and each plugin detail.
import { StatusBadge } from '../StatusBadge'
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
  return (
    <li className="app-plugins-row">
      <div className="app-plugins-card">
        <div className="app-plugins-card-main">
          <div className="app-plugins-row-head">
            <span className="app-plugins-name">{server.title}</span>
            <StatusBadge tone="muted">{server.source === 'bundled' ? 'Bundled' : 'Installed'}</StatusBadge>
            <StatusBadge tone={server.active ? 'accent' : 'warn'}>
              {server.active ? 'Active' : 'Inactive'}
            </StatusBadge>
            {server.requiresCwd && <StatusBadge tone="warn">Requires cwd</StatusBadge>}
          </div>
          <div className="app-plugins-meta">
            <code>{server.id}</code>
            {server.description && <span>— {server.description}</span>}
          </div>
          <ul className="app-tool-server-tools">
            {server.tools.map((tool) => (
              <li key={tool.name}>
                <code>{toolServerFqn(server, tool.name)}</code>
                {tool.readOnly && <StatusBadge tone="accent">read-only</StatusBadge>}
                {tool.destructive && <StatusBadge tone="danger">destructive</StatusBadge>}
              </li>
            ))}
            {server.tools.length === 0 && <li>No tools exposed.</li>}
          </ul>
        </div>
      </div>
    </li>
  )
}
