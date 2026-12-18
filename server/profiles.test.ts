import { describe, expect, it, vi } from 'vitest'
import type { ProviderProfile } from './config.js'
import {
  coerceModelCapabilities, coerceModelMaxOutputTokens, coerceProfileEntries,
  coerceProfileMaxOutputTokens, coerceProfiles, contextWindowsForModelList,
  declarationsForModelList, describeModelCapabilities, findProfile, maskToken,
  modelMaxOutputTokensForModelList, normalizeModelList, profileDefaultModel,
  profileFromLegacyFields, resolveActiveProfile, sameContextWindowMaps,
  sameDeclarationMaps, sameModelMaxOutputTokenMaps,
} from './profiles.js'

// coerceProfileEntries warns (never throws) on operator-facing config
// problems; capture the logger so those warnings are assertable.
const logWarn = vi.hoisted(() => vi.fn())
vi.mock('./log.js', () => ({
  createLogger: () => ({ error: vi.fn(), warn: logWarn, info: vi.fn(), debug: vi.fn(), trace: vi.fn() }),
}))

const FALLBACK: ProviderProfile = {
  id: 'default', name: 'Default', authToken: '',
  baseUrl: 'https://api.anthropic.com',
  modelList: ['anthropic/claude-sonnet-4-20250514'],
  // Deliberately NOT '' even though the real DEFAULT_PROFILE is: the test
  // below asserts that a missing field is filled FROM this fallback, which
  // '' vs '' cannot distinguish. The shipped value is locked separately by
  // the DEFAULT_PROFILE contract test.
  recapModel: 'fb/recap',
}
const P = (id: string, modelList: string[] = ['a/' + id]): ProviderProfile =>
  ({ ...FALLBACK, id, name: 'P ' + id, modelList })

describe('normalizeModelList', () => {
  // The single definition of "which model ids does this list actually have",
  // shared by the reader and every writer so the rule cannot drift.
  it('keeps the usable ids and drops blanks', () => {
    expect(normalizeModelList(['a', '', '  ', 'b'], ['fb'])).toEqual(['a', 'b'])
  })

  it('falls back when nothing usable survives — including an all-blank list', () => {
    expect(normalizeModelList(['', '   '], ['fb'])).toEqual(['fb'])
    expect(normalizeModelList([], ['fb'])).toEqual(['fb'])
    expect(normalizeModelList(undefined, ['fb'])).toEqual(['fb'])
    expect(normalizeModelList('nope', ['fb'])).toEqual(['fb'])
  })

  it('trims the ids it keeps', () => {
    // Every sibling field (id, name, baseUrl, authToken, recap/commit) is
    // trimmed. A space-padded model id would be stored, become defaultModel, and
    // spawn sessions with it — a gateway error the user cannot see the cause of.
    expect(normalizeModelList([' a ', 'b'], ['fb'])).toEqual(['a', 'b'])
  })

  it('returns a mutable copy of the fallback, not the fallback itself', () => {
    const fb = ['fb']
    const out = normalizeModelList(undefined, fb)
    out.push('x')
    expect(fb).toEqual(['fb'])
  })
})

