import { describe, expect, it } from 'vitest'
import type { ContextUsage } from '../types/context-usage'
import {
  buildContextBreakdown,
  contextCategoryId,
  formatContextShare,
} from './context-breakdown'

function usage(overrides: Partial<ContextUsage>): ContextUsage {
  return {
    totalTokens: 40_000,
    maxTokens: 200_000,
    rawMaxTokens: 200_000,
    percentage: 20,
    model: 'test-model',
    ...overrides,
  }
}

describe('contextCategoryId', () => {
  it('classifies canonical names case-insensitively and keeps unknown rows as other', () => {
    expect(contextCategoryId('System prompt')).toBe('system')
    expect(contextCategoryId(' system tools ')).toBe('tools')
    expect(contextCategoryId('MCP server instructions')).toBe('mcpInstructions')
    expect(contextCategoryId('MCP tools')).toBe('mcpTools')
    expect(contextCategoryId('MCP tools (deferred)')).toBe('mcpTools')
    expect(contextCategoryId('Skills')).toBe('skills')
    expect(contextCategoryId('Memory Files')).toBe('memoryFiles')
    expect(contextCategoryId('Memory')).toBe('memory')
    expect(contextCategoryId('Compaction checkpoint')).toBe('checkpoint')
    expect(contextCategoryId('Messages')).toBe('messages')
    expect(contextCategoryId('Brand new row')).toBe('other')
  })
})

describe('formatContextShare', () => {
  it('rounds large shares and keeps one decimal below 2%', () => {
    expect(formatContextShare(null)).toBe('—')
    expect(formatContextShare(0)).toBe('0%')
    expect(formatContextShare(0.001)).toBe('0.1%')
    expect(formatContextShare(0.0104)).toBe('1.0%')
    expect(formatContextShare(0.15)).toBe('15%')
    expect(formatContextShare(0.675)).toBe('68%')
  })
})

