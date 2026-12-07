import { describe, expect, it } from 'vitest'
import { validateManifest } from './manifest-validator.js'
import type { PluginManifest } from './manifest.js'

const base: PluginManifest = {
  manifestVersion: 2,
  id: 'com.example.plugin',
  name: 'Example',
  version: '1.0.0',
  engines: { claudeReactWeb: '^2.5.0', pluginApi: '^2.0.0', node: '>=20' },
  runtime: { service: 'dist/service.mjs' },
  permissions: ['storage'],
  contributes: {},
}

const opts = { hostVersion: '2.6.0', hostNodeMajor: 20 }

function withSources(sources: unknown[]): PluginManifest {
  return { ...base, contributes: { mentionSources: sources as never } }
}

describe('validateManifest — mention sources (phase 5.3)', () => {
  it('accepts a well-formed source and keeps its order/hint fields', () => {
    const r = validateManifest(withSources([{ id: 'com.example.plugin.jira', prefix: 'jira:', title: 'Jira', order: 5 }]), opts)
    expect(r.errors).toEqual([])
    expect(r.contributions?.mentionSources).toEqual([
      { id: 'com.example.plugin.jira', prefix: 'jira:', title: 'Jira', order: 5 },
    ])
  })

  it('reserves the built-in prefixes', () => {
    for (const prefix of ['agent:', 'plugin:', 'url:', 'session:']) {
      const r = validateManifest(withSources([{ id: 'com.example.plugin.x', prefix, title: 'X' }]), opts)
      expect(r.contributions?.mentionSources).toEqual([])
      expect(r.warnings.join('\n')).toContain('invalid prefix')
    }
  })

  it('rejects a malformed prefix and a source id outside the plugin id', () => {
    const r = validateManifest(
      withSources([
        { id: 'com.example.plugin.a', prefix: 'Jira!', title: 'A' },
        { id: 'com.other.b', prefix: 'other:', title: 'B' },
      ]),
      opts,
    )
    expect(r.contributions?.mentionSources).toEqual([])
    expect(r.warnings.join('\n')).toContain('invalid prefix')
    expect(r.warnings.join('\n')).toContain("must be prefixed by plugin id")
  })

  it('drops a duplicate prefix within one plugin and requires a title', () => {
    const r = validateManifest(
      withSources([
        { id: 'com.example.plugin.a', prefix: 'jira:', title: 'A' },
        { id: 'com.example.plugin.b', prefix: 'jira:', title: 'B' },
        { id: 'com.example.plugin.c', prefix: 'linear:', title: '' },
      ]),
      opts,
    )
    expect(r.contributions?.mentionSources?.map((s) => s.id)).toEqual(['com.example.plugin.a'])
    expect(r.warnings.join('\n')).toContain('declared twice')
    expect(r.warnings.join('\n')).toContain('title is required')
  })

  it('rejects a malformed when clause', () => {
    const r = validateManifest(
      withSources([{ id: 'com.example.plugin.a', prefix: 'jira:', title: 'A', when: 'session.active ==' }]),
      opts,
    )
    expect(r.contributions?.mentionSources).toEqual([])
    expect(r.warnings.join('\n')).toContain("malformed 'when'")
  })
})
