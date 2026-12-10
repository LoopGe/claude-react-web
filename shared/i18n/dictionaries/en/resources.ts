// Resource pane chrome: the modal tab strip, the open-in-browser action and
// the snapshot-diff body. Resource BODIES that belong to a feature namespace
// (file preview, tasks, subagents) keep their own keys; this table owns the
// shared frame.

export const en = {
  'modal.aria': 'Resource preview',
  'modal.openResources': 'Open resources',
  'modal.closeTab': 'Close {label}',
  'modal.download': 'Download file',
  'modal.openInBrowser': 'Open in system browser',
  'modal.openBrowserFailed': "Couldn't open in system browser: {error}",
  'modal.invalidAddress': 'Nothing can open this address.',
  'diff.loading': 'Loading diff…',
  'diff.binary': '(binary file)',
  'diff.loadFailed': 'Failed to load the diff.',
  'preview.show': 'Show resource preview',
  'preview.hide': 'Hide resource preview',
  'preview.noneOpen': 'No resource previews open in this panel',
  'preview.openCount': '{label} ({count} open)',

  'snapshot.title': 'Changes since this message',
  'snapshot.refreshAria': 'Refresh snapshot diff',
  'snapshot.refresh': 'Refresh',
  'snapshot.loading': 'Loading changes…',
  'snapshot.empty': 'No file changes at this anchor.',
  'snapshot.changedFiles': 'Changed files',
  'snapshot.loadFailed': 'Failed to load the snapshot diff.',
  'snapshot.truncated': 'Patch truncated by the server — the rewind preview omits the tail.',
  'snapshot.binary': '(binary or empty change)',
} as const

export type ResourcesKey = keyof typeof en