describe('coerceProfileEntries', () => {
  // The raw index is what lets a WRITER reach the same entry the reader
  // resolves. It has to survive coercion exactly: malformed entries dropped,
  // ids trimmed, duplicate ids resolved last-wins.
  const raw = (id: unknown, name: unknown) => ({ id, name })

  it('reports the raw index of each surviving entry', () => {
    const entries = coerceProfileEntries([raw('a', 'A'), { garbage: true }, raw('b', 'B')], FALLBACK)
    expect(entries.map((e) => [e.profile.id, e.index])).toEqual([['a', 0], ['b', 2]])
  })

  it('keeps reserved-id entries and warns once per id per process, not per coercion', () => {
    // Only a hand-edited config.json can produce id 'blank' / 'active'
    // (generated ids are 'default' / 'p_*'). The entry must SURVIVE coercion —
    // dropping it would delete the user's profile — but on POST /profiles the
    // template keyword wins over the id, so the operator needs a warning.
    // coerceProfileEntries also runs per PUT /profiles/:id (index resolution),
    // so the warn is deduped per id per process; counts are asserted
    // RELATIVELY (before vs after repeated coercion) because the module-level
    // dedupe set is shared across this file's tests.
    const reservedWarns = () => logWarn.mock.calls.filter((c) => /reserved/.test(String(c[0]))).length
    logWarn.mockClear()
    const raws = [raw('blank', 'Blank'), raw('active', 'Active')]
    const entries = coerceProfileEntries(raws, FALLBACK)
    expect(entries.map((e) => e.profile.id)).toEqual(['blank', 'active'])
    const afterFirst = reservedWarns()
    expect([0, 2]).toContain(afterFirst) // both ids fresh → 2; pre-warmed → 0
    coerceProfileEntries(raws, FALLBACK)
    coerceProfileEntries(raws, FALLBACK)
    expect(reservedWarns()).toBe(afterFirst)
  })

  it('reports the LAST index for a duplicate id, matching the dedup', () => {
    const entries = coerceProfileEntries([raw('dup', 'First'), raw('dup', 'Second')], FALLBACK)
    expect(entries).toHaveLength(1)
    expect(entries[0].index).toBe(1)
    expect(entries[0].profile.name).toBe('Second')
  })

  it('trims the id on the profile but keeps the untrimmed raw index', () => {
    const entries = coerceProfileEntries([raw('a', 'A'), raw(' p ', 'P')], FALLBACK)
    expect(entries[1].index).toBe(1)
    expect(entries[1].profile.id).toBe('p')
  })

  it('coerces to the spelled-out expected profiles', () => {
    // Asserted against a concrete expectation, NOT against coerceProfileEntries:
    // coerceProfiles IS `coerceProfileEntries(...).map(e => e.profile)`, so
    // comparing the two would pass for any coercion result at all — including a
    // wrong one. Duplicate id → LAST wins; padded id → trimmed; malformed dropped.
    const input = [raw('a', 'A'), { garbage: true }, raw('p', 'P'), raw('a', 'A2')]
    const expected = [
      { ...FALLBACK, id: 'a', name: 'A2' },
      { ...FALLBACK, id: 'p', name: 'P' },
    ]
    expect(coerceProfiles(input, FALLBACK)).toEqual(expected)
    expect(coerceProfileEntries(input, FALLBACK).map((e) => e.profile)).toEqual(expected)
  })

  it('falls back to the fallback list for an all-blank stored modelList', () => {
    // [''] has length > 0 but no usable id — deciding on the raw length would
    // coerce to [], and `modelList: []` reads as "unset" downstream
    // (defaultModel becomes '').
    const entries = coerceProfileEntries([{ id: 'a', name: 'A', modelList: ['', '  '] }], FALLBACK)
    expect(entries[0].profile.modelList).toEqual(FALLBACK.modelList)
  })

  it('returns nothing for a non-array', () => {
    expect(coerceProfileEntries(undefined, FALLBACK)).toEqual([])
  })
})

describe('resolveActiveProfile', () => {
  it('returns the active profile by id', () => {
    const profiles = [P('one'), P('two')]
    expect(resolveActiveProfile(profiles, 'two', FALLBACK).id).toBe('two')
  })
  it('falls back to profiles[0] on a dangling activeProfileId', () => {
    expect(resolveActiveProfile([P('one')], 'missing', FALLBACK).id).toBe('one')
  })
  it('falls back to the synthetic profile when profiles is empty', () => {
    expect(resolveActiveProfile([], 'default', FALLBACK)).toBe(FALLBACK)
  })
})

