import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

import { clearCredentials, config, getConfigPath, loadConfig, readConfigFile, setConfigPath, updateConfigFile, WRITABLE_CONFIG_KEYS } from './config.js'
import { tempDir } from './__test-utils__/index.js'

describe('config', () => {
  let dir: string

  beforeEach(() => {
    dir = tempDir('config')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('exports sensible hardcoded defaults', () => {
    expect(config.maxUploadBytes).toBe(500 * 1024 * 1024)
    expect(config.historyCap).toBe(500)
    // 128K output cap — the CLI's own default (64K) truncates long single
    // responses ("response exceeded the 64000 output token maximum").
    expect(config.maxOutputTokens).toBe(128000)
    expect(config.modelList.length).toBeGreaterThan(0)
    expect(config.defaultModel).toBeTruthy()
    // The per-task models default to UNSET, which means "use the session's
    // own model" — not a hardcoded model id, which would be unroutable on a
    // third-party gateway (see the recap/classifier call sites).
    expect(config.recapModel).toBe('')
    expect(config.autoClassifierModel).toBe('')
    expect(config.nativeAttachmentFidelity).toBe(true)
    expect(config.nativePdfDocuments).toBe(true)
    expect(config.sandbox.mode).toBe('workspace-write')
  })

  it('writes sandbox.mode through updateConfigFile and reverts to the default on clear', async () => {
    await updateConfigFile(dir, { 'sandbox.mode': 'off' })
    expect(config.sandbox.mode).toBe('off')
    await updateConfigFile(dir, { 'sandbox.mode': null })
    expect(config.sandbox.mode).toBe('workspace-write')
  })

  it('loads sandbox.mode and keeps the default for an unknown mode', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ sandbox: { mode: 'off' } }))
    await loadConfig(dir)
    expect(config.sandbox.mode).toBe('off')
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ sandbox: { mode: 'workspace_writes' } }))
    await loadConfig(dir)
    expect(config.sandbox.mode).toBe('workspace-write')
    writeFileSync(join(dir, 'config.json'), '{}')
    await loadConfig(dir)
    expect(config.sandbox.mode).toBe('workspace-write')
  })

  it('exports workspace-instruction defaults matching the legacy constants', () => {
    expect(config.workspaceInstructions).toEqual({
      maxBytes: 65_536,
      maxSourceBytes: 1_048_576,
      projectRootMarkers: ['.git'],
      instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md'],
      localInstructionFileCandidates: ['AGENTS.local.md', 'CLAUDE.local.md'],
    })
    expect(Object.isFrozen(config.workspaceInstructions)).toBe(true)
    expect(WRITABLE_CONFIG_KEYS).not.toContain('workspaceInstructions')
  })

  it('loads workspaceInstructions field by field and reverts on removal', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      workspaceInstructions: {
        maxBytes: 4096,
        instructionFileCandidates: ['AGENTS.md', 'RULES.md'],
        localInstructionFileCandidates: [],
      },
    }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.workspaceInstructions).toEqual({
      maxBytes: 4096,
      maxSourceBytes: 1_048_576,
      projectRootMarkers: ['.git'],
      instructionFileCandidates: ['AGENTS.md', 'RULES.md'],
      localInstructionFileCandidates: [],
    })

    writeFileSync(join(dir, 'config.json'), JSON.stringify({ workspaceInstructions: { maxBytes: 0 } }))
    await loadConfig(dir)
    expect(config.workspaceInstructions.maxBytes).toBe(0)
    expect(config.workspaceInstructions.instructionFileCandidates).toEqual(['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md'])

    writeFileSync(join(dir, 'config.json'), '{}')
    await loadConfig(dir)
    expect(config.workspaceInstructions.maxBytes).toBe(65_536)
  })

  it('warns and keeps defaults for invalid workspaceInstructions fields', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      workspaceInstructions: {
        maxBytes: -5,
        maxSourceBytes: 'big',
        projectRootMarkers: ['a/b'],
        instructionFileCandidates: ['../escape.md'],
      },
    }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.workspaceInstructions).toEqual({
      maxBytes: 65_536,
      maxSourceBytes: 1_048_576,
      projectRootMarkers: ['.git'],
      instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md'],
      localInstructionFileCandidates: ['AGENTS.local.md', 'CLAUDE.local.md'],
    })
    expect(warn).toHaveBeenCalled()
  })

  it('loads skillCatalogDescriptionMaxLength and falls back for invalid values', async () => {
    expect(config.skillCatalogDescriptionMaxLength).toBe(500)
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ skillCatalogDescriptionMaxLength: 120 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.skillCatalogDescriptionMaxLength).toBe(120)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const bad of [2, 1.5, '500', null]) {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ skillCatalogDescriptionMaxLength: bad }))
      await loadConfig(dir)
      expect(config.skillCatalogDescriptionMaxLength).toBe(500)
    }
    expect(warn).toHaveBeenCalled()

    writeFileSync(join(dir, 'config.json'), JSON.stringify({ skillCatalogDescriptionMaxLength: 50 }))
    await loadConfig(dir)
    writeFileSync(join(dir, 'config.json'), '{}')
    await loadConfig(dir)
    expect(config.skillCatalogDescriptionMaxLength).toBe(500)
  })

  it('loads an explicit nativeAttachmentFidelity opt-out without changing the default', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeAttachmentFidelity: false }))
    await loadConfig(dir)
    expect(config.nativeAttachmentFidelity).toBe(false)
    writeFileSync(join(dir, 'config.json'), '{}')
    await loadConfig(dir)
    expect(config.nativeAttachmentFidelity).toBe(true)
  })

  it('loads nativePdfDocuments=false and restores its default independently of the fidelity gate', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativePdfDocuments: false }))
    await loadConfig(dir)
    expect(config.nativePdfDocuments).toBe(false)
    expect(config.nativeAttachmentFidelity).toBe(true)
    writeFileSync(join(dir, 'config.json'), '{}')
    await loadConfig(dir)
    expect(config.nativePdfDocuments).toBe(true)
  })

  it('config object is frozen', () => {
    expect(Object.isFrozen(config)).toBe(true)
    expect(() => { (config as any).historyCap = 999 }).toThrow()
  })

  it('claudeHooksPath expands a leading ~ (the natural value is ~/.claude/settings.json)', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ claudeHooksPath: '~/.claude/settings.json' }))
    await loadConfig(dir)
    expect(config.claudeHooksPath).toBe(join(homedir(), '.claude', 'settings.json'))
    writeFileSync(join(dir, 'config.json'), '{}')
    await loadConfig(dir)
    expect(config.claudeHooksPath).toBe('')
  })

  it('loadConfig is a no-op when config.json is missing', async () => {
    const beforeModels = [...config.modelList]
    await loadConfig(dir)
    expect(config.modelList).toEqual(beforeModels)
  })

  it('loadConfig warns and keeps defaults for malformed JSON', async () => {
    writeFileSync(join(dir, 'config.json'), 'not json at all')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const beforeModels = [...config.modelList]
    await loadConfig(dir)
    expect(config.modelList).toEqual(beforeModels)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('loadConfig warns for non-object JSON', async () => {
    writeFileSync(join(dir, 'config.json'), '"just a string"')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await loadConfig(dir)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('loadConfig warns for array JSON', async () => {
    writeFileSync(join(dir, 'config.json'), '["a","b"]')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await loadConfig(dir)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('loadConfig applies modelList from config.json', async () => {
    const models = ['custom/model-a', 'custom/model-b']
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ modelList: models }))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.modelList).toEqual(models)
    expect(config.defaultModel).toBe('custom/model-a')
    log.mockRestore()
  })

  it('loadConfig applies recapModel from config.json', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ recapModel: 'fast-model' }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.recapModel).toBe('fast-model')
  })

  it('defaults appToolsGit to true', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.appToolsGit).toBe(true)
  })

  it('honors a false appToolsGit override', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ appToolsGit: false }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.appToolsGit).toBe(false)
  })

  it('reads structured firstPartyTools and derives the legacy appToolsGit', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ firstPartyTools: { 'git-tools': { enabled: false } } }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.firstPartyTools['git-tools'].enabled).toBe(false)
    expect(config.appToolsGit).toBe(false)
  })

  it('structured firstPartyTools wins over the legacy appToolsGit boolean', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ appToolsGit: false, firstPartyTools: { 'git-tools': { enabled: true } } }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.firstPartyTools['git-tools'].enabled).toBe(true)
  })

  // The structured map is the single authoritative view of the global
  // first-party defaults (firstPartyEnabled and the global-settings UI both
  // read it structured-first). A legacy-only file must therefore fold its
  // flat boolean INTO the structured `git-tools` entry — otherwise the
  // user's `appToolsGit: false` is silently dead behind the default
  // `{ 'git-tools': { enabled: true } }`.
  it('folds a legacy-only appToolsGit into the structured git-tools entry', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ appToolsGit: false }))
    await loadConfig(dir)
    expect(config.firstPartyTools['git-tools'].enabled).toBe(false)
    expect(config.appToolsGit).toBe(false)
  })

  it('folds a legacy-only true appToolsGit into the structured map too', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ appToolsGit: true }))
    await loadConfig(dir)
    expect(config.firstPartyTools['git-tools'].enabled).toBe(true)
    expect(config.appToolsGit).toBe(true)
  })

  it('migrates a pre-rename firstPartyTools.apptools key to git-tools', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ firstPartyTools: { apptools: { enabled: false } } }))
    await loadConfig(dir)
    expect(config.firstPartyTools['git-tools'].enabled).toBe(false)
    expect((config.firstPartyTools as Record<string, unknown>).apptools).toBeUndefined()
    expect(config.appToolsGit).toBe(false)
  })

  it('loadConfig filters empty strings from modelList', async () => {
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ modelList: ['valid', '', '  ', 'also-valid'] }),
    )
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.modelList).toEqual(['valid', 'also-valid'])
  })

  it('loadConfig reverts modelList to defaults when config.json sets it to []', async () => {
    // Empty / missing modelList in config.json must NOT silently keep
    // the previously-loaded list — that was a real bug where clearing a
    // key via PUT /api/config didn't actually take effect because
    // applyParsedConfig built `merged` from the in-memory config rather
    // than from defaults. Now an explicit empty array reverts to the
    // hardcoded defaults.
    // First load a custom list so we can prove the revert actually moves.
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ modelList: ['custom-a', 'custom-b'] }),
    )
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.modelList).toEqual(['custom-a', 'custom-b'])

    writeFileSync(join(dir, 'config.json'), JSON.stringify({ modelList: [] }))
    await loadConfig(dir)
    // Defaults — match the hardcoded list in config.ts:DEFAULTS.
    expect(config.modelList.length).toBeGreaterThan(0)
    expect(config.modelList).not.toEqual(['custom-a', 'custom-b'])
  })

  it('loadConfig treats a blank recapModel as unset, not as "keep the old value"', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ recapModel: '   ' }))
    await loadConfig(dir)
    // Blank = "use the session's model". The old behaviour kept whatever was
    // loaded before (which, on a fresh boot, was the hardcoded haiku default).
    expect(config.recapModel).toBe('')
  })

  it('loadConfig treats a null recapModel as unset', async () => {
    // This is exactly what the profile UI sends when the user picks
    // "(default)" in the Recap Model dropdown.
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      profiles: [{
        id: 'default', name: 'Gateway', authToken: 'sk-x', baseUrl: 'https://gw.example',
        modelList: ['vendor/model-a'],        recapModel: null,
      }],
      activeProfileId: 'default',
    }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    // Regression: this used to come back as 'claude-haiku-4-5-20251001',
    // which a third-party gateway answers with 401 "该模型未指定供应商".
    expect(config.recapModel).toBe('')
  })

  it('loadConfig honors an explicit recapModel', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      profiles: [{
        id: 'default', name: 'Gateway', authToken: 'sk-x', baseUrl: 'https://gw.example',
        modelList: ['vendor/model-a'],        recapModel: 'vendor/cheap',
      }],
      activeProfileId: 'default',
    }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.recapModel).toBe('vendor/cheap')
  })

  it('loadConfig applies maxUploadBytes from config.json', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ maxUploadBytes: 10 * 1024 * 1024 }))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.maxUploadBytes).toBe(10 * 1024 * 1024)
    log.mockRestore()
  })

  it('loadConfig applies historyCap from config.json', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ historyCap: 1000 }))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.historyCap).toBe(1000)
    log.mockRestore()
  })

  it('loadConfig ignores non-positive maxUploadBytes', async () => {
    const before = config.maxUploadBytes
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ maxUploadBytes: -1 }))
    await loadConfig(dir)
    expect(config.maxUploadBytes).toBe(before)
  })

  it('loadConfig ignores non-positive historyCap', async () => {
    const before = config.historyCap
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ historyCap: -100 }))
    await loadConfig(dir)
    expect(config.historyCap).toBe(before)
  })

  it('loadConfig produces a frozen result', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ historyCap: 999 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(Object.isFrozen(config)).toBe(true)
    expect(config.historyCap).toBe(999)
    expect(() => { (config as any).historyCap = 1 }).toThrow()
  })

  it('exports sensible maxGroupPanels default', () => {
    expect(config.maxGroupPanels).toBe(3)
  })

  it('loadConfig applies maxGroupPanels from config.json', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ maxGroupPanels: 5 }))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.maxGroupPanels).toBe(5)
    log.mockRestore()
  })

  it('loadConfig clamps maxGroupPanels to [2, 5]', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ maxGroupPanels: 10 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.maxGroupPanels).toBe(5)
  })

  it('loadConfig clamps negative maxGroupPanels to 2', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ maxGroupPanels: -1 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.maxGroupPanels).toBe(2)
  })

  it('exports sensible native auto-compact defaults', () => {
    expect(config.nativeAutoCompact).toBe(true)
    expect(config.nativeAutoCompactRatio).toBe(0.8)
    expect(config.nativeAutoCompactHeadroomTokens).toBe(65536)
    expect(config.nativeAutoCompactOverflowRetries).toBe(1)
    expect(config.nativeAutoCompactKeepTokens).toBe(15_000)
    expect(config.nativeAutoCompactBackground).toBe(true)
    expect(config.nativeAutoCompactPrecomputeLeadTokens).toBe(40_000)
    expect(config.nativeDefaultContextWindow).toBe(1_000_000)
  })

  it('loadConfig applies nativeAutoCompact and clamps the ratio to (0, 1]', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeAutoCompact: false, nativeAutoCompactRatio: 1.5 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeAutoCompact).toBe(false)
    expect(config.nativeAutoCompactRatio).toBe(1)
  })

  it('loadConfig falls back to the default ratio for a non-positive value', async () => {
    // Same revert-to-default semantics as maxGroupPanels: an explicit 0 means
    // "no override", which falls back to the hardcoded 0.8 — it must not leave
    // a previously loaded ratio in place.
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeAutoCompactRatio: 0 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeAutoCompactRatio).toBe(0.8)
  })

  it('loadConfig applies a zero native auto-compact headroom', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeAutoCompactHeadroomTokens: 0 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeAutoCompactHeadroomTokens).toBe(0)
  })

  it.each([
    ['negative', -1],
    ['fractional', 1.5],
    ['null', null],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ])('loadConfig keeps the default headroom for an invalid nativeAutoCompactHeadroomTokens (%s)', async (_name, value) => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeAutoCompactHeadroomTokens: value }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeAutoCompactHeadroomTokens).toBe(65536)
  })

  it('loadConfig applies a zero native auto-compact overflow retry cap', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeAutoCompactOverflowRetries: 0 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeAutoCompactOverflowRetries).toBe(0)
  })

  it.each([
    ['negative', -1],
    ['fractional', 0.5],
    ['null', null],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ])('loadConfig keeps the default overflow retry cap for an invalid nativeAutoCompactOverflowRetries (%s)', async (_name, value) => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeAutoCompactOverflowRetries: value }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeAutoCompactOverflowRetries).toBe(1)
  })

  it('loadConfig applies compact keep/background/lead values including zeros', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      nativeAutoCompactKeepTokens: 0,
      nativeAutoCompactBackground: false,
      nativeAutoCompactPrecomputeLeadTokens: 0,
    }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeAutoCompactKeepTokens).toBe(0)
    expect(config.nativeAutoCompactBackground).toBe(false)
    expect(config.nativeAutoCompactPrecomputeLeadTokens).toBe(0)
  })

  it.each([
    ['negative', -1],
    ['fractional', 0.5],
    ['null', null],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ])('loadConfig keeps the default compact keep budget for an invalid nativeAutoCompactKeepTokens (%s)', async (_name, value) => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      nativeAutoCompactKeepTokens: value,
      nativeAutoCompactBackground: 'yes',
      nativeAutoCompactPrecomputeLeadTokens: value,
    }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeAutoCompactKeepTokens).toBe(15_000)
    expect(config.nativeAutoCompactBackground).toBe(true)
    expect(config.nativeAutoCompactPrecomputeLeadTokens).toBe(40_000)
  })

  it('loadConfig accepts a positive-integer nativeDefaultContextWindow', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeDefaultContextWindow: 256_000 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeDefaultContextWindow).toBe(256_000)
  })

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    // JSON has no NaN/Infinity — JSON.stringify writes null, which is the
    // shape a real config.json can actually carry for a corrupt value.
    ['null', null],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ])('loadConfig keeps the default window for an invalid nativeDefaultContextWindow (%s)', async (_name, value) => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeDefaultContextWindow: value }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeDefaultContextWindow).toBe(1_000_000)
  })

  it('exports sensible native dream defaults', async () => {
    writeFileSync(join(dir, 'config.json'), '{}')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeDreamAfterMs).toBe(86400000)
    expect(config.nativeDreamSessionCount).toBe(5)
  })

  it('loadConfig applies nativeDreamAfterMs and nativeDreamSessionCount', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeDreamAfterMs: 3_600_000, nativeDreamSessionCount: 3 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeDreamAfterMs).toBe(3_600_000)
    expect(config.nativeDreamSessionCount).toBe(3)
  })

  it('loadConfig accepts zero nativeDreamAfterMs and rounds a fractional value', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeDreamAfterMs: 0 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeDreamAfterMs).toBe(0)
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeDreamAfterMs: 1.5 }))
    await loadConfig(dir)
    expect(config.nativeDreamAfterMs).toBe(2)
  })

  it.each([
    ['negative', -1],
    // JSON has no NaN/Infinity — JSON.stringify writes null, which is the
    // shape a real config.json can actually carry for a corrupt value.
    ['null', null],
    ['string', '3600000'],
  ])('loadConfig keeps the default dream window for an invalid nativeDreamAfterMs (%s)', async (_name, value) => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeDreamAfterMs: value }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeDreamAfterMs).toBe(86400000)
  })

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['null', null],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ])('loadConfig keeps the default dream count for an invalid nativeDreamSessionCount (%s)', async (_name, value) => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeDreamSessionCount: value }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeDreamSessionCount).toBe(5)
  })

  it('dream thresholds revert to defaults when the keys are removed', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ nativeDreamAfterMs: 1000, nativeDreamSessionCount: 2 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.nativeDreamAfterMs).toBe(1000)
    expect(config.nativeDreamSessionCount).toBe(2)
    writeFileSync(join(dir, 'config.json'), '{}')
    await loadConfig(dir)
    expect(config.nativeDreamAfterMs).toBe(86400000)
    expect(config.nativeDreamSessionCount).toBe(5)
  })

  it('dream threshold keys are not client-writable', () => {
    expect(WRITABLE_CONFIG_KEYS).not.toContain('nativeDreamAfterMs')
    expect(WRITABLE_CONFIG_KEYS).not.toContain('nativeDreamSessionCount')
  })

  it('loadConfig reverts maxGroupPanels to default when config.json sets it to 0', async () => {
    // Same revert-to-default semantics as modelList: an explicit zero
    // means "no override", which falls back to the hardcoded default
    // (3) — not silently retaining whatever was in memory before.
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ maxGroupPanels: 5 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.maxGroupPanels).toBe(5)

    writeFileSync(join(dir, 'config.json'), JSON.stringify({ maxGroupPanels: 0 }))
    await loadConfig(dir)
    expect(config.maxGroupPanels).toBe(3)
  })

  it('loadConfig still reads the legacy maxOpenPanels alias when maxGroupPanels is absent', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ maxOpenPanels: 5 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.maxGroupPanels).toBe(5)
  })

  it('maxGroupPanels wins over the legacy maxOpenPanels alias when both are present', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ maxGroupPanels: 4, maxOpenPanels: 5 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.maxGroupPanels).toBe(4)
  })

  it('loadConfig reverts a legacy maxOpenPanels of 0 to the default', async () => {
    // The legacy alias flows through the same `!== 0` revert-to-default guard
    // as the canonical key — a pre-rename file carrying `maxOpenPanels: 0`
    // must mean "no override" (default 3), not silently retain the 0.
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ maxOpenPanels: 0 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.maxGroupPanels).toBe(3)
  })

  it('updateConfigFile retires the legacy maxOpenPanels alias when maxGroupPanels is written', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ maxOpenPanels: 5 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.maxGroupPanels).toBe(5)
    await updateConfigFile(dir, { maxGroupPanels: 4 })
    expect(config.maxGroupPanels).toBe(4)
    const raw = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>
    expect('maxOpenPanels' in raw).toBe(false)
    expect(raw.maxGroupPanels).toBe(4)
  })

  it('clearing maxGroupPanels does not resurrect a lingering legacy maxOpenPanels value', async () => {
    // Writing the canonical key retires the alias; clearing it must then fall
    // back to the hardcoded default (3), NOT re-read the stale legacy value.
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ maxGroupPanels: 5, maxOpenPanels: 5 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.maxGroupPanels).toBe(5)
    await updateConfigFile(dir, { maxGroupPanels: null })
    expect(config.maxGroupPanels).toBe(3)
    const raw = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>
    expect('maxGroupPanels' in raw).toBe(false)
    expect('maxOpenPanels' in raw).toBe(false)
  })

  it('updateConfigFile keeps the queue alive after a write failure', async () => {
    // Concurrent writes are serialized via a module-level promise queue.
    // Earlier this poisoned forever on the first failure: a rejected
    // promise propagated through every subsequent .then(), silently
    // skipping all later writes. Verify recovery.
    vi.spyOn(console, 'log').mockImplementation(() => {})

    // First write: the config path's PARENT is a file, not a directory, so
    // writeAtomic's mkdir rejects. A merely MISSING parent no longer fails —
    // writeAtomic creates it, which is why this no longer uses a nonexistent dir.
    const blocker = join(dir, 'not-a-directory')
    writeFileSync(blocker, 'x')
    await expect(
      updateConfigFile(blocker, { historyCap: 777 }),
    ).rejects.toThrow()

    // Second write: real dir. If the queue is poisoned this never runs
    // and the assertion below fails (or the await hangs).
    await updateConfigFile(dir, { historyCap: 777 })

    const written = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
    expect(written.historyCap).toBe(777)
  })

  it('backs up an unreadable config.json instead of letting a writer discard it', async () => {
    // readConfigFile collapses a parse failure to {} so a READ stays harmless,
    // but a WRITER that then stores its own fields over that {} would wipe the
    // whole file. Every writer gets this through readConfigForWrite, so none has
    // to reimplement — or forget — the backup.
    const broken = '{ "profiles": [ }'
    writeFileSync(join(dir, 'config.json'), broken)

    await updateConfigFile(dir, { historyCap: 999 })

    const backups = readdirSync(dir).filter((f) => f.startsWith('config.json.unreadable-'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(dir, backups[0]), 'utf8')).toBe(broken)

    const written = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
    expect(written.historyCap).toBe(999)
  })

  it('backs up valid JSON that is not an object, too', async () => {
    const body = '[1,2,3]'
    writeFileSync(join(dir, 'config.json'), body)

    await updateConfigFile(dir, { historyCap: 998 })

    const backups = readdirSync(dir).filter((f) => f.startsWith('config.json.unreadable-'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(dir, backups[0]), 'utf8')).toBe(body)
    expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe(JSON.stringify({ historyCap: 998 }, null, 2))
  })

  it('loads a global cliDebug default (false) and honors config.json', async () => {
    // Explicit default: false before any load.
    expect(config.cliDebug).toBe(false)
    // config.json cliDebug:true is surfaced on the frozen config.
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ cliDebug: true }))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.cliDebug).toBe(true)
    log.mockRestore()
  })

  it('exposes cliDebug as a writable config key', () => {
    expect(WRITABLE_CONFIG_KEYS).toContain('cliDebug')
  })

  it('defaults rowGap to spacious', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.rowGap).toBe('spacious')
  })

  it('honors a rowGap override from config.json', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ rowGap: 'airy' }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.rowGap).toBe('airy')
  })

  it('ignores an invalid rowGap value', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ rowGap: '14px' }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.rowGap).toBe('spacious')
  })

  it('exposes rowGap as a writable config key', () => {
    expect(WRITABLE_CONFIG_KEYS).toContain('rowGap')
  })

  it('defaults transcriptDetail to standard', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.transcriptDetail).toBe('standard')
  })

  it('honors a transcriptDetail override from config.json', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ transcriptDetail: 'classic' }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.transcriptDetail).toBe('classic')
  })

  it('falls back when a removed transcriptDetail mode is persisted', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ transcriptDetail: 'compact' }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.transcriptDetail).toBe('standard')
  })

  it('ignores an invalid transcriptDetail value', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ transcriptDetail: 'loud' }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.transcriptDetail).toBe('standard')
  })

  it('exposes transcriptDetail as a writable config key', () => {
    expect(WRITABLE_CONFIG_KEYS).toContain('transcriptDetail')
  })

  it('defaults textSpacing to spacious', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.textSpacing).toBe('spacious')
  })

  it('honors a textSpacing override from config.json', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ textSpacing: 'airy' }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.textSpacing).toBe('airy')
  })

  it('ignores an invalid textSpacing value', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ textSpacing: '1.7' }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.textSpacing).toBe('spacious')
  })

  it('exposes textSpacing as a writable config key', () => {
    expect(WRITABLE_CONFIG_KEYS).toContain('textSpacing')
  })

  it('defaults fontSize to standard', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.fontSize).toBe('standard')
  })

  it('honors a fontSize override from config.json', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ fontSize: 'xlarge' }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.fontSize).toBe('xlarge')
  })

  it('ignores an invalid fontSize value', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ fontSize: '1.3' }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.fontSize).toBe('standard')
  })

  it('exposes fontSize as a writable config key', () => {
    expect(WRITABLE_CONFIG_KEYS).toContain('fontSize')
  })

  it('defaults animationSpeed to standard', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.animationSpeed).toBe('standard')
  })

  it('honors an animationSpeed override from config.json', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ animationSpeed: 'fast' }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.animationSpeed).toBe('fast')
  })

  it('honors the off animationSpeed preset', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ animationSpeed: 'off' }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.animationSpeed).toBe('off')
  })

  it('ignores an invalid animationSpeed value', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ animationSpeed: '2x' }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.animationSpeed).toBe('standard')
  })

  it('exposes animationSpeed as a writable config key', () => {
    expect(WRITABLE_CONFIG_KEYS).toContain('animationSpeed')
  })

  it('ignores the removed transcript-fold keys from config.json', async () => {
    // The fold and its running-group auto-expand are no longer settings; an
    // old config.json keeps loading and the keys never reach the live config.
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      toolGroupCards: false,
      autoExpandRunningGroups: false,
    }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect('toolGroupCards' in config).toBe(false)
    expect('autoExpandRunningGroups' in config).toBe(false)
  })

  it('no longer exposes the transcript-fold keys as writable config keys', () => {
    expect(WRITABLE_CONFIG_KEYS).not.toContain('toolGroupCards')
    expect(WRITABLE_CONFIG_KEYS).not.toContain('autoExpandRunningGroups')
  })

  it('defaults fileSnapshots on and 2MiB untracked cap', () => {
    expect(config.fileSnapshots).toBe(true)
    expect(config.fileSnapshotsMaxUntrackedBytes).toBe(2 * 1024 * 1024)
  })

  it('ignores non-positive fileSnapshotsMaxUntrackedBytes', async () => {
    const before = config.fileSnapshotsMaxUntrackedBytes
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ fileSnapshotsMaxUntrackedBytes: -1 }))
    await loadConfig(dir)
    expect(config.fileSnapshotsMaxUntrackedBytes).toBe(before)
  })

  it('honors fileSnapshots false from config.json', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ fileSnapshots: false }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.fileSnapshots).toBe(false)
  })

  it('honors fileSnapshotsMaxUntrackedBytes from config.json', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ fileSnapshotsMaxUntrackedBytes: 5 * 1024 * 1024 }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.fileSnapshotsMaxUntrackedBytes).toBe(5 * 1024 * 1024)
  })

  it('exposes fileSnapshots and fileSnapshotsMaxUntrackedBytes as writable config keys', () => {
    expect(WRITABLE_CONFIG_KEYS).toContain('fileSnapshots')
    expect(WRITABLE_CONFIG_KEYS).toContain('fileSnapshotsMaxUntrackedBytes')
  })

  describe('clearCredentials', () => {
    it('clears authToken, baseUrl, and accessToken from config.json', async () => {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({
        profiles: [{ id: 'default', name: 'Default', authToken: 'sk-xxx', baseUrl: 'https://custom.example', modelList: ['m1'], recapModel: 'r' }],
        activeProfileId: 'default',
        accessToken: 'webtok',
      }))
      await clearCredentials(dir)
      const raw = await readConfigFile(dir)
      expect(raw.authToken).toBeUndefined()
      expect(raw.baseUrl).toBeUndefined()
      expect(raw.accessToken).toBeUndefined()
      // clearCredentials already reloads config internally
      expect(config.baseUrl).toBe('https://api.anthropic.com')
      expect(config.authToken).toBeUndefined()
    })
  })

  describe('modelGroups config (removed)', () => {
    it('WRITABLE_CONFIG_KEYS includes profiles and activeProfileId', () => {
      expect(WRITABLE_CONFIG_KEYS).toContain('profiles')
      expect(WRITABLE_CONFIG_KEYS).toContain('activeProfileId')
    })

    it('loadConfig ignores a legacy modelGroups key without wiping the profile', async () => {
      writeFileSync(
        join(dir, 'config.json'),
        JSON.stringify({
          profiles: [{
            id: 'default', name: 'Default', authToken: '', baseUrl: 'https://api.anthropic.com',
            modelList: ['m1'], recapModel: 'r',
            modelGroups: [{ id: 'g1', name: 'G', opus: 'm1' }],
          }],
          activeProfileId: 'default',
        }),
      )
      await loadConfig(dir)
      expect(config.modelList).toEqual(['m1'])
      expect((config as unknown as Record<string, unknown>).modelGroups).toBeUndefined()
    })
  })

  it('updateCheckIntervalMs defaults to 12h when absent', async () => {
    writeFileSync(join(dir, 'config.json'), '{}')
    await loadConfig(dir)
    expect(config.updateCheckIntervalMs).toBe(43_200_000)
  })

  it('updateCheckIntervalMs loads an explicit value verbatim', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ updateCheckIntervalMs: 7_200_000 }))
    await loadConfig(dir)
    expect(config.updateCheckIntervalMs).toBe(7_200_000)
  })

  it('updateCheckIntervalMs accepts 0 (periodic checking disabled)', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ updateCheckIntervalMs: 0 }))
    await loadConfig(dir)
    expect(config.updateCheckIntervalMs).toBe(0)
  })

  it('updateCheckIntervalMs keeps the default for negative or non-number values', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ updateCheckIntervalMs: -5 }))
    await loadConfig(dir)
    expect(config.updateCheckIntervalMs).toBe(43_200_000)
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ updateCheckIntervalMs: 'fast' }))
    await loadConfig(dir)
    expect(config.updateCheckIntervalMs).toBe(43_200_000)
  })

  it('updateCheckIntervalMs rounds fractional values', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ updateCheckIntervalMs: 60_000.7 }))
    await loadConfig(dir)
    expect(config.updateCheckIntervalMs).toBe(60_001)
  })

  it('updateCheckIntervalMs rejects non-finite numbers (1e999 parses to Infinity)', async () => {
    // Infinity would flow through the scheduler's jitter math as NaN and
    // setTimeout(NaN) fires immediately — a probe storm from one config typo.
    writeFileSync(join(dir, 'config.json'), '{"updateCheckIntervalMs": 1e999}')
    await loadConfig(dir)
    expect(config.updateCheckIntervalMs).toBe(43_200_000)
  })
})

