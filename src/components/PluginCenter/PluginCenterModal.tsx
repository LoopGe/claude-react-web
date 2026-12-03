// Plugin Center — the single entry for app plugins.
//
// Replaces the App Plugins tab that used to live in Global Settings. Two
// panes: Installed (registry + per-plugin settings, unchanged content) and
// Discover (marketplace catalogs). The Claude plugin marketplace (mp-ops) is
// intentionally NOT here yet — Phase 2d folds it into the same card language.
import { useCallback, useRef, useState } from 'react'
import { Overlay } from '../Overlay'
import { IconPlus, IconX } from '../icons/ToolIcons'
import { AppPluginsTab } from '../AppPluginsTab'
import { AppPluginMarketplaceSection } from '../AppPluginMarketplaceSection'
import { usePluginRegistry } from '../../app-plugins/usePluginRegistry'
import { PluginInstallDialog } from './PluginInstallDialog'
import { ToolServersPane } from './ToolServersPane'

type Pane = 'installed' | 'discover' | 'toolServers'

export function PluginCenterModal({ open, onClose, initialPane = 'installed' }: {
  open: boolean
  onClose: () => void
  initialPane?: Pane
}) {
  const [pane, setPane] = useState<Pane>(initialPane)
  const saveAllRef = useRef<(() => Promise<void>) | null>(null)
  const [saving, setSaving] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const { refresh } = usePluginRegistry()

  const save = useCallback(async () => {
    setSaving(true)
    try {
      await saveAllRef.current?.()
    } finally {
      setSaving(false)
    }
  }, [])

  return (
    <Overlay variant="globalSettings" ariaLabel="Plugin Center" open={open} onClose={onClose} inertOnExit>
      <div className="modal-header">
        <h3>Plugin Center</h3>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button className="btn" onClick={() => setAddOpen(true)} aria-label="Add plugin">
            <IconPlus size={14} /> Add plugin
          </button>
          <button className="btn" onClick={() => { setAddOpen(false); onClose() }} style={{ padding: '2px 10px' }} aria-label="Close"><IconX size={14} /></button>
        </div>
      </div>

      <div className="global-settings-tabs" role="tablist" aria-label="Plugin Center sections">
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
            ? <AppPluginsTab saveAllRef={saveAllRef} showMarketplace={false} />
            : pane === 'discover'
              ? <AppPluginMarketplaceSection />
              : <ToolServersPane />}
        </div>
      </div>

      {pane === 'installed' && (
        <div className="modal-footer">
          <button className="btn" onClick={onClose}>Close</button>
          <button className="btn btn-primary" onClick={() => void save()} disabled={saving}>
            {saving ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      )}

      <PluginInstallDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onInstalled={refresh}
      />
    </Overlay>
  )
}
