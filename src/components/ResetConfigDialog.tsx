import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useToast } from '../hooks/useToast'
import { useT } from '../i18n/useT'
import type { RuntimeKey } from '../../shared/i18n/dictionaries/en/runtime'
import { useResetConfig } from '../hooks/useResetConfig'
import { IconX } from './icons/ToolIcons'
import { SERVER_RESET_ITEMS, DANGER_ITEMS, type ServerResetItem, type BrowserDataItem } from '../../shared/reset'
import { Overlay } from './Overlay'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'

const BROWSER_CHILDREN: BrowserDataItem[] = ['input-history', 'drafts', 'appearance']
const SERVER_LABELS: Record<ServerResetItem, RuntimeKey> = {
  'app-settings': 'reset.item.appSettings',
  'mcp-configs': 'reset.item.mcpConfigs',
  'marketplaces': 'reset.item.marketplaces',
  'snippets': 'reset.item.snippets',
  'ui-state': 'reset.item.uiState',
  'logs': 'reset.item.logs',
  'credentials': 'reset.item.credentials',
  'sessions': 'reset.item.sessions',
}
const BROWSER_LABELS: Record<BrowserDataItem, RuntimeKey> = {
  'input-history': 'reset.item.inputHistory',
  'drafts': 'reset.item.drafts',
  'appearance': 'reset.item.appearance',
}

interface Props { open: boolean; onClose: () => void }

