// In-app help overlay chrome. The slash-command and shortcut rows themselves
// come from their registries already resolved.

export const en = {
  'panel.helpTitle': 'Help',
  'panel.shortcutsTitle': 'Keyboard shortcuts',
  'panel.slashCommands': 'Slash commands',
  'panel.shortcutsTab': 'Keyboard shortcuts',
  'panel.col.command': 'Command',
  'panel.col.description': 'Description',
  'panel.col.shortcut': 'Shortcut',
  'panel.col.action': 'Action',
  'panel.close': 'Close',
} as const

export type HelpKey = keyof typeof en