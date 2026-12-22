import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import type { NormalisedPermission, AppPluginPermission, PermissionSpec } from '../../../shared/app-plugins/permissions.js'
import type { PluginConfigurationProperty } from '../../../shared/app-plugins/contributions.js'
import { api } from '../../hooks/useApi'
import { getAppPluginRowStatus } from '../../utils/app-plugin-status'
import { HoverHint } from '../HoverHint'
import { StatusBadge } from '../StatusBadge'
import { Switch } from '../Switch'
import { IconAlertTriangle, IconChevronLeft, IconLayers } from '../icons/ToolIcons'
import { sourceLabel } from './plugin-labels'
import { useLocalizedText } from '../../i18n/localizedText'
import { useT } from '../../i18n/useT'
import type { ToolServersState } from './tool-server-diagnostics'
import { ToolServersSection } from './ToolServersSection'
import { usePluginPanelMount, settingsPagePanelKey } from '../../app-plugins/panel-registry'
import { ConnectorAccountSection } from './ConnectorAccountSection'
import { usePluginTranslateServices } from '../../app-plugins/usePluginPanelServices'
import { Checkbox } from '../ui/FormControls'
import { PluginAssetIcon } from './PluginIcon'
import { PluginErrorNotice } from './PluginErrorNotice'
import { installedPluginIconSrc } from './plugin-icon-url'

export function PluginDetail({
  plugin,
  busy,
  toolServers,
  onReloadToolServers,
  defaults,
  onToggleToolDefault,
  busyServerId,
  onBack,
  onToggleEnabled,
  onRequestRemove,
}: {
  plugin: AppPluginClientInfo
  busy: boolean
  toolServers: ToolServersState
  onReloadToolServers: () => void
  defaults?: Record<string, { enabled: boolean }>
  onToggleToolDefault?: (serverId: string, enabled: boolean) => void
  busyServerId?: string | null
  onBack: () => void
  onToggleEnabled: (enabled: boolean) => void
  onRequestRemove: () => void
}) {
  const text = useLocalizedText()
  const tStatus = useT('status')
  const t = useT('pluginCenter')
  const name = text(plugin.name) ?? plugin.id
  const bundled = plugin.bundled === true
  const status = getAppPluginRowStatus(plugin, tStatus)
  const toggleLabel = plugin.enabled
    ? t('card.disable', { name })
    : t('card.enable', { name })
  const [modelList, setModelList] = useState<string[]>([])

  useEffect(() => {
    let alive = true
    void api.get<{ models?: string[] }>('/config').then((res) => {
      if (alive && Array.isArray(res.models)) setModelList(res.models)
    }).catch(() => {})
    return () => { alive = false }
  }, [])

  return (
    <div className="plugin-detail">
      <nav className="plugin-detail-breadcrumb" aria-label={t('detail.navAria')}>
        <button type="button" className="btn btn-icon" onClick={onBack}>
          <IconChevronLeft size={14} /> {t('detail.plugins')}
        </button>
        <span aria-hidden="true">/</span>
        <span>{name}</span>
      </nav>

      <header className={`plugin-detail-head${!plugin.compatible ? ' app-plugins-row-error' : ''}`}>
        <span className="app-plugins-card-icon" aria-hidden="true">
          <PluginAssetIcon src={installedPluginIconSrc(plugin)} fallback={<IconLayers size={20} />} />
        </span>
        <div className="plugin-detail-head-main">
          <div className="plugin-detail-title-row">
            <h3>{name}</h3>
            {busy && <StatusBadge tone="warn">{t('detail.applying')}</StatusBadge>}
            <span role="status" aria-live="polite">
              <StatusBadge tone={status.runtime.tone}>{status.runtime.label}</StatusBadge>
            </span>
          </div>
          {text(plugin.description) && <p className="plugin-detail-desc">{text(plugin.description)}</p>}
        </div>
        <div className="plugin-detail-actions">
          <Switch
            checked={plugin.enabled}
            label={toggleLabel}
            disabled={busy || (!plugin.enabled && !plugin.compatible)}
            onChange={onToggleEnabled}
          />
          {!bundled && (
            <button
              className="btn"
              disabled={busy}
              onClick={onRequestRemove}
              aria-label={t('detail.removeAria', { name })}
            >
              {t('detail.remove')}
            </button>
          )}
        </div>
      </header>

      {status.reason && (
        <div
          role={status.reason.tone === 'danger' ? 'alert' : 'status'}
          aria-live="polite"
          className={`app-plugins-reason app-plugins-reason-${status.reason.tone}`}
        >
          <span>{status.reason.text}</span>
          {status.reason.detail && <span className="app-plugins-reason-detail">{status.reason.detail}</span>}
        </div>
      )}

      <div className="settings-stack">
        <ConnectorAccountSection plugin={plugin} />
        <ComponentsSection plugin={plugin} />
        <SettingsPagesSection plugin={plugin} />
        <ToolServersSection
          plugin={plugin}
          state={toolServers}
          onRetry={onReloadToolServers}
          defaults={defaults}
          onToggleDefault={onToggleToolDefault}
          busyServerId={busyServerId}
        />

        <PermissionsSection
          key={`${plugin.id}:${plugin.grantedPermissions.map((grant) => grant.permission).join(',')}`}
          plugin={plugin}
        />

        {plugin.contributions.configuration.properties.length > 0 && (
          <SettingsSection plugin={plugin} modelList={modelList} />
        )}

        <SourceSection plugin={plugin} />
      </div>
    </div>
  )
}

