// "Open in system browser" action for the HTML file preview. It sits in the
// HTML preview bar beside the open-with trigger (never the tab bar); callers
// gate it to absolute filesystem paths, and the hook hides it for a remote
// browser.

import { useT } from '../../i18n/useT'
import { useOpenInBrowser } from '../../hooks/useOpenInBrowser'
import { IconExternalLink } from '../icons/ToolIcons'

export function OpenInSystemBrowserButton({ path }: { path: string }) {
  const t = useT('resources')
  const { visible, pending, open } = useOpenInBrowser(path)
  if (!visible) return null

  return (
    <button
      type="button"
      className="btn btn-icon-sm"
      aria-label={t('modal.openInBrowser')}
      title={t('modal.openInBrowser')}
      disabled={pending}
      onClick={open}
    >
      <IconExternalLink />
    </button>
  )
}