describe('findProfile / profileDefaultModel', () => {
  it('finds by id and returns undefined when absent', () => {
    const profiles = [P('one')]
    expect(findProfile(profiles, 'one')?.id).toBe('one')
    expect(findProfile(profiles, 'nope')).toBeUndefined()
    expect(findProfile(profiles, undefined)).toBeUndefined()
  })
  it('profileDefaultModel is modelList[0] or empty', () => {
    expect(profileDefaultModel(P('one'))).toBe('a/one')
    expect(profileDefaultModel({ ...P('one'), modelList: [] })).toBe('')
  })
})

describe('coerceProfiles', () => {
  it('DEFAULT_PROFILE leaves the auxiliary model unset (empty = session model)', async () => {
    // Contract lock: the real fallback must stay empty. When it held a
    // hardcoded id ('claude-haiku-4-5-20251001'), every profile with an
    // unset recapModel silently inherited it and a third-party gateway
    // answered 401 for a model it has no provider for.
    const { DEFAULT_PROFILE } = await import('./config.js')
    expect(DEFAULT_PROFILE.recapModel).toBe('')
  })

  it('drops malformed entries and keeps the last duplicate id', () => {
    const raw = [
      { id: '', name: 'x' },                          // dropped: blank id
      'nope',                                          // dropped: not an object
      { id: 'dup', name: 'first', modelList: ['m1'] },
      { id: 'dup', name: 'second', modelList: ['m2'] }, // last wins
    ]
    const out = coerceProfiles(raw, FALLBACK)
    expect(out.map((p) => p.id)).toEqual(['dup'])
    expect(out[0].name).toBe('second')
    expect(out[0].modelList).toEqual(['m2'])
  })
  it('fills missing fields from the fallback and trims baseUrl', () => {
    const out = coerceProfiles([{ id: 'x', name: 'X', baseUrl: 'https://gw.example.com/' }], FALLBACK)
    expect(out[0].baseUrl).toBe('https://gw.example.com')
    expect(out[0].modelList).toEqual(FALLBACK.modelList)
    expect(out[0].recapModel).toBe(FALLBACK.recapModel)
    expect(out[0].authToken).toBe('')
  })
  it('trims a whitespace-padded authToken', () => {
    const out = coerceProfiles([{ id: 'x', name: 'X', authToken: '  sk-ant-abc  ' }], FALLBACK)
    expect(out[0].authToken).toBe('sk-ant-abc')
  })
})

describe('model context window overrides', () => {
  it('keeps only positive safe integer values keyed by non-empty model ids', () => {
    const [profile] = coerceProfiles([{
      id: 'a',
      name: 'A',
      modelContextWindows: {
        'vendor/a': 1_000_000,
        'vendor/b': 128_000,
        string: '128000',
        zero: 0,
        negative: -1,
        fraction: 1.5,
        nan: NaN,
        unsafe: Number.MAX_SAFE_INTEGER + 1,
        '': 200_000,
      },
    }], FALLBACK)

    expect(profile.modelContextWindows).toEqual({ 'vendor/a': 1_000_000, 'vendor/b': 128_000 })
    expect(Object.isFrozen(profile.modelContextWindows)).toBe(true)
  })

  it('does not inherit overrides from the fallback or another profile', () => {
    const fallback = { ...FALLBACK, modelContextWindows: { 'vendor/fallback': 64_000 } }
    const profiles = coerceProfiles([
      { id: 'a', name: 'A', modelContextWindows: { 'vendor/a': 1_000_000 } },
      { id: 'b', name: 'B' },
    ], fallback)

    expect(profiles[0].modelContextWindows).toEqual({ 'vendor/a': 1_000_000 })
    expect(profiles[1].modelContextWindows).toBeUndefined()
  })

  it('rejects non-object maps and maps with no valid entries', () => {
    for (const modelContextWindows of [null, [], 'nope', {}, { bad: '1000' }]) {
      const [profile] = coerceProfiles([{ id: 'a', name: 'A', modelContextWindows }], FALLBACK)
      expect(profile.modelContextWindows).toBeUndefined()
    }
  })
})