function Section({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  children: ReactNode
}) {
  return (
    <section className="settings-group">
      <div className="settings-group-head">
        <h4>{title}</h4>
        {description && <span className="settings-group-desc">{description}</span>}
      </div>
      <div className="settings-group-body">{children}</div>
    </section>
  )
}

function ComponentsSection({ plugin }: { plugin: AppPluginClientInfo }) {
  const t = useT('pluginCenter')
  const text = useLocalizedText()
  const c = plugin.contributions
  const empty = c.commands.length === 0 && c.contextMenus.length === 0 && c.actions.length === 0
    && c.panels.length === 0 && c.headerChips.length === 0 && c.sessionBadges.length === 0
    && c.statusIndicators.length === 0
    && c.widgets.length === 0 && c.settingsPages.length === 0
  return (
    <Section
      title={t('detail.components')}
      description={t('detail.componentsDesc')}
    >
      {empty ? (
        <p className="app-plugins-empty">{t('detail.noComponents')}</p>
      ) : (
        <ul className="plugin-detail-components">
          {c.commands.map((cmd) => <li key={cmd.id}>{t('detail.kind.command')} <code>{cmd.id}</code> — {text(cmd.title)}</li>)}
          {c.contextMenus.map((m) => <li key={m.id}>{t('detail.kind.menu')} <code>{m.id}</code> @ {m.location}</li>)}
          {c.actions.map((a) => <li key={a.id}>{t('detail.kind.action')} <code>{a.id}</code> @ {a.location}</li>)}
          {c.panels.map((p) => <li key={p.id}>{t('detail.kind.panel')} <code>{p.id}</code> — {text(p.title)}</li>)}
          {c.headerChips.map((h) => <li key={h.id}>{t('detail.kind.headerChip')} <code>{h.id}</code> — {text(h.title)}</li>)}
          {c.sessionBadges.map((b) => <li key={b.id}>{t('detail.kind.sessionBadge')} <code>{b.id}</code> — {text(b.title)}</li>)}
          {c.statusIndicators.map((s) => <li key={s.id}>{t('detail.kind.statusIndicator')} <code>{s.id}</code> — {s.asset}</li>)}
          {c.widgets.map((w) => <li key={w.id}>{t('detail.kind.widget')} <code>{w.id}</code> @ {w.location}</li>)}
          {c.settingsPages.map((s) => <li key={s.id}>{t('detail.kind.settingsPage')} <code>{s.id}</code> — {text(s.title)}</li>)}
        </ul>
      )}
      {c.diagnostics.length > 0 && (
        <div className="app-plugins-diag">
          {c.diagnostics.map((diagnostic, index) => (
            <div key={index}><IconAlertTriangle size={12} aria-hidden="true" />{diagnostic}</div>
          ))}
        </div>
      )}
    </Section>
  )
}

function SettingsPagesSection({ plugin }: { plugin: AppPluginClientInfo }) {
  const text = useLocalizedText()
  const pages = plugin.contributions.settingsPages
  if (pages.length === 0) return null
  // Each declared page is its own host settings-group: the manifest title and
  // description become the group head (same chrome as the host-rendered
  // sections on this page) and the plugin draws only the page content inside
  // the body, styled with the public settings kit (docs/plugin-api/client-ui.md).
  return (
    <>
      {pages.map((page) => (
        <Section
          key={page.id}
          title={text(page.title) ?? page.id}
          description={page.description !== undefined ? text(page.description) : undefined}
        >
          <SettingsPageMount pluginId={plugin.id} pageId={page.id} />
        </Section>
      ))}
    </>
  )
}