describe('buildContextBreakdown', () => {
  it('groups used rows into session/config, shares by used tokens, and computes headroom', () => {
    const breakdown = buildContextBreakdown(usage({
      autoCompactThreshold: 160_000,
      categories: [
        { name: 'System prompt', tokens: 4_000, kind: 'used' },
        { name: 'System tools', tokens: 6_000, kind: 'used' },
        { name: 'MCP tools', tokens: 1_000, kind: 'used' },
        { name: 'MCP server instructions', tokens: 200, kind: 'used' },
        { name: 'Skills', tokens: 400, kind: 'used' },
        { name: 'Memory Files', tokens: 1_200, kind: 'used' },
        { name: 'Memory', tokens: 200, kind: 'used' },
        { name: 'Messages', tokens: 27_000, kind: 'used' },
        { name: 'Empty row', tokens: 0, kind: 'used' },
        { name: 'Autocompact buffer', tokens: 40_000, kind: 'buffer' },
        { name: 'Free space', tokens: 120_000, kind: 'free' },
      ],
    }))

    expect(breakdown.window).toBe(200_000)
    expect(breakdown.usedTokens).toBe(40_000)
    expect(breakdown.usedPct).toBe(20)
    expect(breakdown.level).toBe('ok')
    expect(breakdown.threshold).toBe(160_000)
    expect(breakdown.thresholdPct).toBe(80)
    expect(breakdown.bufferTokens).toBe(40_000)
    expect(breakdown.freeTokens).toBe(120_000)
    expect(breakdown.usedRows.some((row) => row.name === 'Empty row')).toBe(false)

    const [session, config] = breakdown.groups
    expect(session!.id).toBe('session')
    expect(session!.tokens).toBe(27_000)
    expect(session!.share).toBeCloseTo(0.675)
    expect(session!.rows.map((row) => row.id)).toEqual(['messages'])
    expect(config!.id).toBe('config')
    expect(config!.tokens).toBe(13_000)
    expect(config!.share).toBeCloseTo(0.325)
    expect(config!.rows.map((row) => row.id)).toEqual([
      'system',
      'tools',
      'mcpTools',
      'mcpInstructions',
      'skills',
      'memoryFiles',
      'memory',
    ])
    const tools = config!.rows.find((row) => row.id === 'tools')!
    expect(tools.share).toBeCloseTo(0.15)
    expect(tools.windowShare).toBeCloseTo(0.03)
  })

  it('attaches sorted drill-down children for skills, memory files and MCP servers', () => {
    const breakdown = buildContextBreakdown(usage({
      totalTokens: 10_000,
      maxTokens: 100_000,
      rawMaxTokens: 100_000,
      percentage: 10,
      categories: [
        { name: 'Skills', tokens: 2_000, kind: 'used' },
        { name: 'MCP tools', tokens: 3_000, kind: 'used' },
        { name: 'MCP server instructions', tokens: 400, kind: 'used' },
        { name: 'Memory Files', tokens: 1_000, kind: 'used' },
        { name: 'Messages', tokens: 3_600, kind: 'used' },
      ],
      skills: {
        includedSkills: 2,
        totalSkills: 2,
        tokenCount: 1_000,
        skillFrontmatter: [
          { name: 'small', source: 'userSettings', tokens: 300 },
          { name: 'big', source: 'plugin', pluginName: 'demo', tokens: 700 },
        ],
      },
      mcpTools: [
        { name: 'search', serverName: 'Exa', tokens: 2_000, isLoaded: true },
        { name: 'fetch', serverName: 'exa', tokens: 1_000, isLoaded: true },
        { name: 'run', serverName: 'local', tokens: 500, isLoaded: false },
      ],
      mcpInstructions: [{ serverName: 'Exa', tokens: 400 }],
      memoryFiles: [
        { path: '/repo/AGENTS.md', type: 'Project', tokens: 700 },
        { path: 'C:\\Users\\me\\.claude\\CLAUDE.md', type: 'User', tokens: 300 },
      ],
    }))

    const rows = breakdown.usedRows
    const skills = rows.find((row) => row.id === 'skills')!
    expect(skills.children.map((child) => [child.name, child.tokens])).toEqual([
      ['big', 700],
      ['small', 300],
    ])
    expect(skills.children[0]!.hint).toBe('demo')
    expect(skills.children[0]!.share).toBeCloseTo(0.07)

    const mcpTools = rows.find((row) => row.id === 'mcpTools')!
    // Case-folded join: Exa + exa are one server; unloaded-only `local` is
    // skipped because it occupies no window.
    expect(mcpTools.children.map((child) => [child.name, child.tokens])).toEqual([['Exa', 3_000]])

    const mcpInstructions = rows.find((row) => row.id === 'mcpInstructions')!
    expect(mcpInstructions.children.map((child) => [child.name, child.tokens])).toEqual([['Exa', 400]])

    const memory = rows.find((row) => row.id === 'memoryFiles')!
    expect(memory.children.map((child) => [child.name, child.hint, child.tokens])).toEqual([
      ['AGENTS.md', 'Project', 700],
      ['CLAUDE.md', 'User', 300],
    ])
  })

  it('groups the compaction checkpoint under Session alongside Messages', () => {
    const breakdown = buildContextBreakdown(usage({
      totalTokens: 10_000,
      maxTokens: 100_000,
      rawMaxTokens: 100_000,
      percentage: 10,
      categories: [
        { name: 'System prompt', tokens: 1_000, kind: 'used' },
        { name: 'Compaction checkpoint', tokens: 5_000, kind: 'used' },
        { name: 'Messages', tokens: 4_000, kind: 'used' },
      ],
    }))
    const [session, config] = breakdown.groups
    expect(session!.rows.map((row) => [row.id, row.tokens, row.share])).toEqual([
      ['checkpoint', 5_000, 0.5],
      ['messages', 4_000, 0.4],
    ])
    expect(config!.rows.map((row) => row.id)).toEqual(['system'])
  })

  it('falls back to legacy aggregate fields when categories are absent', () => {
    const breakdown = buildContextBreakdown(usage({
      totalTokens: 5_000,
      maxTokens: 200_000,
      rawMaxTokens: 200_000,
      percentage: 2.5,
      memoryFiles: [{ path: '/a/AGENTS.md', type: 'Project', tokens: 1_200 }],
      mcpTools: { tokenCount: 800 },
    }))
    const rows = breakdown.usedRows
    expect(rows.map((row) => [row.id, row.tokens, row.share])).toEqual([
      ['memoryFiles', 1_200, 0.24],
      ['mcpTools', 800, 0.16],
    ])
    // No explicit free/buffer row: free space is derived from the window.
    expect(breakdown.bufferTokens).toBe(0)
    expect(breakdown.freeTokens).toBe(195_000)
    expect(breakdown.groups[0]!.rows).toEqual([])
    expect(breakdown.groups[1]!.rows).toHaveLength(2)
  })

  it('keeps unknown categories visible under config & rules and tracks deferred rows separately', () => {
    const breakdown = buildContextBreakdown(usage({
      totalTokens: 1_000,
      maxTokens: 100_000,
      rawMaxTokens: 100_000,
      percentage: 1,
      categories: [
        { name: 'Messages', tokens: 1_000, kind: 'used' },
        { name: 'Custom block', tokens: 500, kind: 'used' },
        { name: 'MCP tools (deferred)', tokens: 2_000, kind: 'deferred' },
      ],
    }))
    expect(breakdown.groups[1]!.rows.map((row) => [row.name, row.id])).toEqual([
      ['Custom block', 'other'],
    ])
    expect(breakdown.deferredRows.map((row) => [row.id, row.tokens])).toEqual([
      ['mcpTools', 2_000],
    ])
    expect(breakdown.deferredRows[0]!.share).toBeNull()
  })
})
