// Add plugin — inspect-first install (plan D7).
//
// The user points at a local plugin directory, sees the manifest facts and the
// full permission list, acknowledges the trust model (app plugins run in the
// host process — this is NOT a sandbox), and only then installs. The install
// call carries that acknowledgement explicitly; the server refuses without it.
import { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Overlay } from '../Overlay'
import { IconX, IconFolder } from '../icons/ToolIcons'
import { HoverHint } from '../HoverHint'
import { DirectoryPicker } from '../DirectoryPicker'
import { api } from '../../hooks/useApi'
import { useLocalizedText } from '../../i18n/localizedText'
import { useT } from '../../i18n/useT'
import type { PluginManifest } from '../../../shared/app-plugins/manifest.js'
import type { NormalisedPermission } from '../../../shared/app-plugins/permissions.js'

/** Mirrors the server's inspect response (server/app-plugins). */
interface Inspection {
  ok: boolean
  errors: string[]
  warnings: string[]
  dir?: string
  manifest?: PluginManifest
  permissions: NormalisedPermission[]
  existing?: { version: string; enabled: boolean; runtimeState: string }
}

type Phase = 'idle' | 'inspecting' | 'preview' | 'error' | 'installing' | 'done'

function permissionLabel(p: NormalisedPermission): string {
  // `params` carries the scope (network hosts, storage scope). Rendering it is
  // part of honest consent: "network.fetch" alone hides which hosts.
  const params = Object.entries((p.params ?? {}) as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0))
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
    .join('; ')
  return params ? `${p.permission} (${params})` : p.permission
}

function contributionCounts(m?: PluginManifest): string[] {
  if (!m) return []
  const c = m.contributes ?? {}
  const rows: string[] = []
  const add = (label: string, n?: number) => { if (n) rows.push(`${label}: ${n}`) }
  add('Commands', c.commands?.length)
  add('Context menus', c.contextMenus?.length)
  add('Panels', c.panels?.length)
  add('Header chips', c.headerChips?.length)
  add('Status indicators', c.statusIndicators?.length)
  add('Settings pages', c.settingsPages?.length)
  add('Configuration fields', c.configuration?.properties?.length)
  const actions = c.actions ?? []
  add('Header actions', actions.filter((a) => a.location === 'chat.header').length)
  add('Composer actions', actions.filter((a) => a.location === 'chat.composer').length)
  add('Footer actions', actions.filter((a) => a.location === 'sidebar.footer').length)
  return rows
}

