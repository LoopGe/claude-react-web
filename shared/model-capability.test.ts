import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MODEL_CAPABILITIES,
  EFFORT_LEVEL_VALUES,
  SHIPPED_MODEL_CAPABILITIES,
  declarationIssues,
  resolveModelCapabilities,
  sameCapabilities,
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

describe('declarationIssues', () => {
  it('accepts every well-formed shape, including an empty declaration', () => {
    expect(declarationIssues('vendor/a', {})).toEqual([])
    expect(declarationIssues('vendor/a', { thinking: true })).toEqual([])
    expect(declarationIssues('vendor/a', { thinking: false, fastMode: true })).toEqual([])
    expect(declarationIssues('vendor/a', { effort: [] })).toEqual([])
    expect(declarationIssues('vendor/a', { effort: ['low', 'max'] })).toEqual([])
  })

  it('names the field and the offending value, one issue per entry', () => {
    expect(declarationIssues('', { thinking: true })).toEqual([{ model: '', reason: 'empty-model-id' }])
    expect(declarationIssues('vendor/a', 'nope')).toEqual([{ model: 'vendor/a', reason: 'not-an-object' }])
    expect(declarationIssues('vendor/a', ['low'])).toEqual([{ model: 'vendor/a', reason: 'not-an-object' }])
    expect(declarationIssues('vendor/a', { thinkingg: true }))
      .toEqual([{ model: 'vendor/a', reason: 'unknown-field', detail: 'thinkingg' }])
    expect(declarationIssues('vendor/a', { thinking: 'yes' }))
      .toEqual([{ model: 'vendor/a', field: 'thinking', reason: 'thinking-not-boolean' }])
    expect(declarationIssues('vendor/a', { fastMode: 1 }))
      .toEqual([{ model: 'vendor/a', field: 'fastMode', reason: 'fastMode-not-boolean' }])
    expect(declarationIssues('vendor/a', { effort: 'high' }))
      .toEqual([{ model: 'vendor/a', field: 'effort', reason: 'effort-not-array' }])
    expect(declarationIssues('vendor/a', { effort: ['low', 'turbo'] }))
      .toEqual([{ model: 'vendor/a', field: 'effort', reason: 'invalid-effort', detail: 'turbo' }])
  })

  it('never reports more than the first broken field of an entry', () => {
    const issues = declarationIssues('vendor/a', { thinking: 'yes', fastMode: 'no', effort: ['turbo'] })
    expect(issues).toHaveLength(1)
    expect(issues[0].field).toBe('thinking')
  })
})

describe('sameCapabilities', () => {
  it('ignores which tier answered — declared equals inherited on the wire', () => {
    const declared = resolveModelCapabilities(
      { modelCapabilities: { 'claude-opus-4-8': { thinking: true, effort: [...EFFORT_LEVEL_VALUES], fastMode: true } } },
      'claude-opus-4-8',
    )
    const inherited = resolveModelCapabilities(undefined, 'claude-opus-4-8')
    expect(declared.source).toBe('declared')
    expect(inherited.source).toBe('catalog')
    expect(sameCapabilities(declared, inherited)).toBe(true)
  })

  it('compares the effort ladder element-wise, order included', () => {
    const base = resolveModelCapabilities(undefined, 'claude-opus-4-8')
    expect(sameCapabilities(base, { ...base, effort: [...base.effort] })).toBe(true)
    expect(sameCapabilities(base, { ...base, effort: [...base.effort].reverse() })).toBe(false)
    expect(sameCapabilities(base, { ...base, effort: base.effort.slice(0, 2) })).toBe(false)
    expect(sameCapabilities(base, { ...base, thinking: false })).toBe(false)
    expect(sameCapabilities(base, { ...base, fastMode: false })).toBe(false)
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
