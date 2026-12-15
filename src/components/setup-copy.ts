// Wizard literals that are not sentences.
//
// Endpoints, input-format examples and keyboard key names read the same in
// every locale, so they cannot live in the dictionary: the parity test rejects
// a zh value that equals its en value, which is exactly what a URL would be.
// They are constants here instead, next to a comment saying what they are —
// the same treatment the copy gate gives `API` / `URL` / `MCP` inside JSX.

import {
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
  type ProviderProtocol,
} from '../../shared/profile'

/** Where a user creates an Anthropic API key. The anchor text is the host. */
export const ANTHROPIC_CONSOLE_URL = 'https://console.anthropic.com/settings/keys'
export const ANTHROPIC_CONSOLE_HOST = 'console.anthropic.com'

/** The endpoint the wizard shows as the default when the field is empty. */
export const ANTHROPIC_API_URL = DEFAULT_ANTHROPIC_BASE_URL

/** Token format example — the prefix every Anthropic key starts with. */
export const ANTHROPIC_TOKEN_PLACEHOLDER = 'sk-ant-...'

/** Where a user creates an OpenAI API key. The anchor text is the host. */
export const OPENAI_CONSOLE_URL = 'https://platform.openai.com/api-keys'
export const OPENAI_CONSOLE_HOST = 'platform.openai.com'

/** The OpenAI-compatible API root shown as the Base URL placeholder. */
export const OPENAI_API_URL = DEFAULT_OPENAI_BASE_URL

/** Token format example for an OpenAI key. */
export const OPENAI_TOKEN_PLACEHOLDER = 'sk-...'

/** Protocol nouns — brand names, identical in every locale (constants for the
 *  same reason URLs are: the dictionary parity rule forbids an untranslated
 *  entry). */
export const ANTHROPIC_PROTOCOL_LABEL = 'Anthropic Messages'
export const OPENAI_PROTOCOL_LABEL = 'OpenAI Chat Completions'

/** Per-protocol literals the setup wizard and the desktop web-import
 *  pre-screen render. URLs / placeholders / protocol labels stay here; every
 *  sentence is a `setup` dictionary key (callers pass the keys to `t`). */
export interface SetupProtocolCopy {
  consoleUrl: string
  consoleHost: string
  apiUrl: string
  tokenPlaceholder: string
  label: string
  tokenHintKey: 'token.hintPrefix' | 'token.hintPrefixOpenai'
  baseUrlHintKey: 'baseUrl.hint' | 'baseUrl.hintOpenai'
}

export const SETUP_PROTOCOL_COPY: Record<ProviderProtocol, SetupProtocolCopy> = {
  anthropic: {
    consoleUrl: ANTHROPIC_CONSOLE_URL,
    consoleHost: ANTHROPIC_CONSOLE_HOST,
    apiUrl: ANTHROPIC_API_URL,
    tokenPlaceholder: ANTHROPIC_TOKEN_PLACEHOLDER,
    label: ANTHROPIC_PROTOCOL_LABEL,
    tokenHintKey: 'token.hintPrefix',
    baseUrlHintKey: 'baseUrl.hint',
  },
  'openai-chat': {
    consoleUrl: OPENAI_CONSOLE_URL,
    consoleHost: OPENAI_CONSOLE_HOST,
    apiUrl: OPENAI_API_URL,
    tokenPlaceholder: OPENAI_TOKEN_PLACEHOLDER,
    label: OPENAI_PROTOCOL_LABEL,
    tokenHintKey: 'token.hintPrefixOpenai',
    baseUrlHintKey: 'baseUrl.hintOpenai',
  },
}

/** Default npm registry, and the dist-tag the update probe reads. */
export const NPM_REGISTRY_URL = 'https://registry.npmjs.org'
export const LATEST_DIST_TAG = 'latest'

/** Keyboard keycaps in the final step's hint (Alt+N opens New session). */
export const KEY_ALT = 'Alt'
export const KEY_N = 'N'
