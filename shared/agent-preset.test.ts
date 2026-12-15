import { describe, it, expect } from 'vitest'
import {
  parseAgentPresetYaml,
  validateAgentPresetDocument,
  serializeAgentPreset,
  compileAgentPreset,
  mergeAgentPresets,
} from './agent-preset.js'

const minimal = `version: 1
name: reviewer
enabled: true
description: Reviews code
prompt: You are a reviewer.
`

describe('parseAgentPresetYaml', () => {
  it('parses a minimal preset and keeps defaults', () => {
    const { doc, diagnostics } = parseAgentPresetYaml(minimal)
    expect(diagnostics).toEqual([])
    expect(doc).toMatchObject({ version: 1, name: 'reviewer', enabled: true })
  })
  it('reports unknown fields with a path', () => {
    const { doc, diagnostics } = parseAgentPresetYaml(minimal + 'surprise: true\n')
    expect(doc).toBeUndefined()
    expect(diagnostics).toEqual([expect.objectContaining({ path: 'surprise', severity: 'error' })])
  })
  it('reports YAML syntax errors with a line', () => {
    const { diagnostics } = parseAgentPresetYaml('version: [\n')
    expect(diagnostics[0]).toMatchObject({ severity: 'error' })
    expect(diagnostics[0]?.line).toBeGreaterThan(0)
  })
  it('rejects a future version', () => {
    const { diagnostics } = parseAgentPresetYaml(minimal.replace('version: 1', 'version: 2'))
    expect(diagnostics[0]?.message).toContain('version')
  })
  it('rejects empty prompt/description', () => {
    const { diagnostics } = parseAgentPresetYaml(minimal.replace('Reviews code', '""'))
    expect(diagnostics.some((d) => d.path === 'description')).toBe(true)
  })
})

describe('serializeAgentPreset / compileAgentPreset', () => {
  it('round-trips a preset through YAML', () => {
    const { doc } = parseAgentPresetYaml(minimal)
    const again = parseAgentPresetYaml(serializeAgentPreset(doc!)).doc
    expect(again).toEqual(doc)
  })
  it('ignores a legacy enabled:false when compiling', () => {
    const { doc } = parseAgentPresetYaml(minimal.replace('enabled: true', 'enabled: false'))
    expect(doc?.enabled).toBe(false)
    expect(compileAgentPreset(doc!).enabled).toBe(true)
  })
  it('compiles only agent fields', () => {
    const { doc } = parseAgentPresetYaml(minimal + `composition:\n  toolServers:\n    git-tools: true\n`)
    const def = compileAgentPreset(doc!, { createdAt: 1, updatedAt: 2 })
    expect(def).toMatchObject({ name: 'reviewer', enabled: true, createdAt: 1, updatedAt: 2 })
    expect(def).not.toHaveProperty('composition')
    expect(def).not.toHaveProperty('version')
  })
})

describe('mergeAgentPresets', () => {
  it('child overrides scalars and arrays, merges toolServers', () => {
    const base = parseAgentPresetYaml(minimal + `tools: [Read]\ncomposition:\n  toolServers:\n    git-tools: true\n  mcpServers: [github]\n`).doc!
    const childDoc = parseAgentPresetYaml(`version: 1\nname: child\nenabled: true\ndescription: d\nprompt: p\ntools: [Grep]\ncomposition:\n  toolServers:\n    skills-tools: false\n`).doc!
    const merged = mergeAgentPresets(base, childDoc)
    expect(merged.name).toBe('child')
    expect(merged.tools).toEqual(['Grep'])
    expect(merged.composition?.toolServers).toEqual({ 'git-tools': true, 'skills-tools': false })
    expect(merged.composition?.mcpServers).toEqual(['github'])
  })
})

describe('validateAgentPresetDocument', () => {
  const base = {
    version: 1,
    name: 'reviewer',
    enabled: true,
    description: 'Reviews code',
    prompt: 'You are a reviewer.',
  }

  it('accepts every documented thinking form', () => {
    const forms = [
      'adaptive',
      { type: 'adaptive' },
      { type: 'disabled' },
      { type: 'enabled', budgetTokens: 2048 },
    ]
    for (const thinking of forms) {
      const result = validateAgentPresetDocument({
        ...base,
        composition: { thinking },
      })
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.value.composition?.thinking).toEqual(thinking)
    }
  })

  it('rejects an unknown thinking form and an unknown composition key', () => {
    const result = validateAgentPresetDocument({
      ...base,
      composition: { thinking: { type: 'sometimes' }, surprise: true },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.diagnostics.map((d) => d.path)).toEqual(
        expect.arrayContaining(['composition.thinking', 'composition.surprise']),
      )
    }
  })

  it('emits hook validation errors with a document path', () => {
    const result = validateAgentPresetDocument({
      ...base,
      hooks: { NotAnEvent: [] },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.diagnostics[0]).toMatchObject({ path: 'hooks.NotAnEvent', severity: 'error' })
    }
  })
})