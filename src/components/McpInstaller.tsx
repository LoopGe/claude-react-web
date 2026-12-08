// Modal form for adding or editing a global MCP server config.
//
// Renders a structured form instead of raw JSON. Dynamic key-value rows
// for env vars and headers, type-specific fields, client + server validation.

import { useCallback, useId, useRef, useState } from 'react'
import { api } from '../hooks/useApi'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { useMergedRef } from '../utils/mergedRef'
import type { McpServerConfigMeta, McpServerInput } from '../types'
import { IconX } from './icons/ToolIcons'
import { useT } from '../i18n/useT'
import { Overlay } from './Overlay'

interface Props {
  open?: boolean
  /** If set, we're editing an existing server (name is locked). */
  server?: McpServerConfigMeta
  onSave: () => void
  onClose: () => void
}

interface KvRow {
  id: string
  key: string
  value: string
}

let _kvId = 0
const nextKvId = () => String(++_kvId)

function recordFromRows(rows: KvRow[]): Record<string, string> | undefined {
  const entries = rows.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value])
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

function initialKvRows(keys?: string[]): KvRow[] {
  return keys && keys.length > 0
    ? keys.map((k) => ({ id: nextKvId(), key: k, value: '' }))
    : [{ id: nextKvId(), key: '', value: '' }]
}

export function McpInstaller(props: Props) {
  // Callers keep this portal mounted for exit animations. Keying the real form
  // by edit target forces a fresh state initializer when reopening on another
  // server before the previous exit animation has unmounted.
  const serverKey = props.server?.name ?? 'new'
  return <McpInstallerForm key={serverKey} {...props} />
}

