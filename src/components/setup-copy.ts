// Wizard literals that are not sentences.
//
// Endpoints, input-format examples and keyboard key names read the same in
// every locale, so they cannot live in the dictionary: the parity test rejects
// a zh value that equals its en value, which is exactly what a URL would be.
// They are constants here instead, next to a comment saying what they are —
// the same treatment the copy gate gives `API` / `URL` / `MCP` inside JSX.

/** Where a user creates an Anthropic API key. The anchor text is the host. */
export const ANTHROPIC_CONSOLE_URL = 'https://console.anthropic.com/settings/keys'
export const ANTHROPIC_CONSOLE_HOST = 'console.anthropic.com'

/** The endpoint the wizard shows as the default when the field is empty. */
export const ANTHROPIC_API_URL = 'https://api.anthropic.com'

/** Token format example — the prefix every Anthropic key starts with. */
export const ANTHROPIC_TOKEN_PLACEHOLDER = 'sk-ant-...'

/** Default npm registry, and the dist-tag the update probe reads. */
export const NPM_REGISTRY_URL = 'https://registry.npmjs.org'
export const LATEST_DIST_TAG = 'latest'

/** Keyboard keycaps in the final step's hint (Alt+N opens New session). */
export const KEY_ALT = 'Alt'
export const KEY_N = 'N'
