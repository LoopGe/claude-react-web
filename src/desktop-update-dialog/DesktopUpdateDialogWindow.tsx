// The desktop update dialog's whole renderer: paint the main-owned install
// confirmation, report the pressed answer. No store, no router — the view
// carries pre-localized copy and a revision fence. This dialog appears only
// after a download completed (discovery and progress live on the app's
// brand-row update button).

import { useEffect, useState } from 'react'
import type {
  UpdateDialogAnswer,
  UpdateDialogBridge,
  UpdateDialogView,
} from '../../shared/update-dialog-bridge'
import { useT, type TFunction } from '../i18n/useT'

declare global {
  interface Window {
    __CRW_UPDATE_DIALOG__?: UpdateDialogBridge
  }
}

const bridge: UpdateDialogBridge | undefined = window.__CRW_UPDATE_DIALOG__

/** Dev-server harness (`vite` at /update-dialog.html, no preload): one
 *  fixed view assembled through the same dictionary keys the main process
 *  localizes with, so the look can be reviewed in a plain browser without
 *  a second copy of the strings. Never reachable in the packaged app,
 *  where the preload always exists. */
function demoView(t: TFunction<'common'>): UpdateDialogView {
  return {
    revision: 0,
    title: t('desktop.update.downloadedTitle', { version: '0.3.0-rc.3' }),
    detail: t('desktop.update.downloadedDetail'),
    buttons: [{ answer: 'restart', label: t('desktop.update.restart'), primary: true }],
    closeLabel: t('action.close'),
  }
}

export function DesktopUpdateDialogWindow() {
  const t = useT('common')
  const [view, setView] = useState<UpdateDialogView | null>(() =>
    bridge === undefined && import.meta.env.DEV ? demoView(t) : null,
  )

  useEffect(() => {
    if (bridge === undefined) {
      if (import.meta.env.DEV) {
        // Plain-browser harness: pin the card to the real window size over
        // a backdrop so review matches the packaged proportions, instead of
        // the card filling the whole tab viewport.
        document.body.classList.add('desktop-update-dialog-demo')
      }
      return
    }
    let live = true
    void bridge.status().then((v) => {
      if (live) setView(v)
    })
    const off = bridge.onChanged((v) => setView(v))
    return () => {
      live = false
      off()
    }
  }, [])

  // Esc answers the prompt the same way ✕ does ("later" — the downloaded
  // update still installs on quit).
  useEffect(() => {
    if (view === null) return
    const revision = view.revision
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') respond(revision, 'close')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [view])

  if (view === null) return null

  const paragraphs = view.detail.split(/\n{2,}/).filter((p) => p.trim() !== '')

  return (
    <div className="modal desktop-update-dialog" role="alertdialog" aria-labelledby="desktop-update-dialog-title">
      <button
        type="button"
        className="icon-btn desktop-update-dialog-close"
        aria-label={view.closeLabel}
        onClick={() => respond(view.revision, 'close')}
      >
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
      <div className="desktop-update-dialog-body">
        <h1 id="desktop-update-dialog-title" className="desktop-update-dialog-title">
          {view.title}
        </h1>
        {paragraphs.map((p, i) => (
          <p key={i} className="desktop-update-dialog-detail">
            {p}
          </p>
        ))}
      </div>
      <footer className="desktop-update-dialog-footer">
        {view.buttons.map((b) => (
          <button
            key={b.answer}
            type="button"
            className="btn btn-primary desktop-update-dialog-primary"
            onClick={() => respond(view.revision, b.answer)}
          >
            {b.label}
          </button>
        ))}
      </footer>
    </div>
  )
}

function respond(revision: number, answer: UpdateDialogAnswer): void {
  // The dialog window is the main process's to manage; an answer only
  // reports intent. In the DEV harness there is no bridge — clicks no-op.
  void bridge?.respond(revision, answer)
}
