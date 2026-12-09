// First-run wizard. The two setup screens share the welcome title and the
// `status.*` row labels; everything else is scoped by screen so a wording change
// on one never silently moves the other.
//
// Sentences that wrap a `<code>` element (a path, a profile name) are split into
// `…Prefix` / `…Suffix` keys and joined around the element — do not merge them
// into one placeholder sentence: the element carries wrapping styles the plain
// string cannot.
//
// Endpoints, input-format examples and keyboard keys deliberately do not live
// here: they read the same in every locale, and the parity test rejects a zh
// value identical to its en value. They are constants in
// src/components/setup-copy.ts instead.

export const en = {
  'welcome.title': 'Welcome to Claude Web',

  'shared.retry': 'Retry',
  'shared.cliSettingsFile': 'the CLI settings file',
  'status.importing': 'Importing…',
  'status.imported': 'Imported',
  'status.exists': 'Already exists',
  'status.failed': 'Failed',

  // ── Wizard chrome ──
  'progress.label': 'Setup progress',
  'progress.counter': 'Step {ordinal} of {total}',
  'progress.aria': 'Step {ordinal} of {total}: {title} ({state})',
  'progress.state.current': 'current step',
  'progress.state.visited': 'completed',
  'progress.state.locked': 'locked',
  'wizard.optional': '(optional)',

  'step.subtitle.1': 'Configure your Anthropic API credentials to get started.',
  'step.subtitle.2': 'Pick the models you want available in new sessions.',
  'step.subtitle.3': 'Import MCP servers from your Claude CLI config.',
  'step.subtitle.4': 'Decide how you want to be notified when a turn completes.',
  'step.subtitle.5': 'Choose the npm registry used to check for updates.',
  'step.subtitle.6': 'Run Claude Web automatically when you log in.',
  'step.subtitle.7': "You're ready — let's open your first session.",

  // ── Step 1: token + base URL ──
  'token.label': 'Auth Token',
  'token.hintPrefix': 'Your Anthropic API key. You can find it at',
  'token.show': 'Show',
  'token.hide': 'Hide',
  'token.showHint': 'Show token',
  'token.hideHint': 'Hide token',
  'token.prefilledPrefix': 'Pre-filled from',
  'token.prefilledSuffix': '. Edit to override.',
  'token.alreadyPrefix': 'Key already configured from',
  'token.alreadySuffix': '. Enter a new one to override.',
  'token.required': 'Auth token is required',
  'token.requiredFix': 'Auth token is required — clear-and-retry: click step 1.',

  'baseUrl.label': 'Base URL',
  'baseUrl.hintPrefix': 'Override the API endpoint if using a proxy or relay. Defaults to',

  // ── Step 2: models ──
  // The editor's own vocabulary (label / hint / add / recap / commit / default
  // option …) lives in `common` — the profiles tab shows the same controls.
  // Only the wizard-specific prefill sentence stays here.
  'models.prefilledPrefix': 'Pre-filled from',
  'models.prefilledSuffix': '(ANTHROPIC_DEFAULT_*_MODEL). Edit to override.',
  'models.laterHint': 'You can edit the model list later from the global settings panel.',

  'errors.saveFailed': 'Failed to save config',
  'errors.cliReadFailed': 'Failed to read the Claude CLI config',
  'errors.webReadFailed': 'Failed to read the Claude Web config',
  'errors.noActiveCredential':
    'Setup could not be finalized: the server still reports no active credential — the token did not reach the active profile. Fix the active profile in your config file, then retry.',

  // ── Step 3: MCP import ──
  'mcp.title': 'MCP Servers',
  'mcp.importHintPrefix': 'Import MCP servers configured in your Claude CLI',
  'mcp.importHintSuffix':
    '. Imported servers become global and are available to every new session.',
  'mcp.reading': 'Reading your Claude CLI config…',
  'mcp.readFailed': 'Could not read your Claude CLI config.',
  'mcp.empty':
    'No MCP servers found in your Claude CLI config. You can add servers later from the global settings panel.',
  'mcp.importAll': 'Import all',
  // Row checkbox label on both screens: names the row, not the action — the
  // only import button is the one at the bottom.
  'mcp.importAria': 'Import {name}',
  'mcp.laterHint': 'You can manage MCP servers anytime from the global settings panel.',

  // ── Step 4: notifications ──
  'notifications.label': 'Desktop Notifications',
  'notifications.hint':
    'Get notified when the assistant finishes a turn while this tab is in the background.',
  'notifications.blocked':
    "Notifications are blocked. Enable them in your browser's site settings, then reload.",
  'notifications.toggleAria': 'Toggle desktop notifications',
  'notifications.enabled': 'Enabled',
  'notifications.disabled': 'Disabled',
  'notifications.bellHint': 'You can toggle this anytime from the bell icon in the header.',

  // ── Step 5: update registry ──
  'updates.label': 'Update registry',
  'updates.hintPrefix': 'The npm registry probed for the',
  'updates.hintSuffix':
    'dist-tag to tell you when a new version of Claude Web is available. Leave empty to disable update checks.',
  'updates.urlHint': 'Enter a registry URL first.',
  'updates.checking': 'Checking…',
  'updates.checkNow': 'Check now',
  'updates.unreachable': "Couldn't reach registry: {error}",
  'updates.disabledMsg': 'Update checks disabled (empty registry).',
  'updates.reachable': 'Reachable — latest {version}',
  'updates.laterHint': 'You can change this later from the About tab in the global settings panel.',

  // ── Step 6: autostart (web host only) ──
  'autostart.label': 'Auto-start (daemon)',
  'autostart.hint':
    'Run Claude Web automatically when you log in, supervised in the background — no terminal window, and it restarts if it crashes. You can change this anytime from Settings → Server.',
  'autostart.switch': 'Run automatically at login',
  'autostart.unsupported': 'Auto-start is not supported on this platform.',
  'autostart.warn':
    'Auto-start could not be enabled: {error} — you can enable it later from Settings → Server.',

  // ── Last step ──
  'finish.label': "You're all set",
  'finish.hintPrefix':
    'Create your first session to start chatting. You can drop a folder onto the',
  'finish.newSessionRef': '+ New session',
  'finish.hintMiddle': 'button later to pre-fill the working directory, or press',
  'finish.hintSuffix': 'anytime.',
  'finish.tokenMissing': 'Auth token is missing — click step 1 above to fix it.',

  // ── Footer ──
  'footer.back': 'Back',
  'footer.next': 'Next',
  'footer.skip': 'Skip',
  'footer.finish': 'Finish',
  'footer.create': 'Create New Session',
  'footer.saving': 'Saving…',

  // ── Desktop pre-screen: import from the web version ──
  'web.subtitle': 'Import your existing Claude Web configuration from the web version.',
  'web.reading': 'Reading your Claude Web config…',
  'web.readFailed': 'Could not read your Claude Web config.',
  'web.nothing.title': 'Nothing importable from the web version.',
  'web.nothing.hint': 'You can keep going and configure this app by hand — nothing to import here.',
  'web.fromLabel': 'From the web version',
  'web.importFailed': 'Import failed',
  'web.importCredentials': 'Import credentials',
  'web.importSelected': 'Import selected ({count})',
  'web.selectAll': 'Select all importable',
  'web.clearSelection': 'Clear selection',
  'web.readFromPrefix': 'Read from',
  'web.readFromSuffix':
    '. Everything you import is copied into this app; the web version is left untouched.',

  'credentials.label': 'Credentials and models ({count})',
  'credentials.hint': "The token and model list are copied into this app's active profile.",
  'credentials.meta': 'credentials + models',
  'credentials.modelCount.one': '{count} model',
  'credentials.modelCount.other': '{count} models',
  'credentials.emptyProfile': 'No token or model list to copy from this profile.',
  'credentials.unavailable': 'Credentials unavailable: {error}',

  'mcp.label': 'MCP servers ({count})',
  'mcp.hint': 'Imported servers become global and are available to every new session.',
  'mcp.env': 'env: {keys}',
  'mcp.unavailable': 'MCP servers unavailable: {error}',

  'marketplaces.label': 'Marketplaces ({count})',
  'marketplaces.hint':
    'Imported marketplaces are copied into this app together with their enabled plugins.',
  'marketplaces.plugins.one': '{count} plugin',
  'marketplaces.plugins.other': '{count} plugins',
  'marketplaces.cloneMissing': 'clone missing',
  'marketplaces.unavailable': 'Marketplaces unavailable: {error}',
} as const

export type SetupKey = keyof typeof en
