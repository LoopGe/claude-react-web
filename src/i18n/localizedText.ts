// Resolve plugin-declared text for the active locale.
//
// Manifests carry `LocalizedText` (`string | { en: …, zh: … }` — see
// `shared/app-plugins/localized-text.ts`). That resolution needs the React
// locale, so every render site goes through this hook instead of reading the
// field directly. Plain strings pass through untouched, which is why the
// pre-i18n manifests render exactly as before.

import type { LocalizedText } from '../../shared/app-plugins/localized-text'
import { resolveLocalizedText } from '../../shared/app-plugins/localized-text'
import { useLocale } from './useT'

export function useLocalizedText(): (value: LocalizedText | undefined) => string | undefined {
  const locale = useLocale()
  return (value: LocalizedText | undefined) => resolveLocalizedText(value, locale)
}
