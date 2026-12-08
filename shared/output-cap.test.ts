import { describe, expect, it } from 'vitest'
import { resolveOutputCap, type OutputCapInput } from './model-output.js'

const FALLBACK = 16_384

function input(overrides: Partial<OutputCapInput> = {}): OutputCapInput {
  return {
    model: 'claude-opus-4-5',
    profile: {},
    globalMaxOutputTokens: 0,
    fallback: FALLBACK,
    ...overrides,
  }
}

describe('resolveOutputCap', () => {
  it('an exact-model override wins over every fact and ceiling', () => {
    const out = resolveOutputCap(input({
      profile: { maxOutputTokens: 128_000, modelMaxOutputTokens: { 'claude-opus-4-5': 200_000 } },
      facts: { maxOutputTokens: 100_000 },
    }))
    expect(out).toEqual({ cap: 200_000, source: 'override' })
  })

  it('clamps the override to the context window', () => {
    const out = resolveOutputCap(input({
      profile: { modelMaxOutputTokens: { 'claude-opus-4-5': 200_000 } },
      contextWindow: 150_000,
    }))
    expect(out).toEqual({ cap: 150_000, source: 'override' })
  })

  it('a listing fact beats the catalog and the ceiling can lower it', () => {
    expect(resolveOutputCap(input({ facts: { maxOutputTokens: 80_000 } })))
      .toEqual({ cap: 80_000, source: 'listing' })
    expect(resolveOutputCap(input({
      facts: { maxOutputTokens: 128_000 },
      profile: { maxOutputTokens: 64_000 },
    }))).toEqual({ cap: 64_000, source: 'listing' })
    expect(resolveOutputCap(input({
      facts: { maxOutputTokens: 400_000 },
      globalMaxOutputTokens: 128_000,
    }))).toEqual({ cap: 128_000, source: 'listing' })
  })

  it('uses the shipped catalog when the endpoint has no fact', () => {
    expect(resolveOutputCap(input({ globalMaxOutputTokens: 128_000 })))
      .toEqual({ cap: 64_000, source: 'catalog' })
  })

  it('the profile ceiling lowers a catalog fact', () => {
    const out = resolveOutputCap(input({
      profile: { maxOutputTokens: 32_000 },
      globalMaxOutputTokens: 128_000,
    }))
    expect(out).toEqual({ cap: 32_000, source: 'catalog' })
  })

  it('falls back to the profile ceiling, then the global default, when no fact exists', () => {
    expect(resolveOutputCap(input({
      model: 'gateway/model',
      profile: { maxOutputTokens: 100_000 },
      globalMaxOutputTokens: 128_000,
    }))).toEqual({ cap: 100_000, source: 'profile' })
    expect(resolveOutputCap(input({
      model: 'gateway/model',
      globalMaxOutputTokens: 128_000,
    }))).toEqual({ cap: 128_000, source: 'global' })
  })

  it('uses the hard fallback when nothing is configured', () => {
    expect(resolveOutputCap(input({ model: 'gateway/model' })))
      .toEqual({ cap: FALLBACK, source: 'fallback' })
  })

  it('clamps every source to the context window', () => {
    expect(resolveOutputCap(input({ model: 'gateway/model', globalMaxOutputTokens: 128_000, contextWindow: 100_000 })))
      .toEqual({ cap: 100_000, source: 'global' })
    expect(resolveOutputCap(input({ contextWindow: 40_000 })))
      .toEqual({ cap: 40_000, source: 'catalog' })
  })

  it('ignores invalid values at every tier and keeps looking', () => {
    const out = resolveOutputCap(input({
      model: 'gateway/model',
      profile: {
        maxOutputTokens: -1,
        modelMaxOutputTokens: { 'gateway/model': 1.5 },
      },
      globalMaxOutputTokens: 128_000,
      facts: { maxOutputTokens: Number.NaN },
      contextWindow: -5,
    }))
    expect(out).toEqual({ cap: 128_000, source: 'global' })
  })

  it('treats a prefixed gateway id as its own route (no catalog inheritance)', () => {
    expect(resolveOutputCap(input({ model: 'ppio/claude-opus-4-5', globalMaxOutputTokens: 128_000 })))
      .toEqual({ cap: 128_000, source: 'global' })
  })
})