function SettingsPageMount({ pluginId, pageId }: { pluginId: string; pageId: string }) {
  const mount = usePluginPanelMount(pluginId, settingsPagePanelKey(pageId))
  const ref = useRef<HTMLDivElement>(null)
  const services = usePluginTranslateServices()
  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (!mount) {
      el.replaceChildren()
      return
    }
    let cancelled = false
    let cleanup: (() => void) | undefined
    try {
      const result = mount(el, {
        pluginId,
        panelId: pageId,
        sessionId: '',
        close: () => {},
        services,
      })
      if (typeof result === 'function') {
        cleanup = result
      } else if (result && typeof (result as Promise<unknown>).then === 'function') {
        void (result as Promise<void | (() => void)>).then(
          (fn) => {
            if (cancelled) fn?.()
            else if (typeof fn === 'function') cleanup = fn
          },
          (err) => {
            console.error(`[plugin:${pluginId}] settings page ${pageId} failed to mount`, err)
          },
        )
      }
    } catch (err) {
      console.error(`[plugin:${pluginId}] settings page ${pageId} failed to mount`, err)
    }
    return () => {
      cancelled = true
      cleanup?.()
      el.replaceChildren()
    }
  }, [mount, pluginId, pageId, services])
  return <div ref={ref} className="plugin-settings-page-mount" />
}

function PermissionsSection({ plugin }: { plugin: AppPluginClientInfo }) {
  const t = useT('pluginCenter')
  const [granted, setGranted] = useState<NormalisedPermission[]>(plugin.grantedPermissions)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const declared = plugin.declaredPermissions
  const grantedSet = new Set(granted.map((grant) => grant.permission))

  const toggle = (permission: AppPluginPermission) => {
    if (grantedSet.has(permission)) {
      setGranted(granted.filter((grant) => grant.permission !== permission))
    } else {
      // Preserve the declared params (notably network.fetch's host allowlist)
      // — toggling ON with empty params would grant a useless permission the
      // broker always denies (host allowlist empty). v1 consents to the whole
      // declared scope; host editing is deferred.
      const declaredPermission = declared.find((entry) => entry.permission === permission)
      setGranted([...granted, { permission, params: declaredPermission?.params ?? {} }])
    }
  }

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      const specs: PermissionSpec[] = granted.map((grant) =>
        grant.permission === 'network.fetch' && grant.params.hosts?.length
          ? { permission: grant.permission, params: { hosts: grant.params.hosts } }
          : grant.permission,
      )
      await api.put(`/app-plugins/${encodeURIComponent(plugin.id)}/permissions`, { granted: specs })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Section
      title={t('detail.permissions')}
      description={t('detail.permissionsDesc')}
    >
      {error && (
        <PluginErrorNotice
          title={t('notice.errorTitle')}
          onDismiss={() => setError(null)}
        >
          {error}
        </PluginErrorNotice>
      )}
      <ul className="plugin-detail-permissions">
        {declared.map((permission) => (
          <li key={permission.permission}>
            <label>
              <Checkbox
                checked={grantedSet.has(permission.permission)}
                onChange={() => toggle(permission.permission)}
              />
              <code>{permission.permission}</code>
              {permission.permission === 'network.fetch' && permission.params.hosts?.length ? (
                <span className="app-plugins-hosts"> — {permission.params.hosts.join(', ')}</span>
              ) : null}
            </label>
          </li>
        ))}
        {declared.length === 0 && <li>{t('detail.noPermissions')}</li>}
      </ul>
      <button className="btn" disabled={saving} onClick={save}>
        {t('detail.savePermissions')}
      </button>
      <p className="app-plugins-trust">{t('detail.trust')}</p>
    </Section>
  )
}

function SettingsSection({ plugin, modelList }: { plugin: AppPluginClientInfo; modelList: string[] }) {
  const t = useT('pluginCenter')
  return (
    <Section title={t('detail.settings')} description={t('detail.settingsDesc')}>
      <ConfigurationEditor plugin={plugin} modelList={modelList} />
    </Section>
  )
}

