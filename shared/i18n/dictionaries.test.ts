import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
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
const IDENTICAL_OK = new Set([
  'MCP',
  'API',
  'Git',
  'Token',
  'URL',
  'CLI',
  // Protocol / product nouns.
  'WebSocket',
  'HTTP',
  'ID',
  // Pure format templates: placeholders plus punctuation or a unit marker.
  '{count}/{max}',
  '{value}k',
  '{count} tok',
  '{tps} tok/s',
  '·',
  '“{text}”',
  'v{version}',
  '{id} · v{version}',
  // Example identifier in the MCP installer placeholder.
  'my-mcp-server',
])

const DICTIONARIES_DIR = join(dirname(fileURLToPath(import.meta.url)), 'dictionaries')

/** Keys declared in one dictionary source file, read from the AST rather than
 *  the imported object: duplicate object keys collapse silently at runtime, so
 *  the parity checks above cannot see them. */
function dictionaryKeys(path: string): string[] {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const unwrap = (node: ts.Expression): ts.Expression => {
    let current = node
    while (
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isParenthesizedExpression(current)
    ) {
      current = current.expression
    }
    return current
  }
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (!declaration.initializer) continue
      const initializer = unwrap(declaration.initializer)
      if (!ts.isObjectLiteralExpression(initializer)) continue
      return initializer.properties.flatMap((property) =>
        ts.isPropertyAssignment(property)
          ? [property.name.getText(source).replace(/^['"]|['"]$/g, '')]
          : [],
      )
    }
  }
  return []
}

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

  it('has no duplicate keys inside a dictionary table', () => {
    for (const locale of LOCALE_IDS) {
      const dir = join(DICTIONARIES_DIR, locale)
      for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
        const keys = dictionaryKeys(join(dir, file))
        const seen = new Set<string>()
        const duplicates: string[] = []
        for (const key of keys) {
          if (seen.has(key)) duplicates.push(key)
          seen.add(key)
        }
        expect(duplicates, `${locale}/${file}`).toEqual([])
      }
    }
  })
})
