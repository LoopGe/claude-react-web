// Locale catalog and preference resolution.
//
// Pure data + pure functions: no React, no `document`, no ambient
// `navigator` read. The desktop main process, the server and the browser all
// import this module, so ambient language detection stays with the caller
// (src/i18n/locale-store.ts passes the requested languages in).
//
// A locale preference is what the user picked and what config.json stores:
// `'auto'` (follow the environment) or a concrete locale id. A resolved
// locale id is what the dictionaries are indexed by. Keeping the two apart is
// what lets the desktop shell later feed `app.getLocale()` into `'auto'`
// without touching any stored preference.

/** Locales the UI dictionary ships. Adding one here is the single edit that
 *  makes a language selectable; the dictionary parity test then refuses to
 *  pass until every key is translated. */
export const LOCALE_IDS = ['en', 'zh'] as const

export type LocaleId = (typeof LOCALE_IDS)[number]

/** The marker for "follow the environment" — never a locale id. */
export const AUTO_LOCALE_PREFERENCE = 'auto'

export type LocalePreference = typeof AUTO_LOCALE_PREFERENCE | LocaleId

/** Base locale: the source language the dictionaries are authored in and the
 *  last link of every fallback chain. */
export const DEFAULT_LOCALE: LocaleId = 'en'

/** What an unconfigured host resolves to — the browser decides. */
export const DEFAULT_LOCALE_PREFERENCE: LocalePreference = AUTO_LOCALE_PREFERENCE

export interface LocaleDefinition {
  readonly id: LocaleId
  /** Display name written in the language itself ("English", "中文"). A
   *  language picker inside an interface the user may not read is the one
   *  place where self-naming beats translating. */
  readonly label: string
  /** Locale consulted when this one misses a key. Absent on the base locale;
   *  chains are walked to the end, so `zh → en` and `ja → zh` both terminate. */
  readonly fallback?: LocaleId
  /** BCP 47 tag written to `<html lang>` while this locale is active. Browsers,
   *  hyphenation, screen readers and font fallback all read it, so it is more
   *  specific than the dictionary id (zh → zh-CN). */
  readonly documentTag: string
}

export const LOCALE_DEFINITIONS: readonly LocaleDefinition[] = Object.freeze([
  { id: 'en', label: 'English', documentTag: 'en' },
  { id: 'zh', label: '中文', fallback: 'en', documentTag: 'zh-CN' },
])

const DEFINITIONS_BY_ID = new Map<LocaleId, LocaleDefinition>(
  LOCALE_DEFINITIONS.map((definition) => [definition.id, definition]),
)

/** True for a shipped dictionary id. Everything crossing a wire or disk
 *  boundary goes through this before it becomes a `LocaleId`. */
export function isLocaleId(value: unknown): value is LocaleId {
  return typeof value === 'string' && (LOCALE_IDS as readonly string[]).includes(value)
}

/** True for a storable preference: a locale id or the `'auto'` marker. */
export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === AUTO_LOCALE_PREFERENCE || isLocaleId(value)
}

export function localeDefinition(id: LocaleId): LocaleDefinition {
  const definition = DEFINITIONS_BY_ID.get(id)
  // Unreachable for a `LocaleId`, but a `Map.get` is `| undefined` and a
  // thrown error here beats silently rendering the wrong metadata.
  if (!definition) throw new Error(`Unknown locale: ${id}`)
  return definition
}

export function documentLanguageTag(id: LocaleId): string {
  return localeDefinition(id).documentTag
}

export function localeLabel(id: LocaleId): string {
  return localeDefinition(id).label
}

/** Ordered fallback chain starting at `id` (itself included). */
export function localeFallbackChain(id: LocaleId): LocaleId[] {
  const chain: LocaleId[] = []
  let cursor: LocaleId | undefined = id
  while (cursor && !chain.includes(cursor)) {
    chain.push(cursor)
    cursor = localeDefinition(cursor).fallback
  }
  return chain
}

/** Match one BCP 47 tag ("zh-CN", "en_US", "zh-Hans-CN") to a shipped locale.
 *  Exact tag first (so a future `pt-BR` entry can win over a generic `pt`),
 *  then the primary subtag, which is what makes every regional variant of a
 *  supported language land on it. */
function matchLanguageTag(tag: string): LocaleId | null {
  const normalized = tag.trim().toLowerCase().replace(/_/g, '-')
  if (!normalized) return null
  for (const definition of LOCALE_DEFINITIONS) {
    if (normalized === definition.id || normalized === definition.documentTag.toLowerCase()) {
      return definition.id
    }
  }
  const primary = normalized.split('-')[0]
  for (const definition of LOCALE_DEFINITIONS) {
    if (primary === definition.id) return definition.id
  }
  return null
}

/** Resolve a stored preference to a dictionary id. `'auto'` walks the caller's
 *  preferred languages in order (navigator.languages, `Accept-Language`, or
 *  the OS locale — the caller decides) and falls back to `DEFAULT_LOCALE`
 *  rather than guessing. An explicit locale preference ignores the list
 *  entirely: the user already answered this question. */
export function resolveLocalePreference(
  preference: LocalePreference,
  preferredLanguages: readonly string[] = [],
): LocaleId {
  if (isLocaleId(preference)) return preference
  for (const tag of preferredLanguages) {
    const match = matchLanguageTag(tag)
    if (match) return match
  }
  return DEFAULT_LOCALE
}
