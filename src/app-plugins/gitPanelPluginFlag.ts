// Feature flag for the Phase-F dual-run: `plugin` renders the bundled
// git-panel client plugin, anything else keeps the core GitPanel. Read once
// per ChatPanel mount so toggling takes effect on reload (the two surfaces
// have separate state and hot-swapping mid-edit would be surprising).

export const GIT_PANEL_SURFACE_KEY = 'crw.gitPanelSurface'
export const GIT_PANEL_PLUGIN_ID = 'git-panel.claude-react-web'
export const GIT_PANEL_PANEL_ID = 'git'

export function isPluginGitPanelEnabled(storage: Pick<Storage, 'getItem'> | null = globalThis.localStorage ?? null): boolean {
  try {
    return storage?.getItem(GIT_PANEL_SURFACE_KEY) === 'plugin'
  } catch {
    return false
  }
}

/** The flag only selects the plugin surface when that plugin actually
 *  registered its panel. A disabled/failed bundle keeps the core Git chip and
 *  panel, so turning the flag on can never remove Git from the UI entirely. */
export function shouldUsePluginGitPanel(enabled: boolean, mount: unknown): boolean {
  return enabled && mount != null
}
