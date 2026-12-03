// The dictionary engine. Pure: no React, no ambient state, no dictionary data.
// Callers hand in the dictionaries and the active locale, which is what makes
// this module testable without a DOM and reusable by the desktop main process
// and the server.
//
// Lookup order for a key in namespace N under locale L:
//
//   1. N[L]                       the requested text
//   2. common[L]                  shared vocabulary ("Close", "Cancel")
//   3. N[fallback(L)] → common[…]  walk the locale chain (zh → en)
//   4. the key itself             a missing key renders as `settings.language.title`
//
// Step 4 is deliberately ugly. A silent empty string hides the bug until
// somebody notices a blank button; a visible key is greppable and self-locating.

import { localeFallbackChain, type LocaleId } from './locales'

/** The namespace every locale is expected to define. Keys that are reused
 *  across features (Close / Cancel / Retry) live here instead of being copied
 *  into each feature namespace, so a translator translates them once. */
export const COMMON_NAMESPACE = 'common'

/** One namespace of one locale: semantic key → text. */
export type Dict = Record<string, string>

/** The namespaces a locale defines. Absent namespaces fall through to
 *  `common` and then to the key, so a locale may ship a partial surface. */
export type NamespaceDictionaries = Readonly<Record<string, Dict>>

/** Every shipped locale's dictionaries. */
export type LocaleDictionaries = Readonly<Record<LocaleId, NamespaceDictionaries>>

/** Interpolation values. `{name}` placeholders only — no ICU plural/select
 *  syntax. Numbers and dates are formatted by the caller (`format.ts`), so the
 *  dictionary text never has to encode a locale rule. */
export type Params = Readonly<Record<string, string | number>>

const PLACEHOLDER = /\{([a-zA-Z0-9_.]+)\}/g

/** Replace `{token}` placeholders in one pass. A missing parameter keeps the
 *  placeholder verbatim — dropping it would silently produce "Delete ?" and
 *  a double pass would let a parameter value inject a placeholder. */
export function interpolate(template: string, params?: Params): string {
  if (!params) return template
  return template.replace(PLACEHOLDER, (match, name: string) => {
    const value = params[name]
    return value === undefined ? match : String(value)
  })
}

/** The namespaces to consult for one lookup, in order. */
function namespaceChain(namespace: string): readonly string[] {
  return namespace === COMMON_NAMESPACE ? [COMMON_NAMESPACE] : [namespace, COMMON_NAMESPACE]
}

/** Resolve one key. Returns the key itself when nothing matches. */
export function translate(
  dictionaries: LocaleDictionaries,
  active: LocaleId,
  namespace: string,
  key: string,
  params?: Params,
): string {
  for (const locale of localeFallbackChain(active)) {
    const namespaces = dictionaries[locale]
    for (const candidate of namespaceChain(namespace)) {
      const text = namespaces[candidate]?.[key]
      if (text !== undefined) return interpolate(text, params)
    }
  }
  return key
}

export type Translator<Key extends string = string> = (key: Key, params?: Params) => string

/** The base of a `.one` / `.other` key pair — `'a.b.one' | 'a.b.other'` yields
 *  `'a.b'`, so `t.plural` only accepts a base that has both forms shipped. */
export type PluralBase<Key extends string> = Key extends `${infer Base}.one` ? Base : never

/** Only the categories the shipped locales need are addressable. A locale with
 *  `few` / `many` forms extends this and adds the matching suffix keys — the
 *  lookup below already falls back to `.other`. */
function pluralCategoryOf(count: number, locale: LocaleId): 'one' | 'other' {
  return new Intl.PluralRules(locale).select(count) === 'one' ? 'one' : 'other'
}

/** Plural-aware lookup: `${base}.${category}` first, then `${base}.other`.
 *  `{count}` is always available as a parameter, so a dictionary needs no
 *  second sentence for the number itself. */
export function translatePlural(
  dictionaries: LocaleDictionaries,
  active: LocaleId,
  namespace: string,
  base: string,
  count: number,
  params?: Params,
): string {
  const values = { count, ...params }
  const category = pluralCategoryOf(count, active)
  const exact = `${base}.${category}`
  const resolved = translate(dictionaries, active, namespace, exact, values)
  if (resolved !== exact) return resolved
  const other = `${base}.other`
  const fallback = translate(dictionaries, active, namespace, other, values)
  return fallback === other ? exact : fallback
}

/** Bind (dictionaries, locale, namespace) into a call-site-shaped `t`. The
 *  result is referentially stable for a given triple, so a React `useMemo` on
 *  it keeps memoized children memoized. */
export function bindTranslate(
  dictionaries: LocaleDictionaries,
  active: LocaleId,
  namespace: string,
): Translator {
  return (key, params) => translate(dictionaries, active, namespace, key, params)
}
