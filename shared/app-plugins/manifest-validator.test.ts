import { describe, expect, it } from 'vitest'
import { validateManifest } from './manifest-validator.js'
import { HOST_PLUGIN_API_VERSION } from './manifest.js'
import { satisfiesRange } from './validation.js'
import type { PluginManifest } from './manifest.js'

const base: PluginManifest = {
  manifestVersion: 2,
  id: 'com.example.plugin',
  name: 'Example',
  version: '1.0.0',
  engines: { claudeReactWeb: '^2.5.0', pluginApi: '^2.0.0', node: '>=20' },
  runtime: { service: 'dist/service.mjs' },
  permissions: ['storage', { permission: 'network.fetch', params: { hosts: ['api.example.com'] } }],
  contributes: {
    commands: [
      { id: 'com.example.plugin.run', title: 'Run' },
      { id: 'com.example.plugin.select', title: 'On selection', category: 'message.selection' },
    ],
    contextMenus: [
      { id: 'com.example.plugin.menu', location: 'message.selectionContextMenu', commandId: 'com.example.plugin.select', title: 'Example' },
    ],
    actions: [
      { id: 'com.example.plugin.header', location: 'chat.header', commandId: 'com.example.plugin.run', title: 'Run' },
    ],
    configuration: { properties: [{ key: 'com.example.plugin.target', type: 'string', title: 'Target', default: 'a' }] },
  },
}

const opts = { hostVersion: '2.6.0', hostNodeMajor: 20 }

describe('validateManifest — connector declaration', () => {
  const withConnector = (
    connector: Record<string, unknown>,
    overrides: Partial<PluginManifest> = {},
  ): PluginManifest => ({
    ...base,
    permissions: ['mcp.register', 'process.execute', 'skills.upstream'],
    contributes: { ...base.contributes, connector: connector as never },
    ...overrides,
  })

  it('accepts a well-formed mcp connector and keeps it in resolved contributions', () => {
    const r = validateManifest(withConnector({
      kind: 'mcp',
      title: { en: 'Linear', zh: 'Linear' },
      description: 'Connect Linear.',
      icon: 'assets/icon.svg',
    }), opts)
    expect(r.errors).toEqual([])
    expect(r.ok).toBe(true)
    expect(r.contributions?.connector).toEqual({
      kind: 'mcp',
      title: { en: 'Linear', zh: 'Linear' },
      description: 'Connect Linear.',
      icon: 'assets/icon.svg',
    })
  })

  it('accepts a cli connector with process.execute', () => {
    const r = validateManifest(withConnector({ kind: 'cli' }), opts)
    expect(r.errors).toEqual([])
    expect(r.contributions?.connector).toEqual({ kind: 'cli' })
  })

  it('accepts a scoped mcp.register allowlist (the server scope is checked at registration)', () => {
    const r = validateManifest(withConnector(
      { kind: 'mcp' },
      { permissions: [{ permission: 'mcp.register', params: { servers: ['linear'] } }] },
    ), opts)
    expect(r.errors).toEqual([])
    expect(r.ok).toBe(true)
  })

  it('requires a service half and the permission for its route', () => {
    const mcpNoPerm = validateManifest(
      withConnector({ kind: 'mcp' }, { permissions: ['storage'] }),
      opts,
    )
    expect(mcpNoPerm.ok).toBe(false)
    expect(mcpNoPerm.errors.join(' ')).toContain("permission 'mcp.register'")
    const cliNoPerm = validateManifest(
      withConnector({ kind: 'cli' }, { permissions: ['mcp.register'] }),
      opts,
    )
    expect(cliNoPerm.ok).toBe(false)
    expect(cliNoPerm.errors.join(' ')).toContain("permission 'process.execute'")
    const clientOnly = validateManifest(
      withConnector({ kind: 'mcp' }, { runtime: { client: 'dist/client.mjs' } }),
      opts,
    )
    expect(clientOnly.ok).toBe(false)
    expect(clientOnly.errors.join(' ')).toContain('requires runtime.service')
  })

  it('rejects a bad kind, an escaping icon, and non-localized labels', () => {
    expect(validateManifest(withConnector({ kind: 'other' }), opts).errors.join(' '))
      .toContain("must be 'mcp' or 'cli'")
    expect(validateManifest(withConnector({ kind: 'mcp', icon: '../escape.svg' }), opts).errors.join(' '))
      .toContain('contributes.connector.icon')
    expect(validateManifest(withConnector({ kind: 'mcp', title: 42 }), opts).errors.join(' '))
      .toContain('contributes.connector.title')
  })
})