describe('profileFromLegacyFields', () => {
  it('maps full legacy fields into a default profile', () => {
    const p = profileFromLegacyFields(
      {
        authToken: 'tok', baseUrl: 'https://gw/', modelList: ['m'], recapModel: 'r',
        modelContextWindows: { 'vendor/a': 1_000_000 },
      },
      FALLBACK,
    )
    expect(p.id).toBe('default')
    expect(p.authToken).toBe('tok')
    expect(p.baseUrl).toBe('https://gw')
    expect(p.modelList).toEqual(['m'])
    expect(p.recapModel).toBe('r')
    expect(p.modelContextWindows).toEqual({ 'vendor/a': 1_000_000 })
  })
  it('fills missing fields from the fallback', () => {
    const p = profileFromLegacyFields({}, FALLBACK)
    expect(p.modelList).toEqual(FALLBACK.modelList)
    expect(p.authToken).toBe('')
  })
  it('trims a whitespace-padded authToken', () => {
    const p = profileFromLegacyFields({ authToken: '  sk-ant-abc  ' }, FALLBACK)
    expect(p.authToken).toBe('sk-ant-abc')
  })
})

describe('maskToken', () => {
  it('masks with last-4 suffix and returns undefined for blank', () => {
    expect(maskToken('sk-ant-abcdef')).toBe('****cdef')
    expect(maskToken('')).toBeUndefined()
    expect(maskToken(undefined)).toBeUndefined()
  })
})

