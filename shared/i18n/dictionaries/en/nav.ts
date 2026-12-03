// Left column (session list, nav strip) and the session context menu.
//
// Plural keys use the `.one` / `.other` suffix convention read by `tp()`: the
// form is selected by the CLDR category of the count in the active locale, not
// by `count === 1`, so a locale with a single plural form needs no extra branch.
// `…Suffix` keys omit the number on purpose — the sidebar renders the count in
// its own styled span and the dictionary supplies only the noun phrase.

export const en = {
  'strip.allSessions': 'All sessions',
  'strip.create': 'Create',

  'newButton.label': '+ New',
  'newButton.hint':
    'New session, default session, or group · drop a folder here to prefill cwd · Alt+N opens New session',
  'newButton.title': 'New session, default session, or group',

  'plugins.open': 'Plugins',
  'plugins.hint': 'Install, enable and configure app plugins',

  'filter.label': 'Filter sessions',
  'filter.placeholder': 'Filter by title / cwd / id...',
  'filter.clear': 'Clear filter',
  'filter.clearHint': 'Clear',

  'empty.none': 'No sessions yet.',
  'empty.noMatch': 'No sessions match "{query}".',
  'section.ungrouped': 'Ungrouped',

  'group.hover.expand': 'Expand {name}',
  'group.hover.collapse': 'Collapse {name}',
  'group.hover.activate': 'Activate {name}',
  'group.hover.contextHint': 'Right-click for rename / delete / reorder',

  'group.sessionsSuffix.one': 'session',
  'group.sessionsSuffix.other': 'sessions',
  'group.pendingSuffix.one': 'pending permission',
  'group.pendingSuffix.other': 'pending permissions',
  'group.waitingSuffix.one': 'session waiting for background subagents',
  'group.waitingSuffix.other': 'sessions waiting for background subagents',
  'group.unreadSuffix.one': 'unread update',
  'group.unreadSuffix.other': 'unread updates',

  'menu.rename': 'Rename',
  'menu.fork': 'Fork from this point',
  'menu.newLikeThis': 'New session like this',
  'menu.groupFull.title': 'Group is full',
  'menu.groupFull.message':
    'Group “{name}” is full ({count} sessions). The new session will be created without a group. Continue?',
  'menu.groupFull.confirm': 'Create ungrouped',
  'menu.restart': 'Restart',
  'menu.restart.title': 'Restart session?',
  'menu.restart.message':
    'Restart “{name}”? This will delete the current session and create a fresh one with the same settings.',
  'menu.restart.confirm': 'Restart',
  'menu.sleep': 'Sleep (release resources)',
  'menu.moveUp': 'Move up',
  'menu.moveDown': 'Move down',
  'menu.removeFromGroup': 'Remove from group',
  'menu.moveToGroup': 'Move to group',
  'menu.copySessionId': 'Copy session ID',
  'menu.copyCwd': 'Copy working directory',
  'menu.copySessionIdDone': 'Session ID copied',
  'menu.copyCwdDone': 'Working directory copied',
  'menu.openIn': 'Open in',
  'menu.openFailed': 'Failed to open {path}',
  'menu.closePanel': 'Close panel',
  'menu.delete': 'Delete session',
  'menu.delete.title': 'Delete session?',
  'menu.delete.message': 'Delete “{name}”?',
  'menu.delete.hint': 'This permanently removes the conversation from disk.',
  'menu.delete.confirm': 'Delete',
} as const

export type NavKey = keyof typeof en
