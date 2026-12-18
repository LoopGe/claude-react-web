// Web carrier: a sandboxed iframe, one element per controlled load.
//
// Keying the element by the navigation revision gives every document
// generation a fresh load lifecycle. Listeners are attached directly (the
// same revision-tagged contract as DSH's IframePresentation) rather than as
// React props: `error` on an iframe does not reach React's synthetic system,
// and browsers hide most cross-origin failures anyway, so the error path is
// best-effort. The first `load` for an element is the controlled load; a
// second `load` on the same element means the page navigated itself to an
// address the application cannot read (BrowserNavigation turns that into the
// `unknown` state).

import { useEffect, useRef } from 'react'
import type { BrowserTarget } from './address'

/** Fixed iframe sandbox allowlist: scripts and forms run, popups escape into
 *  real windows (and keep their opener — a known, documented limit), but
 *  downloads and top-level navigation stay withheld. */
export const WEB_BROWSER_SANDBOX =
  'allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox'

export interface CarrierRequest {
  readonly revision: number
  readonly target: BrowserTarget
}

interface IframeCarrierProps {
  request: CarrierRequest
  /** Whether the sandbox attribute is enforced (the per-tab toggle). */
  sandboxed: boolean
  onLoaded: (revision: number) => void
  onFailed: (revision: number) => void
}

export function IframeCarrier({ request, sandboxed, onLoaded, onFailed }: IframeCarrierProps) {
  const ref = useRef<HTMLIFrameElement>(null)
  const revision = request.revision
  useEffect(() => {
    const element = ref.current
    if (!element) return
    const loaded = () => onLoaded(revision)
    const failed = () => onFailed(revision)
    element.addEventListener('load', loaded)
    element.addEventListener('error', failed)
    return () => {
      element.removeEventListener('load', loaded)
      element.removeEventListener('error', failed)
    }
  }, [revision, onLoaded, onFailed])
  return (
    <iframe
      key={revision}
      ref={ref}
      className="browser-frame"
      data-browser-frame="iframe"
      src={request.target.url}
      title={request.target.title}
      referrerPolicy="no-referrer"
      {...(sandboxed ? { sandbox: WEB_BROWSER_SANDBOX } : {})}
    />
  )
}