describe('describeModelCapabilities', () => {
  it('freezes the well-formed entries and reports every refusal by field', () => {
    const { value, issues } = describeModelCapabilities({
      // Duplicate levels collapse: the stored union is what the wire can send.
      'ok-model': { thinking: true, effort: ['low', 'low', 'max'], fastMode: false },
      typo: { thinkingg: true },
      'bad-thinking': { thinking: 'yes' },
      'bad-fast': { fastMode: 1 },
      'bad-effort-type': { effort: 'high' },
      'bad-level': { effort: ['medium', 'bad id'] },
      '': { thinking: true },
      'not-object': 'nope',
    })

    expect(Object.keys(value ?? {})).toEqual(['ok-model'])
    expect(value?.['ok-model']).toEqual({ thinking: true, reasoningEfforts: { low: 'low', max: 'max' }, fastMode: false })
    expect(value?.['ok-model'].effort).toBeUndefined()
    expect(Object.isFrozen(value)).toBe(true)
    expect(Object.isFrozen(value?.['ok-model'])).toBe(true)

    expect(issues).toEqual([
      { model: 'typo', reason: 'unknown-field', detail: 'thinkingg' },
      { model: 'bad-thinking', field: 'thinking', reason: 'thinking-not-boolean' },
      { model: 'bad-fast', field: 'fastMode', reason: 'fastMode-not-boolean' },
      { model: 'bad-effort-type', field: 'effort', reason: 'effort-not-array' },
      { model: 'bad-level', field: 'effort', reason: 'invalid-effort', detail: 'bad id' },
      { model: '', reason: 'empty-model-id' },
      { model: 'not-object', reason: 'not-an-object' },
    ])
  })

  it('normalizes legacy effort arrays and keeps opaque reasoningEfforts fields', () => {
    const legacy = describeModelCapabilities({ m: { effort: ['high', 'low'] } })
    expect(legacy.issues).toEqual([])
    expect(legacy.value).toEqual({ m: { reasoningEfforts: { high: 'high', low: 'low' } } })
    const empty = describeModelCapabilities({ m: { effort: [] } })
    expect(empty.value).toEqual({ m: { reasoningEfforts: false } })
    const canonical = describeModelCapabilities({
      m: { reasoningEfforts: { minimal: 'minimal', max: 'ultra', off: null }, defaultEffort: 'max' },
    })
    expect(canonical.issues).toEqual([])
    expect(canonical.value).toEqual({
      m: { reasoningEfforts: { minimal: 'minimal', max: 'ultra', off: null }, defaultEffort: 'max' },
    })
    expect(Object.isFrozen(canonical.value?.m.reasoningEfforts)).toBe(true)
    expect(describeModelCapabilities({ m: { reasoningEfforts: { off: '' } } }).value)
      .toEqual({ m: { reasoningEfforts: { off: null } } })
    expect(describeModelCapabilities({ m: { reasoningEfforts: {}, defaultEffort: 'low' } }).issues)
      .toEqual([{ model: 'm', field: 'reasoningEfforts', reason: 'reasoning-efforts-empty' }])
    expect(describeModelCapabilities({ m: { reasoningEfforts: { low: 'low' }, defaultEffort: 'bad id' } }).issues)
      .toEqual([{ model: 'm', field: 'defaultEffort', reason: 'default-effort-invalid', detail: 'bad id' }])
    expect(describeModelCapabilities({ m: { reasoningEfforts: { low: 'low' }, defaultEffort: 'high' } }).issues)
      .toEqual([{ model: 'm', field: 'defaultEffort', reason: 'default-effort-not-offered', detail: 'high' }])
    expect(describeModelCapabilities({ m: { work: ['low'], reasoningEfforts: { low: 'low' } } }).issues)
      .toEqual([{ model: 'm', reason: 'unknown-field', detail: 'work' }])
    expect(describeModelCapabilities({ m: { effort: ['low'], reasoningEfforts: { low: 'low' } } }).issues)
      .toEqual([{ model: 'm', field: 'reasoningEfforts', reason: 'effort-conflict' }])
    expect(describeModelCapabilities({ m: { reasoningEfforts: { low: '   ' } } }).issues)
      .toEqual([{ model: 'm', field: 'reasoningEfforts', reason: 'invalid-reasoning-wire', detail: 'low' }])
  })

  it('reads a non-object as no declarations at all', () => {
    for (const raw of [null, undefined, [], 'nope', 42]) {
      expect(describeModelCapabilities(raw)).toEqual({ value: undefined, issues: [] })
    }
  })

  it('keeps an empty declaration object — "declared, everything inherited" is a legal state', () => {
    const { value, issues } = describeModelCapabilities({ m: {} })
    expect(issues).toEqual([])
    expect(value).toEqual({ m: {} })
  })

  it('agrees with coerceModelCapabilities, which still warns on the load path', () => {
    const raw = { good: { thinking: true }, typo: { thinkingg: true } }
    const described = describeModelCapabilities(raw)
    logWarn.mockClear()
    const coerced = coerceModelCapabilities(raw)
    expect(coerced).toEqual(described.value)
    expect(logWarn).toHaveBeenCalledTimes(described.issues.length)
    expect(logWarn).toHaveBeenCalledWith(
      'dropping model capability declaration for typo: unknown field(s) thinkingg',
    )
  })
})

describe('sameDeclarationMaps', () => {
  it('treats legacy arrays and canonical maps as the same declaration', () => {
    expect(sameDeclarationMaps(
      { m: { effort: ['high', 'low'] } },
      { m: { reasoningEfforts: { high: 'high', low: 'low' } } },
    )).toBe(true)
  })

  it('detects wire, default, order and arbitrary-id changes', () => {
    const base = {
      m: { reasoningEfforts: { minimal: 'minimal', max: 'ultra' }, defaultEffort: 'max' } as const,
    }
    expect(sameDeclarationMaps(base, {
      m: { reasoningEfforts: { minimal: 'minimal', max: 'max' }, defaultEffort: 'max' },
    })).toBe(false)
    expect(sameDeclarationMaps(base, {
      m: { reasoningEfforts: { minimal: 'minimal', max: 'ultra' }, defaultEffort: 'minimal' },
    })).toBe(false)
    expect(sameDeclarationMaps(base, {
      m: { reasoningEfforts: { max: 'ultra', minimal: 'minimal' }, defaultEffort: 'max' },
    })).toBe(false)
    expect(sameDeclarationMaps(base, {
      m: { reasoningEfforts: { off: null } },
    })).toBe(false)
  })

  it('treats blank and null wires as the same declaration', () => {
    expect(sameDeclarationMaps(
      { m: { reasoningEfforts: { off: '' } } },
      { m: { reasoningEfforts: { off: null } } },
    )).toBe(true)
  })
})

