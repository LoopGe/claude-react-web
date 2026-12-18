import { describe, expect, it } from 'vitest'
import {
  CANONICAL_EFFORT_IDS,
  DEFAULT_MODEL_CAPABILITIES,
  SHIPPED_MODEL_CAPABILITIES,
  declarationIssues,
  isValidEffortId,
  normalizeModelCapabilityDeclaration,
  normalizeReasoningWireValue,
  reasoningEffortName,
  resolveEffortWire,
  resolveModelCapabilities,
  sameCapabilities,
} from './model-capability.js'

const ALL = [...CANONICAL_EFFORT_IDS]
const SONNET = ['low', 'medium', 'high', 'max']
const OPUS_EFFORTS = ALL.map((id) => ({ id, name: reasoningEffortName(id), wire: id }))

describe('resolveModelCapabilities', () => {
  it('resolves a shipped route from the catalog with reasoning metadata', () => {
    const caps = resolveModelCapabilities(undefined, 'claude-opus-4-8')
    expect(caps.thinking).toBe(true)
    expect(caps.fastMode).toBe(true)
    expect(caps.reasoning).toEqual({ efforts: OPUS_EFFORTS, defaultEffort: 'high' })
    expect(caps.effort).toEqual(ALL)
    expect(caps.source).toBe('catalog')
  })

  it('gives haiku no thinking and no reasoning levels', () => {
    const caps = resolveModelCapabilities(undefined, 'claude-haiku-4-5')
    expect(caps.thinking).toBe(false)
    expect(caps.reasoning).toEqual({ efforts: [] })
    expect(caps.fastMode).toBe(false)
  })

  it('falls back to the fail-soft default for an unknown route', () => {
    const caps = resolveModelCapabilities(undefined, 'tongyi/qwen4-max')
    expect(caps).toEqual({ thinking: false, reasoning: { efforts: [] }, effort: [], fastMode: false, source: 'default' })
    expect(caps.reasoning).toEqual(DEFAULT_MODEL_CAPABILITIES.reasoning)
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
    expect(caps.fastMode).toBe(false)
    expect(caps.thinking).toBe(true)
    expect(caps.reasoning.defaultEffort).toBe('high')
    expect(caps.source).toBe('declared')
  })

  it('honours an explicit false opt-out', () => {
    const caps = resolveModelCapabilities(
      { modelCapabilities: { 'claude-opus-4-8': { thinking: false, reasoningEfforts: false } } },
      'claude-opus-4-8',
    )
    expect(caps.thinking).toBe(false)
    expect(caps.reasoning).toEqual({ efforts: [] })
    expect(caps.effort).toEqual([])
    expect(caps.fastMode).toBe(true)
  })

  it('resolves a declared reasoningEfforts dict with opaque ids, order and wire values', () => {
    const caps = resolveModelCapabilities(
      {
        modelCapabilities: {
          'gw/model-x': {
            reasoningEfforts: { minimal: 'minimal', low: 'low', high: 'high', max: 'ultra' },
          },
        },
      },
      'gw/model-x',
    )
    expect(caps.reasoning).toEqual({
      efforts: [
        { id: 'minimal', name: 'Minimal', wire: 'minimal' },
        { id: 'low', name: 'Low', wire: 'low' },
        { id: 'high', name: 'High', wire: 'high' },
        { id: 'max', name: 'Max', wire: 'ultra' },
      ],
    })
    expect(caps.reasoning.defaultEffort).toBeUndefined()
  })

  it('accepts off with a null/blank wire as "send no effort field"', () => {
    const caps = resolveModelCapabilities(
      { modelCapabilities: { 'gw/deepseek': { reasoningEfforts: { off: null, low: 'low', high: 'high', max: 'max' } } } },
      'gw/deepseek',
    )
    expect(caps.reasoning.efforts).toEqual([
      { id: 'off', name: 'Off', wire: null },
      { id: 'low', name: 'Low', wire: 'low' },
      { id: 'high', name: 'High', wire: 'high' },
      { id: 'max', name: 'Max', wire: 'max' },
    ])
    expect(resolveEffortWire(caps.reasoning, 'off')).toBeUndefined()

    const blank = resolveModelCapabilities(
      { modelCapabilities: { 'gw/blank': { reasoningEfforts: { off: '', low: 'low' } } } },
      'gw/blank',
    )
    expect(blank.reasoning.efforts[0]).toEqual({ id: 'off', name: 'Off', wire: null })
  })

  it('keeps a declared default that is offered and drops an inherited default excluded by the subset', () => {
    const declared = resolveModelCapabilities(
      { modelCapabilities: { 'gw/model-x': { reasoningEfforts: { low: 'low', high: 'high' }, defaultEffort: 'low' } } },
      'gw/model-x',
    )
    expect(declared.reasoning.defaultEffort).toBe('low')

    const narrowed = resolveModelCapabilities(
      { modelCapabilities: { 'claude-opus-4-8': { reasoningEfforts: { low: 'low', max: 'max' } } } },
      'claude-opus-4-8',
    )
    expect(narrowed.reasoning.defaultEffort).toBeUndefined()

    const unofferedDeclared = resolveModelCapabilities(
      { modelCapabilities: { 'claude-opus-4-8': { reasoningEfforts: { low: 'low', high: 'high' }, defaultEffort: 'max' } } },
      'claude-opus-4-8',
    )
    expect(unofferedDeclared.reasoning.defaultEffort).toBe('high')
  })

  it('normalizes a legacy effort array into declaration-order identity levels without duplicates', () => {
    const caps = resolveModelCapabilities(
      { modelCapabilities: { 'gw/legacy': { effort: ['max', 'low', 'low'] } } },
      'gw/legacy',
    )
    expect(caps.reasoning.efforts).toEqual([
      { id: 'max', name: 'Max', wire: 'max' },
      { id: 'low', name: 'Low', wire: 'low' },
    ])
  })

  it('treats a legacy empty effort array as no levels', () => {
    const caps = resolveModelCapabilities(
      { modelCapabilities: { 'claude-opus-4-8': { effort: [] } } },
      'claude-opus-4-8',
    )
    expect(caps.reasoning.efforts).toEqual([])
    expect(caps.reasoning.defaultEffort).toBeUndefined()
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

  it('treats an empty model as the route default', () => {
    expect(resolveModelCapabilities(undefined, '').source).toBe('default')
    expect(resolveModelCapabilities(undefined, undefined).source).toBe('default')
  })

  it('returns frozen arrays that cannot poison the shared catalog/default', () => {
    const first = resolveModelCapabilities(undefined, 'claude-opus-4-8')
    expect(Object.isFrozen(first.effort)).toBe(true)
    expect(Object.isFrozen(first.reasoning.efforts)).toBe(true)
    expect(DEFAULT_MODEL_CAPABILITIES.effort).toEqual([])
    expect(DEFAULT_MODEL_CAPABILITIES.reasoning.efforts).toEqual([])
  })
})

describe('reasoningEffortName / isValidEffortId', () => {
  it('keeps canonical capitalization and capitalizes custom ids', () => {
    expect(CANONICAL_EFFORT_IDS.map(reasoningEffortName)).toEqual(['Low', 'Medium', 'High', 'XHigh', 'Max'])
    expect(reasoningEffortName('off')).toBe('Off')
    expect(reasoningEffortName('minimal')).toBe('Minimal')
    expect(reasoningEffortName('turbo-2')).toBe('Turbo-2')
  })

  it('validates opaque ids without a fixed vocabulary', () => {
    for (const id of ['off', 'minimal', 'turbo', 'gpt-5.high', 'x_1']) expect(isValidEffortId(id)).toBe(true)
    for (const id of ['', ' has space', 'bad/id', '-lead', 'a'.repeat(33), 42, null]) expect(isValidEffortId(id)).toBe(false)
  })
})

describe('resolveEffortWire', () => {
  const reasoning = {
    efforts: [
      { id: 'off', name: 'Off', wire: null },
      { id: 'low', name: 'Low', wire: 'lo' },
      { id: 'max', name: 'Max', wire: 'ultra' },
    ],
    defaultEffort: 'low',
  }

  it('returns the requested level wire when offered', () => {
    expect(resolveEffortWire(reasoning, 'max')).toBe('ultra')
    expect(resolveEffortWire(reasoning, 'low')).toBe('lo')
    expect(resolveEffortWire(reasoning, 'off')).toBeUndefined()
  })

  it('uses the default when no level is requested or the requested one is not offered', () => {
    expect(resolveEffortWire(reasoning, undefined)).toBe('lo')
    expect(resolveEffortWire(reasoning, 'high')).toBe('lo')
  })

  it('returns undefined when there are no levels or no default', () => {
    expect(resolveEffortWire({ efforts: [] }, undefined)).toBeUndefined()
    expect(resolveEffortWire({ efforts: reasoning.efforts }, undefined)).toBeUndefined()
    expect(resolveEffortWire({ efforts: reasoning.efforts }, 'high')).toBeUndefined()
  })

  it('does not alias an unsupported request to another offered level', () => {
    expect(resolveEffortWire({ efforts: [{ id: 'max', name: 'Max', wire: 'ultra' }] }, 'low')).toBeUndefined()
  })
})

describe('normalizeModelCapabilityDeclaration', () => {
  it('canonicalizes legacy arrays, opaque ids, blank/trimmed wires and drops unknown fields', () => {
    expect(normalizeModelCapabilityDeclaration({
      thinking: true,
      work: 'ignored',
      reasoningEfforts: { minimal: ' minimal ', off: '', max: null },
      defaultEffort: 'minimal',
    })).toEqual({
      thinking: true,
      reasoningEfforts: { minimal: 'minimal', off: null, max: null },
      defaultEffort: 'minimal',
    })
    expect(normalizeModelCapabilityDeclaration({ effort: ['max', 'low', 'max'] })).toEqual({
      reasoningEfforts: { max: 'max', low: 'low' },
    })
    expect(normalizeModelCapabilityDeclaration({ effort: [] })).toEqual({ reasoningEfforts: false })
    expect(normalizeReasoningWireValue('   ')).toBeUndefined()
    expect(normalizeReasoningWireValue(' ultra ')).toBe('ultra')
  })
})

describe('declarationIssues', () => {
  it('accepts every well-formed shape, including opaque ids, off/null wires and legacy arrays', () => {
    expect(declarationIssues('vendor/a', {})).toEqual([])
    expect(declarationIssues('vendor/a', { thinking: true })).toEqual([])
    expect(declarationIssues('vendor/a', { thinking: false, fastMode: true })).toEqual([])
    expect(declarationIssues('vendor/a', { effort: [] })).toEqual([])
    expect(declarationIssues('vendor/a', { effort: ['low', 'max'] })).toEqual([])
    expect(declarationIssues('vendor/a', { reasoningEfforts: false })).toEqual([])
    expect(declarationIssues('vendor/a', { reasoningEfforts: { off: null, low: 'low', max: 'ultra' } })).toEqual([])
    expect(declarationIssues('vendor/a', { reasoningEfforts: { minimal: 'minimal', turbo: 'turbo' } })).toEqual([])
    expect(declarationIssues('vendor/a', { reasoningEfforts: { low: 'low' }, defaultEffort: 'low' })).toEqual([])
    expect(declarationIssues('vendor/a', { reasoningEfforts: { off: '', low: 'low' }, defaultEffort: 'off' })).toEqual([])
    expect(declarationIssues('claude-opus-4-8', { defaultEffort: 'high' })).toEqual([])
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
    expect(declarationIssues('vendor/a', { effort: ['low', 'bad id'] }))
      .toEqual([{ model: 'vendor/a', field: 'effort', reason: 'invalid-effort', detail: 'bad id' }])
  })

  it('refuses malformed reasoningEfforts and defaultEffort declarations', () => {
    expect(declarationIssues('vendor/a', { effort: ['low'], reasoningEfforts: { low: 'low' } }))
      .toEqual([{ model: 'vendor/a', field: 'reasoningEfforts', reason: 'effort-conflict' }])
    expect(declarationIssues('vendor/a', { reasoningEfforts: 'high' }))
      .toEqual([{ model: 'vendor/a', field: 'reasoningEfforts', reason: 'reasoning-efforts-not-object' }])
    expect(declarationIssues('vendor/a', { reasoningEfforts: null }))
      .toEqual([{ model: 'vendor/a', field: 'reasoningEfforts', reason: 'reasoning-efforts-not-object' }])
    expect(declarationIssues('vendor/a', { reasoningEfforts: {} }))
      .toEqual([{ model: 'vendor/a', field: 'reasoningEfforts', reason: 'reasoning-efforts-empty' }])
    expect(declarationIssues('vendor/a', { reasoningEfforts: { 'bad id': 'fast' } }))
      .toEqual([{ model: 'vendor/a', field: 'reasoningEfforts', reason: 'invalid-reasoning-level', detail: 'bad id' }])
    expect(declarationIssues('vendor/a', { reasoningEfforts: { low: 1 } }))
      .toEqual([{ model: 'vendor/a', field: 'reasoningEfforts', reason: 'invalid-reasoning-wire', detail: 'low' }])
    expect(declarationIssues('vendor/a', { reasoningEfforts: { low: '   ' } }))
      .toEqual([{ model: 'vendor/a', field: 'reasoningEfforts', reason: 'invalid-reasoning-wire', detail: 'low' }])
    expect(declarationIssues('vendor/a', { defaultEffort: 'bad id' }))
      .toEqual([{ model: 'vendor/a', field: 'defaultEffort', reason: 'default-effort-invalid', detail: 'bad id' }])
    expect(declarationIssues('vendor/a', { reasoningEfforts: { low: 'low' }, defaultEffort: 'high' }))
      .toEqual([{ model: 'vendor/a', field: 'defaultEffort', reason: 'default-effort-not-offered', detail: 'high' }])
    expect(declarationIssues('vendor/a', { reasoningEfforts: false, defaultEffort: 'low' }))
      .toEqual([{ model: 'vendor/a', field: 'defaultEffort', reason: 'default-effort-not-offered', detail: 'low' }])
  })

  it('never reports more than the first broken field of an entry', () => {
    const issues = declarationIssues('vendor/a', { thinking: 'yes', fastMode: 'no', effort: ['bad id'] })
    expect(issues).toHaveLength(1)
    expect(issues[0]!.field).toBe('thinking')
  })
})

describe('sameCapabilities', () => {
  it('ignores which tier answered — declared equals inherited on the wire', () => {
    const declared = resolveModelCapabilities(
      {
        modelCapabilities: {
          'claude-opus-4-8': {
            thinking: true,
            reasoningEfforts: Object.fromEntries(ALL.map((level) => [level, level])),
            defaultEffort: 'high',
            fastMode: true,
          },
        },
      },
      'claude-opus-4-8',
    )
    const inherited = resolveModelCapabilities(undefined, 'claude-opus-4-8')
    expect(declared.source).toBe('declared')
    expect(inherited.source).toBe('catalog')
    expect(sameCapabilities(declared, inherited)).toBe(true)
  })

  it('compares the reasoning ladder and defaults element-wise', () => {
    const base = resolveModelCapabilities(undefined, 'claude-opus-4-8')
    expect(sameCapabilities(base, { ...base, reasoning: { ...base.reasoning, efforts: [...base.reasoning.efforts] } })).toBe(true)
    expect(sameCapabilities(base, { ...base, reasoning: { ...base.reasoning, defaultEffort: 'max' } })).toBe(false)
    expect(sameCapabilities(base, {
      ...base,
      reasoning: { ...base.reasoning, efforts: base.reasoning.efforts.map((e) => e.id === 'max' ? { ...e, wire: 'ultra' } : e) },
    })).toBe(false)
    expect(sameCapabilities(base, {
      ...base,
      reasoning: { ...base.reasoning, efforts: base.reasoning.efforts.map((e) => e.id === 'max' ? { ...e, name: 'Turbo' } : e) },
    })).toBe(false)
    expect(sameCapabilities(base, { ...base, reasoning: { ...base.reasoning, efforts: base.reasoning.efforts.slice(0, 2) } })).toBe(false)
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
    expect(Object.keys(SHIPPED_MODEL_CAPABILITIES['anthropic/claude-sonnet-4-20250514']?.reasoningEfforts ?? {}))
      .toEqual(SONNET)
  })

  it('declares fast mode only on the eligible families', () => {
    for (const [model, decl] of Object.entries(SHIPPED_MODEL_CAPABILITIES)) {
      if (decl.fastMode === true) expect(model).toMatch(/opus-(4-8|5)/)
    }
  })
})
