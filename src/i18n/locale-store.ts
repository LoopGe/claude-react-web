// Client-side locale state: where the preference comes from and where the
// resolved locale is remembered.
//
// Source of truth is the host: `GlobalPrefs.language` (config.json → GET
// /config → the model-options config cache). That is what makes the choice
// follow the *user*, not the browser — a desktop window and a phone sharing one
// server show the same language.
//
// localStorage plays exactly one role: a first-paint seed. The config fetch is
// in flight on the first frame, and rendering English chrome that flips to
// Chinese a beat later is the flash this seed avoids. It is never written back
// as a preference, so two browsers on one host cannot drift apart.

import { useEffect, useMemo, useSyncExternalStore } from 'react'

import {
  DEFAULT_LOCALE_PREFERENCE,
  isLocaleId,
  isLocalePreference,
  resolveLocalePreference,
  type LocaleId,
  type LocalePreference,
} from '../../shared/i18n/locales'
import { peekConfig, subscribeModelOptions } from '../state/modelOptionsStore'
import { ACTIVE_LOCALE_KEY } from '../constants/storageKeys'

/** The last locale this browser actually rendered, or null on a first visit. */
export function rememberedLocale(): LocaleId | null {
  try {
    const raw = localStorage.getItem(ACTIVE_LOCALE_KEY)
    return isLocaleId(raw) ? raw : null
  } catch {
    // Private mode / disabled storage: the seed is an optimization, not a
    // requirement, so a read failure just means "seed nothing".
    return null
  }
}

export function rememberLocale(locale: LocaleId): void {
  try {
    if (localStorage.getItem(ACTIVE_LOCALE_KEY) === locale) return
    localStorage.setItem(ACTIVE_LOCALE_KEY, locale)
  } catch {
    /* Unpersisted seed is acceptable; see rememberedLocale. */
  }
}

/** The languages this environment asks for, in preference order. Desktop and
 *  mobile both go through here; the desktop main process can later prepend
 *  `app.getLocale()` to the same list. */
export function environmentLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return []
  const many = navigator.languages
  if (Array.isArray(many) && many.length > 0) return many
  return typeof navigator.language === 'string' && navigator.language ? [navigator.language] : []
}

/** The stored preference: the host's value once /config has answered, otherwise
 *  this browser's last rendered locale, otherwise `'auto'`.
 *
 *  Returns a primitive so `useSyncExternalStore` can compare it by value —
 *  a fresh config object whose `language` did not change must not re-render
 *  every consumer. */
export function localePreferenceSnapshot(): LocalePreference {
  const fromHost = peekConfig()?.language
  if (isLocalePreference(fromHost)) return fromHost
  return rememberedLocale() ?? DEFAULT_LOCALE_PREFERENCE
}

/** Re-render on any config-cache notification; the snapshot selects the field. */
export function subscribeLocalePreference(listener: () => void): () => void {
  return subscribeModelOptions(listener)
}

/** The stored preference, kept live against the config cache. */
export function useLocalePreference(): LocalePreference {
  return useSyncExternalStore(subscribeLocalePreference, localePreferenceSnapshot, localePreferenceSnapshot)
}

/** The preference resolved against this environment's languages. Memoized on
 *  the preference so `'auto'` does not re-resolve on every render. */
export function useActiveLocale(): LocaleId {
  const preference = useLocalePreference()
  return useMemo(() => resolveLocalePreference(preference, environmentLanguages()), [preference])
}

/** Remember the resolved locale for the next first paint. Kept as a hook so the
 *  write timing is tied to the render that used the value. */
export function useRememberLocale(locale: LocaleId): void {
  useEffect(() => {
    rememberLocale(locale)
  }, [locale])
}