describe('declarationsForModelList', () => {
  const caps = {
    'm1': { thinking: true },
    'm2': { reasoningEfforts: { low: 'low' } as const },
    ghost: { fastMode: true },
  }

  it('keeps only the ids the profile serves, in list order', () => {
    expect(declarationsForModelList(caps, ['m2', 'm1'])).toEqual({
      m2: { reasoningEfforts: { low: 'low' } },
      m1: { thinking: true },
    })
  })
  it('drops the field entirely when nothing survives', () => {
    expect(declarationsForModelList(caps, ['other'])).toBeUndefined()
    expect(declarationsForModelList(undefined, ['m1'])).toBeUndefined()
  })
  it('is frozen like the reader-side coercion', () => {
    const kept = declarationsForModelList(caps, ['m1'])
    expect(Object.isFrozen(kept)).toBe(true)
  })
})

describe('contextWindowsForModelList', () => {
  const windows = { m1: 1_000_000, m2: 128_000, ghost: 64_000 }

  it('keeps only the ids the profile serves, in list order', () => {
    expect(contextWindowsForModelList(windows, ['m2', 'm1'])).toEqual({
      m2: 128_000,
      m1: 1_000_000,
    })
  })
  it('drops the field entirely when nothing survives', () => {
    expect(contextWindowsForModelList(windows, ['other'])).toBeUndefined()
    expect(contextWindowsForModelList(undefined, ['m1'])).toBeUndefined()
  })
  it('is frozen like the reader-side coercion', () => {
    expect(Object.isFrozen(contextWindowsForModelList(windows, ['m1']))).toBe(true)
  })
})

describe('sameContextWindowMaps', () => {
  it('treats empty and absent as the same "no overrides" state', () => {
    expect(sameContextWindowMaps(undefined, undefined)).toBe(true)
    expect(sameContextWindowMaps({}, undefined)).toBe(true)
  })
  it('compares keys and token counts', () => {
    expect(sameContextWindowMaps({ m1: 1_000_000 }, { m1: 1_000_000 })).toBe(true)
    expect(sameContextWindowMaps({ m1: 1_000_000 }, { m1: 128_000 })).toBe(false)
    expect(sameContextWindowMaps({ m1: 1_000_000 }, { m2: 1_000_000 })).toBe(false)
    expect(sameContextWindowMaps({ m1: 1_000_000 }, undefined)).toBe(false)
  })
})