export function PluginInstallDialog({ open, onClose, onInstalled }: {
  open: boolean
  onClose: () => void
  onInstalled?: (result: { id: string; version: string }) => void | Promise<void>
}) {
  const t = useT('pluginCenter')
  const text = useLocalizedText()
  const [path, setPath] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [inspection, setInspection] = useState<Inspection | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [log, setLog] = useState<string[]>([])
  const [enableNow, setEnableNow] = useState(true)
  const [showPicker, setShowPicker] = useState(false)

  // Reopening the dialog starts a fresh inspection; a stale preview from a
  // previous source must never be installable.
  useEffect(() => {
    if (!open) return
    setPhase('idle')
    setInspection(null)
    setError(null)
    setLog([])
    setEnableNow(true)
  }, [open])

  const inspect = useCallback(async () => {
    const source = path.trim()
    if (!source) return
    setPhase('inspecting')
    setInspection(null)
    setError(null)
    setLog([`Inspecting ${source}…`])
    try {
      const res = await api.post<{ inspection: Inspection }>('/app-plugins/inspect', {
        source: { type: 'local', path: source },
      })
      setInspection(res.inspection)
      setPhase('preview')
      setLog((prev) => [
        ...prev,
        res.inspection.ok ? 'Manifest validated.' : `Manifest rejected: ${res.inspection.errors.join('; ')}`,
      ])
    } catch (e) {
      setError((e as Error).message)
      setPhase('error')
      setLog((prev) => [...prev, `Inspect failed: ${(e as Error).message}`])
    }
  }, [path])

  const install = useCallback(async () => {
    const source = path.trim()
    if (!source || !inspection?.ok) return
    setPhase('installing')
    setError(null)
    setLog((prev) => [...prev, 'Installing…'])
    try {
      const res = await api.post<{ result: { id: string; version: string } }>('/app-plugins/install', {
        source: { type: 'local', path: source },
        // The UI just showed the manifest + permissions; this is the
        // acknowledgement the server requires.
        consent: { acceptTrust: true },
      })
      setLog((prev) => [
        ...prev,
        t('install.log.installed', {
          id: res.result.id,
          version: res.result.version,
        }),
      ])
      if (enableNow) {
        try {
          await api.post(`/app-plugins/${encodeURIComponent(res.result.id)}/enable`)
          setLog((prev) => [...prev, t('install.log.enabled')])
        } catch (e) {
          // The install itself succeeded; a failed activation is a plugin
          // problem, not a rollback case. Surface it and leave it installed.
          setError(
            t('install.installedEnableFailed', { message: (e as Error).message }),
          )
          setLog((prev) => [
            ...prev,
            t('install.log.enableFailed', { message: (e as Error).message }),
          ])
        }
      }
      await onInstalled?.(res.result)
      setPhase('done')
    } catch (e) {
      setError((e as Error).message)
      setPhase('preview')
      setLog((prev) => [
        ...prev,
        t('install.log.installFailed', { message: (e as Error).message }),
      ])
    }
  }, [path, inspection, enableNow, onInstalled, t])

  const canInstall = phase === 'preview' && !!inspection?.ok

  return (
    <Overlay
      variant="modal"
      portal
      open={open}
      onClose={onClose}
      inertOnExit
      cardStyle={{ width: 'min(640px, 94vw)' }}
      ariaLabel={t('install.aria')}
    >
      <div className="modal-header">
        <h3>{t('install.title')}</h3>
        <button
          className="btn"
          onClick={onClose}
          style={{ padding: '2px 10px' }}
          aria-label={t('install.closeAria')}
        >
          <IconX size={14} />
        </button>
      </div>

      <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 12, maxHeight: '68vh', overflowY: 'auto' }}>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            className="input"
            type="text"
            placeholder={t('install.pathPlaceholder')}
            value={path}
            disabled={phase === 'inspecting' || phase === 'installing'}
            onChange={(e) => { setPath(e.target.value); setPhase('idle'); setInspection(null); setError(null) }}
            onKeyDown={(e) => { if (e.key === 'Enter') void inspect() }}
            aria-label={t('install.pathAria')}
            style={{ flex: 1 }}
          />
          <HoverHint label={t('install.browse')} side="top">
            <button
              className="btn"
              onClick={() => setShowPicker(true)}
              disabled={phase === 'inspecting' || phase === 'installing'}
              aria-label={t('install.browseAria')}
            >
              <IconFolder size={14} /> {t('install.browse')}
            </button>
          </HoverHint>
          <button className="btn" onClick={() => void inspect()} disabled={!path.trim() || phase === 'inspecting' || phase === 'installing'}>
            {phase === 'inspecting'
              ? t('install.inspecting')
              : t('install.inspect')}
          </button>
        </div>

        {error && <div className="modal-error">{error}</div>}

        {inspection && (
          <div className="settings-card" data-testid="plugin-inspection">
            <div className="settings-group-head">
              <h4>{text(inspection.manifest?.name) ?? t('install.unknown')}</h4>
              <span className="settings-group-desc">
                {t('install.meta', {
                  id: inspection.manifest?.id ?? '',
                  version: inspection.manifest?.version ?? '',
                })}
                {inspection.manifest?.publisher ? ` · ${inspection.manifest.publisher}` : ''}
              </span>
            </div>

            {inspection.manifest?.description && (
              <p className="settings-note">{text(inspection.manifest.description)}</p>
            )}

            {!inspection.ok && (
              <div className="settings-note" style={{ color: 'var(--danger-text)' }}>
                {inspection.errors.join('; ')}
              </div>
            )}
            {inspection.warnings.length > 0 && (
              <div className="settings-note" style={{ color: 'var(--warn-text)' }}>
                {inspection.warnings.join('; ')}
              </div>
            )}

            {inspection.existing && (
              <div className="settings-note" style={{ color: 'var(--warn-text)' }}>
                {t('install.existing', { version: inspection.existing.version })}{' '}
                {inspection.existing.enabled
                  ? t('install.enabledSuffix')
                  : t('install.disabledSuffix')}
                {t('install.existingSuffix')}
              </div>
            )}

            <div className="settings-note" style={{ marginTop: 8 }}>
              {t('install.permissionsRequested')}
            </div>
            {inspection.permissions.length === 0
              ? <div className="settings-note">{t('install.noneDeclared')}</div>
              : (
                <ul style={{ margin: 0, paddingLeft: 18, fontSize: 'var(--fs-base)' }}>
                  {inspection.permissions.map((p, i) => <li key={`${permissionLabel(p)}-${i}`}>{permissionLabel(p)}</li>)}
                </ul>
              )}

            {contributionCounts(inspection.manifest).length > 0 && (
              <>
                <div className="settings-note" style={{ marginTop: 8 }}>
                  {t('install.addsToUi')}
                </div>
                <div className="settings-note">{contributionCounts(inspection.manifest).join(' · ')}</div>
              </>
            )}

            {inspection.ok && (
              <div className="settings-note" style={{ marginTop: 10, color: 'var(--warn-text)' }}>
                {t('install.trust')}
              </div>
            )}

            {inspection.ok && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--fs-base)', marginTop: 8 }}>
                <input type="checkbox" checked={enableNow} onChange={(e) => setEnableNow(e.target.checked)} />
                {t('install.enableAfter')}
              </label>
            )}
          </div>
        )}

        {log.length > 0 && (
          <div className="settings-card">
            <div className="settings-note">{t('install.log')}</div>
            <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 'var(--fs-sm)' }} data-testid="plugin-install-log">{log.join('\n')}</pre>
          </div>
        )}
      </div>

      <div className="modal-footer">
        <button className="btn" onClick={onClose}>
          {phase === 'done' ? t('install.done') : t('install.cancel')}
        </button>
        <button className="btn btn-primary" onClick={() => void install()} disabled={!canInstall}>
          {phase === 'installing'
            ? t('install.installing')
            : t('install.install')}
        </button>
      </div>

      {showPicker && createPortal(
        <DirectoryPicker
          title={t('install.pickerTitle')}
          selectLabel={t('install.pickerSelect')}
          footerHint={t('install.pickerHint')}
          onPick={(picked) => {
            setPath(picked)
            setShowPicker(false)
            setPhase('idle')
            setInspection(null)
            setError(null)
          }}
          onClose={() => setShowPicker(false)}
        />,
        document.body,
      )}
    </Overlay>
  )
}
