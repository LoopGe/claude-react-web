// Extensions (formerly Plugin Center) — the single entry for workspace
// capabilities and extensions.
//
// Main-column page (selected from the sidebar, like DSH's Plugins panel):
// Installed (one plugin grid and per-plugin detail), Connectors, Discover
// (marketplace catalog), MCP servers, Skills, Agents and Tool servers.
// Mutations stay here so the list and detail share one busy/error/uninstall
// flow; each detail section saves itself, with no page-level save footer.
// Dialog flows (install, remove) remain overlays.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { IconPlus, IconRefresh, IconSparkles } from '../icons/ToolIcons'
import { AppPluginMarketplaceSection } from '../AppPluginMarketplaceSection'
import { ConfirmDialog } from '../ConfirmDialog'
import { useLocalizedText } from '../../i18n/localizedText'
import { useT } from '../../i18n/useT'
import { usePluginRegistry } from '../../app-plugins/usePluginRegistry'
import { api, apiRequest } from '../../hooks/useApi'
import { useOverlayScrollbar } from '../../hooks/useOverlayScrollbar'
import { useSlidingLens } from '../../hooks/useSlidingLens'
import { useMergedRef } from '../../utils/mergedRef'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import { PluginCenterInstalledPane } from './PluginCenterInstalledPane'
import { PluginDetail } from './PluginDetail'
import { PluginInstallDialog } from './PluginInstallDialog'
import { PluginErrorNotice } from './PluginErrorNotice'
import { McpServersPane } from './McpServersPane'
import { SkillsPane } from './SkillsPane'
import { AgentsPane } from './AgentsPane'
import { ToolServersPane } from './ToolServersPane'
import { ConnectorPane } from './ConnectorPane'
import { useToolServerDiagnostics } from './tool-server-diagnostics'

export type PluginCenterPane =
  | 'installed'
  | 'connectors'
  | 'discover'
  | 'mcpServers'
  | 'skills'
  | 'agents'
  | 'toolServers'

type Pane = PluginCenterPane

const PANE_ORDER: Pane[] = [
  'installed',
  'connectors',
  'discover',
  'mcpServers',
  'skills',
  'agents',
  'toolServers',
]
const PANE_LABEL: Record<
  Pane,
  | 'page.installed'
  | 'page.connectors'
  | 'page.discover'
  | 'page.mcpServers'
  | 'page.skills'
  | 'page.agents'
  | 'page.toolServers'
> = {
  installed: 'page.installed',
  connectors: 'page.connectors',
  discover: 'page.discover',
  mcpServers: 'page.mcpServers',
  skills: 'page.skills',
  agents: 'page.agents',
  toolServers: 'page.toolServers',
}

