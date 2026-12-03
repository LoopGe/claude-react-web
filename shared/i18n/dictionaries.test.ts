import { describe, expect, it } from 'vitest'

import { DICTIONARIES } from './dictionaries'
import { LOCALE_IDS, type LocaleId } from './locales'

const PLACEHOLDER = /\{([a-zA-Z0-9_.]+)\}/g

/** Everything the parity layer needs to know about one shipped locale. */
function entriesOf(locale: LocaleId): Array<[namespace: string, key: string, text: string]> {
  const namespaces = DICTIONARIES[locale]
  const entries: Array<[string, string, string]> = []
  for (const [namespace, dict] of Object.entries(namespaces)) {
    for (const [key, text] of Object.entries(dict)) entries.push([namespace, key, text])
  }
  return entries
}

function placeholders(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map((match) => match[1]).sort()
}

/** Text that may legitimately be identical in both locales: product names,
 *  protocol nouns, and pure-key strings. Everything else must differ, which is
 *  the only cheap way to catch a key that was copied over and never translated.
 */
const IDENTICAL_OK = new Set(['MCP', 'API', 'Git', 'Token', 'URL', 'CLI'])

describe('dictionary parity', () => {
  it('registers a table for every shipped locale', () => {
    expect(Object.keys(DICTIONARIES).sort()).toEqual([...LOCALE_IDS].sort())
  })

  it('defines the same namespaces and keys in every locale', () => {
    const base = entriesOf('en').map(([namespace, key]) => `${namespace}.${key}`).sort()
    for (const locale of LOCALE_IDS) {
      if (locale === 'en') continue
      const actual = entriesOf(locale).map(([namespace, key]) => `${namespace}.${key}`).sort()
      expect(actual, `${locale} key set`).toEqual(base)
    }
  })

  it('keeps the same placeholder set per key, in every locale', () => {
    const enText = new Map(entriesOf('en').map(([namespace, key, text]) => [`${namespace}.${key}`, text]))
    for (const locale of LOCALE_IDS) {
      for (const [namespace, key, text] of entriesOf(locale)) {
        const id = `${namespace}.${key}`
        expect(placeholders(text), `${locale}:${id}`).toEqual(placeholders(enText.get(id) ?? ''))
      }
    }
  })

  it('never ships an empty, padded or invisible-character string', () => {
    for (const locale of LOCALE_IDS) {
      for (const [namespace, key, text] of entriesOf(locale)) {
        const id = `${locale}:${namespace}.${key}`
        expect(text.trim(), id).toBeTruthy()
        expect(text, id).toBe(text.trim())
        // Zero-width spaces / BOMs are invisible in review but break search,
        // copy-paste and the screenshot diffs translators work from. (ZWJ is
        // checked separately: a literal \u200d inside a character class is a
        // joined sequence ESLint flags as misleading.)
        expect(text, id).not.toMatch(/[\u200b\u200c\ufeff]/)
        expect(text, id).not.toContain('\u200d')
      }
    }
  })

  it('does not copy the English string into another locale', () => {
    const enText = new Map(entriesOf('en').map(([namespace, key, text]) => [`${namespace}.${key}`, text]))
    for (const locale of LOCALE_IDS) {
      if (locale === 'en') continue
      for (const [namespace, key, text] of entriesOf(locale)) {
        const id = `${locale}:${namespace}.${key}`
        const english = enText.get(id)
        if (english === undefined || IDENTICAL_OK.has(english)) continue
        expect(text, `${id} is untranslated`).not.toBe(english)
      }
    }
  })

  it('uses semantic keys rather than English copy as keys', () => {
    for (const locale of LOCALE_IDS) {
      for (const [namespace, key] of entriesOf(locale)) {
        expect(key, `${locale}:${namespace}.${key}`).toMatch(/^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)+$/)
      }
    }
  })
})
