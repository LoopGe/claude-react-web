import { describe, expect, it } from 'vitest'
import {
  resolveTeamMemberConfigPatch,
  resolveTeamMemberSpawnConfig,
  type TeamMemberAgentDefinitionLike,
  type TeamMemberConfigPatchContext,
  type TeamMemberSpawnConfigContext,
} from './team-member-config.js'
import { TeamError } from './team-service.js'
import type { TeamMemberComposition, TeamMemberConfigPatch } from '../shared/team.js'

const PROFILE = {
  modelList: ['m-cheap', 'm-strong'] as readonly string[],
  modelCapabilities: {
    'm-cheap': { reasoningEfforts: { low: 'low', high: 'high' }, defaultEffort: 'low' },
    'm-strong': { reasoningEfforts: { low: 'low', high: 'high', max: 'max' }, defaultEffort: 'high' },
  },
}

const AGENTS = new Map<string, TeamMemberAgentDefinitionLike>([
  ['reviewer', { enabled: true, model: 'm-strong', effort: 'max', permissionMode: 'default' }],
  ['strong-no-effort', { enabled: true, model: 'm-strong' }],
  ['scribe', { enabled: true }],
  ['disabled', { enabled: false }],
])

function makeCtx(overrides: Partial<TeamMemberSpawnConfigContext> = {}): TeamMemberSpawnConfigContext {
  return {
    profile: PROFILE,
    agentStore: {
      get: (name) => AGENTS.get(name),
      has: (name) => AGENTS.has(name),
    },
    lead: { model: 'm-cheap', effortLevel: 'high', permissionMode: 'auto', agent: 'scribe' },
    ...overrides,
  }
}

function resolve(input: TeamMemberComposition, ctx = makeCtx()) {
  return resolveTeamMemberSpawnConfig(input, ctx)
}

function expectInvalid(fn: () => unknown, message: string | RegExp) {
  let caught: unknown
  try {
    fn()
  } catch (err) {
    caught = err
  }
  expect(caught).toBeInstanceOf(TeamError)
  const err = caught as TeamError
  expect(err.code).toBe('TEAM_MEMBER_CONFIG_INVALID')
  expect(err.status).toBe(400)
  if (typeof message === 'string') expect(err.message).toBe(message)
  else expect(err.message).toMatch(message)
}