function McpInstallerForm({ open = true, server, onSave, onClose }: Props) {
  const t = useT('mcp')
  const isEdit = !!server
  const setBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const titleId = useId()
  const nameId = useId()
  const typeId = useId()
  const commandId = useId()
  const argsId = useId()
  const urlId = useId()

  const [name, setName] = useState(server?.name ?? '')
  const [type, setType] = useState<'stdio' | 'sse' | 'http'>(server?.type ?? 'stdio')
  const [command, setCommand] = useState(server?.command ?? '')
  const [argsText, setArgsText] = useState(server?.args?.join('\n') ?? '')
  const [url, setUrl] = useState(server?.url ?? '')
  const [alwaysLoad, setAlwaysLoad] = useState(server?.alwaysLoad ?? false)
  // When editing, pre-populate with existing keys (values are masked,
  // so value fields are left empty — the server merges on PUT).
  const [envRows, setEnvRows] = useState<KvRow[]>(() => initialKvRows(server?.envKeys))
  const [headerRows, setHeaderRows] = useState<KvRow[]>(() => initialKvRows(server?.headerKeys))
  const [errors, setErrors] = useState<string[]>([])
  const [saving, setSaving] = useState(false)

  // The form body's height changes as fields mount/unmount: the stdio↔url type
  // swap, env/header rows added or removed, and validation errors appearing.
  // Tween it instead of jumping. The body carries its own 65vh cap inline and
  // sits in the .modal card (84vh); the measure honors both (min of content,
  // card ceiling, body sub-cap) so a short form does not overshoot and snap. The
  // observer watches a content-sized wrapper; the key drives the discrete swaps.
  const bodyRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const setBodyRef = useMergedRef(setBodyOs, bodyRef)
  const measureBodyHeight = useCallback(() => {
    const box = bodyRef.current
    const content = contentRef.current
    const card = box?.closest('.modal') as HTMLElement | null
    if (!box || !content || !card) return null
    return measureCappedContentHeight(box, content, card)
  }, [])
  useAutoHeightTransition(bodyRef, `${type}|${envRows.length}|${headerRows.length}|${errors.length}`, {
    measureTargetHeight: measureBodyHeight,
    observe: contentRef,
  })

  const updateRow = (rows: KvRow[], setter: (r: KvRow[]) => void, id: string, field: 'key' | 'value', val: string) => {
    setter(rows.map((r) => (r.id === id ? { ...r, [field]: val } : r)))
  }

  const addRow = (rows: KvRow[], setter: (r: KvRow[]) => void) => {
    setter([...rows, { id: nextKvId(), key: '', value: '' }])
  }

  const removeRow = (rows: KvRow[], setter: (r: KvRow[]) => void, id: string) => {
    const next = rows.filter((r) => r.id !== id)
    if (next.length === 0) next.push({ id: nextKvId(), key: '', value: '' })
    setter(next)
  }

  const submit = async () => {
    setErrors([])

    // Build input
    const input: McpServerInput = {
      name: name.trim(),
      type,
      alwaysLoad: alwaysLoad || undefined,
    }
    if (type === 'stdio') {
      input.command = command.trim() || undefined
      const args = argsText.split('\n').map((l) => l.trim()).filter(Boolean)
      if (args.length > 0) input.args = args
    } else {
      input.url = url.trim() || undefined
    }
    const env = recordFromRows(envRows)
    if (env) input.env = env
    const headers = recordFromRows(headerRows)
    if (headers) input.headers = headers

    // Client-side validate
    if (!input.name) { setErrors(['Name is required']); return }
    if (type === 'stdio' && !input.command) { setErrors(['Command is required for stdio type']); return }
    if (type !== 'stdio' && !input.url) { setErrors([`URL is required for ${type} type`]); return }

    // Server-side validate
    try {
      const v = await api.post<{ valid: boolean; errors: string[] }>('/mcp-config/validate', input)
      if (!v.valid) { setErrors(v.errors); return }
    } catch (e) {
      setErrors([(e as Error).message])
      return
    }

    setSaving(true)
    try {
      if (isEdit) {
        // On edit, only send changed fields (env/headers with empty values
        // are omitted so they don't accidentally clear existing secrets).
        const update: Partial<McpServerInput> = {}
        if (type !== server!.type) update.type = type
        if (type === 'stdio') {
          if (command.trim() !== (server!.command ?? '')) update.command = command.trim()
          const newArgs = argsText.split('\n').map((l) => l.trim()).filter(Boolean)
          update.args = newArgs
        } else {
          if (url.trim() !== (server!.url ?? '')) update.url = url.trim()
        }
        // Only send env/headers when user type new values
        const envUpdate = recordFromRows(envRows.filter((r) => r.value.trim()))
        if (envUpdate) update.env = envUpdate
        const hdrUpdate = recordFromRows(headerRows.filter((r) => r.value.trim()))
        if (hdrUpdate) update.headers = hdrUpdate
        if (alwaysLoad !== (server!.alwaysLoad ?? false)) update.alwaysLoad = alwaysLoad
        await api.put(`/mcp-config/${encodeURIComponent(name)}`, update)
      } else {
        await api.post('/mcp-config', input)
      }
      onSave()
    } catch (e) {
      setErrors([(e as Error).message])
    } finally {
      setSaving(false)
    }
  }

  // Portal to <body>: the parent .settings-overlay sets backdrop-filter,
  // which makes it the containing block for position:fixed descendants —
  // without the portal this modal's `inset:0` resolves against the narrow
  // chat-panel column instead of the viewport, rendering it tiny.
  return (
    <Overlay
      variant="modal"
      portal
      open={open}
      onClose={onClose}
      inertOnExit
      cardStyle={{ width: 'min(520px, 92vw)' }}
      ariaLabel={
        isEdit
          ? t('installer.edit', { name: server!.name })
          : t('installer.add')
      }
    >
        <div className="modal-header">
          <h3 id={titleId}>
            {isEdit
              ? t('installer.edit', { name: server!.name })
              : t('installer.add')}
          </h3>
          <button
            className="btn"
            onClick={onClose}
            style={{ padding: '2px 10px' }}
            aria-label={t('installer.closeAria')}
          >
            <IconX size={14} />
          </button>
        </div>

        <div ref={setBodyRef} style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 12, maxHeight: '65vh', overflowY: 'auto' }}>
          <div ref={contentRef} className="mcp-installer-content" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {/* Name */}
          <div className="settings-field">
            <label htmlFor={nameId}>{t('installer.name')}</label>
            <input
              id={nameId}
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={isEdit}
              placeholder={t('installer.namePlaceholder')}
            />
          </div>

          {/* Type */}
          <div className="settings-field">
            <label htmlFor={typeId}>{t('installer.type')}</label>
            <select
              id={typeId}
              className="input"
              value={type}
              onChange={(e) => setType(e.target.value as 'stdio' | 'sse' | 'http')}
              disabled={isEdit}
            >
              <option value="stdio">{t('installer.typeStdio')}</option>
              <option value="sse">{t('installer.typeSse')}</option>
              <option value="http">{t('installer.typeHttp')}</option>
            </select>
          </div>

          {/* stdio: command + args */}
          {type === 'stdio' && (
            <>
              <div className="settings-field">
                <label htmlFor={commandId}>{t('installer.command')}</label>
                <input
                  id={commandId}
                  className="input"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder="npx"
                />
              </div>
              <div className="settings-field">
                <label htmlFor={argsId}>{t('installer.args')}</label>
                <textarea
                  id={argsId}
                  className="textarea"
                  rows={3}
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                  placeholder={'-y\n@anthropic-ai/mcp-server-example'}
                />
              </div>
            </>
          )}

          {/* sse / http: url */}
          {type !== 'stdio' && (
            <div className="settings-field">
              <label htmlFor={urlId}>URL</label>
              <input
                id={urlId}
                className="input"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="http://localhost:3000"
              />
            </div>
          )}

          {/* Env vars (stdio) */}
          {type === 'stdio' && (
            <KvEditor
              label={t('installer.env')}
              rows={envRows}
              onUpdate={(id, field, val) => updateRow(envRows, setEnvRows, id, field, val)}
              onAdd={() => addRow(envRows, setEnvRows)}
              onRemove={(id) => removeRow(envRows, setEnvRows, id)}
              valuePlaceholder={
                isEdit
                  ? t('installer.keepPlaceholder')
                  : t('installer.valuePlaceholder')
              }
            />
          )}

          {/* Headers (sse/http) */}
          {type !== 'stdio' && (
            <KvEditor
              label={t('installer.headers')}
              rows={headerRows}
              onUpdate={(id, field, val) => updateRow(headerRows, setHeaderRows, id, field, val)}
              onAdd={() => addRow(headerRows, setHeaderRows)}
              onRemove={(id) => removeRow(headerRows, setHeaderRows, id)}
              valuePlaceholder={
                isEdit
                  ? t('installer.keepPlaceholder')
                  : t('installer.valuePlaceholder')
              }
            />
          )}

          {/* alwaysLoad */}
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--fs-base)' }}>
            <input
              type="checkbox"
              checked={alwaysLoad}
              onChange={(e) => setAlwaysLoad(e.target.checked)}
            />
            {t('installer.alwaysLoad')}
          </label>

          {/* Errors */}
          {errors.length > 0 && (
            <div style={{ color: 'var(--danger-text)', fontSize: 'var(--fs-base)' }}>
              {errors.map((e, i) => <div key={i}>{e}</div>)}
            </div>
          )}
          </div>
        </div>

        <div className="modal-footer">
          <span className="hint">{t('installer.escHint')}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn" onClick={onClose}>{t('installer.cancel')}</button>
            <button className="btn btn-primary" onClick={submit} disabled={saving}>
              {saving
                ? t('installer.saving')
                : isEdit
                  ? t('installer.save')
                  : t('installer.addServer')}
            </button>
          </div>
        </div>
    </Overlay>
  )
}

