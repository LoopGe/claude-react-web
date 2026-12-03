// The React-facing translation hook.
//
// Call sites get a namespace-scoped `t` whose key parameter is the literal
// union declared by that namespace's English table, so `t('language.titel')`
// is a compile error rather than a raw key rendered in the UI. `t.plural(...)`
// is the same binding with suffix selection: it takes a `.one`/`.other` base
// and a count, so a pluralized sentence needs no `count === 1 ? … : …` branch
// and no ICU syntax.
//
// The function identity is memoized on (locale, namespace) so a memoized child
// stays memoized across unrelated re-renders.

import { createContext, useContext, useMemo } from 'react'

import { DEFAULT_LOCALE, type LocaleId } from '../../shared/i18n/locales'
import { bindT, bindTPlural } from '../../shared/i18n/runtime'
import type { Namespace, NamespaceKeys } from '../../shared/i18n/dictionaries'
import type { CommonKey } from '../../shared/i18n/dictionaries/en/common'
import type { Params, PluralBase, Translator } from '../../shared/i18n/translate'

/** Defaults to the base locale rather than throwing: components rendered
 *  outside the app tree (unit tests, stories) keep working, and the 2000-odd
 *  existing English assertions stay green because the English dictionary is the
 *  text they already expect. */
export const LocaleContext = createContext<LocaleId>(DEFAULT_LOCALE)

export function useLocale(): LocaleId {
  return useContext(LocaleContext)
}

export type TFunction<NS extends Namespace> =
  // `common` is in the union because the lookup chain reads it for every
  // namespace anyway (`translate` falls back ns → common): typing only the
  // namespace's own keys would make `t('action.close')` a compile error while
  // it works at runtime — the worse of the two lies.
  Translator<(NamespaceKeys[NS] | CommonKey) & string> & {
    plural: (base: PluralBase<(NamespaceKeys[NS] | CommonKey) & string>, count: number, params?: Params) => string
  }

/** Translate one namespace in the active locale.
 *
 *  ```tsx
 *  const t = useT('nav')
 *  <h4>{t('allSessions')}</h4>
 *  <span>{t.plural('group.sessionsSuffix', 3)}</span>
 *  ``` */
export function useT<NS extends Namespace>(namespace: NS): TFunction<NS> {
  const locale = useLocale()
  return useMemo(() => {
    const translate = bindT(locale, namespace)
    return Object.assign(translate, { plural: bindTPlural(locale, namespace) }) as TFunction<NS>
  }, [locale, namespace])
}
