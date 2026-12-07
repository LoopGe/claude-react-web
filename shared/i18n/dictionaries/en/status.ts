// Status vocabulary: liveness, plugin runtime, git file state, provider
// labels, tool/todo badges and the working bubble.
//
// Pure helpers in src/utils return keys or accept a `t` from this namespace;
// components bind it with `useT('status')`.

export const en = {
  // Session liveness (sidebar card, header tabs, hover card, @-picker)
  'session.ended.upstreamError': 'Session ended: upstream error',
  'session.ended.connectionClosed': 'Session ended: connection closed',
  'session.ended.processKilled': 'Session ended: process killed',
  'session.ended.processExited': 'Session ended: process exited',
  'session.ended.cliFailed': 'Session ended: CLI failed to start',
  'session.ended.initTimeout': 'Session ended: init timed out',
  'session.ended.unresponsive': 'Session ended: unresponsive',
  'session.deleted': 'Session deleted',
  'session.ended.transcriptMissing': 'Session ended: transcript missing',
  'session.ended.noData': 'Session ended: no conversation data on disk',
  'session.ended.recoveredFork': 'Session ended: recovered to a fork',
  'session.ended.generic': 'Session ended',
  'session.resumeFailed': 'Resume failed: {error}',
  'session.working': 'Working on a turn',
  'session.waitingSubagent.one': 'Waiting for a background subagent',
  'session.waitingSubagent.other': 'Waiting for {count} background subagents',
  'session.errored': 'Errored: {error}',
  'session.live': 'Live',
  'session.dormant': 'Dormant',
  'session.resuming': 'Resuming…',
  'session.unread': 'Unread',
  'session.fallbackLabel': 'Session {id}',
  'session.meta.messages.one': '{count} msg',
  'session.meta.messages.other': '{count} msgs',
  'session.meta.viewers.one': '{count} viewer',
  'session.meta.viewers.other': '{count} viewers',
  'session.model.default': 'default',
  'session.hover.error': 'Error: {error}',
  'session.hover.providerLabel': 'Provider',
  'session.hover.permissionModeLabel': 'Permission mode',
  'session.hover.pendingRequestsSuffix.one': 'request awaiting your response',
  'session.hover.pendingRequestsSuffix.other': 'requests awaiting your response',
  'session.hover.slotLabel': 'Slot',
  'session.hover.focused': 'focused',
  'session.hover.open': 'open',
  'session.hover.focusHint': 'Ctrl+{index} to focus',
  'session.hover.refocusHint': 'Ctrl+{index} to refocus',

  // App plugins
  'plugin.intent.enabled': 'Enabled',
  'plugin.intent.disabled': 'Disabled',
  'plugin.files.none.label': 'No recorded file error',
  'plugin.files.none.hint':
    'No plugin directory or manifest file error is currently recorded. File status reflects the last validation, not a live filesystem check.',
  'plugin.files.manifestReadable.label': 'Manifest readable',
  'plugin.files.manifestReadable.hint':
    'The plugin directory and manifest were readable at the last validation. The runtime service entry is checked when activation is attempted.',
  'plugin.files.checkFailed.label': 'File check failed',
  'plugin.files.checkFailed.hint':
    'The plugin directory or crw-plugin.json could not be read or parsed during the last validation.',
  'plugin.runtime.notRunning': 'Not running',
  'plugin.runtime.starting': 'Starting…',
  'plugin.runtime.running': 'Running',
  'plugin.runtime.runningHint':
    'Activation was confirmed by the host. This is not a live OS process heartbeat.',
  'plugin.runtime.stopping': 'Stopping…',
  'plugin.runtime.crashed': 'Not running · crashed',
  'plugin.runtime.quarantined': 'Stopped · crash loop',
  'plugin.runtime.incompatible': 'Blocked · incompatible',
  'plugin.runtime.permissionRequired': 'Blocked · permissions',
  'plugin.runtime.corrupted': 'Unavailable · file error',
  'plugin.reason.crashed': 'The plugin subprocess exited unexpectedly.',
  'plugin.reason.quarantined':
    'Activation is blocked after repeated crashes. Disable and enable the plugin to reset it.',
  'plugin.reason.incompatible':
    'The manifest was read, but its structure or engine requirements are not supported by this host.',
  'plugin.reason.permissionRequired': 'This version requires permission consent before activation.',
  'plugin.reason.corrupted':
    'The plugin directory or crw-plugin.json could not be read or parsed during the last validation.',
  'plugin.source.store': 'Store copy',
  'plugin.source.developer': 'Developer link',
  'plugin.source.legacy': 'Legacy location',

  // Git file state
  'git.status.modified': 'modified',
  'git.status.added': 'added',
  'git.status.deleted': 'deleted',
  'git.status.renamed': 'renamed',
  'git.status.copied': 'copied',
  'git.status.unmerged': 'unmerged',
  'git.status.typeChanged': 'type changed',
  'git.status.untracked': 'untracked',
  'git.detached': 'detached',
  'git.chip.branch': 'Branch',
  'git.chip.unknownBranch': 'unknown',
  'git.chip.upstream': 'Upstream',
  'git.chip.sync': 'Sync',
  'git.chip.aheadBehind': '{ahead} ahead, {behind} behind',
  'git.chip.state': 'State',
  'git.chip.staged': 'Staged',
  'git.chip.unstaged': 'Unstaged',
  'git.chip.untracked': 'Untracked',
  'git.chip.openPanel': 'Click to open Git panel',

  // Provider
  'provider.native': 'Native in-process',
  'provider.description.native': 'Runs in-process against the configured Anthropic API.',
  'provider.description.registered': 'Provider "{provider}" as registered by the server.',

  // Tool cards
  'tool.status.running.title': 'Tool is still running — Claude has not yet received the result.',
  'tool.status.success.title': 'Tool completed successfully.',
  'tool.status.error.title':
    'Tool failed — Claude received an error result and may retry or abort the turn.',
  'tool.status.running.label': 'running',
  'tool.status.success.label': 'done',
  'tool.status.error.label': 'failed',
  'tool.status.aria': 'Tool status: {status}',

  // Todo detail
  'todo.status.pending': 'Pending',
  'todo.status.inProgress': 'In progress',
  'todo.status.completed': 'Completed',
  'todo.detailsAria': 'Task details: {subject}',

  // Working bubble
  'working.waiting': 'Waiting...',
  'working.recap': 'Recap...',
  'working.thinking': 'Thinking...',
  'working.writing': 'Writing...',
  'working.callingMcp': 'Calling MCP...',
  'working.calling': 'Calling {tool}...',
  'working.label': 'Working',
  'working.aria.waiting': 'Waiting for background tasks',
  'working.aria.idle': 'Background tasks running',
  'working.aria.retrying': 'Assistant is working, retrying',
  'working.aria.active': 'Assistant is working',

  // Tool servers / profile switcher / git chips
  'toolServer.bundled': 'Bundled',
  'toolServer.installed': 'Installed',
  'toolServer.active': 'Active',
  'toolServer.inactive': 'Inactive',
  'toolServer.requiresCwd': 'Requires cwd',
  'toolServer.readOnly': 'read-only',
  'toolServer.destructive': 'destructive',
  'toolServer.none': 'No tools exposed.',
  'toolServer.builtinGroup': 'Built-in',
  'toolServer.toggleDefault': 'Enable {name} by default',
  'worktree.title': 'Agent isolated in worktree',
  'worktree.path': 'Worktree',
  'worktree.branch': 'Branch',
  'worktree.unconfirmed': 'Git worktree not yet confirmed',
  'worktree.locked': 'Locked',
  'worktree.yes': 'yes',
  'worktree.hint': 'Click to view worktree changes',
  'profile.none': 'No profile',
  'profile.label': 'Profile: {name}',
  'chatPanel.git.detachedHead': 'detached HEAD',
  'chatPanel.git.noUpstream': 'No upstream configured',
} as const

export type StatusKey = keyof typeof en
