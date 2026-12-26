// Host-owned chrome labels for the plugin panel tree UI kit
// (`src/app-plugins/panel-ui.tsx`). Plugin-provided domain copy still arrives
// through `pluginPanels` / plugin closures; these are the few labels the host
// owns (clipboard feedback, skeleton/loading announcements and the render
// fallback).

export const en = {
  'copy.label': 'Copy',
  'copy.done': 'Copied',
  'copy.aria': 'Copy {label}',
  'state.loading': 'Loading…',
  'state.error': 'This panel could not be rendered.',
  'panel.label': 'Plugin panel',
} as const

export type PluginUiKey = keyof typeof en
