// App Plugins management tab — rendered inside the Plugin Center's Installed
// pane.
//
// Lists installed plugins with runtime state, lets the user
// enable/disable/uninstall, and view/adjust permissions + configuration.
// Installing is the Plugin Center's own inspect-first dialog (Add plugin), so
// this surface stays read/manage-only. This is the "Mod" surface,
// deliberately separate from the Claude Plugin Marketplace (which extends the
// agent, not the app shell).
//
// All mutations go through REST; the WS snapshot in PluginRegistryProvider
// keeps the list in sync across tabs without a manual refetch.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react'
import { api, apiRequest } from '../hooks/useApi'
import { usePluginRegistry } from '../app-plugins/usePluginRegistry'
import { StatusBadge } from './StatusBadge'
import { getAppPluginRowStatus } from '../utils/app-plugin-status'
import { AppPluginMarketplaceSection } from './AppPluginMarketplaceSection'
import { HoverHint } from './HoverHint'
import { ConfirmDialog } from './ConfirmDialog'
import { IconLayers } from './icons/ToolIcons'
import type { AppPluginClientInfo } from '../../shared/app-plugins/runtime-state.js'
import type { NormalisedPermission, AppPluginPermission, PermissionSpec } from '../../shared/app-plugins/permissions.js'
import { ALL_PERMISSIONS } from '../../shared/app-plugins/permissions.js'
import type { PluginConfigurationProperty } from '../../shared/app-plugins/contributions.js'

/** `showMarketplace` stays true for the legacy settings tab; the Plugin
 *  Center renders discovery as its own tab and turns it off here. */
