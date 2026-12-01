// Display label for the built-in session provider. `native` = the in-process
// loop against the configured Anthropic API (the only provider). Shared by the
// session settings panel and the session hover card so the wording cannot drift.

export const PROVIDER_LABELS = {
  native: 'Native in-process',
} as const

export type BuiltinProvider = keyof typeof PROVIDER_LABELS

/** Human label for one session's provider. Undefined / empty (metas persisted
 *  before the field existed) means the server's default — native. An
 *  unrecognised name renders raw rather than pretending to be native. */
export function providerLabel(provider: string | undefined): string {
  if (provider == null || provider === '') return PROVIDER_LABELS.native
  return (PROVIDER_LABELS as Record<string, string>)[provider] ?? provider
}

/** One-line explanation for the settings panel's read-only Provider row. */
export function providerDescription(provider: string | undefined): string {
  if (provider == null || provider === '' || provider === 'native') {
    return 'Runs in-process against the configured Anthropic API.'
  }
  return `Provider "${provider}" as registered by the server.`
}
