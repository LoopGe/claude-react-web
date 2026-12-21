// Localized plugin text.
//
// A manifest field that a user reads (plugin name, command title, a setting's
// label) can be either a plain string — the pre-i18n form, still accepted so
// every existing plugin keeps working — or a language map:
//
//   "title": { "en": "Translate", "zh": "翻译" }
//
// Resolution happens on the CLIENT, never at load time: the server validates
// and stores the map verbatim, because the host does not know which language
// the window is in (and a desktop window's language can change while the host
// runs). `en` is the fallback, then any language, then '' — a manifest with no
// English still renders *something*, matching the dictionary lookup chain's
// "never show a raw key" rule.
//
// Locale tags are matched loosely: `zh` matches `zh-CN`, and a `zh-CN` entry
// also answers a `zh` request. Plugins authoring `en-US`/`pt-BR` therefore do
// not have to guess our exact tag set.

export type LocalizedTextMap = { [localeTag: string]: string | undefined }

/** A user-visible manifest string: plain, or a map keyed by language tag. */
export type LocalizedText = string | LocalizedTextMap

const BASE_FALLBACK_TAG = 'en'

/** A string that is non-empty after trimming — the unit every LocalizedText
 *  map entry must be to be rendered. */
function isUsableText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

export function isLocalizedTextMap(value: unknown): value is LocalizedTextMap {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** True for either accepted form. Strings must be non-empty after trimming, and
 *  a map must hold only string values (at least one non-empty) — the validator
 *  applies the same predicate to both shapes. */
export function isLocalizedText(value: unknown): value is LocalizedText {
  if (typeof value === 'string') return isUsableText(value)
  if (!isLocalizedTextMap(value)) return false
  const entries = Object.entries(value)
  return (
    entries.length > 0 &&
    entries.every(([, v]) => v === undefined || typeof v === 'string') &&
    entries.some(([, v]) => isUsableText(v))
  )
}

/** Every string a field carries — one for the plain form, one per language for
 *  the map form. Validation limits apply to each of them independently, so a
 *  plugin cannot smuggle oversized text into a language the host does not
 *  currently render. */
export function localizedTextStrings(value: LocalizedText | undefined): string[] {
  if (value === undefined) return []
  if (typeof value === 'string') return [value]
  return Object.values(value).filter(isUsableText)
}

/** Pick the best entry for `locale`, then `en`, then the first non-empty value.
 *  Undefined stays undefined so callers can keep "absent" distinct from "empty". */
/** Host-side text that cannot know the window locale: model-facing context,
 *  logs and diagnostics. Resolves to `en`, the manifest's canonical language,
 *  and never returns undefined so prompt text stays non-empty. */
export function resolveHostText(value: LocalizedText | undefined): string {
  return resolveLocalizedText(value, BASE_FALLBACK_TAG) ?? ''
}

export function resolveLocalizedText(
  value: LocalizedText | undefined,
  locale: string,
): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value
  // Untrusted JSON can carry non-string map values; ignore them here rather
  // than letting `.trim()` throw during render.
  const tags = Object.keys(value).filter((tag) => isUsableText(value[tag]))
  if (tags.length === 0) return undefined
  const language = locale.split('-')[0].toLowerCase()
  const exact = tags.find((tag) => tag.toLowerCase() === locale.toLowerCase())
  if (exact) return value[exact]
  const sameLanguage = tags.find((tag) => tag.split('-')[0].toLowerCase() === language)
  if (sameLanguage) return value[sameLanguage]
  const base = tags.find((tag) => tag.toLowerCase() === BASE_FALLBACK_TAG)
  if (base) return value[base]
  return value[tags[0]]
}
