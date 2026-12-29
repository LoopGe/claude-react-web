// Connectors pane: installed connector plugins plus uninstalled connectors
// discovered in the app-plugin marketplaces. Each row opens the plugin detail
// (where the Host-rendered account section lives) or installs the plugin and
// immediately enables it.

import { useEffect, useState } from 'react'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import type { AppPluginMarketplaceInfo, AppPluginMarketplacePlugin } from '../../../shared/app-plugins/marketplace.js'
import { api } from '../../hooks/useApi'
import { useLocalizedText } from '../../i18n/localizedText'
import { useT } from '../../i18n/useT'
import { useConnectorAccounts } from '../../app-plugins/connector-accounts'
import { IconGlobe } from '../icons/ToolIcons'
import { RowMenu } from '../RowMenu'
import { StatusBadge } from '../StatusBadge'
import { Switch } from '../Switch'
import { connectorPhaseLabel, connectorPhaseTone } from './connector-account-shared'
import { installedPluginMenuItems } from './plugin-row-menu'
import { PluginAssetIcon } from './PluginIcon'
import { PluginErrorNotice } from './PluginErrorNotice'
import {
  firstPluginIconSrc,
  installedAssetBase,
  marketplaceAssetBase,
} from './plugin-icon-url'

interface CatalogEntry {
  marketplaceId: string
  plugin: AppPluginMarketplacePlugin
}

