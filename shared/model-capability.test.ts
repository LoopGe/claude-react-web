import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MODEL_CAPABILITIES,
  EFFORT_LEVEL_VALUES,
  SHIPPED_MODEL_CAPABILITIES,
  resolveModelCapabilities,
} from './model-capability.js'

const ALL = [...EFFORT_LEVEL_VALUES]
const SONNET = ['low', 'medium', 'high', 'max']

describe('resolveModelCapabilities', () => {
  it('resolves a shipped route from the catalog', () => {
    const caps = resolveModelCapabilities(undefined, 'claude-opus-4-8')
    expect(caps).toEqual({ thinking: true, effort: ALL, fastMode: true, source: 'catalog' })
  })

  it('gives haiku no thinking and no effort', () => {
    const caps = resolveModelCapabilities(undefined, 'claude-haiku-4-5')
    expect(caps.thinking).toBe(false)
    expect(caps.effort).toEqual([])
    expect(caps.fastMode).toBe(false)
  })

  it('falls back to the fail-soft default for an unknown route', () => {
    const caps = resolveModelCapabilities(undefined, 'tongyi/qwen4-max')
    expect(caps).toEqual({ thinking: false, effort: [], fastMode: false, source: 'default' })
    expect(caps.effort).toEqual(DEFAULT_MODEL_CAPABILITIES.effort)
  })

  it('lets a profile declaration make a non-Claude route reachable', () => {
    const caps = resolveModelCapabilities(
      { modelCapabilities: { 'tongyi/qwen4-max': { thinking: true } } },
      'tongyi/qwen4-max',
    )
    expect(caps.thinking).toBe(true)
    expect(caps.source).toBe('declared')
  })

  it('prefers the declaration over the catalog, per field', () => {
    const caps = resolveModelCapabilities(
      { modelCapabilities: { 'claude-opus-4-8': { fastMode: false } } },
      'claude-opus-4-8',
    )
    // The one declared field wins; the rest is inherited from the catalog entry.
    expect(caps.fastMode).toBe(false)
    expect(caps.thinking).toBe(true)
    expect(caps.effort).toEqual(ALL)
    expect(caps.source).toBe('declared')
  })

  it('honours an explicit false / empty opt-out', () => {
    const caps = resolveModelCapabilities(
      { modelCapabilities: { 'claude-opus-4-8': { thinking: false, effort: [] } } },
      'claude-opus-4-8',
    )
    expect(caps.thinking).toBe(false)
    expect(caps.effort).toEqual([])
    // fast mode was not declared, so the catalog still answers.
    expect(caps.fastMode).toBe(true)
  })

  it('is per-profile: one profile cannot leak declarations into another', () => {
    const a = { modelCapabilities: { 'gw/model-x': { thinking: true } } }
    const b = {}
    expect(resolveModelCapabilities(a, 'gw/model-x').thinking).toBe(true)
    expect(resolveModelCapabilities(b, 'gw/model-x').thinking).toBe(false)
    expect(resolveModelCapabilities(b, 'gw/model-x').source).toBe('default')
  })

  it('keys on the exact id — a prefixed or differently-cased id is a different route', () => {
    expect(resolveModelCapabilities(undefined, 'ppio/pa/claude-opus-4-8').source).toBe('default')
    expect(resolveModelCapabilities(undefined, 'Claude-Opus-4-8').source).toBe('default')
  })

  it('returns a fresh effort array no caller can use to mutate the catalog', () => {
    const first = resolveModelCapabilities(undefined, 'claude-opus-4-8')
    ;(first.effort as unknown as string[]).push('bogus')
    const second = resolveModelCapabilities(undefined, 'claude-opus-4-8')
    expect(second.effort).toEqual(ALL)
  })

  it('treats an empty model as the route default', () => {
    expect(resolveModelCapabilities(undefined, '').source).toBe('default')
    expect(resolveModelCapabilities(undefined, undefined).source).toBe('default')
  })
})

describe('SHIPPED_MODEL_CAPABILITIES', () => {
  it('covers the routes this app ships as defaults', () => {
    for (const model of [
      'anthropic/claude-sonnet-4-20250514',
      'claude-opus-4-20250514',
      'claude-haiku-3-5-20241022',
    ]) {
      expect(SHIPPED_MODEL_CAPABILITIES[model]).toBeDefined()
    }
    // The default route keeps the 4-level sonnet ladder.
    expect(SHIPPED_MODEL_CAPABILITIES['anthropic/claude-sonnet-4-20250514']?.effort).toEqual(SONNET)
  })

  it('declares fast mode only on the eligible families', () => {
    for (const [model, decl] of Object.entries(SHIPPED_MODEL_CAPABILITIES)) {
      if (decl.fastMode === true) expect(model).toMatch(/opus-(4-8|5)/)
    }
  })
})
