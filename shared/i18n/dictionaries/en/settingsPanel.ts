// Session settings drawer (`SettingsPanel` + the pickers it opens). The global
// modal lives in `settings`; the split is by component ownership, not topic —
// both screens talk about models, MCP and skills, so a shared word goes to
// `common` instead of being copied into both.

export const en = {
  'memory.fileAria': 'Memory file: {name}',
  'memory.own': 'This app',
  'memory.truncated':
    'Preview truncated at 64 KB ({total} total) — open the file directly to read the rest.',
  'memory.empty': '(empty file)',
  'memory.claudeReadOnly': 'Claude Code · read-only',
  'memory.loading': 'Loading memory files…',
  'memory.noLiveSession': 'No live session — resume this session to inspect its memory store.',
  'memory.noStore': 'This provider has no app-managed memory store.',
  'memory.filesTitle': 'Files in this memory store',
  'memory.offNote': 'Memory is off — existing files are still listed.',
  'memory.indexTruncated': 'truncated',
  'memory.noIndex': 'No {name} index yet.',
  'memory.noTopics': 'No topic files yet.',
  // Suffix only: the count is rendered on its own so 中文 keeps 3 行 的语序.
  'memory.linesSuffix.one': 'line',
  'memory.linesSuffix.other': 'lines',

  // ── Drawer shell ──
  'panel.title': 'Session settings',

  // ── General tab: read-only session facts ──
  'panel.session.title': 'Session',
  'panel.session.desc': 'Read-only values fixed when the session was created.',
  'panel.session.id': 'Session ID',
  'panel.session.provider': 'Provider',
  'panel.session.cwd': 'CWD',
  'panel.session.created': 'Created',

  // ── General tab: live controls ──
  'panel.live.title': 'Live controls',
  'panel.live.desc': 'Applied to this session. Some fields commit on blur.',
  'panel.live.titleField': 'Title',
  'panel.live.autoPlaceholder': '(auto)',
  'panel.live.model': 'Model',
  'panel.live.modelHint': 'Changes apply to the next assistant turn.',
  'panel.live.permissionMode': 'Permission mode',
  'panel.live.permissionHintPrefix':
    "Switches take effect on the very next tool call without needing to restart the session. Every mode is enforced by the server's own",
  'panel.live.permissionHintSuffix': 'callback.',
  'panel.live.taskBudget': 'Task budget (tokens)',
  'panel.live.taskBudgetHint':
    'API-side budget the model paces itself against. Applies on the next spawn (auto-recovery resume / fork / clear) — the running session is not affected.',
  'panel.live.nonePlaceholder': '(none)',
  'panel.live.apply': 'Apply settings',

  // ── General tab: memory ──
  'panel.memory.title': 'Memory',
  'panel.memory.descResume': 'Resume the session to change memory settings.',
  'panel.memory.desc': 'Auto-memory directory and background consolidation for this session.',
  'panel.memory.autoTitle': 'Auto-memory',
  'panel.memory.autoHint':
    "Lets the assistant read from and write to this project's auto-memory directory; recalled memories appear in the transcript.",
  'panel.memory.notSetProject': 'Not set (following project default).',
  'panel.memory.notSetServer': 'Not set (following server default).',
  'panel.memory.isEnabled': 'Enabled.',
  'panel.memory.isDisabled': 'Disabled.',
  'panel.memory.resetDefault': 'Reset (use default)',
  'panel.memory.dirTitle': 'Memory directory',
  'panel.memory.dirHintPrefix': 'Overrides the default memory directory (supports',
  'panel.memory.dirHintSuffix':
    '). Ignored when pinned in project settings. Clearing the field restores the default.',
  'panel.memory.dirPlaceholder': '<projects dir>/<this project>/memory/ (default)',
  'panel.memory.dreamTitle': 'Background memory consolidation',
  'panel.memory.dreamHint':
    'Auto-dream: consolidates accumulated memories in the background so recall stays relevant.',

  // ── Appearance tab ──
  'panel.display.title': 'Display',
  'panel.display.desc': 'Per-session overrides of the global defaults. Reset restores inheritance.',
  'panel.display.inheritingGlobal': 'Inheriting global ({state}).',
  'panel.display.override': 'Session override.',
  // The session drawer's switches carry the plain label (no curly quotes),
  // so they get their own title instead of the global modal's.
  'panel.display.pinnedTitle': 'Show pinned current question header',
  'panel.display.resetInherit': 'Reset (inherit global)',

  // ── Context tab ──
  'panel.context.title': 'Context usage',
  'panel.context.desc': "Live usage of this session's context window.",
  'panel.context.autoCompactOff': 'Auto-compact is off for this session (CLI-reported).',
  'panel.context.autoCompactMarker': 'The marker shows when the conversation auto-compacts.',
  'panel.context.autoCompactWhere':
    "Set the auto-compact window on the New session form, or mid-session with the CLI's /autocompact command.",
  'panel.context.compositionTitle': 'Context composition',
  'panel.context.compositionDesc':
    'Each turn sends the model the whole window: the system prompt (CLAUDE.md, environment info, tool schemas for built-in and MCP tools), discovered skills and agent definitions, memory files, and the conversation so far. The SDK keeps a buffer at the top of the window for auto-compact; whatever is left is free space.',
  'panel.context.resumeHint': 'Resume the session to load the context breakdown.',
  'panel.context.detailsTitle': 'Details',
  'panel.context.detailsDesc': 'Per-agent token cost and the raw usage payload.',
  'panel.context.agentsSummary': 'Agents: {count}, {tokens}',
  'panel.context.detailed': 'Detailed breakdown',
  'panel.context.detailedLoading': 'Detailed breakdown (loading…)',

  // ── Skills tab ──
  'panel.skills.policyTitle': 'Skill policy',
  'panel.skills.policyDesc':
    'Override the global skill loading policy for just this session. RAM-only — resets to inherit when the session is resumed or the server restarts.',
  'panel.skills.loadedTitle': 'Loaded skills',
  'panel.skills.loadedDesc': 'Token cost of the skills loaded into this session.',
  'panel.skills.summary': 'Skills: {loaded}/{total} loaded, {tokens}',
  'panel.skills.reload': 'Reload skills',
  // Inline link label — lowercase, matched verbatim by existing assertions.
  'panel.skills.retryLink': 'retry',
  'panel.skills.resumeHint': 'Resume the session to load the skill token breakdown.',
  'panel.skills.loading': 'Loading skill breakdown…',
  'panel.skills.refreshFailed':
    "Couldn't refresh the skill token breakdown — showing last known numbers.",
  'panel.skills.loadFailed': "Couldn't load the skill token breakdown —",
  'panel.skills.listError': "Couldn't load the skill list — previews unavailable: {error}",

  // ── Plugins tab ──
  'panel.plugins.title': 'Plugins',
  'panel.plugins.desc': 'Skills and agents bundled by the plugins connected to this session.',
  'panel.plugins.reload': 'Reload plugins',
  'panel.plugins.none': 'No plugins loaded',
  'panel.plugins.followsMarketplace': 'Follows the marketplace enable state',
  'panel.plugins.skillSuffix.one': 'skill',
  'panel.plugins.skillSuffix.other': 'skills',
  'panel.plugins.agentSuffix.one': 'agent',
  'panel.plugins.agentSuffix.other': 'agents',
  'panel.plugins.toolSuffix.one': 'tool',
  'panel.plugins.toolSuffix.other': 'tools',
  'panel.plugins.toggleFailed': "Couldn't toggle plugin: {error}",
  'panel.marketplaceTitle': 'Marketplace',
  'panel.marketplaceDesc': 'Browse and install plugins from registered marketplaces.',
  'panel.browsePlugins': 'Browse plugins',

  // ── Tools tab ──
  'panel.tools.title': "Built-in tool surface",
  'panel.tools.desc': "Restrict which built-in tools this session sees. Applies the next time this session is cleared or forked (spawn-time — the SDK has no runtime setting for it), and resets if the session is unloaded and re-adopted from disk.",
  'panel.tools.toolsLabel': "tools (comma-separated, empty = default)",
  'panel.tools.allowedLabel': "allowedTools (auto-allow without prompting)",
  'panel.tools.disallowedLabel': "disallowedTools (removed from context)",
  'panel.tools.aliasesLabel': "toolAliases (JSON object, e.g. { \"Bash\": \"mcp__ws__bash\" })",
  'panel.tools.configLabel': "toolConfig (JSON object, e.g. { \"askUserQuestion\": { \"previewFormat\": \"html\" } })",
  'panel.tools.save': "Save tool surface",
  'panel.tools.saving': "Saving…",
  'panel.tools.aliasesInvalid': "toolAliases must be a JSON object: {message}",
  'panel.tools.configInvalid': "toolConfig must be a JSON object: {message}",
  'panel.tools.savedToast': "Tool surface saved. It applies the next time this session is cleared or forked.",
  'panel.tools.saveFailed': "Couldn't save tool surface: {message}",

  // ── MCP servers ──
  'panel.mcp.title': 'MCP servers',
  'panel.mcp.manage': 'Manage',
  'panel.mcp.builtinTitle': 'Built-in tools',
  'panel.mcp.builtinDesc': 'Ships with {product} — runs in-process; toggles apply to this session.',
  'panel.mcp.noServers': 'No MCP servers',
  'panel.mcp.globalBox': 'Global config',
  'panel.mcp.globalBoxDesc': 'From your global MCP library.',
  'panel.mcp.sessionBox': 'Session only',
  'panel.mcp.sessionBoxDesc':
    'Added inline to this session (or via agent definitions) — not persisted.',
  'panel.mcp.allServers': 'All servers',
  'panel.mcp.storeUnavailable': 'Global config store unavailable — provenance unknown.',
  'panel.mcp.available': 'Available from global config',
  'panel.mcp.availableDesc': 'Enabled global servers not connected to this session.',
  'panel.mcp.add': 'Add',
  'panel.mcp.builtIn': 'built-in',
  'panel.mcp.reconnect': 'Reconnect',
  'panel.mcp.disable': 'Disable',
  'panel.mcp.enable': 'Enable',
  'panel.mcp.inProcess': 'in-process',
  'panel.mcp.inProcessTitle': 'Host-registered in-process server (definition source: sdk)',
  'panel.mcp.globalBadge': 'global',
  'panel.mcp.globalBadgeHint': 'From the global MCP config library',
  'panel.mcp.sessionBadge': 'session',
  'panel.mcp.sessionBadgeHint': 'Injected for this session only — not persisted',
  'panel.mcp.authorizationRequired':
    'Authorization required — clicking Reconnect opens an authorization prompt in the chat panel.',
  'panel.mcp.registrationFailed': 'Registration failed',
  'panel.mcp.noCwd': 'No session working directory — not injected.',
  'panel.mcp.copy': 'Copy',
  'panel.mcp.runInTerminal': 'Run it in a terminal to see the actual error.',
  'panel.mcp.checkEndpoint': 'Check that this endpoint is reachable and its token is valid.',

  // ── Shared card vocabulary (MCP + plugins + first-party) ──
  'panel.updating': 'updating',
  'panel.collapse': 'Collapse',
  'panel.expand': 'Expand',

  // ── Marketplace overlay ──
  'panel.marketplaceAria': 'Plugin Marketplace',
  'panel.marketplaceHeading': 'Plugin Marketplace',

  // ── Session skill policy card ──
  'panel.skillOpt.inherit': 'Inherit (use global)',
  'panel.skillOpt.inheritDesc': 'Follow the server-wide policy from Settings → Skills.',
  'panel.skillOpt.default': 'SDK default',
  'panel.skillOpt.defaultDesc': 'Leave skill discovery to the SDK (name-only surfacing).',
  'panel.skillOpt.all': 'Enable all discovered skills',
  'panel.skillOpt.allDesc': 'Load every filesystem skill the SDK can discover.',
  'panel.skillOpt.allowlist': 'Enable selected skills only',
  'panel.skillOpt.allowlistDesc': 'Load only the checked skill names.',
  'panel.skillOpt.disabled': 'Disable all skills',
  'panel.skillOpt.disabledDesc': 'Force every skill off for this session.',
  'panel.effective.disabled': 'Effective: all skills disabled for this session.',
  'panel.effective.inheritLoading': 'Effective: inherit (loading global policy…)',
  'panel.effective.inheritAllowlist': 'Effective: inherit → allowlist ({count} pinned globally).',
  'panel.effective.inheritAll': 'Effective: inherit → all skills enabled globally.',
  'panel.effective.inheritDefault': 'Effective: inherit → SDK default (name-only).',
  'panel.effective.allowlist': 'Effective: allowlist ({count} of {total}).',
  'panel.effective.all': 'Effective: all skills enabled for this session.',
  'panel.effective.default': 'Effective: SDK default (name-only) for this session.',
  'panel.skillPolicy.loading': 'Loading skills…',
  'panel.skillPolicy.loadError': "Couldn't load skills: {error}",
  'panel.skillPolicy.noneForWorkspace': 'No skills discovered for this workspace',
} as const

export type SettingsPanelKey = keyof typeof en