describe('provider-profile migration + derived fields', () => {
  let dir: string

  beforeEach(() => {
    dir = tempDir('profiles')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('hard-migrates legacy fields into profiles[0] and deletes the top-level keys', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      authToken: 'legacy-token',
      baseUrl: 'https://gw.example.com/',
      modelList: ['m1', 'm2'],
      recapModel: 'r-model',
      modelContextWindows: { 'vendor/a': 1_000_000, 'vendor/b': 128_000 },
    }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    const raw = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
    expect(raw.profiles).toHaveLength(1)
    expect(raw.profiles[0].authToken).toBe('legacy-token')
    expect(raw.profiles[0].baseUrl).toBe('https://gw.example.com')
    expect(raw.profiles[0].modelContextWindows).toEqual({ 'vendor/a': 1_000_000, 'vendor/b': 128_000 })
    expect(raw.activeProfileId).toBe('default')
    expect(raw.authToken).toBeUndefined()
    expect(raw.modelList).toBeUndefined()
    expect(raw.modelContextWindows).toBeUndefined()
    // Derived fields reflect the migrated profile.
    expect(config.modelList).toEqual(['m1', 'm2'])
    expect(config.authToken).toBe('legacy-token')
  })

  it('is idempotent: a second load with profiles present does not re-migrate', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      profiles: [{ id: 'a', name: 'A', authToken: 'tok', baseUrl: 'https://gw', modelList: ['ma'], recapModel: 'r' }],
      activeProfileId: 'a',
    }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    await loadConfig(dir)
    expect(config.activeProfileId).toBe('a')
    expect(config.modelList).toEqual(['ma'])
  })

  it('normalizes a dangling activeProfileId to the profile the reader resolves', async () => {
    // Left raw, every profile reports isActive:false (GET /profiles) and DELETE
    // /profiles/:id's "cannot delete the active profile" guard matches nothing,
    // so the profile actually in use could be deleted.
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      profiles: [{ id: 'a', name: 'A', authToken: 'tok', baseUrl: 'https://gw', modelList: ['ma'], recapModel: 'r' }],
      activeProfileId: 'typo',
    }))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.activeProfileId).toBe('a')
    expect(config.modelList).toEqual(['ma'])
    log.mockRestore()
  })

  it('derives defaultModel from the active profile modelList[0] and WRITABLE_CONFIG_KEYS no longer lists legacy keys', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      profiles: [
        { id: 'one', name: 'One', authToken: 't1', baseUrl: 'https://gw1', modelList: ['x/one', 'x/two'], recapModel: 'r' },
        { id: 'two', name: 'Two', authToken: 't2', baseUrl: 'https://gw2', modelList: ['y/one'], recapModel: 'r' },
      ],
      activeProfileId: 'two',
    }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    expect(config.defaultModel).toBe('y/one')
    expect(config.baseUrl).toBe('https://gw2')
    expect(WRITABLE_CONFIG_KEYS as readonly string[]).not.toContain('authToken')
    expect(WRITABLE_CONFIG_KEYS as readonly string[]).toContain('profiles')
    expect(WRITABLE_CONFIG_KEYS as readonly string[]).toContain('activeProfileId')
  })

  it('clearCredentials blanks every profile token and baseUrl', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      profiles: [
        { id: 'a', name: 'A', authToken: 't1', baseUrl: 'https://gw1', modelList: ['ma'], modelContextWindows: { ma: 512_000 }, recapModel: 'r' },
        { id: 'b', name: 'B', authToken: 't2', baseUrl: 'https://gw2', modelList: ['mb'], modelContextWindows: { mb: 128_000 }, recapModel: 'r' },
      ],
      activeProfileId: 'a',
    }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(dir)
    await clearCredentials(dir)
    expect(config.authToken).toBeFalsy()
    const raw = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
    expect(raw.profiles.every((p: { authToken: string; baseUrl: string }) => p.authToken === '')).toBe(true)
    expect(raw.profiles[0].baseUrl).toBe('https://api.anthropic.com')
    expect(raw.profiles.every((p: { modelContextWindows?: Record<string, number> }) => p.modelContextWindows === undefined)).toBe(true)
  })
})

