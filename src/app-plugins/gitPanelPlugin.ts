// Identity of the bundled Git panel plugin.
//
// The Git surface IS this plugin: the host renders it from the panel registry
// and opens it from the plugin's own header chip. There is no core fallback
// panel, so a disabled/uninstalled plugin simply contributes no Git surface.

export const GIT_PANEL_PLUGIN_ID = 'git-panel.claude-react-web'
export const GIT_PANEL_PANEL_ID = 'git'
