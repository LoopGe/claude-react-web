import { describe, expect, it } from 'vitest'
import {
  DEFAULT_WORKSPACE_INSTRUCTION_CONFIG,
  isInstructionCandidateAllowed,
  orderedInstructionCandidates,
  resolveWorkspaceInstructionConfig,
  serializeWorkspaceInstructionConfig,
} from './workspace-instructions.js'

describe('resolveWorkspaceInstructionConfig', () => {
  it('returns the legacy defaults when the object is absent or null', () => {
    for (const raw of [undefined, null]) {
      const { config, warnings } = resolveWorkspaceInstructionConfig(raw)
      expect(config).toBe(DEFAULT_WORKSPACE_INSTRUCTION_CONFIG)
      expect(warnings).toEqual([])
    }
    expect(DEFAULT_WORKSPACE_INSTRUCTION_CONFIG).toEqual({
      maxBytes: 65_536,
      maxSourceBytes: 1_048_576,
      projectRootMarkers: ['.git'],
      instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md'],
      localInstructionFileCandidates: ['AGENTS.local.md', 'CLAUDE.local.md'],
    })
    expect(orderedInstructionCandidates(DEFAULT_WORKSPACE_INSTRUCTION_CONFIG)).toEqual([
      'AGENTS.md',
      'CLAUDE.md',
      '.claude/CLAUDE.md',
      'AGENTS.local.md',
      'CLAUDE.local.md',
    ])
  })

  it('merges present fields over defaults', () => {
    const { config, warnings } = resolveWorkspaceInstructionConfig({
      maxBytes: 4096,
      instructionFileCandidates: ['AGENTS.md', 'RULES.md'],
    })
    expect(warnings).toEqual([])
    expect(config.maxBytes).toBe(4096)
    expect(config.maxSourceBytes).toBe(1_048_576)
    expect(config.instructionFileCandidates).toEqual(['AGENTS.md', 'RULES.md'])
    expect(config.localInstructionFileCandidates).toEqual(['AGENTS.local.md', 'CLAUDE.local.md'])
  })

  it('accepts maxBytes 0 (disabled) and rejects invalid budgets with a warning', () => {
    expect(resolveWorkspaceInstructionConfig({ maxBytes: 0 }).config.maxBytes).toBe(0)
    for (const value of [-1, 1.5, '65536', null]) {
      const { config, warnings } = resolveWorkspaceInstructionConfig({ maxBytes: value })
      expect(config.maxBytes).toBe(65_536)
      expect(warnings).toHaveLength(1)
    }
    for (const value of [0, -1, 1.5, '1048576', null]) {
      const { config, warnings } = resolveWorkspaceInstructionConfig({ maxSourceBytes: value })
      expect(config.maxSourceBytes).toBe(1_048_576)
      expect(warnings).toHaveLength(1)
    }
  })

  it('sanitizes arrays, drops invalid/duplicate entries, and falls back when nothing valid remains', () => {
    const markers = resolveWorkspaceInstructionConfig({
      projectRootMarkers: [' .git ', 'package.json', '.git', '.', '..', 'a/b', ''],
    })
    expect(markers.config.projectRootMarkers).toEqual(['.git', 'package.json'])
    expect(markers.warnings).toHaveLength(1)

    const allInvalid = resolveWorkspaceInstructionConfig({ projectRootMarkers: ['a/b'] })
    expect(allInvalid.config.projectRootMarkers).toEqual(['.git'])
    expect(allInvalid.warnings).toHaveLength(1)

    const candidates = resolveWorkspaceInstructionConfig({
      instructionFileCandidates: ['AGENTS.md', '/abs.md', 'C:/win.md', '../up.md', 'a//b.md', 'a\\b.md', '', 'AGENTS.md', '.claude/CLAUDE.md'],
    })
    expect(candidates.config.instructionFileCandidates).toEqual(['AGENTS.md', '.claude/CLAUDE.md'])
    expect(candidates.warnings).toHaveLength(1)

    const explicitEmpty = resolveWorkspaceInstructionConfig({ localInstructionFileCandidates: [] })
    expect(explicitEmpty.config.localInstructionFileCandidates).toEqual([])
    expect(explicitEmpty.warnings).toEqual([])
  })

  it('drops cross-list duplicates, keeping the base candidate', () => {
    const { config, warnings } = resolveWorkspaceInstructionConfig({
      instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md'],
      localInstructionFileCandidates: ['AGENTS.md', 'CLAUDE.local.md'],
    })
    expect(config.localInstructionFileCandidates).toEqual(['CLAUDE.local.md'])
    expect(warnings).toEqual([
      'workspaceInstructions.localInstructionFileCandidates: dropped duplicate "AGENTS.md" already listed in instructionFileCandidates',
    ])
  })

  it('rejects non-object values and freezes the result', () => {
    for (const raw of ['x', 1, [], true]) {
      const { config, warnings } = resolveWorkspaceInstructionConfig(raw)
      expect(config).toBe(DEFAULT_WORKSPACE_INSTRUCTION_CONFIG)
      expect(warnings).toHaveLength(1)
    }
    const { config } = resolveWorkspaceInstructionConfig({ instructionFileCandidates: ['AGENTS.md'] })
    expect(Object.isFrozen(config)).toBe(true)
    expect(Object.isFrozen(config.instructionFileCandidates)).toBe(true)
    expect(Object.isFrozen(config.projectRootMarkers)).toBe(true)
  })

  it('allows configured candidates, filters removed conventional ones, and keeps custom plugin names', () => {
    const configured = new Set(['CLAUDE.md'])
    expect(isInstructionCandidateAllowed('CLAUDE.md', configured)).toBe(true)
    expect(isInstructionCandidateAllowed('AGENTS.md', configured)).toBe(false)
    expect(isInstructionCandidateAllowed('rules.md', configured)).toBe(true)
    const allRemoved = new Set<string>()
    expect(isInstructionCandidateAllowed('AGENTS.md', allRemoved)).toBe(false)
    expect(isInstructionCandidateAllowed('rules.md', allRemoved)).toBe(true)
  })

  it('serializes semantically equal configs identically regardless of property order', () => {
    const reordered: typeof DEFAULT_WORKSPACE_INSTRUCTION_CONFIG = {
      localInstructionFileCandidates: DEFAULT_WORKSPACE_INSTRUCTION_CONFIG.localInstructionFileCandidates,
      instructionFileCandidates: DEFAULT_WORKSPACE_INSTRUCTION_CONFIG.instructionFileCandidates,
      projectRootMarkers: DEFAULT_WORKSPACE_INSTRUCTION_CONFIG.projectRootMarkers,
      maxSourceBytes: DEFAULT_WORKSPACE_INSTRUCTION_CONFIG.maxSourceBytes,
      maxBytes: DEFAULT_WORKSPACE_INSTRUCTION_CONFIG.maxBytes,
    }
    expect(serializeWorkspaceInstructionConfig(reordered))
      .toBe(serializeWorkspaceInstructionConfig(DEFAULT_WORKSPACE_INSTRUCTION_CONFIG))
  })
})