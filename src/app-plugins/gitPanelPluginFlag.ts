// Feature flag for the Phase-F dual-run: `plugin` renders the bundled
// git-panel client plugin, anything else keeps the core GitPanel. Read once
// per ChatPanel mount so toggling takes effect on reload (the two surfaces
// have separate state and hot-swapping mid-edit would be surprising).

export const GIT_PANEL_SURFACE_KEY = 'crw.gitPanelSurface'

export function isPluginGitPanelEnabled(storage: Pick<Storage, 'getItem'> | null = globalThis.localStorage ?? null): boolean {
  try {
    return storage?.getItem(GIT_PANEL_SURFACE_KEY) === 'plugin'
  } catch {
    return false
  }
}