// ── Key-Value row editor ──────────────────────────────────────────

function KvEditor({
  label,
  rows,
  onUpdate,
  onAdd,
  onRemove,
  valuePlaceholder,
}: {
  label: string
  rows: KvRow[]
  onUpdate: (id: string, field: 'key' | 'value', val: string) => void
  onAdd: () => void
  onRemove: (id: string) => void
  valuePlaceholder?: string
}) {
  const t = useT('mcp')
  return (
    <div className="settings-field">
      <label>{label}</label>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {rows.map((row) => {
          const keyId = `${row.id}-key`
          const valueId = `${row.id}-value`
          return (
            <div key={row.id} style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <label className="sr-only" htmlFor={keyId}>
                {t('installer.keyAria', { label })}
              </label>
              <input
                id={keyId}
                className="input"
                style={{ flex: 1, fontSize: 'var(--fs-sm)' }}
                placeholder={t('installer.keyPlaceholder')}
                value={row.key}
                onChange={(e) => onUpdate(row.id, 'key', e.target.value)}
              />
              <label className="sr-only" htmlFor={valueId}>
                {t('installer.valueAria', { label })}
              </label>
              <input
                id={valueId}
                className="input"
                type="password"
                style={{ flex: 1, fontSize: 'var(--fs-sm)' }}
                placeholder={valuePlaceholder ?? t('installer.valuePlaceholder')}
                value={row.value}
                onChange={(e) => onUpdate(row.id, 'value', e.target.value)}
              />
              <button
                className="btn"
                style={{ padding: '2px 6px', fontSize: 'var(--fs-xs)', flexShrink: 0 }}
                onClick={() => onRemove(row.id)}
                title={t('installer.remove')}
                aria-label={t('installer.remove')}
              >
                <IconX size={12} />
              </button>
            </div>
          )
        })}
        <button
          className="btn"
          style={{ fontSize: 'var(--fs-xs)', alignSelf: 'flex-start', padding: '2px 8px' }}
          onClick={onAdd}
        >
          {t('installer.addRow')}
        </button>
      </div>
    </div>
  )
}