describe('resolveTeamMemberSpawnConfig', () => {
  it('inherits every lead setting when no composition field is passed', () => {
    const out = resolve({})
    expect(out).toEqual({
      model: 'm-cheap',
      effortLevel: 'high',
      permissionMode: 'auto',
      agent: 'scribe',
      effective: { model: 'm-cheap', effortLevel: 'high', permissionMode: 'auto' },
    })
  })

  it('accepts a model override from the profile modelList and rejects unknown ids', () => {
    const out = resolve({ model: 'm-strong' })
    expect(out.model).toBe('m-strong')
    expect(out.effective.model).toBe('m-strong')

    expectInvalid(
      () => resolve({ model: 'm-other' }),
      'model override "m-other" is not one of this session\'s available models (m-cheap, m-strong). Omit model to inherit the lead\'s model.',
    )
  })

  it('skips model-list validation when the profile declares no models', () => {
    const ctx = makeCtx({ profile: { modelList: [], modelCapabilities: PROFILE.modelCapabilities } })
    const out = resolve({ model: 'anything' }, ctx)
    expect(out.model).toBe('anything')
    expect(out.effective.model).toBe('anything')
  })

  it('rejects blank model and agent strings', () => {
    expectInvalid(() => resolve({ model: '   ' }), 'model must be a non-empty string')
    expectInvalid(() => resolve({ agent: '   ' }), 'agent must be a non-empty string')
  })

  it('drops the inherited effort when the effective model changes', () => {
    expect(resolve({ model: 'm-strong' })).toMatchObject({ effortLevel: undefined, effective: { effortLevel: undefined } })
    expect(resolve({ model: 'm-cheap' }).effortLevel).toBe('high')
    expect(resolve({ effort: null })).toMatchObject({ effortLevel: undefined, effective: { effortLevel: undefined } })
  })

  it('validates an explicit effort against the effective model', () => {
    const out = resolve({ model: 'm-strong', effort: 'max' })
    expect(out.effortLevel).toBe('max')
    expect(out.effective.effortLevel).toBe('max')

    expectInvalid(
      () => resolve({ model: 'm-cheap', effort: 'max' }),
      'model m-cheap does not offer reasoning level max',
    )
    expectInvalid(() => resolve({ model: 'm-strong', effort: 'bogus id' }), 'effort must be a valid reasoning level id')
  })

  it('uses the agent preset model (not the explicit base model) when validating effort', () => {
    // m-strong offers max; m-cheap (lead base) does not — the preset pin wins.
    const out = resolve({ agent: 'strong-no-effort', effort: 'max' })
    expect(out.agent).toBe('strong-no-effort')
    expect(out.model).toBe('m-cheap')
    expect(out.effective).toMatchObject({ model: 'm-strong', effortLevel: 'max' })
  })

  it('drops the inherited effort when an agent preset changes the effective model', () => {
    // The lead's explicit effort is inherited only while the effective model
    // stays the lead's model; a preset-pinned model change behaves like a
    // model switch and lets the target model's default apply.
    const out = resolve({ agent: 'strong-no-effort' })
    expect(out.effortLevel).toBeUndefined()
    expect(out.effective).toMatchObject({ model: 'm-strong', effortLevel: undefined })
  })

  it('applies an enabled agent preset and its pinned model/effort/permissionMode', () => {
    const out = resolve({ agent: 'reviewer' })
    expect(out.agent).toBe('reviewer')
    expect(out.effective).toEqual({ model: 'm-strong', effortLevel: 'max', permissionMode: 'default' })
  })

  it('rejects unknown or disabled agent presets', () => {
    expectInvalid(() => resolve({ agent: 'missing' }), 'agent "missing" is not defined')
    expectInvalid(() => resolve({ agent: 'disabled' }), 'agent "disabled" is disabled')
  })

  it('clears the inherited agent when agent is null', () => {
    const out = resolve({ agent: null })
    expect(out.agent).toBeUndefined()
    expect(out.effective.model).toBe('m-cheap')
  })

  it('rejects an explicit override of a field the selected preset pins', () => {
    expectInvalid(
      () => resolve({ agent: 'reviewer', model: 'm-cheap' }),
      'agent "reviewer" pins model "m-strong"; omit model or use an agent preset without a model pin',
    )
    expectInvalid(
      () => resolve({ agent: 'reviewer', effort: 'high' }),
      'agent "reviewer" pins effort "max"; omit effort or use an agent preset without an effort pin',
    )
    expectInvalid(
      () => resolve({ agent: 'reviewer', effort: null }),
      'agent "reviewer" pins effort "max"; omit effort or use an agent preset without an effort pin',
    )
    expectInvalid(
      () => resolve({ agent: 'reviewer', permissionMode: 'auto' }),
      'agent "reviewer" pins permissionMode "default"; omit permissionMode or use an agent preset without a permissionMode pin',
    )
  })

  it('rejects an explicit override of a field the inherited preset pins', () => {
    const ctx = makeCtx({ lead: { model: 'm-cheap', effortLevel: 'high', permissionMode: 'auto', agent: 'reviewer' } })
    expectInvalid(
      () => resolve({ model: 'm-cheap' }, ctx),
      'agent "reviewer" pins model "m-strong"; omit model or use an agent preset without a model pin',
    )
    expectInvalid(
      () => resolve({ agent: 'reviewer', permissionMode: 'auto' }, ctx),
      'agent "reviewer" pins permissionMode "default"; omit permissionMode or use an agent preset without a permissionMode pin',
    )
    expectInvalid(
      () => resolve({ agent: 'reviewer', effort: 'high' }, ctx),
      'agent "reviewer" pins effort "max"; omit effort or use an agent preset without an effort pin',
    )
  })

  it('clears an inherited preset persona with agent: null', () => {
    const ctx = makeCtx({ lead: { model: 'm-cheap', effortLevel: 'high', permissionMode: 'auto', agent: 'reviewer' } })
    const out = resolve({ agent: null }, ctx)
    expect(out.agent).toBeUndefined()
    expect(out).toMatchObject({
      model: 'm-cheap',
      effortLevel: 'high',
      effective: { model: 'm-cheap', effortLevel: 'high', permissionMode: 'auto' },
    })
  })

  it('treats a non-string preset effort as unpinned and ignores it', () => {
    const ctx = makeCtx({
      agentStore: {
        get: (name) => (name === 'legacy' ? { enabled: true, effort: 5 } : undefined),
        has: (name) => name === 'legacy',
      },
    })
    const out = resolve({ agent: 'legacy', effort: 'high' }, ctx)
    expect(out).toMatchObject({
      agent: 'legacy',
      effortLevel: 'high',
      effective: { model: 'm-cheap', effortLevel: 'high' },
    })
  })

  it('keeps the inherited effort when the lead model is the profile default (undefined)', () => {
    const ctx = makeCtx({ lead: { effortLevel: 'high', permissionMode: 'auto', agent: undefined } })
    const out = resolve({}, ctx)
    expect(out).toMatchObject({
      model: 'm-cheap',
      effortLevel: 'high',
      effective: { model: 'm-cheap', effortLevel: 'high' },
    })
  })

  it('rejects malformed direct resolver inputs', () => {
    expectInvalid(() => resolve({ model: 42 as never }), 'model must be a non-empty string')
    expectInvalid(() => resolve({ agent: 42 as never }), 'agent must be a non-empty string')
    expectInvalid(() => resolve({ effort: 42 as never }), 'effort must be a valid reasoning level id')
    expectInvalid(() => resolve({ permissionMode: 42 as never }), 'permissionMode must be one of default, auto, bypassPermissions')
  })

  it('allows explicit overrides on fields the preset does not pin', () => {
    const out = resolve({ agent: 'scribe', model: 'm-strong', effort: 'max', permissionMode: 'default' })
    expect(out).toMatchObject({
      model: 'm-strong',
      effortLevel: 'max',
      permissionMode: 'default',
      effective: { model: 'm-strong', effortLevel: 'max', permissionMode: 'default' },
    })
  })

  it('validates permissionMode: canonical presets only, never broader than the lead', () => {
    expectInvalid(() => resolve({ permissionMode: 'acceptEdits' as never }), 'permissionMode must be one of default, auto, bypassPermissions')
    expectInvalid(() => resolve({ permissionMode: 'dontAsk' as never }), 'permissionMode must be one of default, auto, bypassPermissions')
    expectInvalid(
      () => resolve({ permissionMode: 'bypassPermissions' }),
      "teammate permission mode cannot be broader than the lead's (ask < auto < bypass)",
    )
    expect(resolve({ permissionMode: 'default' }).permissionMode).toBe('default')
    expect(resolve({ permissionMode: 'auto' }).permissionMode).toBe('auto')

    const bypassLead = makeCtx({ lead: { model: 'm-cheap', effortLevel: 'high', permissionMode: 'bypassPermissions', agent: 'scribe' } })
    expect(resolve({ permissionMode: 'auto' }, bypassLead).permissionMode).toBe('auto')

    const askLead = makeCtx({ lead: { model: 'm-cheap', effortLevel: 'high', permissionMode: 'default', agent: 'scribe' } })
    expectInvalid(
      () => resolve({ permissionMode: 'auto' }, askLead),
      "teammate permission mode cannot be broader than the lead's (ask < auto < bypass)",
    )
  })

  it('does not apply the escalation guard to a preset-authored permissionMode', () => {
    const ctx = makeCtx({
      agentStore: {
        get: (name) => (name === 'power' ? { enabled: true, permissionMode: 'bypassPermissions' } : undefined),
        has: (name) => name === 'power',
      },
      lead: { model: 'm-cheap', effortLevel: 'high', permissionMode: 'auto', agent: undefined },
    })
    const out = resolve({ agent: 'power' }, ctx)
    expect(out.effective.permissionMode).toBe('bypassPermissions')
  })

  it('rejects explicit agents when no agent store is mounted', () => {
    const ctx = makeCtx({ agentStore: undefined })
    expectInvalid(() => resolve({ agent: 'reviewer' }, ctx), 'agent "reviewer" is not defined')
  })
})

