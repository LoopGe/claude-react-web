import { describe, expect, it } from 'vitest'
import {
  SANDBOX_ESCALATION_MODE,
  hasSandboxEscalationFields,
  parseSandboxEscalationInput,
  sandboxDenialMarker,
  sandboxEscalationHint,
  sandboxUnavailableMessage,
  withSandboxEscalationSchema,
  withoutSandboxEscalationFields,
} from './sandbox-escalation.js'

describe('parseSandboxEscalationInput', () => {
  it('treats absent fields and a blank justification alone as no escalation', () => {
    expect(parseSandboxEscalationInput({ command: 'ls' })).toEqual({ ok: true })
    expect(parseSandboxEscalationInput({ command: 'ls', justification: '   ' })).toEqual({ ok: true })
    expect(parseSandboxEscalationInput({ command: 'ls', justification: '' })).toEqual({ ok: true })
  })

  it('accepts danger-full-access paired with a non-blank justification', () => {
    expect(parseSandboxEscalationInput({
      command: 'touch /outside',
      sandbox_permissions: 'danger-full-access',
      justification: '  write a config file outside the workspace  ',
    })).toEqual({
      ok: true,
      request: {
        requestedMode: SANDBOX_ESCALATION_MODE,
        justification: 'write a config file outside the workspace',
      },
    })
  })

  it('rejects invalid permissions values including workspace-write', () => {
    const bad = parseSandboxEscalationInput({
      sandbox_permissions: 'bypass',
      justification: 'because',
    })
    expect(bad).toEqual({
      ok: false,
      message: 'invalid sandbox_permissions: expected "danger-full-access"',
    })

    const workspace = parseSandboxEscalationInput({
      sandbox_permissions: 'workspace-write',
      justification: 'because',
    })
    expect(workspace.ok).toBe(false)
    if (!workspace.ok) {
      expect(workspace.message).toContain('invalid sandbox_permissions: expected "danger-full-access"')
      expect(workspace.message).toContain('workspace-write')
    }
  })

  it('requires a justification with sandbox_permissions', () => {
    expect(parseSandboxEscalationInput({ sandbox_permissions: 'danger-full-access' })).toEqual({
      ok: false,
      message: 'invalid escalation: sandbox_permissions requires a justification',
    })
    for (const justification of ['   ', 7, null]) {
      expect(parseSandboxEscalationInput({
        sandbox_permissions: 'danger-full-access',
        justification,
      })).toEqual({
        ok: false,
        message: 'invalid justification: expected a non-empty sentence',
      })
    }
  })

  it('rejects justification without sandbox_permissions and non-string justification', () => {
    expect(parseSandboxEscalationInput({ justification: 'why' })).toEqual({
      ok: false,
      message: 'invalid escalation: justification is only valid together with sandbox_permissions',
    })
    expect(parseSandboxEscalationInput({ justification: 7 })).toEqual({
      ok: false,
      message: 'invalid justification: expected a non-empty sentence',
    })
  })
})

describe('escalation field helpers', () => {
  it('detects meaningful fields consistently with parse', () => {
    expect(hasSandboxEscalationFields({})).toBe(false)
    expect(hasSandboxEscalationFields({ justification: '  ' })).toBe(false)
    expect(hasSandboxEscalationFields({ sandbox_permissions: 'danger-full-access' })).toBe(true)
    expect(hasSandboxEscalationFields({ justification: 'why' })).toBe(true)
    expect(hasSandboxEscalationFields({ justification: 7 })).toBe(true)
  })

  it('strips both fields into a shallow copy, leaving the input untouched', () => {
    const input = {
      command: 'ls',
      sandbox_permissions: 'danger-full-access',
      justification: 'why',
      nested: { keep: true },
    }
    const stripped = withoutSandboxEscalationFields(input)
    expect(stripped).toEqual({ command: 'ls', nested: { keep: true } })
    expect(stripped).not.toBe(input)
    expect(stripped.nested).toBe(input.nested)
    expect(input.sandbox_permissions).toBe('danger-full-access')

    const clean = { command: 'ls' }
    expect(withoutSandboxEscalationFields(clean)).toBe(clean)
  })
})

describe('model-facing text helpers', () => {
  it('renders the exact markers, hints, and unavailable message', () => {
    expect(sandboxDenialMarker('workspace-write'))
      .toBe('[sandbox: file access denied under workspace-write mode]')
    expect(sandboxEscalationHint('command'))
      .toBe('[sandbox: escalation available — retry this exact command once with sandbox_permissions: "danger-full-access" + justification; the approval prompt asks the user]')
    expect(sandboxEscalationHint('operation'))
      .toBe('[sandbox: escalation available — retry this exact operation once with sandbox_permissions: "danger-full-access" + justification; the approval prompt asks the user]')
    expect(sandboxUnavailableMessage())
      .toBe('SANDBOX_UNAVAILABLE: no sandbox backend is available on this host')
    expect(sandboxUnavailableMessage('backend missing'))
      .toBe('SANDBOX_UNAVAILABLE: backend missing')
  })
})

describe('withSandboxEscalationSchema', () => {
  it('adds optional escalation properties and preserves the base schema', () => {
    const base = {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
      additionalProperties: false,
    }
    const schema = withSandboxEscalationSchema(base, 'command')
    expect(schema).toMatchObject({
      type: 'object',
      required: ['command'],
      additionalProperties: false,
      properties: {
        command: { type: 'string' },
        sandbox_permissions: { type: 'string', enum: ['danger-full-access'] },
        justification: { type: 'string' },
      },
    })
    const properties = schema.properties as Record<string, { description?: string }>
    expect(properties.sandbox_permissions.description).toContain('retrying an exact command')
    expect(properties.sandbox_permissions.description).toContain('Always ask mode')
    expect(properties.sandbox_permissions.description).toContain('workspace-write')
    expect(properties.sandbox_permissions.description).toContain(
      'Only available in Always ask mode while workspace-write is active and an enforcing backend is available; requires justification and asks the user for approval.',
    )
    expect(properties.justification.description).toContain('sandbox_permissions')
    expect(properties.justification.description).toContain('why this exact command')
    expect(properties.justification.description).toContain("language of the user's request")
    // The base schema object is not mutated.
    expect(Object.keys(base.properties)).toEqual(['command'])
    expect(schema.required).toEqual(['command'])
  })

  it('creates properties when the base schema has none and uses the subject wording', () => {
    const schema = withSandboxEscalationSchema({ type: 'object' }, 'operation')
    const properties = schema.properties as Record<string, { description?: string }>
    expect(Object.keys(properties)).toEqual(['sandbox_permissions', 'justification'])
    expect(properties.sandbox_permissions.description).toContain('retrying an exact operation')
    expect(properties.sandbox_permissions.description).toContain(
      'Only available in Always ask mode while workspace-write is active; requires justification and asks the user for approval.',
    )
    expect(properties.sandbox_permissions.description).not.toContain('backend')
    expect(properties.justification.description).toContain('why this exact operation')
  })
})
