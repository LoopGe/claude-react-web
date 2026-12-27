// The visible Chat's renderer for plugin `session.side` pages: one portal per
// enabled plugin panel whose page tab is open (its dock slot exists). Same
// host (PluginPanelHost), boundary and services as the overlay; the panel's
// own close closes its page tab.

import { useContext } from 'react'
import { createPortal } from 'react-dom'
import type { PluginSessionSettingsMap } from '../../shared/app-plugins/session-settings.js'
import { PluginPanelHost } from '../app-plugins/PluginPanelHost'
import { PluginSurfaceBoundary } from '../app-plugins/PluginSurfaceBoundary'
import type { PluginPanelServices } from '../app-plugins/panel-registry'
import { ResourcePaneContext } from '../resources/context'
import { closeSideAddress, usePageSlot } from './page-slots'
import { useSidePluginPages, type SidePluginPage } from './plugin-pages'

interface Props {
  sessionId: string
  cwd?: string
  pluginSettings?: PluginSessionSettingsMap
  settingsEditable?: boolean
  services: PluginPanelServices
  /** Only the visible, docked Chat portals (see usePageSlot). */
  enabled: boolean
}

export function PluginSidePages(props: Props) {
  const pages = useSidePluginPages()
  return (
    <>
      {pages.map((page) => (
        <PluginSidePage key={page.slotKey} page={page} {...props} />
      ))}
    </>
  )
}

function PluginSidePage({
  page,
  sessionId,
  cwd,
  pluginSettings,
  settingsEditable,
  services,
  enabled,
}: Props & { page: SidePluginPage }) {
  const slot = usePageSlot(page.slotKey, enabled)
  const resourcePane = useContext(ResourcePaneContext)
  if (!slot) return null
  return createPortal(
    <PluginSurfaceBoundary pluginId={page.pluginId}>
      <PluginPanelHost
        pluginId={page.pluginId}
        panelId={page.panelId}
        sessionId={sessionId}
        cwd={cwd}
        pluginSettings={pluginSettings}
        settingsEditable={settingsEditable}
        onClose={() => {
          if (resourcePane) closeSideAddress(resourcePane.store, sessionId, page.address)
        }}
        services={services}
      />
    </PluginSurfaceBoundary>,
    slot,
  )
}
