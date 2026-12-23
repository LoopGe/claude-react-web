import { describe, expect, it } from 'vitest'
import {
  resolveTeamMemberSpawnConfig,
  type TeamMemberAgentDefinitionLike,
  type TeamMemberSpawnConfigContext,
} from './team-member-config.js'
import { TeamError } from './team-service.js'
import type { TeamMemberComposition } from '../shared/team.js'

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