describe('--config path override', () => {
  let stateDir: string
  let altDir: string
  let altFile: string

  beforeEach(() => {
    stateDir = tempDir('config-state')
    altDir = tempDir('config-alt')
    altFile = join(altDir, 'shared-config.json')
  })

  afterEach(() => {
    setConfigPath(undefined)
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    rmSync(altDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('reads and writes at the override path, not <stateDir>/config.json', async () => {
    writeFileSync(altFile, JSON.stringify({ historyCap: 123 }))
    setConfigPath(altFile)
    await loadConfig(stateDir)
    expect(config.historyCap).toBe(123)
    await updateConfigFile(stateDir, { historyCap: 321 })
    expect(JSON.parse(readFileSync(altFile, 'utf8')).historyCap).toBe(321)
    expect(() => readFileSync(join(stateDir, 'config.json'))).toThrow()
  })

  it('scaffolds the override file (and its dir) when missing', async () => {
    const nested = join(altDir, 'nested', 'config.json')
    setConfigPath(nested)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(stateDir)
    expect(existsSync(nested)).toBe(true)
    expect(() => readFileSync(join(stateDir, 'config.json'))).toThrow()
    log.mockRestore()
  })

  it('does not bake a model id into the scaffolded config', async () => {
    // The scaffold used to write the (then hardcoded) recap/commit default
    // into profiles[0], so every fresh install froze a model id on disk that
    // a third-party gateway could not route. Absent = unset = session model.
    const nested = join(altDir, 'scaffold', 'config.json')
    setConfigPath(nested)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(stateDir)
    log.mockRestore()

    const scaffolded = JSON.parse(readFileSync(nested, 'utf8'))
    expect(scaffolded.profiles[0]).not.toHaveProperty('recapModel')

    // Reloading that scaffolded file must resolve to "unset", not a model id.
    await loadConfig(stateDir)
    expect(config.recapModel).toBe('')
  })

  it('expands a leading ~ to the home directory', () => {
    setConfigPath('~/.claude-react-web/config.json')
    expect(getConfigPath('/state')).toBe(join(homedir(), '.claude-react-web', 'config.json'))
  })

  it('falls back to <stateDir>/config.json when cleared', () => {
    setConfigPath(undefined)
    expect(getConfigPath('/state')).toBe(join('/state', 'config.json'))
  })

  it('mentions.payload.enabled: nested on-disk shape, default on, only false disables', async () => {
    setConfigPath(undefined)
    expect(config.mentionsPayloadEnabled).toBe(true)
    writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ mentions: { payload: { enabled: false } } }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await loadConfig(stateDir)
    expect(config.mentionsPayloadEnabled).toBe(false)

    // A malformed value falls back to ON: a typo must not silently disable
    // the feature.
    writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ mentions: { payload: { enabled: 'nope' } } }))
    await loadConfig(stateDir)
    expect(config.mentionsPayloadEnabled).toBe(true)
  })

  it('mentions.payload.enabled: the dotted writable key writes and clears the nested object', async () => {
    setConfigPath(undefined)
    expect(WRITABLE_CONFIG_KEYS).toContain('mentions.payload.enabled')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await updateConfigFile(stateDir, { 'mentions.payload.enabled': false })
    expect(config.mentionsPayloadEnabled).toBe(false)
    let raw = JSON.parse(readFileSync(join(stateDir, 'config.json'), 'utf8')) as Record<string, unknown>
    expect(raw).toMatchObject({ mentions: { payload: { enabled: false } } })
    expect('mentions.payload.enabled' in raw).toBe(false)

    // Clearing prunes the empty parents instead of leaving `{ mentions: { payload: {} } }`.
    await updateConfigFile(stateDir, { 'mentions.payload.enabled': null })
    expect(config.mentionsPayloadEnabled).toBe(true)
    raw = JSON.parse(readFileSync(join(stateDir, 'config.json'), 'utf8')) as Record<string, unknown>
    expect('mentions' in raw).toBe(false)
  })
})