describe('validateManifest — happy path', () => {
  it('accepts a well-formed manifest', () => {
    const r = validateManifest(base, opts)
    expect(r.errors).toEqual([])
    expect(r.ok).toBe(true)
    expect(r.permissions).toHaveLength(2)
    expect(r.contributions?.commands).toHaveLength(2)
    expect(r.contributions?.contextMenus).toHaveLength(1)
    expect(r.contributions?.actions).toHaveLength(1)
    expect(r.contributions?.configuration.properties).toHaveLength(1)
  })
})

describe('validateManifest — structural errors', () => {
  it('rejects an unknown manifestVersion', () => {
    const r = validateManifest({ ...base, manifestVersion: 3 as unknown as 1 }, opts)
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toMatch(/manifestVersion/)
  })

  it('rejects manifest v1 with a migration pointer', () => {
    const r = validateManifest({ ...base, manifestVersion: 1 }, opts)
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toMatch(/manifest v2/)
    expect(r.errors.join()).toMatch(/migration-v2\.md/)
  })

  it('accepts manifestVersion 2', () => {
    const v2: PluginManifest = {
      ...base,
      manifestVersion: 2,
      runtime: { service: 'dist/service.mjs', client: 'dist/client.mjs' },
    }
    const r = validateManifest(v2, opts)
    expect(r.errors).toEqual([])
    expect(r.ok).toBe(true)
  })

  it('a v2 plugin may be client-only', () => {
    const r = validateManifest(
      { ...base, manifestVersion: 2, runtime: { client: 'dist/client.mjs' } },
      opts,
    )
    expect(r.ok).toBe(true)
  })

  it('a v2 plugin needs at least one runtime entry', () => {
    const r = validateManifest({ ...base, manifestVersion: 2, runtime: {} }, opts)
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toMatch(/at least one of service \/ client/)
  })

  it('accepts a top-level plugin icon path and rejects an escaping one', () => {
    expect(validateManifest({ ...base, icon: 'icon.svg' }, opts).errors).toEqual([])
    expect(validateManifest({ ...base, icon: 'assets/icon.png' }, opts).errors).toEqual([])
    const bad = validateManifest({ ...base, icon: '../escape.svg' }, opts)
    expect(bad.ok).toBe(false)
    expect(bad.errors.join(' ')).toContain('icon:')
    expect(validateManifest({ ...base, icon: 42 as unknown as string }, opts).errors.join(' ')).toContain('icon:')
  })

  it('rejects bad id', () => {
    const r = validateManifest({ ...base, id: 'Bad Id' }, opts)
    expect(r.ok).toBe(false)
  })

  it('rejects missing runtime.service', () => {
    const r = validateManifest({ ...base, runtime: { service: '' } }, opts)
    expect(r.ok).toBe(false)
  })

  it('rejects absolute service path', () => {
    const r = validateManifest({ ...base, runtime: { service: '/evil.mjs' } }, opts)
    expect(r.ok).toBe(false)
  })

  it('rejects non-.mjs service', () => {
    const r = validateManifest({ ...base, runtime: { service: 'dist/service.js' } }, opts)
    expect(r.ok).toBe(false)
  })

  it('rejects engines mismatch', () => {
    const r = validateManifest({ ...base, engines: { claudeReactWeb: '^3.0.0', pluginApi: '^2.0.0', node: '>=20' } }, opts)
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toMatch(/claudeReactWeb/)
  })

  it('rejects node mismatch', () => {
    const r = validateManifest({ ...base, engines: { claudeReactWeb: '^2.5.0', pluginApi: '^2.0.0', node: '>=99' } }, opts)
    expect(r.ok).toBe(false)
  })
})

