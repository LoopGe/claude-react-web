import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import { useLocalizedText } from '../../i18n/localizedText'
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
  // Sort on what the user actually reads, not the raw label map.
  const text = useLocalizedText()
  const label = (plugin: AppPluginClientInfo) => text(plugin.name) ?? plugin.id
  const byLabel = (a: AppPluginClientInfo, b: AppPluginClientInfo) => label(a).localeCompare(label(b))
  // Bundled and user-installed plugins share one surface: both are available
  // to this workspace, and the ownership split was only ever a grouping UI.
  const sorted = [...plugins].sort(byLabel)
  const busy = busyId !== null

  return (
    <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>Installed</h4>
          <span className="settings-group-desc">
            Available to this workspace. Disable a plugin to stop loading it.
          </span>
        </div>
        <div className="settings-group-body">
          <ul className="app-plugins-list">
            {sorted.length === 0 && (
              <li className="app-plugins-empty">
                No installed plugins yet. Use Add plugin to install one.
              </li>
            )}
            {sorted.map((plugin) => (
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