export function PluginCenterPage({ onConfigChanged, paneRequest, onCreatePlugin }: {
  /** Called after a global-default write so host-level caches (App's
   *  `globalPrefs`, read by the new-session dialog) refetch `/config`. */
  onConfigChanged?: () => void
  /** One-shot request to land on a specific pane (the agent picker's empty
   *  state opens Extensions → Agents). The nonce distinguishes repeated
   *  requests for the same pane. */
  paneRequest?: { pane: PluginCenterPane; nonce: number } | null
  /** Opens a fresh session prefilled with `/create-plugin` (Extensions header). */
  onCreatePlugin?: () => void
}) {
  const t = useT('pluginCenter')
  const { plugins, refresh } = usePluginRegistry()
  const text = useLocalizedText()
  const { state: toolServers, reload: reloadToolServers } = useToolServerDiagnostics()
  const [pane, setPane] = useState<Pane>(() => paneRequest?.pane ?? 'installed')
  const [appliedPaneNonce, setAppliedPaneNonce] = useState<number | null>(() => paneRequest?.nonce ?? null)
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [pendingRemove, setPendingRemove] = useState<AppPluginClientInfo | null>(null)
  const [highlightId, setHighlightId] = useState<string | null>(null)
  // Global tool-server defaults (`config.firstPartyTools`). A session override
  // still wins for that session; this surface edits the default a session
  // without an override inherits. `null` = not read yet (switches stay hidden:
  // a write must never be based on a map we failed to read).
  const [toolDefaults, setToolDefaults] = useState<Record<string, { enabled: boolean }> | null>(null)
  const [busyServerId, setBusyServerId] = useState<string | null>(null)
  const pageRef = useRef<HTMLElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const setBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const bodyRefMerged = useMergedRef(bodyRef, setBodyOs)
  const listScrollTop = useRef(0)
  const restoreListScroll = useRef(false)
  const tabRefs = useRef<Record<Pane, HTMLButtonElement | null>>({
    installed: null,
    connectors: null,
    discover: null,
    mcpServers: null,
    skills: null,
    agents: null,
    toolServers: null,
  })
  const tabsRef = useRef<HTMLDivElement>(null)
  const { lensRef: tabLensRef, ready: tabLensReady } = useSlidingLens(
    tabsRef,
    '.global-settings-tab.active',
    2,
    4,
  )

  const contentAnimationKey = `${pane}|${selectedPluginId ?? ''}|${plugins.length}|${error ? 'error' : ''}`

  // Apply an external pane deep-link during render (SettingsPanel's
  // adjust-state-when-a-prop-changes pattern): a fresh nonce re-applies even
  // when the page is already mounted on another pane. Ref/scroll resets stay
  // in the effect below — refs are not touched during render.
  if (paneRequest && paneRequest.nonce !== appliedPaneNonce) {
    setAppliedPaneNonce(paneRequest.nonce)
    setPane(paneRequest.pane)
    setSelectedPluginId(null)
    setError(null)
    setHighlightId(null)
  }
  useEffect(() => {
    if (appliedPaneNonce === null) return
    restoreListScroll.current = false
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }, [appliedPaneNonce])

  useEffect(() => {
    pageRef.current?.focus({ preventScroll: true })
  }, [])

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

  useEffect(() => {
    if (!highlightId) return
    const timer = setTimeout(() => setHighlightId(null), 2800)
    return () => clearTimeout(timer)
  }, [highlightId])

  // Read the global tool-server defaults once per open. A read failure surfaces
// and leaves the map null: the switches stay hidden rather than letting a
// write start from an empty map (which would wipe other servers' defaults).
  useEffect(() => {
    let alive = true
    api.get<{ firstPartyTools?: Record<string, { enabled: boolean }> }>('/config')
      .then((cfg) => {
        if (alive) setToolDefaults(cfg.firstPartyTools ?? {})
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : String(e))
      })
    return () => { alive = false }
  }, [])

  const toggleToolDefault = useCallback(async (serverId: string, enabled: boolean) => {
    // Single-flight: a second write before the first response would build its
    // map from the pre-write snapshot and drop the first change. The rows
    // render disabled while `busyServerId` is set.
    if (toolDefaults === null || busyServerId !== null) return
    const next = { ...toolDefaults, [serverId]: { enabled } }
    setBusyServerId(serverId)
    try {
      await api.put('/config', { firstPartyTools: next })
      // Re-read rather than trusting the optimistic map: another surface may
      // have written between our read and this PUT.
      const cfg = await api.get<{ firstPartyTools?: Record<string, { enabled: boolean }> }>('/config')
      setToolDefaults(cfg.firstPartyTools ?? next)
      onConfigChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyServerId(null)
    }
  }, [toolDefaults, busyServerId, onConfigChanged])

  const selectPane = (next: Pane) => {
    // Clicking the active tab while the list already owns the tab only clears
    // the transient highlight. Capturing there would pin the body with no
    // layout change (and no key change) to release it.
    if (next === pane && selectedPluginId === null && error === null) {
      setHighlightId(null)
      return
    }
    setPane(next)
    setSelectedPluginId(null)
    setError(null)
    setHighlightId(null)
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, current: Pane) => {
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (PANE_ORDER.indexOf(current) + 1) % PANE_ORDER.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (PANE_ORDER.indexOf(current) - 1 + PANE_ORDER.length) % PANE_ORDER.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = PANE_ORDER.length - 1
    }
    if (nextIndex === null) return
    event.preventDefault()
    const next = PANE_ORDER[nextIndex]
    selectPane(next)
    tabRefs.current[next]?.focus()
  }

  const openPlugin = (id: string) => {
    listScrollTop.current = bodyRef.current?.scrollTop ?? 0
    setSelectedPluginId(id)
    setHighlightId(null)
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

  const installCompleted = async (result: { id: string; version: string }) => {
    // The install dialog has already shown the log; send the user straight to
    // the card they just created instead of making them dismiss a second "Done".
    selectPane('installed')
    setAddOpen(false)
    try {
      await refresh()
      await reloadToolServers(true)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setHighlightId(result.id)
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
    <section
      ref={pageRef}
      className="plugin-center-page"
      aria-label={t('page.aria')}
      tabIndex={-1}
    >
      <div className="plugin-center-header">
        <div className="plugin-center-heading">
          <h1>{t('page.title')}</h1>
          <p>{t('page.desc')}</p>
          {plugins[0] && (
            <p className="plugin-center-host">
              {plugins[0].host === 'desktop' ? t('page.statusHostDesktop') : t('page.statusHostWeb')}
            </p>
          )}
        </div>
        <div className="plugin-center-header-actions">
          <button
            className="btn"
            onClick={() => void refreshRegistry()}
            disabled={refreshing}
            aria-label={t('page.refreshAria')}
          >
            <IconRefresh size={14} /> {refreshing ? t('page.refreshing') : t('page.refresh')}
          </button>
          {onCreatePlugin && (
            <button
              type="button"
              className="btn"
              onClick={onCreatePlugin}
              aria-label={t('page.createAria')}
            >
              <IconSparkles size={14} /> {t('page.create')}
            </button>
          )}
          <button
            className="btn"
            onClick={() => setAddOpen(true)}
            aria-label={t('page.addAria')}
            aria-haspopup="dialog"
            aria-expanded={addOpen}
          >
            <IconPlus size={14} /> {t('page.add')}
          </button>
        </div>
      </div>

      <div className="global-settings-tabs plugin-center-tabs" role="tablist" aria-label={t('page.sectionsAria')} ref={tabsRef}>
        <span
          className="plugin-center-lens"
          ref={tabLensRef}
          data-ready={tabLensReady ? 'true' : undefined}
          aria-hidden="true"
        />
        {PANE_ORDER.map((item) => (
          <button
            key={item}
            id={`plugin-center-tab-${item}`}
            role="tab"
            aria-selected={pane === item}
            aria-controls="plugin-center-panel"
            tabIndex={pane === item ? 0 : -1}
            ref={(node) => { tabRefs.current[item] = node }}
            className={`global-settings-tab${pane === item ? ' active' : ''}`}
            onClick={() => selectPane(item)}
            onKeyDown={(event) => onTabKeyDown(event, item)}
          >
            {t(PANE_LABEL[item])}
          </button>
        ))}
      </div>

      <div className="global-settings-body" ref={bodyRefMerged}>
        <div
          className="global-settings-body-content"
          id="plugin-center-panel"
          role="tabpanel"
          aria-labelledby={`plugin-center-tab-${pane}`}
          tabIndex={-1}
          data-animate={contentAnimationKey}
        >
          {error && (
            <PluginErrorNotice
              title={t('notice.errorTitle')}
              onDismiss={() => setError(null)}
            >
              {error}
            </PluginErrorNotice>
          )}

          {pane === 'installed' && selectedPlugin
            ? (
                <PluginDetail
                  plugin={selectedPlugin}
                  busy={busyId !== null}
                  toolServers={toolServers}
                  onReloadToolServers={() => void reloadToolServers()}
                  defaults={toolDefaults ?? undefined}
                  onToggleToolDefault={toolDefaults ? (serverId, enabled) => void toggleToolDefault(serverId, enabled) : undefined}
                  busyServerId={busyServerId}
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
                    highlightId={highlightId}
                    onOpen={openPlugin}
                    onToggleEnabled={(plugin, enabled) => void setEnabled(plugin, enabled)}
                    onRequestRemove={setPendingRemove}
                  />
                )
              : pane === 'connectors'
                ? (
                    <ConnectorPane
                      plugins={plugins}
                      busyId={busyId}
                      onOpen={(id) => {
                        setPane('installed')
                        openPlugin(id)
                      }}
                      onToggleEnabled={(plugin, enabled) => void setEnabled(plugin, enabled)}
                      onRequestRemove={setPendingRemove}
                    />
                  )
                : pane === 'discover'
                ? <AppPluginMarketplaceSection />
                : pane === 'mcpServers'
                ? <McpServersPane />
                : pane === 'skills'
                ? <SkillsPane onConfigChanged={onConfigChanged} />
                : pane === 'agents'
                ? <AgentsPane />
                : (
                    <ToolServersPane
                      state={toolServers}
                      onRetry={() => void reloadToolServers()}
                      defaults={toolDefaults ?? undefined}
                      onToggleDefault={toolDefaults ? (serverId, enabled) => void toggleToolDefault(serverId, enabled) : undefined}
                      busyServerId={busyServerId}
                    />
                  )}
        </div>
      </div>

      {pendingRemove && (
        <ConfirmDialog
          title={t('page.removeTitle')}
          message={(
            <>
              <p>
                <strong>{text(pendingRemove.name) ?? pendingRemove.id}</strong>{' '}
                {t('page.removeMessage')}
              </p>
            </>
          )}
          confirmLabel={t('page.removeConfirm')}
          destructive
          busy={busyId !== null}
          checkboxLabel={t('page.removeCheckbox')}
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
        onInstalled={installCompleted}
      />
    </section>
  )
}
