// SidebarPluginFooter — the one corner where plugin chrome meets system
// widgets in the sidebar. Two sources, one deterministic stack:
//
//   1. `sidebar.footer` actions (third-party buttons), above
//   2. `global.bottomLeft` widgets (system stats / quota), below
//
// Actions sit above because they are interactive and belong with the
// sidebar's own controls; widgets are passive telemetry and keep the very
// bottom edge. `PluginContributionSlot` / `PluginWidgetSlot` already sort by
// `order` then plugin id, so toggling a plugin on/off cannot reshuffle the
// existing rows.

import { memo } from 'react'
import { PluginContributionSlot } from './PluginContributionSlot'
import { PluginWidgetSlot } from './PluginWidgetSlot'

export const SidebarPluginFooter = memo(function SidebarPluginFooter() {
  return (
    <div className="sidebar-footer" data-plugin-footer>
      <PluginContributionSlot location="sidebar.footer" className="sidebar-footer-actions" />
      <PluginWidgetSlot location="global.bottomLeft" />
    </div>
  )
})
