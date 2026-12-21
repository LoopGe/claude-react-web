import { describe, expect, it } from 'vitest'
import {
  isLocalizedText,
  isLocalizedTextMap,
  localizedTextStrings,
  resolveLocalizedText,
} from './localized-text.js'

describe('isLocalizedText', () => {
  it('accepts a non-empty plain string', () => {
    expect(isLocalizedText('Translate')).toBe(true)
  })

  it('rejects empty and whitespace-only strings', () => {
    expect(isLocalizedText('')).toBe(false)
    expect(isLocalizedText('   ')).toBe(false)
  })

  it('accepts a map with at least one non-empty value', () => {
    expect(isLocalizedText({ en: 'Translate', zh: '翻译' })).toBe(true)
    expect(isLocalizedText({ zh: '翻译' })).toBe(true)
  })

  it('rejects a map whose values are all empty', () => {
    expect(isLocalizedText({ en: '', zh: '  ' })).toBe(false)
  })

  it('rejects non-objects and arrays', () => {
    expect(isLocalizedText(undefined)).toBe(false)
    expect(isLocalizedText(42)).toBe(false)
    expect(isLocalizedText(['a'])).toBe(false)
    expect(isLocalizedTextMap(['a'])).toBe(false)
  })

  it('rejects a map carrying any non-string value', () => {
    expect(isLocalizedText({ en: 'Run', zh: 42 })).toBe(false)
    expect(isLocalizedText({ en: 'Run', zh: null })).toBe(false)
    expect(isLocalizedText({ en: 'Run', zh: undefined })).toBe(true)
  })
})

describe('localizedTextStrings', () => {
  it('returns the single string for the plain form', () => {
    expect(localizedTextStrings('Run')).toEqual(['Run'])
  })

  it('returns one entry per non-empty language, skipping blanks', () => {
    expect(localizedTextStrings({ en: 'Run', zh: '运行', ja: '  ' })).toEqual(['Run', '运行'])
  })

  it('returns an empty list for undefined', () => {
    expect(localizedTextStrings(undefined)).toEqual([])
  })
})

describe('resolveLocalizedText', () => {
  it('passes a plain string through unchanged', () => {
    expect(resolveLocalizedText('Run', 'zh')).toBe('Run')
  })

  it('prefers an exact locale tag', () => {
    const value = { en: 'Run', 'zh-CN': '运行', 'zh-TW': '執行' }
    expect(resolveLocalizedText(value, 'zh-TW')).toBe('執行')
    expect(resolveLocalizedText(value, 'zh-CN')).toBe('运行')
  })

  it('falls back to the same language when the exact tag is absent', () => {
    expect(resolveLocalizedText({ en: 'Run', zh: '运行' }, 'zh-Hant')).toBe('运行')
    expect(resolveLocalizedText({ 'zh-CN': '运行', en: 'Run' }, 'zh')).toBe('运行')
  })

  it('falls back to en when no language matches', () => {
    expect(resolveLocalizedText({ ja: '実行', en: 'Run' }, 'de')).toBe('Run')
  })

  it('falls back to the first non-empty entry when en is missing', () => {
    expect(resolveLocalizedText({ ja: '実行' }, 'de')).toBe('実行')
  })

  it('skips empty entries when choosing the fallback', () => {
    expect(resolveLocalizedText({ ja: '  ', ko: '실행' }, 'de')).toBe('실행')
  })

  it('returns undefined for undefined input or a map with no usable value', () => {
    expect(resolveLocalizedText(undefined, 'en')).toBeUndefined()
    expect(resolveLocalizedText({ en: '   ' }, 'en')).toBeUndefined()
  })

  it('ignores non-string map values instead of throwing', () => {
    const value = { en: 'Run', zh: 42 } as unknown as { en: string; zh: string }
    expect(resolveLocalizedText(value, 'zh')).toBe('Run')
    const onlyBad = { zh: 42 } as unknown as { zh: string }
    expect(resolveLocalizedText(onlyBad, 'zh')).toBeUndefined()
  })
})