function makePatchCtx(overrides: Partial<TeamMemberConfigPatchContext> = {}): TeamMemberConfigPatchContext {
  return {
    profile: PROFILE,
    agentStore: {
      get: (name) => AGENTS.get(name),
      has: (name) => AGENTS.has(name),
    },
    current: { model: 'm-cheap', effortLevel: 'high' },
    lead: { model: 'm-cheap' },
    ...overrides,
  }
}

function resolvePatch(patch: TeamMemberConfigPatch, ctx = makePatchCtx()) {
  return resolveTeamMemberConfigPatch(patch, ctx)
}

describe('resolveTeamMemberConfigPatch', () => {
  it('rejects an empty patch', () => {
    expectInvalid(() => resolvePatch({}), 'config patch must include at least one of model, effort, or agent')
  })

  it('applies partial effort-only edits and validates the offered levels', () => {
    const out = resolvePatch({ effort: 'low' })
    expect(out).toMatchObject({
      model: 'm-cheap', effortLevel: 'low', agent: undefined,
      effective: { model: 'm-cheap', effortLevel: 'low' },
      changed: { effort: 'low' },
    })
    const cleared = resolvePatch({ effort: null })
    expect(cleared).toMatchObject({
      effortLevel: undefined, changed: { effort: null },
      effective: { model: 'm-cheap', effortLevel: undefined },
    })

    expectInvalid(() => resolvePatch({ effort: 'bogus id' }), 'effort must be a valid reasoning level id')
    expectInvalid(
      () => resolvePatch({ effort: 'max' }),
      'model m-cheap does not offer reasoning level max',
    )
  })

  it('changes models, clears inherited effort unless effort is given, and validates the model list', () => {
    const dropped = resolvePatch({ model: 'm-strong' })
    expect(dropped).toMatchObject({
      model: 'm-strong', effortLevel: undefined,
      changed: { model: 'm-strong', effort: null },
      effective: { model: 'm-strong', effortLevel: undefined },
    })
    const explicit = resolvePatch({ model: 'm-strong', effort: 'max' })
    expect(explicit).toMatchObject({
      model: 'm-strong', effortLevel: 'max',
      changed: { model: 'm-strong', effort: 'max' },
      effective: { model: 'm-strong', effortLevel: 'max' },
    })
    const sameModelKeepsEffort = resolvePatch({ model: 'm-cheap' })
    expect(sameModelKeepsEffort).toMatchObject({
      model: 'm-cheap', effortLevel: 'high', changed: {},
    })

    expectInvalid(
      () => resolvePatch({ model: 'm-other' }),
      'model override "m-other" is not one of this session\'s available models (m-cheap, m-strong). Use the member\'s current model or one from the list.',
    )
    expectInvalid(() => resolvePatch({ model: '   ' }), 'model must be a non-empty string')
  })

  it('inherits the lead model when model is null (falling back to the profile default)', () => {
    const ctx = makePatchCtx({
      current: { model: 'm-strong', effortLevel: undefined },
      lead: { model: 'm-cheap' },
    })
    const out = resolvePatch({ model: null }, ctx)
    expect(out).toMatchObject({
      model: 'm-cheap', effortLevel: undefined,
      changed: { model: 'm-cheap' },
      effective: { model: 'm-cheap', effortLevel: undefined },
    })

    const noLeadModel = makePatchCtx({
      current: { model: 'm-strong' },
      lead: {},
    })
    expect(resolvePatch({ model: null }, noLeadModel).model).toBe('m-cheap')
  })

  it('switches agents, validates enabled/unknown names and clears with null', () => {
    const out = resolvePatch({ agent: 'scribe' })
    expect(out).toMatchObject({
      agent: 'scribe', changed: { agent: 'scribe' },
      effective: { model: 'm-cheap', effortLevel: 'high' },
    })
    const cleared = resolvePatch({ agent: null }, makePatchCtx({
      current: { model: 'm-cheap', effortLevel: 'high', agent: 'scribe' },
    }))
    expect(cleared).toMatchObject({ agent: undefined, changed: { agent: null } })
    expectInvalid(() => resolvePatch({ agent: 'missing' }), 'agent "missing" is not defined')
    expectInvalid(() => resolvePatch({ agent: 'disabled' }), 'agent "disabled" is disabled')
    expectInvalid(() => resolvePatch({ agent: '   ' }), 'agent must be a non-empty string')
    expectInvalid(() => resolvePatch({ agent: 42 as never }), 'agent must be a non-empty string')
  })

  it('rejects explicit overrides of fields pinned by the selected or current agent', () => {
    expectInvalid(
      () => resolvePatch({ agent: 'reviewer', model: 'm-cheap' }),
      'agent "reviewer" pins model "m-strong"; omit model or use an agent preset without a model pin',
    )
    expectInvalid(
      () => resolvePatch({ agent: 'reviewer', effort: 'high' }),
      'agent "reviewer" pins effort "max"; omit effort or use an agent preset without an effort pin',
    )
    expectInvalid(
      () => resolvePatch({ agent: 'reviewer', effort: null }),
      'agent "reviewer" pins effort "max"; omit effort or use an agent preset without an effort pin',
    )
    // A currently-selected pinned agent also blocks edits to its pinned fields.
    const pinnedCurrent = makePatchCtx({
      current: { model: 'm-cheap', agent: 'reviewer' },
    })
    expectInvalid(
      () => resolvePatch({ model: null }, pinnedCurrent),
      'agent "reviewer" pins model "m-strong"; omit model or use an agent preset without a model pin',
    )
    expectInvalid(
      () => resolvePatch({ effort: 'high' }, pinnedCurrent),
      'agent "reviewer" pins effort "max"; omit effort or use an agent preset without an effort pin',
    )
  })

  it('lets the agent preset pin the effective model/effort and validates effort against that model', () => {
    const pinned = resolvePatch({ agent: 'reviewer' })
    expect(pinned).toMatchObject({
      model: 'm-cheap', effortLevel: 'high', agent: 'reviewer',
      changed: { agent: 'reviewer' },
      effective: { model: 'm-strong', effortLevel: 'max' },
    })

    // m-strong offers max even though the base model (m-cheap) does not.
    const out = resolvePatch({ agent: 'strong-no-effort', effort: 'max' })
    expect(out).toMatchObject({
      agent: 'strong-no-effort', effortLevel: 'max',
      changed: { agent: 'strong-no-effort', effort: 'max' },
      effective: { model: 'm-strong', effortLevel: 'max' },
    })
    // The selected agent pins model "m-strong", so even an explicit null
    // (inherit) model is refused.
    expectInvalid(
      () => resolvePatch({ agent: 'strong-no-effort', model: null }),
      'agent "strong-no-effort" pins model "m-strong"; omit model or use an agent preset without a model pin',
    )
  })

  it('returns an empty changed object when nothing differs', () => {
    const ctx = makePatchCtx({
      current: { model: 'm-cheap', effortLevel: 'high', agent: 'scribe' },
    })
    const out = resolvePatch({ model: 'm-cheap', effort: 'high', agent: 'scribe' }, ctx)
    expect(out.changed).toEqual({})
    expect(out).toMatchObject({
      model: 'm-cheap', effortLevel: 'high', agent: 'scribe',
      effective: { model: 'm-cheap', effortLevel: 'high' },
    })
  })

  it('rejects malformed patch field types', () => {
    expectInvalid(() => resolvePatch({ model: 42 as never }), 'model must be a non-empty string')
    expectInvalid(() => resolvePatch({ effort: 42 as never }), 'effort must be a valid reasoning level id')
  })
})
