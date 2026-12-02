// Plugin Center — the single entry for app plugins.
//
// Replaces the App Plugins tab that used to live in Global Settings. Two
// panes: Installed (registry + per-plugin settings, unchanged content) and
// Discover (marketplace catalogs). The Claude plugin marketplace (mp-ops) is
// intentionally NOT here yet — Phase 2d folds it into the same card language.
import { useCallback, useRef, useState } from 'react'
import { Overlay } from '../Overlay'
import { IconX } from '../icons/ToolIcons'
import { AppPluginsTab } from '../AppPluginsTab'
import { AppPluginMarketplaceSection } from '../AppPluginMarketplaceSection'

type Pane = 'installed' | 'discover'

export function PluginCenterModal({ open, onClose, initialPane = 'installed' }: {
  open: boolean
  onClose: () => void
  initialPane?: Pane
}) {
  const [pane, setPane] = useState<Pane>(initialPane)
  const saveAllRef = useRef<(() => Promise<void>) | null>(null)
  const [saving, setSaving] = useState(false)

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
        <button className="btn" onClick={onClose} style={{ padding: '2px 10px' }} aria-label="Close"><IconX size={14} /></button>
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
      </div>

      <div className="global-settings-body">
        <div className="global-settings-body-content">
          {pane === 'installed'
            ? <AppPluginsTab saveAllRef={saveAllRef} showMarketplace={false} />
            : <AppPluginMarketplaceSection />}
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
    </Overlay>
  )
}