export function ConnectorPane({
  plugins,
  busyId,
  onOpen,
  onToggleEnabled,
  onRequestRemove,
}: {
  plugins: AppPluginClientInfo[]
  busyId: string | null
  onOpen: (pluginId: string) => void
  onToggleEnabled: (plugin: AppPluginClientInfo, enabled: boolean) => void
  onRequestRemove: (plugin: AppPluginClientInfo) => void
}) {
  const t = useT('pluginCenter')
  const localized = useLocalizedText()
  // One fallback chain shared by sorting, install errors and the row render:
  // connector title → manifest display name → stable catalog key.
  const catalogName = (plugin: AppPluginMarketplacePlugin): string =>
    localized(plugin.connector?.title) ?? localized(plugin.displayName) ?? plugin.name
  const catalogDescription = (plugin: AppPluginMarketplacePlugin): string | undefined =>
    localized(plugin.connector?.description) ?? localized(plugin.description)
  const { getByPlugin } = useConnectorAccounts()
  const [catalog, setCatalog] = useState<CatalogEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [installing, setInstalling] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const connectorPlugins = plugins.filter((plugin) => plugin.contributions.connector !== undefined)
  // Re-read the catalog whenever the installed connector set changes, so a
  // removed connector returns to the installable list without a pane switch.
  const installedKey = connectorPlugins.map((plugin) => plugin.id).join('\n')

  useEffect(() => {
    let alive = true
    void (async () => {
      setLoading(true)
      setError(null)
      try {
        const res = await api.get<{ marketplaces: AppPluginMarketplaceInfo[] }>('/app-plugins/marketplaces')
        const nested = await Promise.all((res.marketplaces ?? []).map(async (mp) => {
          try {
            const r = await api.get<{ plugins: AppPluginMarketplacePlugin[] }>(
              `/app-plugins/marketplaces/${encodeURIComponent(mp.id)}/plugins`,
            )
            return (r.plugins ?? [])
              .filter((plugin) => plugin.connector !== undefined && plugin.installed !== true)
              .map((plugin): CatalogEntry => ({ marketplaceId: mp.id, plugin }))
          } catch {
            return []
          }
        }))
        if (alive) setCatalog(nested.flat())
      } catch (err) {
        if (alive) setError(t('connectors.loadFailed', { error: (err as Error).message }))
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => { alive = false }
  }, [refreshKey, t, installedKey])

  const installed = [...connectorPlugins]
    .sort((a, b) => (localized(a.name) ?? a.id).localeCompare(localized(b.name) ?? b.id))
  const installable = [...catalog].sort((a, b) => catalogName(a.plugin).localeCompare(catalogName(b.plugin)))

  const install = async (entry: CatalogEntry) => {
    const key = `${entry.marketplaceId}:${entry.plugin.name}`
    const name = catalogName(entry.plugin)
    setInstalling(key)
    setError(null)
    try {
      const res = await api.post<{ ok: true; result: { id: string; version: string } }>(
        `/app-plugins/marketplaces/${encodeURIComponent(entry.marketplaceId)}/plugins/${encodeURIComponent(entry.plugin.name)}/install`,
      )
      if (res.result?.id) {
        await api.post(`/app-plugins/${encodeURIComponent(res.result.id)}/enable`, {})
        setRefreshKey((value) => value + 1)
        onOpen(res.result.id)
      }
    } catch (err) {
      setError(t('connectors.installFailed', { name, error: (err as Error).message }))
    } finally {
      setInstalling(null)
    }
  }

  const busy = busyId !== null || installing !== null
  const empty = installed.length === 0 && installable.length === 0 && !loading

  return (
    <div className="settings-stack connector-pane">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('connectors.title')}</h4>
          <span className="settings-group-desc">{t('connectors.desc')}</span>
        </div>
        <div className="settings-group-body">
          {error && (
            <PluginErrorNotice onDismiss={() => setError(null)}>
              {error}
            </PluginErrorNotice>
          )}
          <ul className="app-plugins-list app-plugins-installed-list">
            {loading && (
              <li className="app-plugins-empty">{t('connectors.loading')}</li>
            )}
            {empty && (
              <li className="app-plugins-empty">{t('connectors.empty')}</li>
            )}
            {installed.map((plugin) => {
              const connector = plugin.contributions.connector!
              const name = localized(connector.title) ?? localized(plugin.name) ?? plugin.id
              const description = localized(connector.description) ?? localized(plugin.description)
              const account = getByPlugin(plugin.id)
              return (
                <li key={plugin.id} className="app-plugins-row" data-plugin-id={plugin.id}>
                  <div className="app-plugins-card app-plugins-card--menu-track">
                    <span className="app-plugins-card-icon" aria-hidden="true">
                      <PluginAssetIcon
                        src={firstPluginIconSrc(installedAssetBase(plugin.id), connector.icon, plugin.icon)}
                        fallback={<IconGlobe size={20} />}
                      />
                    </span>
                    <div className="app-plugins-card-main">
                      <div className="app-plugins-row-head">
                        <button
                          type="button"
                          className="app-plugins-row-toggle"
                          onClick={() => onOpen(plugin.id)}
                          aria-label={t('card.openAria', { name })}
                        >
                          <span className="app-plugins-name">{name}</span>
                        </button>
                        {plugin.enabled && account && (
                          <span role="status" aria-live="polite">
                            <StatusBadge tone={connectorPhaseTone(account.phase)}>
                              {connectorPhaseLabel(account.phase, t)}
                            </StatusBadge>
                          </span>
                        )}
                      </div>
                      {description && <p className="app-plugins-desc">{description}</p>}
                    </div>
                    <div className="app-plugins-row-actions">
                      <Switch
                        checked={plugin.enabled}
                        label={plugin.enabled ? t('card.disable', { name }) : t('card.enable', { name })}
                        disabled={busy || (!plugin.enabled && !plugin.compatible)}
                        onChange={(enabled) => onToggleEnabled(plugin, enabled)}
                      />
                    </div>
                    <RowMenu
                      label={t('card.moreAria', { name })}
                      disabled={busy}
                      items={installedPluginMenuItems(t, {
                        busy,
                        onOpen: () => onOpen(plugin.id),
                        onRequestRemove: () => onRequestRemove(plugin),
                      })}
                    />
                  </div>
                </li>
              )
            })}
            {installable.map((entry) => {
              const key = `${entry.marketplaceId}:${entry.plugin.name}`
              const name = catalogName(entry.plugin)
              const description = catalogDescription(entry.plugin)
              const isInstalling = installing === key
              return (
                <li key={key} className="app-plugins-row">
                  <div className="app-plugins-card">
                    <span className="app-plugins-card-icon" aria-hidden="true">
                      <PluginAssetIcon
                        src={firstPluginIconSrc(
                          marketplaceAssetBase(entry.marketplaceId, entry.plugin.name),
                          entry.plugin.connector?.icon,
                          entry.plugin.icon,
                        )}
                        fallback={<IconGlobe size={20} />}
                      />
                    </span>
                    <div className="app-plugins-card-main">
                      <div className="app-plugins-row-head">
                        <span className="app-plugins-name">{name}</span>
                      </div>
                      {description && <p className="app-plugins-desc">{description}</p>}
                    </div>
                    <div className="app-plugins-row-actions">
                      <button
                        type="button"
                        className="btn"
                        disabled={installing !== null}
                        onClick={() => void install(entry)}
                      >
                        {isInstalling ? t('connectors.installing') : t('connectors.install')}
                      </button>
                    </div>
                  </div>
                </li>
              )
            })}
          </ul>
        </div>
      </section>
    </div>
  )
}
