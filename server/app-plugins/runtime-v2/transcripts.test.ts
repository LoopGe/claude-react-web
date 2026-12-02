import { describe, expect, it, vi } from 'vitest'
import { createTranscriptsService } from './transcripts.js'
import { TranscriptImporterRegistry } from '../../transcript-importers/registry.js'
import type { PluginTranscriptImporterContribution } from '../../../shared/app-plugins/contributions.js'

const declared: PluginTranscriptImporterContribution[] = [{
  id: 'claude-adoption.claude-react-web.claude-cli',
  title: 'Claude CLI',
  format: 'claude-cli',
  roots: ['claude.projects'],
  adoptOnResume: true,
}]

function handler() {
  return {
    async scan() { return [] },
    async convert() { return { ok: true as const, events: [] } },
  }
}

describe('createTranscriptsService', () => {
  it('registers only the declared local id and leases it to the registry', () => {
    const registry = new TranscriptImporterRegistry()
    const checker = { assert: vi.fn() }
    const service = createTranscriptsService({
      pluginId: 'claude-adoption.claude-react-web',
      declared,
      registry,
      checker: checker as any,
      rootPaths: { 'claude.projects': '/tmp/claude/projects' },
    })
    const lease = service.register('claude-cli', handler())
    expect(registry.list()).toHaveLength(1)
    expect(registry.list()[0]).toMatchObject({ id: 'claude-adoption.claude-react-web.claude-cli', active: true })
    expect(checker.assert.mock.calls.map((c) => c[0])).toEqual([
      'sessions.transcript.read',
      'sessions.transcript.import',
    ])
    service.dispose()
    expect(registry.list()).toHaveLength(0)
    lease.dispose()
    expect(registry.list()).toHaveLength(0)
  })

  it('refuses an undeclared id and a duplicate local registration', () => {
    const registry = new TranscriptImporterRegistry()
    const service = createTranscriptsService({
      pluginId: 'claude-adoption.claude-react-web',
      declared,
      registry,
      checker: { assert: vi.fn() } as any,
      rootPaths: { 'claude.projects': '/tmp/claude/projects' },
    })
    expect(() => service.register('not-declared', handler())).toThrow('undeclared')
    service.register('claude-cli', handler())
    expect(() => service.register('claude-cli', handler())).toThrow('already registered')
  })

  it('does not register when the read permission is missing', () => {
    const registry = new TranscriptImporterRegistry()
    const service = createTranscriptsService({
      pluginId: 'claude-adoption.claude-react-web',
      declared,
      registry,
      checker: { assert: () => { throw new Error('missing permission') } } as any,
      rootPaths: { 'claude.projects': '/tmp/claude/projects' },
    })
    expect(() => service.register('claude-cli', handler())).toThrow('missing permission')
    expect(registry.list()).toHaveLength(0)
  })
})
