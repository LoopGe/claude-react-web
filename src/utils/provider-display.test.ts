import { describe, expect, it } from 'vitest'
import { statusT } from '../test-utils/i18n'
import { providerDescription, providerLabel } from './provider-display'

describe('providerLabel', () => {
  it('labels the built-in provider', () => {
    expect(providerLabel('native', statusT)).toBe('Native in-process')
  })

  it('treats a missing provider as the server default (native)', () => {
    expect(providerLabel(undefined, statusT)).toBe('Native in-process')
    // Persisted metas can carry an empty string after a hand-edited file.
    expect(providerLabel('', statusT)).toBe('Native in-process')
  })

  it('passes an unknown provider name through raw', () => {
    expect(providerLabel('my-provider', statusT)).toBe('my-provider')
  })
})

describe('providerDescription', () => {
  it('spells out the in-process runtime', () => {
    expect(providerDescription('native', statusT)).toContain('in-process')
    expect(providerDescription('native', statusT)).toContain('Anthropic API')
    expect(providerDescription(undefined, statusT)).toContain('in-process')
  })

  it('names an unknown provider instead of mislabelling it', () => {
    expect(providerDescription('my-provider', statusT)).toContain('my-provider')
  })
})
