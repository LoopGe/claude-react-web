// Wires the locale into the React tree and into everything that is not React.
//
// Three responsibilities, one owner:
//
//   1. Resolve the stored preference to a locale and publish it through
//      `LocaleContext` (what `useT` reads).
//   2. Keep the ambient locale in `shared/i18n/runtime` in sync, so formatters
//      and non-React helpers answer in the same language as the UI.
//   3. Own `<html lang>`. The tag shipped in index.html is a static `en`; once
//      this provider mounts, the chosen locale (zh → `zh-CN`) drives font
//      selection, hyphenation, spell-check and screen-reader pronunciation.
//
// Mounted at the root, above `App`: the language comes from the config cache
// rather than from App's state, so no prop has to thread through the 5000-line
// App component and a locale change re-renders only the consumers.

import { useEffect, type ReactNode } from 'react'

import { documentLanguageTag } from '../../shared/i18n/locales'
import { configureI18n } from '../../shared/i18n/runtime'
import { environmentLanguages, localePreferenceSnapshot, useActiveLocale, useRememberLocale } from './locale-store'
import { LocaleContext } from './useT'

// First frame: the provider's effect has not run yet, but a formatter called
// during the initial render must already answer in the right language. Resolve
// once at import time from the same inputs the hook will use.
configureI18n(localePreferenceSnapshot(), environmentLanguages())

export function LocaleProvider({ children }: { children: ReactNode }) {
  const locale = useActiveLocale()
  useRememberLocale(locale)

  useEffect(() => {
    configureI18n(locale)
    document.documentElement.lang = documentLanguageTag(locale)
    // macOS/Linux keep an OS-drawn application menu, which React cannot reach.
    // Tell the host which locale to build it with; the window-less web build
    // and Windows (no app menu) simply have no bridge.
    window.__CRW_DESKTOP__?.setMenuLocale?.(locale)
  }, [locale])

  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>
}
