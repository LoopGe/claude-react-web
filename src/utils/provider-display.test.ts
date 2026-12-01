import { describe, expect, it } from 'vitest'
import { PROVIDER_LABELS, providerDescription, providerLabel } from './provider-display'

describe('providerLabel', () => {
  it('labels the built-in provider', () => {
    expect(providerLabel('native')).toBe('Native in-process')
    expect(PROVIDER_LABELS).toEqual({ native: 'Native in-process' })
  })

  it('treats a missing provider as the server default (native)', () => {
    expect(providerLabel(undefined)).toBe('Native in-process')
    // Persisted metas can carry an empty string after a hand-edited file.
    expect(providerLabel('')).toBe('Native in-process')
  })

  it('passes an unknown provider name through raw', () => {
    expect(providerLabel('my-provider')).toBe('my-provider')
  })
})

describe('providerDescription', () => {
  it('spells out the in-process runtime', () => {
    expect(providerDescription('native')).toContain('in-process')
    expect(providerDescription('native')).toContain('Anthropic API')
    expect(providerDescription(undefined)).toContain('in-process')
  })

  it('names an unknown provider instead of mislabelling it', () => {
    expect(providerDescription('my-provider')).toContain('my-provider')
  })
})
