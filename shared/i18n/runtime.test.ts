import { afterEach, describe, expect, it } from 'vitest'

import { formatCompactNumber, formatDate, formatNumber, formatRelativeTime, pluralCategory } from './format'
import { activeLocaleId, bindT, configureI18n, tt } from './runtime'

afterEach(() => {
  // Module-level ambient locale: every test leaves it at the base locale so
  // file order cannot make a later test pass for the wrong reason.
  configureI18n('en')
})

describe('ambient locale', () => {
  it('resolves a stored preference for non-React callers', () => {
    expect(activeLocaleId()).toBe('en')
    expect(configureI18n('zh')).toBe('zh')
    expect(activeLocaleId()).toBe('zh')
  })

  it('resolves auto against the languages the caller supplies', () => {
    expect(configureI18n('auto', ['zh-CN', 'en'])).toBe('zh')
    expect(activeLocaleId()).toBe('zh')
    expect(configureI18n('auto', ['fr-FR'])).toBe('en')
  })
})

describe('tt / bindT', () => {
  it('translates through the shipped dictionaries', () => {
    configureI18n('zh')
    expect(tt('settings', 'language.title')).toBe('界面语言')
    configureI18n('en')
    expect(tt('settings', 'language.title')).toBe('Interface language')
  })

  it('binds a namespace once for repeated lookups', () => {
    configureI18n('zh')
    const t = bindT('zh', 'settings')
    expect(t('language.auto')).toBe('自动（跟随浏览器）')
    // A binding keeps answering in its own locale even if the ambient locale
    // moves on — that is what makes `useMemo` per locale safe.
    configureI18n('en')
    expect(t('language.auto')).toBe('自动（跟随浏览器）')
  })
})

describe('formatters follow the active locale, not the OS', () => {
  it('formats relative time in the active locale', () => {
    configureI18n('zh')
    expect(formatRelativeTime(-3, 'minute')).toContain('分钟')
    configureI18n('en')
    expect(formatRelativeTime(-3, 'minute')).toBe('3 minutes ago')
  })

  it('formats dates with the active locale ordering', () => {
    // 2026-04-03T12:00:00 local — noon avoids a DST/UTC-offset day shift.
    const date = new Date(2026, 3, 3, 12, 0, 0)
    configureI18n('zh')
    expect(formatDate(date)).toMatch(/^2026\/4\/3$/)
    configureI18n('en')
    expect(formatDate(date)).toMatch(/^4\/3\/2026$/)
  })

  it('formats numbers and compact counts in the active locale', () => {
    configureI18n('en')
    expect(formatNumber(1234.5, { minimumFractionDigits: 1 })).toBe('1,234.5')
    configureI18n('zh')
    expect(formatCompactNumber(12000)).toContain('万')
  })

  it('reports the plural category for the active locale', () => {
    configureI18n('en')
    expect(pluralCategory(1)).toBe('one')
    expect(pluralCategory(2)).toBe('other')
    // Chinese has a single plural form — the reason dictionaries cannot assume
    // two branches per count.
    configureI18n('zh')
    expect(pluralCategory(1)).toBe('other')
  })
})
