// Modal for exporting the configured MCP servers as a versioned JSON file.
// Lets the user pick which servers to export and whether to include secret
// env/header values.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../hooks/useApi'
import { downloadJson } from '../utils/downloadJson'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useMergedRef } from '../utils/mergedRef'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import type { McpServerConfigMeta, McpExportFile } from '../types'
import { Overlay } from './Overlay'
import { IconX } from './icons/ToolIcons'
import { useT } from '../i18n/useT'
import { Checkbox } from './ui/FormControls'

interface Props {
  open?: boolean
  servers: McpServerConfigMeta[]
  onClose: () => void
}

export function McpExportDialog({ open = true, servers, onClose }: Props) {
  const t = useT('mcp')
  const names = useMemo(() => servers.map((s) => s.name), [servers])
  const [selected, setSelected] = useState<Record<string, boolean>>({})
  const [includeSecrets, setIncludeSecrets] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // The body grows/shrinks as the secrets note toggles, the error row mounts and
  // the server list changes; tween its height instead of jumping. The body carries
  // its own 65vh cap (.modal-scroll-body) and sits in the .modal card (84vh); the measure honors
  // both (min of content, card ceiling, body sub-cap). The observer watches a
  // content-sized wrapper; the key also drives the tween.
  const bodyRef = useRef<HTMLDivElement>(null)
  const setBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const setBodyRef = useMergedRef(setBodyOs, bodyRef)
  const bodyContentRef = useRef<HTMLDivElement>(null)
  const measureBodyHeight = useCallback(() => {
    const body = bodyRef.current
    const content = bodyContentRef.current
    const card = body?.closest('.modal') as HTMLElement | null
    if (!body || !content || !card) return null
    return measureCappedContentHeight(body, content, card)
  }, [])
  useAutoHeightTransition(bodyRef, `${includeSecrets}|${error ?? ''}|${servers.length}`, {
    measureTargetHeight: measureBodyHeight,
    observe: bodyContentRef,
  })

  // Reset to all-checked whenever the server list or open state changes.
  /* eslint-disable react-hooks/set-state-in-effect -- intentional UI reset on open / server-list change */
  useEffect(() => {
    setSelected(Object.fromEntries(names.map((n) => [n, true])))
  }, [names, open])
  /* eslint-enable react-hooks/set-state-in-effect */

  const selectedCount = names.filter((n) => selected[n]).length

  const download = async () => {
    const chosen = names.filter((n) => selected[n])
    if (chosen.length === 0) return
    setError(null)
    setExporting(true)
    try {
      const params = new URLSearchParams()
      if (includeSecrets) params.set('includeSecrets', '1')
      if (chosen.length !== names.length) params.set('names', chosen.join(','))
      const qs = params.toString()
      const data = await api.get<McpExportFile>(qs ? `/mcp-config/export?${qs}` : '/mcp-config/export')
      downloadJson('claude-react-web-mcp-servers.json', data)
      onClose()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setExporting(false)
    }
  }

  return (
    <Overlay
      variant="modal"
      portal
      open={open}
      onClose={onClose}
      inertOnExit
      cardClassName="modal-size-md"
      ariaLabel={t('export.aria')}
    >
      <div className="modal-header">
        <h3>{t('export.title')}</h3>
        <button
          className="btn btn-sm"
          onClick={onClose}
          aria-label={t('export.closeAria')}
        >
          <IconX size={14} />
        </button>
      </div>
      <div ref={setBodyRef} className="modal-scroll-body">
        <div className="mcp-export-content u-flex u-col u-gap-2-5" ref={bodyContentRef}>
        <div className="settings-section-head u-items-center">
          <span className="settings-note">{t('export.count', {
            count: servers.length,
            servers: t.plural('export.server', servers.length),
          })}</span>
          <div className="u-flex u-gap-2">
            <button className="btn" onClick={() => setSelected(Object.fromEntries(names.map((n) => [n, true])))}>
              {t('export.selectAll')}
            </button>
            <button className="btn" onClick={() => setSelected(Object.fromEntries(names.map((n) => [n, false])))}>
              {t('export.selectNone')}
            </button>
          </div>
        </div>
        {servers.length === 0 && <div className="hint">{t('export.none')}</div>}
        {servers.map((srv) => (
          <label key={srv.name} className="u-flex u-items-center u-gap-2 u-fs-base">
            <Checkbox
              checked={!!selected[srv.name]}
              onChange={(e) => setSelected((prev) => ({ ...prev, [srv.name]: e.target.checked }))}
            />
            <span className="u-weight-medium">{srv.name}</span>
            <span className="settings-card-badge">{srv.type}</span>
          </label>
        ))}
        <label className="u-flex u-items-center u-gap-2 u-fs-base">
          <Checkbox checked={includeSecrets} onChange={(e) => setIncludeSecrets(e.target.checked)} />
          {t('export.includeSecrets')}
        </label>
        {!includeSecrets && (
          <span className="settings-note">{t('export.secretsBlanked')}</span>
        )}
        {error && <div className="u-danger-text u-fs-base">{error}</div>}
        </div>
      </div>
      <div className="modal-footer">
        <span className="hint">{t('export.escHint')}</span>
        <div className="u-flex u-gap-2">
          <button className="btn" onClick={onClose} disabled={exporting}>
            {t('export.cancel')}
          </button>
          <button className="btn btn-primary" onClick={() => void download()} disabled={exporting || selectedCount === 0}>
            {exporting ? t('export.exporting') : t('export.download')}
          </button>
        </div>
      </div>
    </Overlay>
  )
}