describe('validateManifest — plugin API gate', () => {
  it('enforces the pluginApi range against the host API version', () => {
    // Drop base's own pluginApi so `undefined` genuinely means "omitted".
    const enginesNoApi = { claudeReactWeb: base.engines.claudeReactWeb, node: base.engines.node }
    const withApi = (pluginApi?: string) => ({
      ...base,
      engines: { ...enginesNoApi, ...(pluginApi === undefined ? {} : { pluginApi }) },
    })
    expect(validateManifest(withApi('^2.0.0'), opts).ok).toBe(true)
    expect(validateManifest(withApi('^2.1.0'), opts).ok).toBe(true)
    expect(validateManifest(withApi('^3.0.0'), opts).errors.join(' ')).toContain(HOST_PLUGIN_API_VERSION)
    // A 2.4 host still satisfies plugins written against 2.0 / 2.1 / 2.2 / 2.3.
    expect(validateManifest(withApi('^2.0.0'), opts).ok).toBe(true)
    expect(validateManifest(withApi('^2.2.0'), opts).ok).toBe(true)
    expect(validateManifest(withApi('^2.3.0'), opts).ok).toBe(true)
    expect(validateManifest(withApi('^2.4.0'), opts).ok).toBe(true)
    expect(validateManifest(withApi('^2.10.0'), opts).ok).toBe(true)
    expect(validateManifest(withApi('^2.11.0'), opts).ok).toBe(true)
    expect(validateManifest(withApi('^2.12.0'), opts).ok).toBe(true)
    expect(validateManifest(withApi('^2.13.0'), opts).ok).toBe(true)
    expect(validateManifest(withApi('^2.14.0'), opts).ok).toBe(true)
    // A 2.10 plugin (panel UI kit) is refused by a 2.9 host, a 2.11 plugin
    // (binary panel media) is refused by a 2.10 host, a 2.12 plugin (panel
    // settings primitives) is refused by a 2.11 host, a 2.13 plugin (typed
    // RPC contracts) is refused by a 2.12 host, a 2.14 plugin (RPC contract
    // helpers) is refused by a 2.13 host, and a future 2.15 range is refused
    // by this 2.14 host.
    expect(satisfiesRange('2.9.0', '^2.10.0')).toBe(false)
    expect(satisfiesRange('2.10.0', '^2.10.0')).toBe(true)
    expect(satisfiesRange('2.10.0', '^2.11.0')).toBe(false)
    expect(satisfiesRange('2.11.0', '^2.11.0')).toBe(true)
    expect(satisfiesRange('2.11.0', '^2.12.0')).toBe(false)
    expect(satisfiesRange('2.12.0', '^2.12.0')).toBe(true)
    expect(satisfiesRange('2.12.0', '^2.13.0')).toBe(false)
    expect(satisfiesRange('2.13.0', '^2.14.0')).toBe(false)
    expect(satisfiesRange('2.14.0', '^2.14.0')).toBe(true)
    expect(validateManifest(withApi('^2.15.0'), opts).errors.join(' ')).toContain(HOST_PLUGIN_API_VERSION)
    expect(validateManifest(withApi(undefined), opts).errors.join(' ')).toContain('engines.pluginApi is required for manifest v2')
    expect(validateManifest({ ...base, engines: { ...base.engines, pluginApi: 2 as unknown as string } }, opts).errors.join(' ')).toContain('engines.pluginApi must be a string range')
  })
})

