import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseAgentPresetYaml } from '../shared/agent-preset.js'
import type { AgentPresetDiagnostic } from '../shared/agent-preset.js'
import { PresetStore } from './preset-store.js'
import { createPresetResolver } from './preset-resolver.js'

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
    const resolved = createPresetResolver(store, ports).resolve('reviewer')
    expect(resolved?.definition.tools).toBeUndefined()
    expect(resolved?.session).toEqual({
      enabledPlugins: ['claude-plugins@market'],
      enabledMcpServers: ['github'],
      firstPartyTools: { 'git-tools': true },
      thinking: 'adaptive',
    })
  })

  it('maps inherit/omit and none to undefined/[]', async () => {
    writeFileSync(join(store.presetsDir, 'inherit.yml'), base.replace('name: reviewer', 'name: inherit').replace(/composition:[\s\S]*/, 'composition:\n  contributionSources: inherit\n  mcpServers: inherit\n'), 'utf8')
    await store.syncFromDisk()
    const resolved = createPresetResolver(store, ports).resolve('inherit')
    expect(resolved?.session.enabledPlugins).toBeUndefined()
    expect(resolved?.session.enabledMcpServers).toBeUndefined()
  })

  it('reports unknown references and resolves nothing', async () => {
    writeFileSync(join(store.presetsDir, 'bad.yml'), base.replace('name: reviewer', 'name: bad').replace('[github]', '[nope]'), 'utf8')
    await store.syncFromDisk()
    const resolved = createPresetResolver(store, ports).resolve('bad')
    expect(resolved).toBeNull()
  })

  it('reports a missing preset as null', () => {
    expect(createPresetResolver(store, ports).resolve('missing')).toBeNull()
  })

  it('maps none to an empty selection', async () => {
    writeFileSync(join(store.presetsDir, 'none.yml'), base.replace('name: reviewer', 'name: none').replace(/composition:[\s\S]*/, 'composition:\n  contributionSources: none\n  mcpServers: none\n'), 'utf8')
    await store.syncFromDisk()
    const resolved = createPresetResolver(store, ports).resolve('none')
    expect(resolved?.session.enabledPlugins).toEqual([])
    expect(resolved?.session.enabledMcpServers).toEqual([])
  })

  it('reports an unknown tool server and resolves nothing', async () => {
    writeFileSync(join(store.presetsDir, 'tool.yml'), base.replace('name: reviewer', 'name: tool').replace('git-tools: true', 'nope-tools: true'), 'utf8')
    await store.syncFromDisk()
    expect(createPresetResolver(store, ports).resolve('tool')).toBeNull()
  })

  it('reports an unknown contribution source and resolves nothing', async () => {
    writeFileSync(join(store.presetsDir, 'source.yml'), base.replace('name: reviewer', 'name: source').replace('[claude-plugins@market]', '[nope@market]'), 'utf8')
    await store.syncFromDisk()
    expect(createPresetResolver(store, ports).resolve('source')).toBeNull()
  })

  it('preserves false tool-server switches', async () => {
    writeFileSync(join(store.presetsDir, 'tool-off.yml'), base.replace('name: reviewer', 'name: tool-off').replace('git-tools: true', 'git-tools: false'), 'utf8')
    await store.syncFromDisk()
    const resolved = createPresetResolver(store, ports).resolve('tool-off')
    expect(resolved?.session.firstPartyTools).toEqual({ 'git-tools': false })
  })

  it('deduplicates selections while preserving order', async () => {
    const yaml = base
      .replace('name: reviewer', 'name: dedupe')
      .replace('[claude-plugins@market]', '[other@market, claude-plugins@market, other@market]')
      .replace('[github]', '[filesystem, github, filesystem]')
    writeFileSync(join(store.presetsDir, 'dedupe.yml'), yaml, 'utf8')
    await store.syncFromDisk()
    const resolved = createPresetResolver(store, ports).resolve('dedupe')
    expect(resolved?.session.enabledPlugins).toEqual(['other@market', 'claude-plugins@market'])
    expect(resolved?.session.enabledMcpServers).toEqual(['filesystem', 'github'])
  })

  it('returns store resolution errors as null', async () => {
    writeFileSync(join(store.presetsDir, 'orphan.yml'), base.replace('name: reviewer', 'name: orphan').replace('composition:', 'composition:\n  extends: nowhere\n'), 'utf8')
    await store.syncFromDisk()
    expect(createPresetResolver(store, ports).resolve('orphan')).toBeNull()
  })

  it('returns warnings with a successful result', () => {
    const doc = parseAgentPresetYaml(base).doc
    expect(doc).toBeDefined()
    const warning: AgentPresetDiagnostic = { path: 'name', message: 'shadowed', severity: 'warning' }
    const fakeStore = {
      resolveDoc: () => ({ doc: doc!, chain: ['reviewer'], diagnostics: [warning] }),
      getPreset: () => ({ updatedAt: 42 }),
    } as unknown as PresetStore
    const resolved = createPresetResolver(fakeStore, ports).resolve('reviewer')
    expect(resolved?.definition.updatedAt).toBe(42)
    expect(resolved?.diagnostics).toEqual([warning])
  })
})