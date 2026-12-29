import { describe, expect, it, vi } from 'vitest'
import {
  commandCatalog,
  mcpInstructionsSection,
  mcpPromptCommands,
  renderMcpPromptCommand,
} from './catalog.js'
import type { NativeMcpConnections } from '../mcp/connections.js'
import type { NativeCommand } from '../commands.js'

const command = (name: string, description = ''): NativeCommand => ({
  name,
  description,
  argumentHint: '',
  builtin: false,
})

describe('native prompt catalog helpers', () => {
  it('mcpInstructionsSection renders connected server instructions and guards partial stubs', () => {
    expect(mcpInstructionsSection(undefined)).toBe('')
    expect(mcpInstructionsSection({} as NativeMcpConnections)).toBe('')
    expect(mcpInstructionsSection({ instructions: () => [] } as unknown as NativeMcpConnections)).toBe('')
    const mcp = {
      instructions: () => [
        { server: 'alpha', instructions: 'use alpha' },
        { server: 'beta', instructions: 'use beta' },
      ],
    } as unknown as NativeMcpConnections
    expect(mcpInstructionsSection(mcp)).toBe([
      '# MCP Server Instructions',
      'The following MCP servers have provided instructions for how to use their tools and resources:',
      '## alpha',
      'use alpha',
      '## beta',
      'use beta',
    ].join('\n'))
  })

  it('mcpPromptCommands projects connected MCP prompts and guards partial stubs', () => {
    expect(mcpPromptCommands(undefined)).toEqual([])
    expect(mcpPromptCommands({} as NativeMcpConnections)).toEqual([])
    const mcp = {
      promptCommands: () => [
        { server: 'docs', name: 'search', description: 'find docs', arguments: [{ name: 'query', required: true }] },
      ],
    } as unknown as NativeMcpConnections
    expect(mcpPromptCommands(mcp)).toEqual([{
      name: 'mcp__docs__search',
      description: 'find docs',
      argumentHint: 'query',
      builtin: false,
      mcpPrompt: { server: 'docs', prompt: 'search', arguments: [{ name: 'query', required: true }] },
    }])
  })

  it('renderMcpPromptCommand maps typed args and renders the prompt messages', async () => {
    const getPrompt = vi.fn(async () => ({
      messages: [{ role: 'user', content: { type: 'text', text: 'rendered' } }],
    }))
    const mcp = { getPrompt } as unknown as NativeMcpConnections
    const row: NativeCommand = {
      ...command('mcp__docs__search'),
      mcpPrompt: { server: 'docs', prompt: 'search', arguments: [{ name: 'query', required: true }] },
    }
    await expect(renderMcpPromptCommand(mcp, row, 'hello world', new AbortController().signal))
      .resolves.toBe('rendered')
    expect(getPrompt).toHaveBeenCalledWith('docs', 'search', { query: 'hello' }, expect.any(AbortSignal))
    await expect(renderMcpPromptCommand(undefined, row, 'x', new AbortController().signal))
      .rejects.toThrow('MCP prompt command is not available: mcp__docs__search')
  })

  it('commandCatalog dedupes case-insensitively with builtin > custom > plugin > mcp > skill precedence', () => {
    const skills = [{ name: 'INIT' }, { name: 'Foo' }, { name: 'bar' }, { name: 'only-skill' }]
    const rows = commandCatalog(
      [command('init', 'custom init'), command('foo', 'custom foo')],
      [command('FOO', 'plugin foo'), command('bar', 'plugin bar')],
      skills as never,
      [command('BAR', 'mcp bar')],
    )
    const byKey = new Map(rows.map((r) => [r.name.toLowerCase(), r]))
    expect(byKey.get('init')).toMatchObject({ builtin: true })
    expect(byKey.get('init')?.description).not.toBe('custom init')
    expect(byKey.get('foo')).toMatchObject({ name: 'foo', description: 'custom foo' })
    expect(byKey.get('bar')).toMatchObject({ name: 'bar', description: 'plugin bar' })
    expect(byKey.has('only-skill')).toBe(true)
    expect(rows.filter((r) => r.name.toLowerCase() === 'foo')).toHaveLength(1)
    expect(rows.some((r) => r.name === 'FOO')).toBe(false)
  })
})