describe('validateManifest — contribution diagnostics (warnings, not errors)', () => {
  it('flags contribution id not prefixed by plugin id', () => {
    const r = validateManifest({
      ...base,
      contributes: { ...base.contributes, commands: [{ id: 'com.other.run', title: 'X' }] },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.warnings.join()).toMatch(/must be prefixed/)
    expect(r.contributions?.commands).toHaveLength(0)
  })

  it('flags unknown contextMenu location', () => {
    const r = validateManifest({
      ...base,
      contributes: {
        ...base.contributes,
        contextMenus: [{ id: 'com.example.plugin.m', location: 'nowhere' as never, commandId: 'com.example.plugin.run', title: 'x' }],
      },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.warnings.join()).toMatch(/unknown location/)
  })

  it('flags contextMenu pointing at a non-plugin command', () => {
    const r = validateManifest({
      ...base,
      contributes: {
        ...base.contributes,
        contextMenus: [{ id: 'com.example.plugin.m', location: 'message.selectionContextMenu', commandId: 'com.other.run', title: 'x' }],
      },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.warnings.join()).toMatch(/commandId must reference a plugin command/)
  })

  it('flags malformed when clause', () => {
    const r = validateManifest({
      ...base,
      contributes: {
        ...base.contributes,
        commands: [{ id: 'com.example.plugin.run', title: 'Run', when: 'a || b' }],
      },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.warnings.join()).toMatch(/malformed 'when'/)
    expect(r.contributions?.commands).toHaveLength(0)
  })

  it('drops unknown permissions to warnings', () => {
    const r = validateManifest({ ...base, permissions: ['storage', 'nukes.launch' as never] }, opts)
    expect(r.ok).toBe(true)
    expect(r.warnings.join()).toMatch(/unknown permission ignored/)
    expect(r.permissions).toHaveLength(1)
  })

  it('flags configuration key not prefixed', () => {
    const r = validateManifest({
      ...base,
      contributes: { ...base.contributes, configuration: { properties: [{ key: 'target', type: 'string', title: 'T' }] } },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.warnings.join()).toMatch(/configuration key must be prefixed/)
  })

  it('resolves valid statusIndicators', () => {
    const r = validateManifest({
      ...base,
      contributes: {
        ...base.contributes,
        statusIndicators: [{ id: 'com.example.plugin.working', asset: 'assets/nyan.svg', when: 'session.working == true' }],
      },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.contributions?.statusIndicators).toHaveLength(1)
    expect(r.contributions?.statusIndicators[0].asset).toBe('assets/nyan.svg')
  })

  it('flags statusIndicator with bad asset path', () => {
    const r = validateManifest({
      ...base,
      contributes: {
        ...base.contributes,
        statusIndicators: [{ id: 'com.example.plugin.working', asset: '../../../etc/passwd' }],
      },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.warnings.join()).toMatch(/asset/)
    expect(r.contributions?.statusIndicators).toHaveLength(0)
  })

  it('flags statusIndicator with id not prefixed', () => {
    const r = validateManifest({
      ...base,
      contributes: {
        ...base.contributes,
        statusIndicators: [{ id: 'other.working', asset: 'assets/x.svg' }],
      },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.warnings.join()).toMatch(/must be prefixed/)
  })

  it('flags statusIndicator with malformed when', () => {
    const r = validateManifest({
      ...base,
      contributes: {
        ...base.contributes,
        statusIndicators: [{ id: 'com.example.plugin.working', asset: 'assets/x.svg', when: 'a || b' }],
      },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.warnings.join()).toMatch(/malformed 'when'/)
  })
})

describe('validateManifest — widgets', () => {
  const base = {
    manifestVersion: 2,
    id: 'com.example.w',
    name: 'W',
    version: '1.0.0',
    engines: { claudeReactWeb: '^2.5.0', pluginApi: '^2.0.0', node: '>=20' },
    runtime: { service: 'dist/service.mjs', client: 'dist/client.mjs' },
    permissions: [],
    contributes: { commands: [], contextMenus: [], actions: [], configuration: { properties: [] } },
  }
  const opts = { hostVersion: '2.6.0', hostNodeMajor: 20 }

  it('resolves a valid widget contribution', () => {
    const r = validateManifest(
      {
        ...base,
        contributes: {
          ...base.contributes,
          widgets: [{ id: 'com.example.w.overview', location: 'global.bottomLeft', kind: 'stat-grid' }],
        },
      },
      opts,
    )
    expect(r.ok).toBe(true)
    expect(r.contributions?.widgets).toEqual([
      expect.objectContaining({ id: 'com.example.w.overview', location: 'global.bottomLeft', kind: 'stat-grid' }),
    ])
  })

  it('rejects an unprefixed widget id', () => {
    const r = validateManifest(
      {
        ...base,
        contributes: {
          ...base.contributes,
          widgets: [{ id: 'overview', location: 'global.bottomLeft', kind: 'stat-grid' }],
        },
      },
      opts,
    )
    expect(r.ok).toBe(true) // diagnostics, not blocking
    expect(r.warnings.join()).toContain('must be prefixed')
  })

  it('drops widgets with unknown location or kind', () => {
    const r = validateManifest(
      {
        ...base,
        contributes: {
          ...base.contributes,
          widgets: [
            { id: 'com.example.w.a', location: 'global.topRight', kind: 'stat-grid' },
            { id: 'com.example.w.b', location: 'global.bottomLeft', kind: 'chart' },
          ],
        },
      },
      opts,
    )
    expect(r.ok).toBe(true)
    expect(r.contributions?.widgets).toEqual([])
    expect(r.warnings.join()).toContain('unknown location')
    expect(r.warnings.join()).toContain('unknown kind')
  })
})

describe('validateManifest — v2 contribution points', () => {
  const v2 = {
    manifestVersion: 2,
    id: 'com.example.git',
    name: 'Git panel',
    version: '0.1.0',
    engines: { claudeReactWeb: '^2.5.0', pluginApi: '^2.0.0', node: '>=20' },
    runtime: { service: 'dist/service.mjs', client: 'dist/client.mjs' },
    permissions: [],
    contributes: {
      headerChips: [{ id: 'git', title: 'Git', icon: 'git', panelId: 'git' }],
      panels: [{ id: 'git', title: 'Git', location: 'chat.overlay' }],
      transcriptImporters: [{ id: 'claude-cli', title: 'Claude CLI', format: 'claude-cli', roots: ['claude.projects'] }],
      settingsPages: [{ id: 'settings', title: 'Git settings' }],
    },
  }
  const opts = { hostVersion: '2.6.0', hostNodeMajor: 20 }

  it('resolves panels and qualifies local ids', () => {
    const r = validateManifest(v2, opts)
    expect(r.ok).toBe(true)
    expect(r.contributions?.panels).toEqual([
      expect.objectContaining({ id: 'com.example.git.git', title: 'Git', location: 'chat.overlay' }),
    ])
    expect(r.contributions?.headerChips).toEqual([
      expect.objectContaining({ id: 'com.example.git.git', panelId: 'git', title: 'Git' }),
    ])
  })

  it('accepts session.side panels beside chat.overlay ones', () => {
    const r = validateManifest({
      ...v2,
      contributes: {
        panels: [
          { id: 'notes', title: 'Notes', location: 'session.side' },
          { id: 'popup', title: 'Popup', location: 'chat.overlay' },
        ],
      },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.contributions?.panels.map((p) => [p.id, p.location])).toEqual([
      ['com.example.git.notes', 'session.side'],
      ['com.example.git.popup', 'chat.overlay'],
    ])
  })

  it('resolves importers and settings pages', () => {
    const r = validateManifest(v2, opts)
    expect(r.contributions?.transcriptImporters.map((c) => c.id)).toEqual(['com.example.git.claude-cli'])
    expect(r.contributions?.settingsPages.map((c) => c.id)).toEqual(['com.example.git.settings'])
  })

  it('preserves clientData on commands and keeps commands without it', () => {
    const r = validateManifest({
      ...v2,
      contributes: {
        commands: [
          { id: 'com.example.git.rpc', title: 'RPC', showInPalette: false, clientData: true },
          { id: 'com.example.git.run', title: 'Run' },
        ],
      },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.contributions?.commands.map((c) => [c.id, c.clientData])).toEqual([
      ['com.example.git.rpc', true],
      ['com.example.git.run', undefined],
    ])
  })

  it('accepts a server-only importer without a client module', () => {
    const r = validateManifest({
      ...v2,
      runtime: { service: 'dist/service.mjs' },
      contributes: { transcriptImporters: v2.contributes.transcriptImporters },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.contributions?.transcriptImporters).toHaveLength(1)
  })

  it('resolves a server-only memory source and qualifies its id', () => {
    const r = validateManifest({
      ...v2,
      runtime: { service: 'dist/service.mjs' },
      permissions: ['memory.files.read'],
      contributes: { memorySources: [{ id: 'claude-md', title: 'CLAUDE.md' }] },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.contributions?.memorySources).toEqual([{ id: 'com.example.git.claude-md', title: 'CLAUDE.md' }])
  })

  it('requires memory.files.read and a service entry for memory sources', () => {
    const noPerm = validateManifest({
      ...v2,
      runtime: { service: 'dist/service.mjs' },
      permissions: [],
      contributes: { memorySources: [{ id: 'claude-md', title: 'CLAUDE.md' }] },
    }, opts)
    expect(noPerm.ok).toBe(false)
    expect(noPerm.errors.join()).toContain("requires permission 'memory.files.read'")

    const noService = validateManifest({
      ...v2,
      runtime: { client: 'dist/client.mjs' },
      permissions: ['memory.files.read'],
      contributes: { memorySources: [{ id: 'claude-md', title: 'CLAUDE.md' }] },
    }, opts)
    expect(noService.ok).toBe(false)
    expect(noService.errors.join()).toContain('contributes.memorySources requires runtime.service')
  })

  it('requires both transcript permissions when adoptOnResume is on', () => {
    const importer = { ...v2.contributes.transcriptImporters[0], adoptOnResume: true }
    const r = validateManifest({
      ...v2,
      permissions: [],
      contributes: { transcriptImporters: [importer] },
    }, opts)
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toContain("requires permission 'sessions.transcript.read'")
  })

  it('rejects an unknown or duplicated root', () => {
    const base = v2.contributes.transcriptImporters[0]
    for (const roots of [['unknown.root'], ['claude.projects', 'claude.projects']]) {
      const r = validateManifest({
        ...v2,
        contributes: { transcriptImporters: [{ ...base, roots }] },
      }, opts)
      expect(r.ok).toBe(false)
    }
  })

  it('rejects a header chip pointing at an undeclared panel', () => {
    const r = validateManifest(
      { ...v2, contributes: { ...v2.contributes, headerChips: [{ id: 'git', title: 'Git', panelId: 'missing' }] } },
      opts,
    )
    expect(r.ok).toBe(true) // drops the chip; diagnostics carry the reason
    expect(r.warnings.join()).toContain('must reference a panel')
    expect(r.contributions?.headerChips).toEqual([])
  })

  it('rejects v2 points on a v1 manifest', () => {
    const r = validateManifest({ ...v2, manifestVersion: 1, runtime: { service: 'dist/service.mjs' } }, opts)
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toContain('requires manifestVersion 2')
  })

  it('rejects v2 points without a client runtime', () => {
    const r = validateManifest({ ...v2, runtime: { service: 'dist/service.mjs' } }, opts)
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toContain('requires runtime.client')
  })

  it('rejects an unknown panel location', () => {
    const r = validateManifest(
      { ...v2, contributes: { ...v2.contributes, panels: [{ id: 'git', title: 'Git', location: 'chat.tab' }] } },
      opts,
    )
    expect(r.warnings.join()).toContain('unknown location')
    expect(r.contributions?.panels).toEqual([])
  })
})

describe('validateManifest — contribution sources', () => {
  const declared = {
    contributionSources: [
      { id: 'marketplace', title: { en: 'Market' }, kinds: ['skill', 'command'], priority: 50 },
    ],
  }

  it('resolves and qualifies a server-only contribution family', () => {
    const r = validateManifest({
      ...base,
      permissions: ['agent.contributions'],
      runtime: { service: 'dist/service.mjs' },
      contributes: declared,
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.contributions?.contributionSources).toEqual([
      { id: 'com.example.plugin.marketplace', title: { en: 'Market' }, kinds: ['skill', 'command'], priority: 50 },
    ])
  })

  it('requires both the permission and a service entry', () => {
    const noPerm = validateManifest({
      ...base,
      permissions: [],
      runtime: { service: 'dist/service.mjs' },
      contributes: declared,
    }, opts)
    expect(noPerm.ok).toBe(false)
    expect(noPerm.errors.join()).toContain("requires permission 'agent.contributions'")

    const noService = validateManifest({
      ...base,
      permissions: ['agent.contributions'],
      runtime: { client: 'dist/client.mjs' },
      contributes: declared,
    }, opts)
    expect(noService.ok).toBe(false)
    expect(noService.errors.join()).toContain('contributes.contributionSources requires runtime.service')
  })

  it('drops unknown kinds and negative priorities with diagnostics', () => {
    const r = validateManifest({
      ...base,
      permissions: ['agent.contributions'],
      contributes: {
        contributionSources: [
          { id: 'bad-kind', title: 'Bad', kinds: ['nope'] as never },
          { id: 'bad-priority', title: 'Bad', kinds: ['skill'], priority: -1 },
          { id: 'Bad Id', title: 'Bad', kinds: ['skill'] } as never,
        ],
      },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.contributions?.contributionSources).toEqual([])
    expect(r.warnings.join()).toContain('unknown kind')
    expect(r.warnings.join()).toContain('priority must be a non-negative number')
  })

  it('rejects the point on a v1 manifest', () => {
    const r = validateManifest({
      ...base,
      manifestVersion: 1,
      permissions: ['agent.contributions'],
      contributes: declared,
    }, opts)
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toContain('requires manifestVersion 2')
  })
})

describe('validateManifest — session badges', () => {
  const withBadges = (sessionBadges: unknown[]): PluginManifest => ({
    ...base,
    contributes: { ...base.contributes, sessionBadges: sessionBadges as never },
  })

  it('accepts valid badges, qualifying the id and preserving title/icon/order', () => {
    const r = validateManifest(withBadges([
      { id: 'feishu', title: { en: 'Bound to Feishu', zh: '已绑定飞书' }, icon: 'icon.svg', order: 10 },
    ]), opts)
    expect(r.errors).toEqual([])
    expect(r.ok).toBe(true)
    expect(r.contributions?.sessionBadges).toEqual([
      {
        id: 'com.example.plugin.feishu',
        title: { en: 'Bound to Feishu', zh: '已绑定飞书' },
        icon: 'icon.svg',
        order: 10,
      },
    ])
  })

  it('is server-only and does not require a client bundle', () => {
    const r = validateManifest(
      { ...withBadges([{ id: 'feishu', title: 'Feishu' }]), runtime: { service: 'dist/service.mjs' } },
      opts,
    )
    expect(r.ok).toBe(true)
    expect(r.errors).toEqual([])
  })

  it('drops invalid entries with diagnostics', () => {
    const r = validateManifest(withBadges([
      { id: 'Bad Id', title: 'x' },
      { id: 'valid', title: 'Valid' },
      { id: 'notitle' },
      { id: 'badicon', title: 'x', icon: '../escape.svg' },
      { id: 'badorder', title: 'x', order: 'high' },
      { id: 'dup', title: 'one' },
      { id: 'dup', title: 'two' },
    ]), opts)
    expect(r.ok).toBe(true)
    expect(r.contributions?.sessionBadges).toEqual([
      { id: 'com.example.plugin.valid', title: 'Valid' },
      { id: 'com.example.plugin.dup', title: 'one' },
    ])
    const warnings = r.warnings.join('\n')
    expect(warnings).toMatch(/sessionBadge id must be a lowercase slug/)
    expect(warnings).toMatch(/sessionBadge 'notitle' title is required/)
    expect(warnings).toMatch(/sessionBadge 'badicon' icon:/)
    expect(warnings).toMatch(/sessionBadge 'badorder' order must be a finite number/)
    expect(warnings).toMatch(/sessionBadge id 'dup' is duplicated/)
  })
})

describe('validateManifest — memory provider and session settings', () => {
  it('resolves a server-only memory provider and qualifies its id', () => {
    const r = validateManifest({
      ...base,
      runtime: { service: 'dist/service.mjs' },
      permissions: ['memory.provider'],
      contributes: {
        memoryProvider: {
          id: 'auto-memory',
          title: { en: 'Auto-memory', zh: '自动记忆' },
          description: 'Learned memory',
          priority: 100,
        },
      },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.contributions?.memoryProvider).toEqual({
      id: 'com.example.plugin.auto-memory',
      title: { en: 'Auto-memory', zh: '自动记忆' },
      description: 'Learned memory',
      priority: 100,
    })
  })

  it('requires runtime.service and memory.provider for a memory provider', () => {
    const noPerm = validateManifest({
      ...base,
      runtime: { service: 'dist/service.mjs' },
      permissions: [],
      contributes: { memoryProvider: { id: 'auto-memory', title: 'Memory' } },
    }, opts)
    expect(noPerm.ok).toBe(false)
    expect(noPerm.errors.join()).toContain("requires permission 'memory.provider'")

    const noService = validateManifest({
      ...base,
      runtime: { client: 'dist/client.mjs' },
      permissions: ['memory.provider'],
      contributes: { memoryProvider: { id: 'auto-memory', title: 'Memory' } },
    }, opts)
    expect(noService.ok).toBe(false)
    expect(noService.errors.join()).toContain('contributes.memoryProvider requires runtime.service')
  })

  it('drops a malformed memory provider with diagnostics', () => {
    for (const bad of [
      { id: 'Bad Id', title: 'Memory' },
      { id: 'auto-memory', title: 'Memory', priority: -1 },
      { id: 'auto-memory', title: 'Memory', priority: 'high' },
    ]) {
      const r = validateManifest({
        ...base,
        permissions: ['memory.provider'],
        contributes: { memoryProvider: bad as never },
      }, opts)
      expect(r.ok).toBe(true)
      expect(r.contributions?.memoryProvider).toBeUndefined()
      expect(r.warnings.length).toBeGreaterThan(0)
    }
  })

  it('resolves sessionSettings sections and their properties', () => {
    const r = validateManifest({
      ...base,
      runtime: { service: 'dist/service.mjs' },
      contributes: {
        sessionSettings: [{
          id: 'memory',
          title: { en: 'Memory', zh: '记忆' },
          description: 'Per-session memory controls',
          properties: [
            { key: 'autoMemoryEnabled', type: 'boolean', title: 'Auto-memory', default: true },
            { key: 'autoMemoryDirectory', type: 'string', title: 'Directory', placeholder: '~/memory' },
            { key: 'mode', type: 'enum', title: 'Mode', enum: ['select', 'off'], default: 'select' },
          ],
        }],
      },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.contributions?.sessionSettings).toEqual([{
      id: 'com.example.plugin.memory',
      title: { en: 'Memory', zh: '记忆' },
      description: 'Per-session memory controls',
      properties: [
        { key: 'autoMemoryEnabled', type: 'boolean', title: 'Auto-memory', default: true },
        { key: 'autoMemoryDirectory', type: 'string', title: 'Directory', placeholder: '~/memory' },
        { key: 'mode', type: 'enum', title: 'Mode', enum: ['select', 'off'], default: 'select' },
      ],
    }])
  })

  it('resolves sessionSettings location and drops invalid values', () => {
    const r = validateManifest({
      ...base,
      runtime: { service: 'dist/service.mjs' },
      contributes: {
        sessionSettings: [
          { id: 'inpanel', title: 'In panel', location: 'panel', properties: [] },
          { id: 'insettings', title: 'In settings', location: 'settings', properties: [] },
          { id: 'bogus', title: 'Bogus', location: 'elsewhere', properties: [] },
        ] as never,
      },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.contributions?.sessionSettings.map((s) => [s.id, s.location])).toEqual([
      ['com.example.plugin.inpanel', 'panel'],
      ['com.example.plugin.insettings', 'settings'],
    ])
    expect(r.warnings.join()).toContain("location must be 'settings' or 'panel'")
  })

  it('drops invalid sessionSettings properties with diagnostics', () => {
    const r = validateManifest({
      ...base,
      runtime: { service: 'dist/service.mjs' },
      contributes: {
        sessionSettings: [{
          id: 'memory',
          title: 'Memory',
          properties: [
            { key: 'good', type: 'boolean', title: 'Good' },
            { key: 'Bad Key', type: 'boolean', title: 'Bad key' },
            { key: 'dup', type: 'boolean', title: 'One' },
            { key: 'dup', type: 'string', title: 'Two' },
            { key: 'badType', type: 'number', title: 'Bad type' },
            { key: 'badDefault', type: 'boolean', title: 'Bad default', default: 'yes' },
            { key: 'badEnum', type: 'enum', title: 'Bad enum', enum: [] },
            { key: 'badEnumDefault', type: 'enum', title: 'Bad enum default', enum: ['a'], default: 'b' },
          ] as never,
        }],
      },
    }, opts)
    expect(r.ok).toBe(true)
    expect(r.contributions?.sessionSettings[0].properties.map((p) => p.key)).toEqual(['good', 'dup'])
    expect(r.warnings.join()).toContain('property key must be a slug')
    expect(r.warnings.join()).toContain("property 'dup' is duplicated")
    expect(r.warnings.join()).toContain('unknown type')
    expect(r.warnings.join()).toContain('default does not match type')
    expect(r.warnings.join()).toContain('enum must be a non-empty array')
    expect(r.warnings.join()).toContain('default is not one of its enum values')
  })

  it('rejects memoryProvider / sessionSettings on a v1 manifest', () => {
    const r = validateManifest({
      ...base,
      manifestVersion: 1,
      runtime: { service: 'dist/service.mjs' },
      permissions: ['memory.provider'],
      contributes: {
        memoryProvider: { id: 'auto-memory', title: 'Memory' },
        sessionSettings: [{ id: 'memory', title: 'Memory', properties: [] }],
      },
    }, opts)
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toContain('contributes.memoryProvider requires manifestVersion 2')
    expect(r.errors.join()).toContain('contributes.sessionSettings requires manifestVersion 2')
  })
})

describe('validateManifest — activationEvents', () => {
  it('accepts onStartup and warns on legacy entries without blocking', () => {
    const startup = validateManifest({ ...base, activationEvents: ['onStartup'] }, opts)
    expect(startup.ok).toBe(true)
    expect(startup.warnings).toEqual([])

    const legacy = validateManifest(
      { ...base, activationEvents: ['onCommand:com.example.plugin.run'] },
      opts,
    )
    expect(legacy.ok).toBe(true)
    expect(legacy.warnings.join(' ')).toContain(
      'unsupported activation event ignored: onCommand:com.example.plugin.run',
    )
  })

  it('rejects a non-array or non-string activationEvents entry', () => {
    const notArray = validateManifest(
      { ...base, activationEvents: 'onStartup' as unknown as string[] },
      opts,
    )
    expect(notArray.ok).toBe(false)
    expect(notArray.errors.join(' ')).toContain('activationEvents must be an array')

    const badEntry = validateManifest(
      { ...base, activationEvents: [1 as unknown as string] },
      opts,
    )
    expect(badEntry.ok).toBe(false)
    expect(badEntry.errors.join(' ')).toContain('activationEvents entries must be strings')
  })
})
