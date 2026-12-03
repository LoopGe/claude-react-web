import { describe, expect, it } from 'vitest'

import { COMMON_NAMESPACE, bindTranslate, interpolate, translate, type LocaleDictionaries } from './translate'

const dictionaries: LocaleDictionaries = {
  en: {
    settings: { 'row.title': 'Pinned header', 'only.en': 'English only' },
    common: { close: 'Close' },
  },
  // zh deliberately omits `settings['only.en']` and the whole `common`
  // namespace so the fallback chain is exercised rather than assumed.
  zh: {
    settings: { 'row.title': '固定标题' },
  },
}

describe('interpolate', () => {
  it('replaces every placeholder in one pass', () => {
    expect(interpolate('{count} of {total}', { count: 3, total: 9 })).toBe('3 of 9')
    expect(interpolate('Saved {name}.', { name: 'worktree' })).toBe('Saved worktree.')
  })

  it('keeps an unknown placeholder verbatim instead of blanking it', () => {
    expect(interpolate('{count} of {total}', { count: 3 })).toBe('3 of {total}')
    expect(interpolate('{count}', {})).toBe('{count}')
  })

  it('does not expand a placeholder that arrived as a value', () => {
    // A single pass is what keeps a user-supplied path containing `{x}` from
    // being re-interpreted as a template.
    expect(interpolate('Delete {name}?', { name: '{name}' })).toBe('Delete {name}?')
  })

  it('returns the template untouched without params', () => {
    expect(interpolate('{count} items')).toBe('{count} items')
  })
})

describe('translate', () => {
  it('reads the active locale first', () => {
    expect(translate(dictionaries, 'zh', 'settings', 'row.title')).toBe('固定标题')
    expect(translate(dictionaries, 'en', 'settings', 'row.title')).toBe('Pinned header')
  })

  it('walks the locale fallback chain for a missing key', () => {
    expect(translate(dictionaries, 'zh', 'settings', 'only.en')).toBe('English only')
  })

  it('falls back from a missing namespace to common', () => {
    expect(translate(dictionaries, 'en', 'settings', 'close')).toBe('Close')
    expect(translate(dictionaries, 'zh', 'settings', 'close')).toBe('Close')
    expect(translate(dictionaries, 'zh', COMMON_NAMESPACE, 'close')).toBe('Close')
  })

  it('returns the key itself when nothing matches', () => {
    expect(translate(dictionaries, 'zh', 'settings', 'nope.missing')).toBe('nope.missing')
    // An unknown namespace still consults `common` (shared vocabulary is
    // namespace-agnostic), so only a key nobody defines surfaces raw.
    expect(translate(dictionaries, 'zh', 'unknown-ns', 'close')).toBe('Close')
    expect(translate(dictionaries, 'zh', 'unknown-ns', 'nothing.here')).toBe('nothing.here')
  })

  it('interpolates parameters from the active locale text', () => {
    expect(translate(dictionaries, 'zh', 'settings', 'row.title', { x: 1 })).toBe('固定标题')
  })
})

describe('bindTranslate', () => {
  it('binds locale + namespace into a call-site translator', () => {
    const zhSettings = bindTranslate(dictionaries, 'zh', 'settings')
    expect(zhSettings('row.title')).toBe('固定标题')
    expect(zhSettings('only.en')).toBe('English only')
  })

  it('returns a fresh closure per binding so memoized callers can rely on identity', () => {
    expect(bindTranslate(dictionaries, 'en', 'settings')).not.toBe(bindTranslate(dictionaries, 'en', 'settings'))
  })
})
