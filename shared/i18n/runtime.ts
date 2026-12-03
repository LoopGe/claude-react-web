// App-level i18n composition: the shipped dictionaries + the engine + the
// ambient locale that non-React code reads.
//
// Two consumers, one contract:
//
//   * React trees use `src/i18n/useT.ts`, which binds (locale, namespace) per
//     call site and re-binds on a locale change.
//   * Code that runs outside a React tree (desktop main process, formatters,
//     log lines, tests) uses `tt()` / `format.ts`, which read `activeLocaleId()`.
//
// The React half always calls `configureI18n` on mount and on every locale
// change, so both halves agree. Nothing here imports React — that is what lets
// the desktop main process bundle this module unchanged.

import { DEFAULT_LOCALE, resolveLocalePreference, type LocaleId, type LocalePreference } from './locales'
import { bindTranslate, translate, translatePlural, type Params, type PluralBase, type Translator } from './translate'
import { DICTIONARIES, type Namespace, type NamespaceKeys } from './dictionaries'

export * from './locales'
export * from './translate'
export { DICTIONARIES, type Namespace, type NamespaceKeys } from './dictionaries'

let ambientLocale: LocaleId = DEFAULT_LOCALE

/** Point the non-React half at a locale. `'auto'` resolves through the given
 *  preferred languages (the caller decides whether that is `navigator.languages`
 *  or the desktop shell's `app.getLocale()`). Returns the resolved id so the
 *  caller can reuse it for the same render. */
export function configureI18n(
  preference: LocalePreference,
  preferredLanguages: readonly string[] = [],
): LocaleId {
  ambientLocale = resolveLocalePreference(preference, preferredLanguages)
  return ambientLocale
}

/** The locale the non-React helpers are currently answering in. */
export function activeLocaleId(): LocaleId {
  return ambientLocale
}

/** Translate outside React. `activeLocaleId()` decides the language; the
 *  fallback chain is the same one the React half uses. */
export function tt<NS extends Namespace>(
  namespace: NS,
  key: NamespaceKeys[NS] & string,
  params?: Params,
): string {
  return translate(DICTIONARIES, ambientLocale, namespace, key, params)
}

/** Bind one (locale, namespace) pair into a `t`. The React half memoizes this
 *  per locale so `t`'s identity is stable across unrelated re-renders. */
export function bindT<NS extends Namespace>(locale: LocaleId, namespace: NS): Translator<NamespaceKeys[NS] & string> {
  return bindTranslate(DICTIONARIES, locale, namespace) as Translator<NamespaceKeys[NS] & string>
}

/** Bind plural lookup for one (locale, namespace). Separate from `bindT` so the
 *  English surface stays a plain function and the plural form is opt-in at the
 *  few call sites that need a count. */
export function bindTPlural<NS extends Namespace>(
  locale: LocaleId,
  namespace: NS,
): (base: PluralBase<NamespaceKeys[NS] & string>, count: number, params?: Params) => string {
  return (base, count, params) => translatePlural(DICTIONARIES, locale, namespace, base, count, params)
}
