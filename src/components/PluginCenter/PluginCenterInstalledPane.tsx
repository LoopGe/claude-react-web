import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import { PluginCard } from './PluginCard'

export function PluginCenterInstalledPane({
  plugins,
  busyId,
  highlightId,
  onOpen,
  onToggleEnabled,
  onRequestRemove,
}: {
  plugins: AppPluginClientInfo[]
  busyId: string | null
  highlightId?: string | null
  onOpen: (id: string) => void
  onToggleEnabled: (plugin: AppPluginClientInfo, enabled: boolean) => void
  onRequestRemove: (plugin: AppPluginClientInfo) => void
}) {
  const bundled = plugins.filter((plugin) => plugin.bundled).sort((a, b) => a.name.localeCompare(b.name))
  const installed = plugins.filter((plugin) => !plugin.bundled).sort((a, b) => a.name.localeCompare(b.name))
  const busy = busyId !== null

  return (
    <div className="settings-stack">
      {bundled.length > 0 && (
        <section className="settings-group">
          <div className="settings-group-head">
            <h4>Bundled</h4>
            <span className="settings-group-desc">
              Ships with the app and is on by default. Disable to turn it off; bundled files
              are not removable and are replaced on app upgrade.
            </span>
          </div>
          <div className="settings-group-body">
            <ul className="app-plugins-list">
              {bundled.map((plugin) => (
                <PluginCard
                  key={plugin.id}
                  plugin={plugin}
                  busy={busy}
                  applying={busyId === plugin.id}
                  highlighted={highlightId === plugin.id}
                  onOpen={() => onOpen(plugin.id)}
                  onToggleEnabled={(enabled) => onToggleEnabled(plugin, enabled)}
                  onRequestRemove={() => {}}
                />
              ))}
            </ul>
          </div>
        </section>
      )}

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>Installed</h4>
          <span className="settings-group-desc">
            Added by you from a folder or marketplace. File status reflects the last
            validation. Running means activation was confirmed by the host, not a live process heartbeat.
          </span>
        </div>
        <div className="settings-group-body">
          <ul className="app-plugins-list">
            {installed.length === 0 && (
              <li className="app-plugins-empty">
                No installed plugins yet. Use Add plugin to install one.
              </li>
            )}
            {installed.map((plugin) => (
              <PluginCard
                key={plugin.id}
                plugin={plugin}
                busy={busy}
                applying={busyId === plugin.id}
                highlighted={highlightId === plugin.id}
                onOpen={() => onOpen(plugin.id)}
                onToggleEnabled={(enabled) => onToggleEnabled(plugin, enabled)}
                onRequestRemove={() => onRequestRemove(plugin)}
              />
            ))}
          </ul>
        </div>
      </section>
    </div>
  )
}
