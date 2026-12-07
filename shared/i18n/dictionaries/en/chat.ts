// Chat surface copy that is not part of the transcript itself. The empty state
// is the whole namespace for now; transcript rows land here in P3.

export const en = {
  'empty.title': 'Start a conversation',
  'empty.hint': 'Type a message below, or paste an image to begin',
  'env.builtIn': 'Built-in',
  'env.plugins': 'Plugins',
  'env.enable': 'Enable',
  'env.disable': 'Disable',
  'env.reconnect': 'Reconnect',

  // Run-as-agent modal (in-session delegation).
  'runAs.aria': 'Run as agent',
  'runAs.title': 'Run as agent',
  'runAs.agent': 'Agent',
  'runAs.noAgents': 'No enabled agents',
  'runAs.task': 'Task',
  'runAs.taskPlaceholder': 'What should the agent do?',
  'runAs.stale': 'This agent is no longer enabled. Pick another agent or re-enable it.',
  'runAs.hint': 'Delegation is model-guided: the model decides whether and how it invokes the selected agent.',
  'runAs.running': 'Running...',
  'runAs.run': 'Run',

  // Client-side slash commands (composer picker + the help dialog).
  'localCommand.resume': 'Load a past session into this panel (replaces the current one)',
  'localCommand.mcp': 'Open this session’s settings on the MCP servers tab',
  'localCommand.help': 'Show available slash commands and keyboard shortcuts',
  'localCommand.clear': 'Clear conversation history and context',
  'localCommand.clearPermanent': 'Start fresh and permanently delete the old session transcript',
  'localCommand.handoff': 'Summarize the conversation and continue in a fresh session',

  // Composer snippet manager.
  'snippets.manage': 'Manage composer snippets',
  'snippets.title': 'Composer snippets',
  'snippets.empty':
    'No snippets yet. Add one below — they appear in the right-click menu of every chat composer.',
  'snippets.labelAria': 'Snippet label',
  'snippets.labelPlaceholder': 'Label',
  'snippets.contentAria': 'Snippet content',
  'snippets.contentPlaceholder': 'Snippet content',
  'snippets.addTitle': 'Add new snippet',
  'snippets.labelMenuPlaceholder': 'Label (shown in the menu)',
  'snippets.contentCaretPlaceholder': 'Snippet content (inserted at caret)',
  'snippets.add': 'Add snippet',
  'snippets.discardTitle': 'Discard unsaved changes?',
  'snippets.keepEditing': 'Keep editing',
  'snippets.discard': 'Discard',
} as const

export type ChatKey = keyof typeof en
