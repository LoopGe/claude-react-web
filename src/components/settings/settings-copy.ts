// Settings-surface literals that are not sentences.
//
// Same treatment as `src/components/setup-copy.ts`: product names, file names
// and environment-variable names read the same in every locale, so the parity
// test (which rejects a zh value equal to its en value) would call them a
// missing translation. Constants here stay next to the usage they belong to.

/** The CLI this app drives. A product name, never translated. */
export const CLAUDE_CODE_NAME = 'Claude Code'

/** This app itself — shown as the "Project" row on the About tab and inside
 *  the version-switcher confirmation. A package name, never translated. */
export const CLAUDE_REACT_WEB_NAME = 'claude-react-web'

/** The file `GET /config` and `PUT /config` read and write. */
export const CONFIG_FILE_NAME = 'config.json'

/** The auto-memory index file the session memory list stats. */
export const MEMORY_INDEX_NAME = 'MEMORY.md'

/** The file every skill folder must contain. */
export const SKILL_FILE_NAME = 'SKILL.md'

/** The endpoint a profile defaults to. */
export const ANTHROPIC_API_URL = 'https://api.anthropic.com'

/** Where project-scope skills are installed. */
export const PROJECT_SKILL_DIR = '<project>/.agents/skills'

/** npm dist-tag the updater compares against. */
export const LATEST_DIST_TAG = 'latest'

/** env vars the server reads at boot for the log threshold / scope filter. */
export const LOG_LEVEL_ENV = 'LOG_LEVEL'
export const LOG_SCOPES_ENV = 'LOG_SCOPES'

/** npm registry probed for updates by default. */
export const NPM_REGISTRY_URL = 'https://registry.npmjs.org'

/** Token format example — the prefix every Anthropic key starts with. */
export const ANTHROPIC_TOKEN_PLACEHOLDER = 'sk-ant-...'

/** Sort-order glyph on the model list's A→Z button. */
export const SORT_AZ_GLYPH = 'A→Z'

/** Directory names the sensitive-path guard protects. Paths, never translated. */
export const SENSITIVE_DIR_NAMES = ['.git/', '.claude/', '.vscode/', '.idea/'] as const

/** Pseudo-plugin name the CLI uses for its own bundled skills/agents. */
export const BUILTIN_PLUGIN_NAME = 'Built-in'

/** The SDK callback every permission mode is enforced through. */
export const CAN_USE_TOOL_CALLBACK = 'canUseTool'

/** Home-directory shorthand the memory-directory field accepts. */
export const TILDE_HOME_DIR = '~/'

/** Placeholder for an unset per-session memory directory. */
export const MEMORY_DIR_PLACEHOLDER = '<projects dir>/<this project>/memory/ (default)'

/** Permission-rule grammar shown next to the allow/deny lists. */
export const PERMISSION_RULE_FORM = 'Tool(pattern)'
/** Placeholders that illustrate the tool-name grammar in the Tools tab. */
export const TOOLS_ALLOWED_PLACEHOLDER = 'Edit, Read'
export const TOOLS_DISALLOWED_PLACEHOLDER = 'WebFetch'

/** The SDK call the raw-JSON flag editor documents. */
export const FLAG_SETTINGS_CALL = 'Query.applyFlagSettings()'
