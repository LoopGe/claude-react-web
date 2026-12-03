// Plugin Center — the single entry for app plugins.
//
// Full-page surface: Installed (ownership-grouped inventory and per-plugin
// detail), Discover (marketplace catalog) and Tool servers. Mutations stay
// here so the list and detail share one busy/error/uninstall flow; each detail
// section saves itself, with no page-level save footer.
import { useEffect, useRef, useState } from 'react'
import { Overlay } from '../Overlay'
import { IconPlus, IconRefresh, IconX } from '../icons/ToolIcons'
import { AppPluginMarketplaceSection } from '../AppPluginMarketplaceSection'
import { ConfirmDialog } from '../ConfirmDialog'
import { usePluginRegistry } from '../../app-plugins/usePluginRegistry'
import { api, apiRequest } from '../../hooks/useApi'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import { PluginCenterInstalledPane } from './PluginCenterInstalledPane'
import { PluginDetail } from './PluginDetail'
import { PluginInstallDialog } from './PluginInstallDialog'
import { ToolServersPane } from './ToolServersPane'
import { useToolServerDiagnostics } from './tool-server-diagnostics'

type Pane = 'installed' | 'discover' | 'toolServers'

export function PluginCenterPage({ open, onClose, initialPane = 'installed' }: {
  open: boolean
  onClose: () => void
  initialPane?: Pane
}) {
  const { plugins, refresh } = usePluginRegistry()
  const { state: toolServers, reload: reloadToolServers } = useToolServerDiagnostics(open)
  const [pane, setPane] = useState<Pane>(initialPane)
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [pendingRemove, setPendingRemove] = useState<AppPluginClientInfo | null>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const listScrollTop = useRef(0)
  const restoreListScroll = useRef(false)

  // The plugin can disappear from the WS snapshot while its detail is open
  // (uninstalled elsewhere / refresh). `selectedPlugin` then resolves to null
  // and the Installed branch below falls back to the list.
  const selectedPlugin = plugins.find((plugin) => plugin.id === selectedPluginId) ?? null

  useEffect(() => {
    const body = bodyRef.current
    if (!body) return
    if (selectedPluginId) {
      body.scrollTop = 0
    } else if (restoreListScroll.current) {
      body.scrollTop = listScrollTop.current
      restoreListScroll.current = false
    }
  }, [selectedPluginId])

  const selectPane = (next: Pane) => {
    setPane(next)
    setSelectedPluginId(null)
    setError(null)
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }

  const openPlugin = (id: string) => {
    listScrollTop.current = bodyRef.current?.scrollTop ?? 0
    setSelectedPluginId(id)
    setError(null)
  }

  const backToList = () => {
    restoreListScroll.current = true
    setSelectedPluginId(null)
  }

  const refreshRegistry = async () => {
    setRefreshing(true)
    setError(null)
    try {
      await refresh()
      await reloadToolServers(true)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setRefreshing(false)
    }
  }

  const setEnabled = async (plugin: AppPluginClientInfo, enabled: boolean) => {
    setBusyId(plugin.id)
    setError(null)
    try {
      await api.post(`/app-plugins/${encodeURIComponent(plugin.id)}/${enabled ? 'enable' : 'disable'}`)
      await refresh()
      await reloadToolServers(true)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusyId(null)
    }
  }

  const uninstall = async (plugin: AppPluginClientInfo, deleteData: boolean) => {
    setBusyId(plugin.id)
    setError(null)
    try {
      await apiRequest(`/app-plugins/${encodeURIComponent(plugin.id)}`, {
        method: 'DELETE',
        body: JSON.stringify({ confirm: true, deleteData }),
      })
      if (selectedPluginId === plugin.id) {
        restoreListScroll.current = true
        setSelectedPluginId(null)
      }
      await refresh()
      await reloadToolServers(true)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusyId(null)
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
          onClick={() => selectPane('installed')}
        >
          Installed
        </button>
        <button
          role="tab"
          aria-selected={pane === 'discover'}
          className={`global-settings-tab${pane === 'discover' ? ' active' : ''}`}
          onClick={() => selectPane('discover')}
        >
          Discover
        </button>
        <button
          role="tab"
          aria-selected={pane === 'toolServers'}
          className={`global-settings-tab${pane === 'toolServers' ? ' active' : ''}`}
          onClick={() => selectPane('toolServers')}
        >
          Tool servers
        </button>
      </div>

      <div className="global-settings-body" ref={bodyRef}>
        <div className="global-settings-body-content">
          {error && <div className="modal-error">{error}</div>}

          {pane === 'installed' && selectedPlugin
            ? (
                <PluginDetail
                  plugin={selectedPlugin}
                  busy={busyId !== null}
                  toolServers={toolServers}
                  onReloadToolServers={() => void reloadToolServers()}
                  onBack={backToList}
                  onToggleEnabled={(enabled) => void setEnabled(selectedPlugin, enabled)}
                  onRequestRemove={() => setPendingRemove(selectedPlugin)}
                />
              )
            : pane === 'installed'
              ? (
                  <PluginCenterInstalledPane
                    plugins={plugins}
                    busyId={busyId}
                    onOpen={openPlugin}
                    onToggleEnabled={(plugin, enabled) => void setEnabled(plugin, enabled)}
                    onRequestRemove={setPendingRemove}
                  />
                )
              : pane === 'discover'
                ? <AppPluginMarketplaceSection />
                : <ToolServersPane state={toolServers} onRetry={() => void reloadToolServers()} />}
        </div>
      </div>

      {pendingRemove && (
        <ConfirmDialog
          title="Remove plugin?"
          message={(
            <>
              <p>
                <strong>{pendingRemove.name}</strong> will be uninstalled and disabled.
                Plugin data is kept unless you check the box below.
              </p>
            </>
          )}
          confirmLabel="Remove plugin"
          destructive
          busy={busyId !== null}
          checkboxLabel="Also delete this plugin's stored data"
          onConfirm={(deleteData) => {
            const plugin = pendingRemove
            setPendingRemove(null)
            return uninstall(plugin, deleteData)
          }}
          onCancel={() => setPendingRemove(null)}
        />
      )}

      <PluginInstallDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onInstalled={async () => {
          await refresh()
          await reloadToolServers(true)
        }}
      />
    </Overlay>
  )
}
