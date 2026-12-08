// Plugin `session.side` panels as side-panel pages.
//
// A runtime-v2 plugin that declares a panel with `location: 'session.side'`
// gets a page in the session's side panel on wide viewports:
// `crw-resource://plugin/<pluginId>/<panelId>`, listed in the `+` menu's
// plugin group. The visible Chat portals the plugin's surface (PluginPanelHost)
// into the page's slot, exactly like the host's own Chat-owned pages.
//
// The bundled git-panel's panel is the exception: the host's own Git page
// (`page/git`) already hosts it, wrapped with the host-only Worktree segment,
// so it is not listed again as a plugin page.

import { useMemo, type ReactNode } from 'react'
import type { LocalizedText } from '../../shared/app-plugins/localized-text'
import type { PluginPanelWidth } from '../../shared/app-plugins/contributions'
import { pluginPageResource } from '../../shared/resource-address'
import { useAllContributions } from '../app-plugins/usePluginRegistry'
import { GIT_PANEL_PANEL_ID, GIT_PANEL_PLUGIN_ID } from '../app-plugins/gitPanelPlugin'
import { IconGitBranch, IconLayers } from '../components/icons/ToolIcons'
import { pluginSlotKey, type PluginSlotKey } from './page-slots'

export interface SidePluginPage {
  pluginId: string
  /** Plugin-local panel id (as in the manifest and the panel registry). */
  panelId: string
  title: LocalizedText
  icon?: string
  width?: PluginPanelWidth
  address: string
  slotKey: PluginSlotKey
}

/** The host renders this plugin panel on its own Git page. */
export function isHostHostedPanel(pluginId: string, panelId: string): boolean {
  return pluginId === GIT_PANEL_PLUGIN_ID && panelId === GIT_PANEL_PANEL_ID
}

/** Every enabled plugin's `session.side` panel, in manifest order, minus the
 *  one the host's Git page hosts. */
export function useSidePluginPages(): SidePluginPage[] {
  const all = useAllContributions()
  return useMemo(() => {
    const out: SidePluginPage[] = []
    for (const c of all) {
      const panels = [...c.panels].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      for (const panel of panels) {
        if (panel.location !== 'session.side') continue
        // Resolved ids are qualified `<pluginId>.<local>`; the registry and
        // the page address use the local id.
        const prefix = `${c.pluginId}.`
        const panelId = panel.id.startsWith(prefix) ? panel.id.slice(prefix.length) : panel.id
        if (isHostHostedPanel(c.pluginId, panelId)) continue
        out.push({
          pluginId: c.pluginId,
          panelId,
          title: panel.title,
          icon: panel.icon,
          width: panel.width,
          address: pluginPageResource(c.pluginId, panelId),
          slotKey: pluginSlotKey(c.pluginId, panelId),
        })
      }
    }
    return out
  }, [all])
}

/** Whether a panel is a `session.side` panel (wide viewports open it as a
 *  side-panel page instead of the overlay). */
export function useIsSidePanelLocation(): (pluginId: string, panelId: string) => boolean {
  const all = useAllContributions()
  return useMemo(() => {
    const side = new Set<string>()
    for (const c of all) {
      for (const panel of c.panels) {
        if (panel.location === 'session.side') side.add(panel.id)
      }
    }
    return (pluginId: string, panelId: string) => side.has(`${pluginId}.${panelId}`)
  }, [all])
}

/** Host icon for a plugin page (the manifest names a host icon id). */
export function pluginPageIcon(icon: string | undefined, size = 14): ReactNode {
  if (icon === 'git') return <IconGitBranch size={size} />
  return <IconLayers size={size} />
}
