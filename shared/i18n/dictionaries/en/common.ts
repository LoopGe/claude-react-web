// Cross-namespace vocabulary.
//
// A key lands here only when a second namespace would otherwise have to
// duplicate its own copy of the same word — otherwise it belongs to the feature
// namespace so the translator sees it in context. `skill.preview*` is here
// because `SkillPreviewModal` is rendered by both the global modal (`settings`)
// and the session panel (`settingsPanel`).
//
// Keys always carry at least one dot (`action.close`, `menu.appMenu`); the
// dictionary parity test enforces that, so a key can never be mistaken for the
// English copy it replaces.
//
// `useT` types every namespace's `t` as `NamespaceKeys<NS> | CommonKey`, which
// matches the runtime lookup chain (namespace → common), so `t('action.close')`
// is legal from any namespace.

export const en = {
  'action.close': 'Close',
  'action.clear': 'Clear',
  'action.create': 'Create',
  'action.cancel': 'Cancel',
  'action.delete': 'Delete',
  'action.save': 'Save',
  'action.retry': 'Retry',
  'action.copy': 'Copy',
  'action.copied': 'copied',
  'action.copiedConfirmation': 'Copied!',
  'action.decrease': 'Decrease {label}',
  'action.increase': 'Increase {label}',
  'action.edit': 'Edit',
  'action.moveUp': 'Move up',
  'action.moveDown': 'Move down',
  'markdown.code': 'code',
  'action.clearSearch': 'Clear search',

  'state.loading': 'Loading…',
  'state.working': 'Working…',
  'state.failed': 'Failed',

  // App-level crash fallbacks. The root boundary sits above LocaleProvider,
  // so it reads these through the ambient `tt()`; the in-app panel boundary
  // resolves them with `useT('common')`.
  'crash.title': 'Something went wrong',
  'crash.detailPrefix': 'The app hit an unexpected error. The details below are also in the console and',
  'crash.detailSuffix': '.',
  'crash.componentStack': 'componentStack:',
  'crash.stack': 'stack:',
  'crash.reload': 'Reload',
  'crash.copyError': 'Copy error',
  'crash.copied': 'Copied',
  'crash.copyFailed': 'Copy failed',
  'errorBoundary.body': 'A rendering error occurred. This is likely a bug. Try switching sessions or reloading the page.',
  'errorBoundary.retry': 'Try again',

  'toast.notifications': 'Notifications',
  'toast.kind.error': 'Error',
  'toast.kind.success': 'Success',
  'toast.kind.info': 'Info',
  'toast.dismiss': 'Dismiss {kind}',

  // Titlebar ☰ trigger and the menu's own labels. Every entry in
  // shared/desktop-menu.ts carries a `menu.item.*` / `menu.group.*` key here;
  // that file keeps the English literal only as a fallback for a locale that
  // has not translated the key.
  'menu.appMenu': 'App menu',
  'menu.title': 'Menu',
  'menu.group.file': 'File',
  'menu.group.edit': 'Edit',
  'menu.group.view': 'View',
  'menu.group.window': 'Window',
  'menu.group.help': 'Help',
  'menu.item.about': 'About',
  'menu.item.settings': 'Settings…',
  'menu.item.services': 'Services',
  'menu.item.hide': 'Hide',
  'menu.item.hideOthers': 'Hide Others',
  'menu.item.showAll': 'Show All',
  'menu.item.quit': 'Quit',
  'menu.item.newSession': 'New Session',
  'menu.item.closeWindow': 'Close Window',
  'menu.item.undo': 'Undo',
  'menu.item.redo': 'Redo',
  'menu.item.cut': 'Cut',
  'menu.item.copy': 'Copy',
  'menu.item.paste': 'Paste',
  'menu.item.selectAll': 'Select All',
  'menu.item.reload': 'Reload',
  'menu.item.forceReload': 'Force Reload',
  'menu.item.devtools': 'Toggle Developer Tools',
  'menu.item.actualSize': 'Actual Size',
  'menu.item.zoomIn': 'Zoom In',
  'menu.item.zoomOut': 'Zoom Out',
  'menu.item.fullscreen': 'Toggle Full Screen',
  'menu.item.minimize': 'Minimize',
  'menu.item.zoom': 'Zoom',
  'menu.item.maximize': 'Maximize',
  'menu.item.restore': 'Restore',
  'menu.item.close': 'Close',
  'menu.item.bringAllToFront': 'Bring All to Front',
  'menu.item.projectHome': 'Project Home',

  // Desktop shell lifecycle. These are main-process strings (tray, native
  // dialogs); `common` is the one namespace the desktop host already reads.
  'desktop.tray.open': 'Open window',
  'desktop.background.notice':
    'Running tasks will continue. You can reopen the window from the system tray or by launching the app again.',
  'desktop.background.confirm': 'Confirm',
  'desktop.quit.title': 'Quit {name}?',
  'desktop.quit.activeTasks': 'Running tasks will be interrupted.',

  // Desktop update dialog (desktop/update-dialog.ts). Main-process strings
  // pushed into the dialog window pre-localized; only the download-complete
  // install confirmation ever opens it.
  'desktop.update.downloadedTitle': 'Version {version} is ready',
  'desktop.update.downloadedDetail':
    'The app will close during the update and reopen automatically when it finishes.\n\nThe update may take a while — please wait patiently and avoid relaunching the app during it.',
  'desktop.update.restart': 'Install and restart',

  // Two-level settings navigation (`SettingsTabNav`), shared by the global
  // modal and the session panel. The group label itself is a React node, so the
  // caller renders `${label} ${t('nav.tabsSuffix')}` instead of interpolating.
  'nav.sections': 'Settings sections',
  'nav.tabsSuffix': 'tabs',

  // Settings tab names. The global modal's tab strip (`settings`) and the
  // session panel's section list (`settingsPanel`) draw from the same
  // vocabulary, so the labels live here rather than being mirrored twice.
  'tab.general': 'General',
  'tab.profiles': 'Profiles',
  'tab.server': 'Server',
  'tab.appearance': 'Appearance',
  'tab.behavior': 'Behavior',
  'tab.extensions': 'Extensions',
  'tab.skills': 'Skills',
  'tab.agents': 'Agents',
  'tab.tools': 'Tools',
  'tab.hooks': 'Hooks',
  'tab.integrations': 'Integrations',
  'tab.mcpServers': 'MCP Servers',
  'tab.marketplace': 'Marketplace',
  'tab.appPlugins': 'App Plugins',
  'tab.plugins': 'Plugins',
  'tab.system': 'System',
  'tab.logs': 'Logs',
  'tab.about': 'About',
  'tab.openOnPhone': 'Open on phone',
  'tab.diagnostics': 'Diagnostics',
  'tab.context': 'Context',
  'tab.usage': 'Usage',
  'tab.performance': 'Performance',

  // The four per-session display prefs. Owned by both surfaces — the global
  // modal sets the default, the session panel sets the override — so the copy
  // lives here instead of being written twice, once per namespace.
  'display.pinnedTitle': 'Show pinned “current question” header',
  'display.pinnedHint':
    'Pins the user message of the turn in view at the top of the chat when it scrolls out of sight.',
  'display.recapTitle': 'Auto-generate session recap',
  'display.recapHint':
    'Automatically produces a session summary after the conversation has been idle. Manual recap (Alt+R) still works when this is off.',
  'state.on': 'ON',
  'state.off': 'OFF',

  // Permission mode presets. `shared/permission-modes.ts` spells the same
  // keys out as a local union; every render site resolves them through `useT`
  // instead of printing the shared English fallback.
  'permissionMode.ask.label': 'Always ask',
  'permissionMode.ask.description': 'Confirm each tool call that needs permission before it runs.',
  'permissionMode.auto.label': 'Ask when needed',
  'permissionMode.auto.description': 'Only risky actions ask for confirmation. Safe edits and reads run automatically.',
  'permissionMode.bypass.label': 'Allow everything',
  'permissionMode.bypass.description': 'Unrestricted internet access and edits to any file on this computer.',
  'permissionMode.label': 'Permission mode: {mode}',
  'permissionMode.chipHint': 'Permission mode: {mode} · click to change',

  'skill.previewAria': 'Skill preview: {name}',
  'skill.invalid': 'invalid',
  'skill.frontmatter': 'Frontmatter',

  // Model list editor. First needed by the setup wizard (`setup`), then again
  // by the profiles tab (`settings`) — that second consumer is what moves it
  // here instead of copying twelve keys.
  'models.label': 'Available Models',
  'models.hint': 'First model is the default. Add model IDs one at a time.',
  'models.add': 'Add',
  'models.newLabel': 'New model ID',
  'models.addPlaceholder': 'model-id',
  'models.duplicate': 'Already added: {model}',
  'models.remove': 'Remove',
  'models.removeAria': 'Remove {model}',
  'models.moveUp': 'Move up',
  'models.moveDown': 'Move down',
  'models.recapLabel': 'Recap Model',
  'models.recapHint': "Model used for AI session summaries. (default) uses the session's own model.",
  'models.defaultOption': '(default)',
  'models.notInList': '(not in this list)',
  'models.field.recap': 'Recap',
  'models.resetNotice': '{fields} model reset to (default) — {model} was removed from the list',

  // Generic searchable picker defaults (FieldPicker).
  'picker.placeholder': 'Select…',
  'picker.searchPlaceholder': 'Search…',
  'picker.searchLabel': 'Search',
  'picker.menuLabel': 'Choose an option',
  'picker.empty': 'No matches',
  'picker.forget': 'Forget',
  'picker.forgetAria': 'Forget {label}',
} as const

export type CommonKey = keyof typeof en
