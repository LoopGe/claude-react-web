// Brand-row update button (desktop host only).
//
// The passive half of the desktop update channel: main publishes state,
// this chip appears when there is something to offer. Click semantics live
// in the main process (available → silent download, ready → reopen the
// install confirmation); while downloading the chip shows progress and is
// inert. Renders nothing on the web host or while idle.

import { HoverHint } from './HoverHint'
import { IconDownload } from './icons/ToolIcons'
import { useDesktopUpdate } from '../hooks/useDesktopUpdate'
import { useT } from '../i18n/useT'

export function DesktopUpdateButton() {
  const t = useT('nav')
  const { state, action } = useDesktopUpdate()
  if (state.kind === 'idle') return null

  let label: string
  let hint: string
  switch (state.kind) {
    case 'available':
      label = t('brand.updateAvailable')
      hint = t('brand.updateAvailableHint', { version: state.version })
      break
    case 'downloading':
      label = `${state.percent}%`
      hint = t('brand.updateDownloadingHint', { version: state.version, percent: state.percent })
      break
    case 'ready':
      label = t('brand.updateReady')
      hint = t('brand.updateReadyHint', { version: state.version })
      break
  }

  return (
    <HoverHint label={hint} side="bottom" align="start">
      <button
        type="button"
        className={`btn btn-sm brand-update${state.kind === 'ready' ? ' brand-update-ready' : ''}`}
        onClick={action}
        disabled={state.kind === 'downloading'}
        aria-label={hint}
      >
        <IconDownload size={14} />
        <span className="brand-update-label">{label}</span>
      </button>
    </HoverHint>
  )
}
