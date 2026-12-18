// Carrier chooser for a browser tab: the desktop host (an Electron preload
// with the browser surface) gets the webview carrier; everything else gets
// the sandboxed iframe. Both containers render the same shared chrome.

import type { ResourceTab } from '../../resources/tab-store'
import type { SessionInfo } from '../../types'
import { browserResource } from '../../../shared/resource-address'
import { useResourcePaneStore } from '../../resources/context'
import { desktopBrowserSurface } from '../../host-capabilities'
import { IframeBrowserBody } from './IframeBrowserBody'
import { WebviewBrowserBody } from './WebviewBrowserBody'

export interface BrowserBodyProps {
  tab: ResourceTab
  session: SessionInfo
  /** Explicit open-tab address (navigation params); consumed once. */
  initialUrl?: string
}

export function BrowserBody({ tab, session, initialUrl }: BrowserBodyProps) {
  const store = useResourcePaneStore()
  const bridge = desktopBrowserSurface()
  // A guest popup becomes another browser tab in this session, never a
  // native window. Navigation params carry the approved URL (not persisted).
  const onOpenLink = (url: string) => {
    store.open(session.id, browserResource(session.id, crypto.randomUUID()), {
      params: { url },
    })
  }
  if (bridge !== undefined) {
    // Storage partitions are shared per workspace cwd; a session without one
    // stays isolated per session.
    const workspace = session.cwd ? `cwd:${session.cwd}` : `session:${session.id}`
    return (
      <WebviewBrowserBody
        tab={tab}
        workspace={workspace}
        onOpenLink={onOpenLink}
        initialUrl={initialUrl}
        bridge={bridge}
      />
    )
  }
  return <IframeBrowserBody tab={tab} initialUrl={initialUrl} />
}