function ConfigurationEditor({ plugin, modelList }: { plugin: AppPluginClientInfo; modelList: string[] }) {
  const t = useT('pluginCenter')
  const text = useLocalizedText()
  const properties = plugin.contributions.configuration.properties
  const [values, setValues] = useState<Record<string, unknown>>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Load current config (with defaults applied server-side) on mount.
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const res = await api.get<{ configuration: Record<string, unknown> }>(
          `/app-plugins/${encodeURIComponent(plugin.id)}/configuration`,
        )
        if (alive) setValues(res.configuration ?? {})
      } catch (e) {
        if (alive) setError((e as Error).message)
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => { alive = false }
  }, [plugin.id])

  const set = (key: string, value: unknown) => {
    setValues((prev) => ({ ...prev, [key]: value }))
  }

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await api.put(`/app-plugins/${encodeURIComponent(plugin.id)}/configuration`, { values })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <p className="app-plugins-empty">{t('detail.loading')}</p>
  return (
    <div className="app-plugins-config">
      {error && (
        <PluginErrorNotice
          title={t('notice.errorTitle')}
          onDismiss={() => setError(null)}
        >
          {error}
        </PluginErrorNotice>
      )}
      <ul>
        {properties.map((property) => (
          <li key={property.key}>
            <label>
              <span className="app-plugins-config-label">{text(property.title)}</span>
              <ConfigInput
                prop={property}
                value={values[property.key]}
                onChange={(value) => set(property.key, value)}
                modelList={modelList}
              />
            </label>
            {property.description && (
              <span className="app-plugins-config-desc">{text(property.description)}</span>
            )}
          </li>
        ))}
      </ul>
      <button className="btn" disabled={saving} onClick={save}>
        {t('detail.saveSettings')}
      </button>
    </div>
  )
}

function ConfigInput({ prop, value, onChange, modelList }: {
  prop: PluginConfigurationProperty
  value: unknown
  onChange: (value: unknown) => void
  modelList: string[]
}) {
  switch (prop.type) {
    case 'boolean':
      return <Checkbox checked={!!value} onChange={(e) => onChange(e.target.checked)} />
    case 'number':
      // Empty → null (not undefined, which JSON.stringify drops) so the server
      // sees the key and clears the stored value → next read applies the default.
      return <input className="input" type="number" value={typeof value === 'number' ? value : ''} onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))} />
    case 'enum':
      return (
        <select className="input" value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}>
          {(prop.enum ?? []).map((option) => <option key={String(option)} value={String(option)}>{String(option)}</option>)}
        </select>
      )
    case 'array':
      return <input className="input" type="text" value={Array.isArray(value) ? (value as string[]).join(', ') : ''} onChange={(e) => onChange(e.target.value.split(',').map((item) => item.trim()).filter(Boolean))} />
    case 'string':
    default: {
      // Model fields: render a datalist (dropdown + free text).
      const isModelField = prop.key.toLowerCase().includes('model')
      const listId = isModelField ? `dl-${prop.key}` : undefined
      return (
        <>
          <input
            className="input"
            type="text"
            list={listId}
            value={typeof value === 'string' ? value : ''}
            onChange={(e) => onChange(e.target.value)}
          />
          {isModelField && (
            <datalist id={listId}>
              {modelList.map((model) => <option key={model} value={model} />)}
            </datalist>
          )}
        </>
      )
    }
  }
}

function SourceSection({ plugin }: { plugin: AppPluginClientInfo }) {
  const tStatus = useT('status')
  const t = useT('pluginCenter')
  const status = getAppPluginRowStatus(plugin, tStatus)
  return (
    <Section title={t('detail.source')}>
      <dl className="plugin-detail-source">
        <div><dt>{t('detail.id')}</dt><dd><code>{plugin.id}</code></dd></div>
        <div>
          <dt>{t('detail.version')}</dt>
          <dd>{t('detail.versionValue', { version: plugin.version })}</dd>
        </div>
        <div>
          <dt>{t('detail.sourceLabel')}</dt>
          <dd>{sourceLabel(plugin.sourceMode, tStatus)}</dd>
        </div>
        <div>
          <dt>{t('detail.host')}</dt>
          <dd>{plugin.host === 'desktop' ? t('host.desktop') : t('host.web')}</dd>
        </div>
        {plugin.pendingUpdate && plugin.desiredVersion && (
          <div>
            <dt>{t('detail.pendingUpdate')}</dt>
            <dd>{t('detail.pendingUpdateValue', { version: plugin.desiredVersion })}</dd>
          </div>
        )}
        {plugin.publisher && (
          <div><dt>{t('detail.publisher')}</dt><dd>{plugin.publisher}</dd></div>
        )}
        {plugin.license && (
          <div><dt>{t('detail.license')}</dt><dd>{plugin.license}</dd></div>
        )}
        <div>
          <dt>{t('detail.files')}</dt>
          <dd>
            <HoverHint label={status.files.hint}>
              <span tabIndex={0} className={status.files.tone === 'danger' ? 'app-plugins-err' : undefined}>
                {status.files.label}
              </span>
            </HoverHint>
          </dd>
        </div>
      </dl>
    </Section>
  )
}
