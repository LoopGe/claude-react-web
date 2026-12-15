import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseAgentPresetYaml } from '../shared/agent-preset.js'
import type { AgentPresetDiagnostic, ResolvedPreset } from '../shared/agent-preset.js'
import { PresetStore } from './preset-store.js'
import { createPresetResolver } from './preset-resolver.js'
import type { PresetResolution } from './preset-resolver.js'

const base = `version: 1
name: reviewer
enabled: true
description: R
prompt: P
composition:
  toolServers:
    git-tools: true
  contributionSources: [claude-plugins@market]
  mcpServers: [github]
  thinking: adaptive
`
const ports = {
  selectionTokens: () => ['claude-plugins@market', 'other@market'],
  toolServerNames: () => ['git-tools', 'skills-tools'],
  mcpServerNames: () => ['github', 'filesystem'],
}

function expectOk(result: PresetResolution): ResolvedPreset {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(`expected a resolved preset, got ${result.reason}`)
  return result.preset
}

function expectInvalid(result: PresetResolution): AgentPresetDiagnostic[] {
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('expected a failed resolution')
  expect(result.reason).toBe('invalid')
  return result.diagnostics
}

describe('createPresetResolver', () => {
  let store: PresetStore
  beforeEach(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-resolver-'))
    mkdirSync(join(dir, 'presets'), { recursive: true })
    writeFileSync(join(dir, 'presets', 'reviewer.yml'), base, 'utf8')
    store = new PresetStore({ stateDir: dir, builtins: [] })
    await store.load()
  })

  it('maps a composition to session options', () => {
    const preset = expectOk(createPresetResolver(store, ports).resolve('reviewer'))
    expect(preset.definition.tools).toBeUndefined()
    expect(preset.session).toEqual({
      enabledPlugins: ['claude-plugins@market'],
      enabledMcpServers: ['github'],
      firstPartyTools: { 'git-tools': true },
      thinking: 'adaptive',
    })
  })

  it('maps inherit/omit and none to undefined/[]', async () => {
    writeFileSync(join(store.presetsDir, 'inherit.yml'), base.replace('name: reviewer', 'name: inherit').replace(/composition:[\s\S]*/, 'composition:\n  contributionSources: inherit\n  mcpServers: inherit\n'), 'utf8')
    await store.syncFromDisk()
    const preset = expectOk(createPresetResolver(store, ports).resolve('inherit'))
    expect(preset.session.enabledPlugins).toBeUndefined()
    expect(preset.session.enabledMcpServers).toBeUndefined()
  })

  it('rejects unknown references with diagnostics naming the offender', async () => {
    writeFileSync(join(store.presetsDir, 'bad.yml'), base.replace('name: reviewer', 'name: bad').replace('[github]', '[nope]'), 'utf8')
    await store.syncFromDisk()
    const diagnostics = expectInvalid(createPresetResolver(store, ports).resolve('bad'))
    expect(diagnostics.some((diagnostic) => diagnostic.message.includes('nope'))).toBe(true)
  })

  it('reports a missing preset as not-found', () => {
    expect(createPresetResolver(store, ports).resolve('missing')).toEqual({
      ok: false,
      reason: 'not-found',
      diagnostics: [],
    })
  })

  it('maps none to an empty selection', async () => {
    writeFileSync(join(store.presetsDir, 'none.yml'), base.replace('name: reviewer', 'name: none').replace(/composition:[\s\S]*/, 'composition:\n  contributionSources: none\n  mcpServers: none\n'), 'utf8')
    await store.syncFromDisk()
    const preset = expectOk(createPresetResolver(store, ports).resolve('none'))
    expect(preset.session.enabledPlugins).toEqual([])
    expect(preset.session.enabledMcpServers).toEqual([])
  })

  it('rejects an unknown tool server with diagnostics naming the offender', async () => {
    writeFileSync(join(store.presetsDir, 'tool.yml'), base.replace('name: reviewer', 'name: tool').replace('git-tools: true', 'nope-tools: true'), 'utf8')
    await store.syncFromDisk()
    const diagnostics = expectInvalid(createPresetResolver(store, ports).resolve('tool'))
    expect(diagnostics.some((diagnostic) => diagnostic.message.includes('nope-tools'))).toBe(true)
  })

  it('rejects an unknown contribution source with diagnostics naming the offender', async () => {
    writeFileSync(join(store.presetsDir, 'source.yml'), base.replace('name: reviewer', 'name: source').replace('[claude-plugins@market]', '[nope@market]'), 'utf8')
    await store.syncFromDisk()
    const diagnostics = expectInvalid(createPresetResolver(store, ports).resolve('source'))
    expect(diagnostics.some((diagnostic) => diagnostic.message.includes('nope@market'))).toBe(true)
  })

  it('collects every reference error', async () => {
    const yaml = base
      .replace('name: reviewer', 'name: many')
      .replace('git-tools: true', 'missing-tools: true')
      .replace('[claude-plugins@market]', '[missing@market]')
      .replace('[github]', '[missing-mcp]')
    writeFileSync(join(store.presetsDir, 'many.yml'), yaml, 'utf8')
    await store.syncFromDisk()
    const diagnostics = expectInvalid(createPresetResolver(store, ports).resolve('many'))
    expect(diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      'unknown tool server "missing-tools"',
      'unknown contribution source "missing@market"',
      'unknown MCP server "missing-mcp"',
    ])
  })

  it('preserves false tool-server switches', async () => {
    writeFileSync(join(store.presetsDir, 'tool-off.yml'), base.replace('name: reviewer', 'name: tool-off').replace('git-tools: true', 'git-tools: false'), 'utf8')
    await store.syncFromDisk()
    const preset = expectOk(createPresetResolver(store, ports).resolve('tool-off'))
    expect(preset.session.firstPartyTools).toEqual({ 'git-tools': false })
  })

  it('deduplicates selections while preserving order', async () => {
    const yaml = base
      .replace('name: reviewer', 'name: dedupe')
      .replace('[claude-plugins@market]', '[other@market, claude-plugins@market, other@market]')
      .replace('[github]', '[filesystem, github, filesystem]')
    writeFileSync(join(store.presetsDir, 'dedupe.yml'), yaml, 'utf8')
    await store.syncFromDisk()
    const preset = expectOk(createPresetResolver(store, ports).resolve('dedupe'))
    expect(preset.session.enabledPlugins).toEqual(['other@market', 'claude-plugins@market'])
    expect(preset.session.enabledMcpServers).toEqual(['filesystem', 'github'])
  })

  it('returns store resolution errors as invalid with the store diagnostics', async () => {
    writeFileSync(join(store.presetsDir, 'orphan.yml'), base.replace('name: reviewer', 'name: orphan').replace('composition:', 'composition:\n  extends: nowhere\n'), 'utf8')
    await store.syncFromDisk()
    const diagnostics = expectInvalid(createPresetResolver(store, ports).resolve('orphan'))
    expect(diagnostics).not.toHaveLength(0)
    expect(diagnostics.some((diagnostic) => diagnostic.severity === 'error' && diagnostic.message.includes('nowhere'))).toBe(true)
  })

  it('returns warnings with a successful result', () => {
    const doc = parseAgentPresetYaml(base).doc
    expect(doc).toBeDefined()
    const warning: AgentPresetDiagnostic = { path: 'name', message: 'shadowed', severity: 'warning' }
    const fakeStore = {
      resolveDoc: () => ({ doc: doc!, chain: ['reviewer'], diagnostics: [warning] }),
      getPreset: () => ({ updatedAt: 42 }),
    } as unknown as PresetStore
    const preset = expectOk(createPresetResolver(fakeStore, ports).resolve('reviewer'))
    expect(preset.definition.updatedAt).toBe(42)
    expect(preset.diagnostics).toEqual([warning])
  })
})