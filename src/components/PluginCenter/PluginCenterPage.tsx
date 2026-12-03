// Plugin Center — the single entry for app plugins.
//
// Full-page surface (not a settings sub-tab): Installed, Discover and Tool
// servers. Installed is the ownership-grouped inventory; Discover is the
// marketplace catalog. The page owns navigation only — enabling, configuration
// and removal stay on each plugin card/detail so nothing depends on a global
// "Save changes" footer.
import { useState } from 'react'
import { Overlay } from '../Overlay'
import { IconPlus, IconRefresh, IconX } from '../icons/ToolIcons'
import { AppPluginsTab } from '../AppPluginsTab'
import { AppPluginMarketplaceSection } from '../AppPluginMarketplaceSection'
import { usePluginRegistry } from '../../app-plugins/usePluginRegistry'
import { PluginInstallDialog } from './PluginInstallDialog'
import { ToolServersPane } from './ToolServersPane'

type Pane = 'installed' | 'discover' | 'toolServers'

export function PluginCenterPage({ open, onClose, initialPane = 'installed' }: {
  open: boolean
  onClose: () => void
  initialPane?: Pane
}) {
  const [pane, setPane] = useState<Pane>(initialPane)
  const [addOpen, setAddOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const { refresh } = usePluginRegistry()

  const refreshRegistry = async () => {
    setRefreshing(true)
    try {
      await refresh()
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <Overlay
      variant="globalSettings"
      cardClassName="plugin-center-page"
      ariaLabel="Plugins"
      open={open}
      onClose={onClose}
      inertOnExit
    >
      <div className="modal-header plugin-center-header">
        <div className="plugin-center-heading">
          <h3>Plugins</h3>
          <p>Install, enable and configure the plugins available to this workspace.</p>
        </div>
        <div className="plugin-center-header-actions">
          <button
            className="btn"
            onClick={() => void refreshRegistry()}
            disabled={refreshing}
            aria-label="Refresh plugins"
          >
            <IconRefresh size={14} /> {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
          <button className="btn" onClick={() => setAddOpen(true)} aria-label="Add plugin">
            <IconPlus size={14} /> Add plugin
          </button>
          <button
            className="btn plugin-center-close"
            onClick={() => { setAddOpen(false); onClose() }}
            aria-label="Close"
          >
            <IconX size={14} />
          </button>
        </div>
      </div>

      <div className="global-settings-tabs" role="tablist" aria-label="Plugin sections">
        <button
          role="tab"
          aria-selected={pane === 'installed'}
          className={`global-settings-tab${pane === 'installed' ? ' active' : ''}`}
          onClick={() => setPane('installed')}
        >
          Installed
        </button>
        <button
          role="tab"
          aria-selected={pane === 'discover'}
          className={`global-settings-tab${pane === 'discover' ? ' active' : ''}`}
          onClick={() => setPane('discover')}
        >
          Discover
        </button>
        <button
          role="tab"
          aria-selected={pane === 'toolServers'}
          className={`global-settings-tab${pane === 'toolServers' ? ' active' : ''}`}
          onClick={() => setPane('toolServers')}
        >
          Tool servers
        </button>
      </div>

      <div className="global-settings-body">
        <div className="global-settings-body-content">
          {pane === 'installed'
            ? <AppPluginsTab />
            : pane === 'discover'
              ? <AppPluginMarketplaceSection />
              : <ToolServersPane />}
        </div>
      </div>

      <PluginInstallDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onInstalled={refresh}
      />
    </Overlay>
  )
}
