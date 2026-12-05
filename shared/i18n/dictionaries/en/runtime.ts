// Runtime copy: toasts, browser/desktop notifications, the update nag and
// client-side error strings that surface through them.
//
// Feature screens keep their own copy in their feature namespace. This table
// exists because the same runtime surface is reached from several features
// (App, SettingsPanel, Chat, hooks) and a toast has no screen of its own.

export const en = {
  // App-level actions and toasts
  'app.createSessionFailed': "Couldn't create session: {message}",
  'app.loadMcpFailed': "Couldn't load MCP servers: {message}",
  'app.forkSessionFailed': "Couldn't fork session: {message}",
  'app.createSideChatFailed': "Couldn't create Side Chat: {message}",
  'app.deleteSessionFailed': "Couldn't delete session: {message}",
  'app.restartSessionFailed': "Couldn't restart session: {message}",
  'app.resumeSessionFailed': "Couldn't resume session: {message}",
  'app.sleepBusy': 'The current turn is still running — try sleeping again after it finishes',
  'app.sleepSessionFailed': "Couldn't sleep session: {message}",
  'app.terminalUnavailable': 'Terminal is unavailable on this host',
  'app.groupDeleted.one': 'Deleted group "{name}" and {count} session',
  'app.groupDeleted.other': 'Deleted group "{name}" and {count} sessions',
  'app.groupDeletedOnly': 'Deleted group "{name}"',
  'app.renameSessionFailed': "Couldn't rename session: {message}",
  'app.clearSessionFailed': "Couldn't clear session: {message}",
  'app.handoffSessionFailed': "Couldn't hand off session: {message}",
  'app.discardFailed': "Couldn't discard: {message}",
  'app.saveDisplayPreferenceFailed': "Couldn't save display preference: {message}",
  'action.open': 'Open',
  'action.undo': 'Undo',

  // Session settings panel toasts
  'settings.updatePreferenceFailed': "Couldn't update preference: {message}",
  'settings.updateFieldFailed': "Couldn't update {field}: {message}",
  'settings.applied': 'Settings applied',
  'settings.applyFailed': "Couldn't apply settings: {message}",
  'settings.renameSessionFailed': "Couldn't rename session: {message}",
  'settings.invalidJson': 'Invalid JSON: {message}',
  'settings.taskBudgetInvalid': 'Task budget must be a positive whole number',
  'settings.mcpReconnected': 'Reconnected MCP server "{name}"',
  'settings.mcpReconnectUnconfirmed': 'Reconnect did not restore MCP server "{name}"',
  'settings.mcpReconnectRequested': 'Reconnect requested for MCP server "{name}"',
  'settings.pluginsReloadFailed': "Couldn't reload plugins: {message}",
  'settings.skillsReloadFailed': "Couldn't reload skills: {message}",
  'settings.mcpAdded': 'Added MCP server "{name}"',
  'settings.mcpAddFailed': "Couldn't add MCP: {message}",

  // Chat toasts
  'chat.attachmentsProcessing': 'Attachments are still processing',
  'chat.attachmentsFailedSend': 'Some attachments failed to upload. Retry or remove them before sending.',
  'chat.attachmentsFailedSchedule':
    'Some attachments failed to upload. Retry or remove them before scheduling.',
  'chat.interrupted.one': 'Interrupted — {count} queued message removed',
  'chat.interrupted.other': 'Interrupted — {count} queued messages removed',
  'chat.backgrounded': 'Backgrounded — the turn continues',
  'chat.taskNoLongerRunning': 'This task is no longer running — its result may have landed just now',
  'chat.noRunningTask': 'No running task to background',
  'chat.filesCannotSchedule': 'File attachments cannot be scheduled yet',
  'chat.exportedMarkdown': 'Exported as Markdown',
  'chat.exportedJson': 'Exported as JSON',
  'chat.rewindFailed': 'Rewind failed: {reason}',
  'chat.rewindFailedUnknown': 'Rewind failed',
  'chat.filesRewound.one': 'Files rewound — {count} link skipped for safety',
  'chat.filesRewound.other': 'Files rewound — {count} links skipped for safety',
  'chat.filesRewoundPlain': 'Files rewound',

  // Chat panel control failures
  'chatPanel.workspaceFailed': "Couldn't change the workspace: {message}",
  'chatPanel.modelFailed': "Couldn't change model",
  'chatPanel.permissionModeFailed': "Couldn't change permission mode",
  'chatPanel.planModeFailed': "Couldn't change plan mode",
  'chatPanel.fastModeFailed': "Couldn't toggle fast mode",
  'chatPanel.effortFailed': "Couldn't change effort level",
  'chatPanel.agentFailed': "Couldn't change agent",
  'chatPanel.thinkingFailed': "Couldn't change thinking config",

  // Chat empty-state MCP controls
  'chatEnv.loadToolsFailed': "Couldn't load built-in tools: {message}",
  'chatEnv.toggleMcpFailed': "Couldn't {action} MCP server “{name}”: {message}",
  'chatEnv.reconnectMcpFailed': "Couldn't reconnect MCP server “{name}”: {message}",

  // Composer clipboard failures
  'composer.cutFailed': 'Cut failed — use Ctrl+X instead.',
  'composer.copyFailed': 'Copy failed — use Ctrl+C instead.',
  'composer.pasteFailed': 'Paste failed — use Ctrl+V instead.',

  // Profile switcher
  'profile.loadSessionsFailed': "Couldn't load sessions: {message}",
  'profile.switchFailed': "Couldn't switch profile: {message}",
  'profile.busySessions.one': '{count} busy session will switch on its next restart',
  'profile.busySessions.other': '{count} busy sessions will switch on their next restart',

  // Uploads manager
  'uploads.pathCopied': 'Path copied',
  'uploads.pathsCopied.one': 'Path copied',
  'uploads.pathsCopied.other': '{count} paths copied',
  'uploads.uploadFailed.one': '{count} upload failed',
  'uploads.uploadFailed.other': '{count} uploads failed',
  'uploads.copyFailed': 'Copy failed — select the path manually.',
  'uploads.removedMissing.one': 'Removed {count} missing entry',
  'uploads.removedMissing.other': 'Removed {count} missing entries',

  // Reset configuration
  'reset.item.appSettings': 'App settings (reset to defaults; keeps connection)',
  'reset.item.mcpConfigs': 'MCP server configurations',
  'reset.item.marketplaces': 'Marketplaces & enabled plugins',
  'reset.item.snippets': 'Composer snippets',
  'reset.item.uiState': 'Session groups & sidebar order',
  'reset.item.logs': 'Persisted log files (clears all; today reopens empty)',
  'reset.item.credentials': 'Connection credentials (authToken, baseUrl, access token)',
  'reset.item.sessions': 'All sessions & transcript caches',
  'reset.item.inputHistory': 'Input history',
  'reset.item.drafts': 'Composer drafts',
  'reset.item.appearance': 'Theme, layout & recent picks',
  'reset.clearedWithFailures': 'Cleared {ok}; {failed} failed — {detail}',
  'reset.cleared.one': 'Cleared {count} item',
  'reset.cleared.other': 'Cleared {count} items',
  'reset.failed': 'Reset failed: {message}',

  // Git panel operation failures
  'git.actionFailed': '{action}: {message}',
  'git.action.stage': 'Stage',
  'git.action.unstage': 'Unstage',
  'git.action.stageAll': 'Stage all',
  'git.action.unstageAll': 'Unstage all',
  'git.action.pull': 'Pull',
  'git.action.push': 'Push',
  'git.action.discard': 'Discard',
  'git.action.delete': 'Delete',
  'git.action.abortMerge': 'Abort merge',
  'git.action.abortRebase': 'Abort rebase',
  'git.action.amend': 'Amend',
  'git.action.commit': 'Commit',
  'git.alreadyUpToDate': 'Already up to date',
  'git.commitFailed': 'Commit: {message}',

  // Update nag and in-app update action
  'update.accept': 'Update',
  'update.remindLater': 'Remind me later',
  'update.skipVersion': 'Skip this version',
  'update.availableMessage': '{current} → {latest} — see what changed',
  'update.availableTitle': 'New version available',
  'update.deprecatedMessage': 'This version has been deprecated by the maintainer.',
  'update.deprecatedTitle': 'Version {current} is deprecated',
  'update.unavailable': "In-app update isn't available for this install — copy the command instead.",
  'update.installed': 'Installed {version} on disk — restart the server to apply.',
  'update.latestVersion': 'the latest version',
  'update.alreadyLatest': 'Already on the latest version ({version}).',
  'update.unconfirmed': 'Install completed, but the new version could not be confirmed on disk.',

  // Browser / desktop notifications
  'notify.testTitle': 'Notifications enabled',
  'notify.testBody': 'You will be notified when turns complete and permissions are requested.',
  'notify.tooltip.secureContext':
    'Notifications need a secure context — open via HTTPS or localhost (e.g. SSH-forward the port)',
  'notify.tooltip.unsupported': 'Browser does not support desktop notifications',
  'notify.tooltip.blocked': 'Notifications blocked in browser settings',
  'notify.tooltip.on': 'Desktop notifications: on · click to disable',
  'notify.tooltip.off': 'Desktop notifications: off · click to enable',
  'notify.question.title': '{name} is asking a question',
  'notify.question.headline': '❓ {name} is asking a question',
  'notify.plan.title': '{name} has a plan ready',
  'notify.plan.headline': '🔎 {name} has a plan ready',
  'notify.permission.title': '{name} needs permission',
  'notify.permission.headline': '⚠ {name} needs permission',
  'notify.openToAnswer': 'Open to answer',
  'notify.openToReviewPlan': 'Open to review the plan',
  'notify.approveOrDeny': 'Approve or deny: {tool}',
  'notify.reviewPlan': 'Review plan',
  'notify.answer': 'Answer',
  'notify.allow': '✓ Allow',
  'notify.deny': '✗ Deny',
  'notify.turnComplete': 'Turn complete',
  'notify.errored': 'Errored: {message}',

  // Connection / setup / clipboard singletons
  'connection.reconnecting': 'Reconnecting to server...',
  'connection.reconnected': 'Reconnected',
  'connection.streamReconnecting': 'Stream reconnecting…',
  'setup.apiKeyRequired': 'An API key is required to run this session. Configure one to continue.',
  'copy.failed': 'Copy failed — the browser blocked clipboard access.',
  'plugin.commandFailed': 'Command failed',
  'openPath.busy': 'Another open action is in progress',
  'openPath.unknownTarget': 'unknown target: {target}',
} as const

export type RuntimeKey = keyof typeof en