export function ResetConfigDialog({ open, onClose }: Props) {
  // Handle for the post-reset page reload. Cleared on unmount so the timer
  // can't fire after the dialog (or a test environment) is torn down.
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const toast = useToast()
  const tRuntime = useT('runtime')
  const t = useT('settings')
  const { reset, clearing } = useResetConfig()

  const [server, setServer] = useState<Set<ServerResetItem>>(new Set())
  const [browser, setBrowser] = useState<Set<BrowserDataItem>>(new Set())
  const [confirmGate, setConfirmGate] = useState(false)
  const [confirmText, setConfirmText] = useState('')

  // Same overlay scrollbar every other dialog uses; without it the body shows
  // the native 10px scrollbar when the card cap binds on a short viewport.
  const setBodyOs = useOverlayScrollbar({ autoHide: 'leave' })

  // Reset state when dialog closes, synchronously before first paint so the
  // user never sees stale content from a previous invocation.
  /* eslint-disable react-hooks/set-state-in-effect -- intentional UI reset on open */
  useLayoutEffect(() => {
    if (!open) {
      setServer(new Set()); setBrowser(new Set()); setConfirmGate(false); setConfirmText('')
    }
  }, [open])
  /* eslint-enable react-hooks/set-state-in-effect */
  // Cancel a pending post-reset reload when the dialog actually unmounts.
  // (Not when `open` goes false — the 400ms reload is the intended behavior
  // after a successful reset; it must only be cancelled if the component is
  // torn down first.)
  useEffect(() => () => {
    if (reloadTimer.current !== null) { clearTimeout(reloadTimer.current); reloadTimer.current = null }
  }, [])

  const toggleServer = (it: ServerResetItem) => setServer((s) => {
    const n = new Set(s); if (n.has(it)) { n.delete(it) } else { n.add(it) }; return n
  })
  const toggleBrowser = (it: BrowserDataItem) => setBrowser((s) => {
    const n = new Set(s); if (n.has(it)) { n.delete(it) } else { n.add(it) }; return n
  })
  const allBrowser = BROWSER_CHILDREN.every((c) => browser.has(c))
  const someBrowser = BROWSER_CHILDREN.some((c) => browser.has(c)) && !allBrowser
  const toggleAllBrowser = () => setBrowser(allBrowser ? new Set() : new Set(BROWSER_CHILDREN))

  const hasDanger = [...server].some((s) => (DANGER_ITEMS as readonly string[]).includes(s))
  const totalSelected = server.size + browser.size

  const doClear = async () => {
    if (hasDanger && !confirmGate) { setConfirmGate(true); return }
    if (hasDanger && confirmText !== 'reset') return
    try {
      const res = await reset({ server: [...server], browser: [...browser] })
      const okCount = Object.values(res.results).filter((r) => r?.ok).length
      const failed = Object.entries(res.results).filter(([, r]) => r && !r.ok)
      if (failed.length > 0) {
        // Partial failure: keep the dialog open so the user can see which
        // server items failed and retry/adjust. Reloading would destroy this
        // toast within 400ms — and for `credentials` a silent failure is a
        // safety gap on shared machines. Browser-side items already ran.
        const labelOf = (key: string) => {
          const mapKey = SERVER_LABELS[key as ServerResetItem]
          return mapKey ? tRuntime(mapKey) : key
        }
        const detail = failed
          .map(([k, r]) => `${labelOf(k)}: ${(r as { error?: string }).error ?? t('reset.failedItem')}`)
          .join('; ')
        toast.error(
          tRuntime('reset.clearedWithFailures', {
            ok: okCount,
            failed: failed.length,
            detail,
          }),
        )
        return
      }
      toast.success(tRuntime.plural('reset.cleared', okCount, { count: okCount }))
      onClose()
      if (reloadTimer.current !== null) clearTimeout(reloadTimer.current)
      reloadTimer.current = setTimeout(() => location.reload(), 400)
    } catch (e) {
      // Server POST failed (network/5xx/abort). useResetConfig's finally has
      // already reset `clearing`; browser-side items were NOT cleared (they
      // run only after a successful POST). Keep the dialog open so the user
      // can retry/adjust — do not reload, since server state is uncertain.
      toast.error(tRuntime('reset.failed', { message: (e as Error).message }))
    }
  }

  const renderServer = (it: ServerResetItem) => (
    <label key={it} className="reset-row">
      <input type="checkbox" checked={server.has(it)} onChange={() => toggleServer(it)} />
      <span>{tRuntime(SERVER_LABELS[it])}</span>
    </label>
  )
  const normalServer = (SERVER_RESET_ITEMS.filter((it) => !(DANGER_ITEMS as readonly string[]).includes(it)) as ServerResetItem[])

  return (
    <Overlay variant="modal" cardClassName="modal-reset-config" ariaLabel={t('reset.title')} open={open} onClose={onClose} canCloseOnBackdrop={() => !clearing} inertOnExit>
        <div className="modal-header">
          <h3>{t('reset.title')}</h3>
          <button className="btn btn-icon-sm" onClick={onClose} disabled={clearing} aria-label={t('action.close')}><IconX size={14} /></button>
        </div>
        <div className="modal-section reset-config-body" ref={setBodyOs}>
          <div className="reset-group">
            <div className="reset-group-label">{t('reset.group.config')}</div>
            {normalServer.map(renderServer)}
          </div>
          <div className="reset-group">
            <div className="reset-group-label">{t('reset.group.browser')}</div>
            <label className="reset-row">
              <input type="checkbox" ref={(el) => { if (el) el.indeterminate = someBrowser }} checked={allBrowser} onChange={toggleAllBrowser} />
              <span><strong>{t('reset.group.browser')}</strong> {t('reset.browserAllHint')}</span>
            </label>
            <div className="reset-sub">
              {BROWSER_CHILDREN.map((c) => (
                <label key={c} className="reset-row"><input type="checkbox" checked={browser.has(c)} onChange={() => toggleBrowser(c)} /><span>{tRuntime(BROWSER_LABELS[c])}</span></label>
              ))}
            </div>
          </div>
          <div className="reset-group reset-danger-zone">
            <div className="reset-group-label">{t('reset.group.danger')}</div>
            {(DANGER_ITEMS as readonly ServerResetItem[]).map(renderServer)}
          </div>
        </div>
        <div className="modal-footer">
          <span className="hint">{totalSelected
              ? t.plural('reset.willClear', totalSelected, { count: totalSelected })
              : t('reset.selectItems')}</span>
          <div className="modal-footer-actions">
            <button className="btn" onClick={onClose} disabled={clearing}>{t('action.cancel')}</button>
            {confirmGate ? (
              <>
                <input className="input" aria-label={t('reset.confirmAria')} placeholder={t('reset.confirmPlaceholder')} value={confirmText} onChange={(e) => setConfirmText(e.target.value)} style={{ width: 160 }} />
                <button className="btn btn-danger" disabled={confirmText !== 'reset' || clearing} onClick={doClear}>{t('reset.confirm')}</button>
              </>
            ) : (
              <button className="btn btn-danger" disabled={!totalSelected || clearing} onClick={doClear}>{t('reset.clearSelected')}</button>
            )}
          </div>
        </div>
    </Overlay>
  )
}
