import { describe, expect, it } from 'vitest'
import { SHIPPED_MODEL_OUTPUT_TOKENS } from './model-output.js'

describe('SHIPPED_MODEL_OUTPUT_TOKENS', () => {
  it('maps exact ids to positive safe integers and is frozen', () => {
    expect(Object.isFrozen(SHIPPED_MODEL_OUTPUT_TOKENS)).toBe(true)
    for (const [id, cap] of Object.entries(SHIPPED_MODEL_OUTPUT_TOKENS)) {
      expect(id).not.toBe('')
      expect(Number.isSafeInteger(cap)).toBe(true)
      expect(cap).toBeGreaterThan(0)
    }
  })

  it('carries the verified 4.5-family and newer-route maxima', () => {
    expect(SHIPPED_MODEL_OUTPUT_TOKENS['claude-opus-4-5']).toBe(64_000)
    expect(SHIPPED_MODEL_OUTPUT_TOKENS['claude-sonnet-4-5']).toBe(64_000)
    expect(SHIPPED_MODEL_OUTPUT_TOKENS['claude-haiku-4-5']).toBe(64_000)
    expect(SHIPPED_MODEL_OUTPUT_TOKENS['claude-opus-4-8']).toBe(128_000)
    expect(SHIPPED_MODEL_OUTPUT_TOKENS['claude-opus-5']).toBe(128_000)
    expect(SHIPPED_MODEL_OUTPUT_TOKENS['claude-sonnet-5']).toBe(128_000)
  })

  it('never derives a gateway-prefixed route by stripping the prefix', () => {
    expect(SHIPPED_MODEL_OUTPUT_TOKENS['ppio/claude-opus-4-5']).toBeUndefined()
    expect(SHIPPED_MODEL_OUTPUT_TOKENS['vendor/claude-sonnet-5']).toBeUndefined()
  })

  it('keeps the shipped prefixed routes as their own exact ids', () => {
    expect(SHIPPED_MODEL_OUTPUT_TOKENS['anthropic/claude-opus-4-8']).toBe(128_000)
    expect(SHIPPED_MODEL_OUTPUT_TOKENS['anthropic/claude-opus-5']).toBe(128_000)
  })
})