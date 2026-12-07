import { useEffect, useState, type ReactNode } from 'react'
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
  const name = text(plugin.name) ?? plugin.id
  const bundled = plugin.bundled === true
  const status = getAppPluginRowStatus(plugin, tStatus)
  const toggleLabel = plugin.enabled ? `Disable ${name}` : `Enable ${name}`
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
      <nav className="plugin-detail-breadcrumb" aria-label="Plugin navigation">
        <button type="button" className="btn btn-icon" onClick={onBack}>
          <IconChevronLeft size={14} /> Plugins
        </button>
        <span aria-hidden="true">/</span>
        <span>{name}</span>
      </nav>

      <header className={`plugin-detail-head${!plugin.compatible ? ' app-plugins-row-error' : ''}`}>
        <span className="app-plugins-card-icon" aria-hidden="true"><IconLayers size={20} /></span>
        <div className="plugin-detail-head-main">
          <div className="plugin-detail-title-row">
            <h3>{name}</h3>
            {busy && <StatusBadge tone="warn">Applying…</StatusBadge>}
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
              aria-label={`Remove ${plugin.name}`}
            >
              Remove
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
        <ComponentsSection plugin={plugin} />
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
  const text = useLocalizedText()
  const c = plugin.contributions
  const empty = c.commands.length === 0 && c.contextMenus.length === 0 && c.actions.length === 0
    && c.panels.length === 0 && c.headerChips.length === 0 && c.statusIndicators.length === 0
    && c.widgets.length === 0 && c.settingsPages.length === 0
  return (
    <Section
      title="Components"
      description="Commands, menus, panels and widgets declared by this plugin."
    >
      {empty ? (
        <p className="app-plugins-empty">No components declared.</p>
      ) : (
        <ul className="plugin-detail-components">
          {c.commands.map((cmd) => <li key={cmd.id}>command: <code>{cmd.id}</code> — {text(cmd.title)}</li>)}
          {c.contextMenus.map((m) => <li key={m.id}>menu: <code>{m.id}</code> @ {m.location}</li>)}
          {c.actions.map((a) => <li key={a.id}>action: <code>{a.id}</code> @ {a.location}</li>)}
          {c.panels.map((p) => <li key={p.id}>panel: <code>{p.id}</code> — {text(p.title)}</li>)}
          {c.headerChips.map((h) => <li key={h.id}>header chip: <code>{h.id}</code> — {text(h.title)}</li>)}
          {c.statusIndicators.map((s) => <li key={s.id}>status indicator: <code>{s.id}</code> — {s.asset}</li>)}
          {c.widgets.map((w) => <li key={w.id}>widget: <code>{w.id}</code> @ {w.location}</li>)}
          {c.settingsPages.map((s) => <li key={s.id}>settings page: <code>{s.id}</code> — {text(s.title)}</li>)}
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

function PermissionsSection({ plugin }: { plugin: AppPluginClientInfo }) {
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
      title="Permissions"
      description="Consent is separate from the enable switch. Saving rewrites the granted set."
    >
      {error && <div className="modal-error">{error}</div>}
      <ul className="plugin-detail-permissions">
        {declared.map((permission) => (
          <li key={permission.permission}>
            <label>
              <input
                type="checkbox"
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
        {declared.length === 0 && <li>No permissions declared.</li>}
      </ul>
      <button className="btn" disabled={saving} onClick={save}>Save permissions</button>
      <p className="app-plugins-trust">
        Background plugins run as trusted local programs. Permissions are consent + feature
        flags, not a sandbox — a plugin can still use Node built-ins directly.
      </p>
    </Section>
  )
}

function SettingsSection({ plugin, modelList }: { plugin: AppPluginClientInfo; modelList: string[] }) {
  return (
    <Section title="Settings" description="Saved separately from permissions and enablement.">
      <ConfigurationEditor plugin={plugin} modelList={modelList} />
    </Section>
  )
}

function ConfigurationEditor({ plugin, modelList }: { plugin: AppPluginClientInfo; modelList: string[] }) {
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

  if (loading) return <p className="app-plugins-empty">Loading…</p>
  return (
    <div className="app-plugins-config">
      {error && <div className="modal-error">{error}</div>}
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
      <button className="btn" disabled={saving} onClick={save}>Save settings</button>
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
      return <input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} />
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
  const status = getAppPluginRowStatus(plugin, tStatus)
  return (
    <Section title="Source">
      <dl className="plugin-detail-source">
        <div><dt>ID</dt><dd><code>{plugin.id}</code></dd></div>
        <div><dt>Version</dt><dd>v{plugin.version}</dd></div>
        <div><dt>Source</dt><dd>{sourceLabel(plugin.sourceMode, tStatus)}</dd></div>
        {plugin.publisher && <div><dt>Publisher</dt><dd>{plugin.publisher}</dd></div>}
        {plugin.license && <div><dt>License</dt><dd>{plugin.license}</dd></div>}
        <div>
          <dt>Files</dt>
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
