import { describe, expect, it } from 'vitest'

import {
  AUTO_LOCALE_PREFERENCE,
  DEFAULT_LOCALE,
  DEFAULT_LOCALE_PREFERENCE,
  LOCALE_DEFINITIONS,
  LOCALE_IDS,
  documentLanguageTag,
  isLocaleId,
  isLocalePreference,
  localeFallbackChain,
  localeLabel,
  resolveLocalePreference,
} from './locales'

describe('locale catalog', () => {
  it('ships a definition for every locale id, in one order', () => {
    expect(LOCALE_DEFINITIONS.map((d) => d.id)).toEqual([...LOCALE_IDS])
    expect(DEFAULT_LOCALE).toBe('en')
    expect(DEFAULT_LOCALE_PREFERENCE).toBe(AUTO_LOCALE_PREFERENCE)
  })

  it('keeps document tags unique and self-naming labels non-empty', () => {
    const tags = new Set(LOCALE_DEFINITIONS.map((d) => d.documentTag))
    expect(tags.size).toBe(LOCALE_DEFINITIONS.length)
    for (const definition of LOCALE_DEFINITIONS) {
      expect(definition.label.trim()).toBeTruthy()
      expect(definition.documentTag).toMatch(/^[a-z]{2}(-[A-Za-z0-9]+)*$/)
      // The self-naming label is what a user who cannot read the current UI
      // reads, so it must be written in the locale itself — the CJK entry is
      // the one that proves it.
      if (definition.id === 'zh') expect(definition.label).toBe('中文')
    }
  })

  it('terminates every fallback chain at the base locale', () => {
    for (const id of LOCALE_IDS) {
      const chain = localeFallbackChain(id)
      expect(chain[0]).toBe(id)
      expect(chain[chain.length - 1]).toBe(DEFAULT_LOCALE)
      expect(new Set(chain).size).toBe(chain.length)
    }
  })

  it('narrows unknown ids and preferences to false', () => {
    expect(isLocaleId('zh')).toBe(true)
    expect(isLocaleId('zh-CN')).toBe(false)
    expect(isLocaleId('')).toBe(false)
    expect(isLocaleId(null)).toBe(false)
    expect(isLocalePreference('auto')).toBe(true)
    expect(isLocalePreference('en')).toBe(true)
    expect(isLocalePreference('fr')).toBe(false)
    expect(isLocalePreference(undefined)).toBe(false)
  })

  it('exposes the document tag and label for a locale', () => {
    expect(documentLanguageTag('en')).toBe('en')
    expect(documentLanguageTag('zh')).toBe('zh-CN')
    expect(localeLabel('zh')).toBe('中文')
  })
})

describe('resolveLocalePreference', () => {
  it('honours an explicit preference over the environment', () => {
    expect(resolveLocalePreference('zh', ['en-US'])).toBe('zh')
    expect(resolveLocalePreference('en', ['zh-CN'])).toBe('en')
  })

  it('matches a region variant through its primary subtag', () => {
    expect(resolveLocalePreference('auto', ['zh-CN'])).toBe('zh')
    expect(resolveLocalePreference('auto', ['zh-Hans-CN'])).toBe('zh')
    expect(resolveLocalePreference('auto', ['zh_TW'])).toBe('zh')
    expect(resolveLocalePreference('auto', ['en-GB'])).toBe('en')
  })

  it('walks the preferred list in order and skips unsupported languages', () => {
    expect(resolveLocalePreference('auto', ['fr-FR', 'zh-CN'])).toBe('zh')
    expect(resolveLocalePreference('auto', ['de', 'en-US'])).toBe('en')
  })

  it('falls back to the base locale instead of guessing', () => {
    expect(resolveLocalePreference('auto', [])).toBe(DEFAULT_LOCALE)
    expect(resolveLocalePreference('auto', ['fr', 'ja'])).toBe(DEFAULT_LOCALE)
    expect(resolveLocalePreference('auto', ['', '  '])).toBe(DEFAULT_LOCALE)
  })
})