export function AppPluginsTab({ saveAllRef, showMarketplace = true }: { saveAllRef?: MutableRefObject<(() => Promise<void>) | null>; showMarketplace?: boolean } = {}) {
  const { plugins, refresh } = usePluginRegistry()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [modelList, setModelList] = useState<string[]>([])
  const [pendingRemove, setPendingRemove] = useState<{ id: string; name: string } | null>(null)

  // Registry of dirty-editor save callbacks, keyed by `${pluginId}:${section}`.
  // The parent modal calls saveAllRef.current() on its unified Save to flush these.
  const dirtySavesRef = useRef(new Map<string, () => Promise<void>>())

  const registerDirtySave = useCallback((key: string, save: (() => Promise<void>) | null) => {
    if (save) dirtySavesRef.current.set(key, save)
    else dirtySavesRef.current.delete(key)
  }, [])

  useEffect(() => {
    if (!saveAllRef) return
    saveAllRef.current = async () => {
      const saves = [...dirtySavesRef.current.values()]
      await Promise.all(saves.map((s) => s()))
    }
    return () => { saveAllRef.current = null }
  }, [saveAllRef])

  // Fetch the server's model list once for the config editor (model field
  // uses a <datalist> so users can pick or type freely).
  useEffect(() => {
    let alive = true
    void api.get<{ models?: string[] }>('/config').then((res) => {
      if (alive && Array.isArray(res.models)) setModelList(res.models)
    }).catch(() => {})
    return () => { alive = false }
  }, [])

  const enable = useCallback(async (id: string) => {
    setBusy(true); setError(null)
    try { await api.post(`/app-plugins/${encodeURIComponent(id)}/enable`); await refresh() }
    catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }, [refresh])

  const disable = useCallback(async (id: string) => {
    setBusy(true); setError(null)
    try { await api.post(`/app-plugins/${encodeURIComponent(id)}/disable`); await refresh() }
    catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }, [refresh])

  const uninstall = useCallback(async (id: string, deleteData: boolean) => {
    setBusy(true); setError(null)
    try {
      await apiRequest(`/app-plugins/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        body: JSON.stringify({ confirm: true, deleteData }),
      })
      await refresh()
    } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }, [refresh])

  const bundled = plugins.filter((p) => p.bundled).sort((a, b) => a.name.localeCompare(b.name))
  const thirdParty = plugins.filter((p) => !p.bundled).sort((a, b) => a.name.localeCompare(b.name))

  return (
    <div className="settings-stack">
      {showMarketplace && <AppPluginMarketplaceSection />}

      {error && <div className="modal-error">{error}</div>}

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
              {bundled.map((p) => (
                <PluginRow
                  key={p.id}
                  plugin={p}
                  bundled
                  expanded={expanded === p.id}
                  modelList={modelList}
                  onToggleExpand={() => setExpanded(expanded === p.id ? null : p.id)}
                  onEnable={() => enable(p.id)}
                  onDisable={() => disable(p.id)}
                  onUninstall={() => {}}
                  busy={busy}
                  onRegisterDirtySave={registerDirtySave}
                />
              ))}
            </ul>
          </div>
        </section>
      )}

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>Third-party</h4>
          <span className="settings-group-desc">
            Installed by you from a folder or marketplace. File status reflects the last
            validation. Running means activation was confirmed by the host, not a live process heartbeat.
          </span>
        </div>
        <div className="settings-group-body">
          <ul className="app-plugins-list">
            {thirdParty.length === 0 && (
              <li className="app-plugins-empty">No third-party app plugins installed.</li>
            )}
            {thirdParty.map((p) => (
              <PluginRow
                key={p.id}
                plugin={p}
                expanded={expanded === p.id}
                modelList={modelList}
                onToggleExpand={() => setExpanded(expanded === p.id ? null : p.id)}
                onEnable={() => enable(p.id)}
                onDisable={() => disable(p.id)}
                onUninstall={() => setPendingRemove({ id: p.id, name: p.name })}
                busy={busy}
                onRegisterDirtySave={registerDirtySave}
              />
            ))}
          </ul>
        </div>
      </section>

      {pendingRemove && (
        <ConfirmDialog
          title="Remove plugin?"
          message={(
            <>
              <p><strong>{pendingRemove.name}</strong> will be uninstalled and disabled. Plugin data is kept unless you check the box below.</p>
            </>
          )}
          confirmLabel="Remove plugin"
          destructive
          busy={busy}
          checkboxLabel="Also delete this plugin's stored data"
          onConfirm={(deleteData) => {
            const id = pendingRemove.id
            setPendingRemove(null)
            return uninstall(id, deleteData)
          }}
          onCancel={() => setPendingRemove(null)}
        />
      )}
    </div>
  )
}

function sourceLabel(mode: AppPluginClientInfo['sourceMode']): string {
  switch (mode) {
    case 'store': return 'Store copy'
    case 'dev-linked': return 'Developer link'
    case 'legacy': return 'Legacy location'
    default: return mode
  }
}

function PluginRow(props: {
  plugin: AppPluginClientInfo
  bundled?: boolean
  expanded: boolean
  modelList: string[]
  onToggleExpand: () => void
  onEnable: () => void
  onDisable: () => void
  onUninstall: () => void
  busy: boolean
  onRegisterDirtySave: (key: string, save: (() => Promise<void>) | null) => void
}) {
  const { plugin: p, expanded } = props
  const bundled = props.bundled ?? p.bundled === true
  const status = getAppPluginRowStatus(p)
  const toggleLabel = p.enabled ? `Disable ${p.name}` : `Enable ${p.name}`
  const toggle = (
    <button className="app-plugins-row-toggle" onClick={props.onToggleExpand} aria-expanded={expanded}>
      <span className="app-plugins-name">{p.name}</span>
      {bundled && <span className="app-plugins-badge">Bundled</span>}
      <StatusBadge tone={status.intent.tone}>{status.intent.label}</StatusBadge>
      <span role="status" aria-live="polite">
        <StatusBadge tone={status.runtime.tone}>{status.runtime.label}</StatusBadge>
      </span>
    </button>
  )
  return (
    <li className={`app-plugins-row${!p.compatible ? ' app-plugins-row-error' : ''}`}>
      <div className="app-plugins-card">
        <span className="app-plugins-card-icon" aria-hidden="true"><IconLayers size={18} /></span>
        <div className="app-plugins-card-main">
          <div className="app-plugins-row-head">
            {status.runtime.hint ? <HoverHint label={status.runtime.hint}>{toggle}</HoverHint> : toggle}
            <div className="app-plugins-row-actions">
              <button
                role="switch"
                aria-checked={p.enabled}
                aria-label={toggleLabel}
                className={`app-plugins-switch${p.enabled ? ' app-plugins-switch-on' : ''}`}
                disabled={props.busy || (!p.enabled && !p.compatible)}
                onClick={p.enabled ? props.onDisable : props.onEnable}
              >
                <span className="app-plugins-switch-knob" />
              </button>
              <button className="btn" onClick={props.onToggleExpand} aria-expanded={expanded}>
                {expanded ? 'Hide settings' : 'Configure'}
              </button>
              {!bundled && (
                <button className="btn" disabled={props.busy} onClick={props.onUninstall}>Remove</button>
              )}
            </div>
          </div>

          {p.description && <p className="app-plugins-desc">{p.description}</p>}

          <div className="app-plugins-meta">
            <span><code>{p.id}</code></span>
            <span>v{p.version}</span>
            <span>{sourceLabel(p.sourceMode)}</span>
            {p.publisher && <span>{p.publisher}</span>}
            <HoverHint label={status.files.hint}>
              <span tabIndex={0} className={status.files.tone === 'danger' ? 'app-plugins-err' : undefined}>
                {status.files.label}
              </span>
            </HoverHint>
          </div>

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

          {bundled && (
            <p className="app-plugins-bundled-note">Ships with the app — disable to turn it off.</p>
          )}

          {expanded && <PluginDetails plugin={p} modelList={props.modelList} onRegisterDirtySave={props.onRegisterDirtySave} />}
        </div>
      </div>
    </li>
  )
}

function PluginDetails({ plugin, modelList, onRegisterDirtySave }: { plugin: AppPluginClientInfo; modelList: string[]; onRegisterDirtySave: (key: string, save: (() => Promise<void>) | null) => void }) {
  return (
    <div className="app-plugins-details">
      {/* key remounts PermissionsSection when the granted set changes, so its
          useState initialiser re-runs with fresh grants (no effect needed). */}
      <PermissionsSection
        key={`${plugin.id}:${plugin.grantedPermissions.map((g) => g.permission).join(',')}`}
        plugin={plugin}
        onRegisterDirtySave={onRegisterDirtySave}
      />
      {plugin.contributions.configuration.properties.length > 0 && (
        <ConfigurationEditor key={`cfg:${plugin.id}`} plugin={plugin} modelList={modelList} onRegisterDirtySave={onRegisterDirtySave} />
      )}
      <ContributionsSection plugin={plugin} />
    </div>
  )
}

function ConfigurationEditor({ plugin, modelList, onRegisterDirtySave }: { plugin: AppPluginClientInfo; modelList: string[]; onRegisterDirtySave: (key: string, save: (() => Promise<void>) | null) => void }) {
  const props = plugin.contributions.configuration.properties
  const [values, setValues] = useState<Record<string, unknown>>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)

  // Load current config (with defaults applied server-side) on mount.
  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const res = await api.get<{ configuration: Record<string, unknown> }>(`/app-plugins/${encodeURIComponent(plugin.id)}/configuration`)
        if (alive) setValues(res.configuration ?? {})
      } catch (e) {
        if (alive) setError((e as Error).message)
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => { alive = false }
  }, [plugin.id])

  const set = (key: string, v: unknown) => { setValues((prev) => ({ ...prev, [key]: v })); setDirty(true) }

  const save = async () => {
    setSaving(true); setError(null)
    try {
      await api.put(`/app-plugins/${encodeURIComponent(plugin.id)}/configuration`, { values })
      setDirty(false)
    } catch (e) {
      setError((e as Error).message)
    } finally { setSaving(false) }
  }

  // Stable ref so the registration effect doesn't re-run on every keystroke.
  // Written in a layout effect, not during render: a render that never commits
  // (concurrent rendering discards it) would otherwise leave the ref pointing
  // at a closure from that dead render. Layout effects all run before passive
  // effects in the same commit, so the registration useEffect below still sees
  // the latest `save`. Mirrors the connectRef pattern in useWsHub.
  const saveRef = useRef<(() => Promise<void>) | null>(null)
  useLayoutEffect(() => {
    saveRef.current = save
  })

  const regKey = `cfg:${plugin.id}`
  useEffect(() => {
    if (dirty && saveRef.current) {
      onRegisterDirtySave(regKey, () => saveRef.current!())
      return () => onRegisterDirtySave(regKey, null)
    }
    onRegisterDirtySave(regKey, null)
  }, [dirty, regKey, onRegisterDirtySave])

  if (loading) return <div className="app-plugins-config"><h4>Settings</h4><p>Loading…</p></div>
  return (
    <div className="app-plugins-config">
      <h4>Settings</h4>
      {error && <div className="modal-error">{error}</div>}
      <ul>
        {props.map((prop) => (
          <li key={prop.key}>
            <label>
              <span className="app-plugins-config-label">{prop.title}</span>
              <ConfigInput prop={prop} value={values[prop.key]} onChange={(v) => set(prop.key, v)} modelList={modelList} />
            </label>
            {prop.description && <span className="app-plugins-config-desc">{prop.description}</span>}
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
  onChange: (v: unknown) => void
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
          {(prop.enum ?? []).map((opt) => <option key={String(opt)} value={String(opt)}>{String(opt)}</option>)}
        </select>
      )
    case 'array':
      return <input className="input" type="text" value={Array.isArray(value) ? (value as string[]).join(', ') : ''} onChange={(e) => onChange(e.target.value.split(',').map((s) => s.trim()).filter(Boolean))} />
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
              {modelList.map((m) => <option key={m} value={m} />)}
            </datalist>
          )}
        </>
      )
    }
  }
}

function PermissionsSection({ plugin, onRegisterDirtySave }: { plugin: AppPluginClientInfo; onRegisterDirtySave: (key: string, save: (() => Promise<void>) | null) => void }) {
  const [granted, setGranted] = useState<NormalisedPermission[]>(plugin.grantedPermissions)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)

  const declared = plugin.declaredPermissions
  const grantedSet = new Set(granted.map((g) => g.permission))

  const toggle = (perm: AppPluginPermission) => {
    if (grantedSet.has(perm)) setGranted(granted.filter((g) => g.permission !== perm))
    else {
      // Preserve the declared params (notably network.fetch's host allowlist)
      // — toggling ON with empty params would grant a useless permission the
      // broker always denies (host allowlist empty). v1 consents to the whole
      // declared scope; host editing is deferred.
      const declared = plugin.declaredPermissions.find((d) => d.permission === perm)
      setGranted([...granted, { permission: perm, params: declared?.params ?? {} }])
    }
    setDirty(true)
  }

  const save = async () => {
    setSaving(true)
    try {
      const specs: PermissionSpec[] = granted.map((g) =>
        g.permission === 'network.fetch' && g.params.hosts?.length
          ? { permission: g.permission, params: { hosts: g.params.hosts } }
          : g.permission,
      )
      await api.put(`/app-plugins/${encodeURIComponent(plugin.id)}/permissions`, { granted: specs })
      setDirty(false)
    } finally { setSaving(false) }
  }

  // Stable ref so the registration effect doesn't re-run on every keystroke.
  // Layout-effect assignment rather than a render-time write — see the
  // ConfigEditor above for why.
  const saveRef = useRef<(() => Promise<void>) | null>(null)
  useLayoutEffect(() => {
    saveRef.current = save
  })

  const regKey = `perms:${plugin.id}`
  useEffect(() => {
    if (dirty && saveRef.current) {
      onRegisterDirtySave(regKey, () => saveRef.current!())
      return () => onRegisterDirtySave(regKey, null)
    }
    onRegisterDirtySave(regKey, null)
  }, [dirty, regKey, onRegisterDirtySave])

  return (
    <div className="app-plugins-perms">
      <h4>Permissions</h4>
      <ul>
        {declared.map((p) => (
          <li key={p.permission}>
            <label>
              <input type="checkbox" checked={grantedSet.has(p.permission)} onChange={() => toggle(p.permission)} />
              <code>{p.permission}</code>
              {p.permission === 'network.fetch' && p.params.hosts?.length ? (
                <span className="app-plugins-hosts"> — {p.params.hosts.join(', ')}</span>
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
    </div>
  )
}

function ContributionsSection({ plugin }: { plugin: AppPluginClientInfo }) {
  const c = plugin.contributions
  const empty = c.commands.length === 0 && c.contextMenus.length === 0 && c.actions.length === 0
    && c.panels.length === 0 && c.headerChips.length === 0 && c.statusIndicators.length === 0
    && c.widgets.length === 0 && c.settingsPages.length === 0 && c.toolServers.length === 0
  return (
    <div className="app-plugins-contribs">
      <h4>Contributions</h4>
      {empty ? (
        <p>None.</p>
      ) : (
        <ul>
          {c.commands.map((cmd) => <li key={cmd.id}>command: <code>{cmd.id}</code> — {cmd.title}</li>)}
          {c.contextMenus.map((m) => <li key={m.id}>menu: <code>{m.id}</code> @ {m.location}</li>)}
          {c.actions.map((a) => <li key={a.id}>action: <code>{a.id}</code> @ {a.location}</li>)}
          {c.panels.map((p) => <li key={p.id}>panel: <code>{p.id}</code> — {p.title}</li>)}
          {c.headerChips.map((h) => <li key={h.id}>header chip: <code>{h.id}</code> — {h.title}</li>)}
          {c.statusIndicators.map((s) => <li key={s.id}>status indicator: <code>{s.id}</code> — {s.asset}</li>)}
          {c.widgets.map((w) => <li key={w.id}>widget: <code>{w.id}</code> @ {w.location}</li>)}
          {c.settingsPages.map((s) => <li key={s.id}>settings page: <code>{s.id}</code> — {s.title}</li>)}
          {c.toolServers.map((s) => (
            <li key={s.id}>
              tool server: <code>{s.id}</code> — {s.title}
              {s.requiresCwd ? ' (requires cwd)' : ''}
              {s.defaultEnabled ? ' (default on)' : ''}
            </li>
          ))}
        </ul>
      )}
      {c.diagnostics.length > 0 && (
        <div className="app-plugins-diag">
          {c.diagnostics.map((d, i) => <div key={i}><span aria-hidden="true">⚠ </span>{d}</div>)}
        </div>
      )}
      <p className="app-plugins-hosts-ref">Permission catalog: {ALL_PERMISSIONS.length} capabilities.</p>
    </div>
  )
}