describe('model output caps', () => {
  it('coerces the profile ceiling and the exact-model map on load', () => {
    const [profile] = coerceProfiles([{
      id: 'a',
      name: 'A',
      maxOutputTokens: 96_000,
      modelMaxOutputTokens: {
        'vendor/a': 200_000,
        string: '128000',
        zero: 0,
        negative: -1,
        fraction: 1.5,
        '': 100_000,
      },
    }], FALLBACK)

    expect(profile.maxOutputTokens).toBe(96_000)
    expect(profile.modelMaxOutputTokens).toEqual({ 'vendor/a': 200_000 })
    expect(Object.isFrozen(profile.modelMaxOutputTokens)).toBe(true)
  })

  it('treats 0/absent as inherit and drops invalid ceilings', () => {
    for (const maxOutputTokens of [0, undefined, null]) {
      const [profile] = coerceProfiles([{ id: 'a', name: 'A', maxOutputTokens }], FALLBACK)
      expect(profile.maxOutputTokens).toBeUndefined()
    }
    for (const maxOutputTokens of [-1, 1.5, '96000', Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const [profile] = coerceProfiles([{ id: 'a', name: 'A', maxOutputTokens }], FALLBACK)
      expect(profile.maxOutputTokens).toBeUndefined()
    }
  })

  it('drops the whole map when no entry is valid', () => {
    for (const modelMaxOutputTokens of [null, [], 'nope', {}, { bad: 0 }, { bad: '1M' }]) {
      const [profile] = coerceProfiles([{ id: 'a', name: 'A', modelMaxOutputTokens }], FALLBACK)
      expect(profile.modelMaxOutputTokens).toBeUndefined()
    }
  })

  it('exposes the two coercers directly', () => {
    expect(coerceProfileMaxOutputTokens(96_000)).toBe(96_000)
    expect(coerceProfileMaxOutputTokens(0)).toBeUndefined()
    expect(coerceModelMaxOutputTokens({ m: 64_000, bad: -1 })).toEqual({ m: 64_000 })
    expect(coerceModelMaxOutputTokens({})).toBeUndefined()
  })

  it('copies only the served ids for a template and compares as a numeric map', () => {
    const caps = { m1: 200_000, m2: 64_000, ghost: 32_000 }
    expect(modelMaxOutputTokensForModelList(caps, ['m2', 'm1'])).toEqual({ m2: 64_000, m1: 200_000 })
    expect(modelMaxOutputTokensForModelList(caps, ['other'])).toBeUndefined()
    expect(Object.isFrozen(modelMaxOutputTokensForModelList(caps, ['m1']))).toBe(true)
    expect(sameModelMaxOutputTokenMaps(undefined, undefined)).toBe(true)
    expect(sameModelMaxOutputTokenMaps({ m1: 64_000 }, { m1: 64_000 })).toBe(true)
    expect(sameModelMaxOutputTokenMaps({ m1: 64_000 }, { m1: 128_000 })).toBe(false)
  })
})

describe('profile protocol coercion', () => {
  const profile = (extra: Record<string, unknown>) => ({
    id: 'p1', name: 'P1', authToken: 'tok', baseUrl: 'https://api.openai.com/v1', modelList: ['gpt-4o'],
    recapModel: '', ...extra,
  })

  it('keeps valid protocols and leaves an absent one absent (resolves to anthropic)', () => {
    const entries = coerceProfileEntries([
      profile({ id: 'p1', protocol: 'openai-chat' }),
      profile({ id: 'p2' }),
    ], FALLBACK)
    expect(entries.find((e) => e.profile.id === 'p1')?.profile.protocol).toBe('openai-chat')
    expect(entries.find((e) => e.profile.id === 'p2')?.profile.protocol).toBeUndefined()
    expect(profileFromLegacyFields({ authToken: 'tok' }, FALLBACK).protocol).toBe('anthropic')
  })

  it('drops an invalid protocol with a warning instead of rejecting the profile', () => {
    logWarn.mockClear()
    const [entry] = coerceProfileEntries([profile({ protocol: 'grpc' })], FALLBACK)
    expect(entry.profile.id).toBe('p1')
    expect(entry.profile.protocol).toBeUndefined()
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('dropping invalid profile protocol'))
  })

  it('falls back to the protocol scaffold list when modelList is missing or blank', () => {
    const [openai] = coerceProfileEntries([profile({ protocol: 'openai-chat', modelList: [] })], FALLBACK)
    expect(openai.profile.modelList).toEqual(['gpt-4o', 'gpt-4o-mini'])
    expect(openai.profile.baseUrl).toBe('https://api.openai.com/v1')
    const [anthropic] = coerceProfileEntries([profile({ modelList: [] })], FALLBACK)
    expect(anthropic.profile.modelList).toEqual([...FALLBACK.modelList])
    const [withoutUrl] = coerceProfileEntries([profile({ protocol: 'openai-chat', baseUrl: undefined })], FALLBACK)
    expect(withoutUrl.profile.baseUrl).toBe('https://api.openai.com/v1')
  })
})
