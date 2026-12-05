// Display label for the built-in session provider. `native` = the in-process
// loop against the configured Anthropic API (the only provider). Shared by the
// session settings panel and the session hover card so the wording cannot drift.

import type { TFunction } from '../i18n/useT'

const BUILTIN_PROVIDER = 'native'

/** Human label for one session's provider. Undefined / empty (metas persisted
 *  before the field existed) means the server's default — native. An
 *  unrecognised name renders raw rather than pretending to be native. */
export function providerLabel(provider: string | undefined, t: TFunction<'status'>): string {
  if (provider == null || provider === '' || provider === BUILTIN_PROVIDER) {
    return t('provider.native')
  }
  return provider
}

/** One-line explanation for the settings panel's read-only Provider row. */
export function providerDescription(provider: string | undefined, t: TFunction<'status'>): string {
  if (provider == null || provider === '' || provider === BUILTIN_PROVIDER) {
    return t('provider.description.native')
  }
  return t('provider.description.registered', { provider })
}
