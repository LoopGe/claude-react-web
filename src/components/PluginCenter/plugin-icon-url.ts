// Plugin artwork URL + tool-server icon resolution helpers (non-component
// exports live apart from PluginIcon.tsx so react-refresh fast-refreshes the
// component cleanly).
import { HOST_TOOL_PLUGIN_ID } from '../../../shared/first-party.js'

/** Dedicated icons for host built-in tool servers (no owning plugin). */
const HOST_TOOL_SERVER_ICONS: Record<string, string> = {
  'skills-tools': '/tool-server-icons/skills-tools.svg',
  'mcp-tools': '/tool-server-icons/mcp-tools.svg',
  'agent-tools': '/tool-server-icons/agent-tools.svg',
  appdebug: '/tool-server-icons/appdebug.svg',
  'history-tools': '/tool-server-icons/history-tools.svg',
  'automation-tools': '/tool-server-icons/automation-tools.svg',
  'plugin-dev-tools': '/tool-server-icons/plugin-dev-tools.svg',
}
const HOST_TOOL_SERVER_DEFAULT_ICON = '/tool-server-icons/default.svg'

export function pluginAssetUrl(base: string, icon: string): string {
  return `${base}/${icon.split('/').map(encodeURIComponent).join('/')}`
}

export function installedAssetBase(pluginId: string): string {
  return `/api/app-plugins/${encodeURIComponent(pluginId)}/assets`
}

export function marketplaceAssetBase(marketplaceId: string, pluginName: string): string {
  return `/api/app-plugins/marketplaces/${encodeURIComponent(marketplaceId)}/plugins/${encodeURIComponent(pluginName)}/assets`
}

/** First declared icon among `icons` (connector override before manifest
 *  fallback), resolved against the plugin asset base. */
export function firstPluginIconSrc(base: string, ...icons: Array<string | undefined>): string | undefined {
  const icon = icons.find((candidate) => typeof candidate === 'string' && candidate.length > 0)
  return icon ? pluginAssetUrl(base, icon) : undefined
}

/** Icon URL for an installed plugin's manifest `icon`. */
export function installedPluginIconSrc(plugin: { id: string; icon?: string }): string | undefined {
  return firstPluginIconSrc(installedAssetBase(plugin.id), plugin.icon)
}

/** Icon URL for a marketplace catalog entry's manifest `icon`. */
export function marketplacePluginIconSrc(
  marketplaceId: string,
  pluginName: string,
  icon?: string,
): string | undefined {
  return firstPluginIconSrc(marketplaceAssetBase(marketplaceId, pluginName), icon)
}

/** Icon URL for one tool-server row: the owning plugin's icon when it has
 *  one, otherwise a dedicated host icon for built-in servers. */
export function toolServerIconSrc(
  plugin: { id: string; icon?: string } | undefined,
  server: { id: string; pluginId: string },
): string | undefined {
  if (plugin?.icon) return installedPluginIconSrc(plugin)
  if (server.pluginId === HOST_TOOL_PLUGIN_ID) {
    return HOST_TOOL_SERVER_ICONS[server.id] ?? HOST_TOOL_SERVER_DEFAULT_ICON
  }
  return undefined
}
