import { describe, expect, it } from 'vitest'
import {
  diffPermissions,
  hasPermission,
  hostMatches,
  isValidHost,
  normalisePermissions,
  type PermissionSpec,
} from './permissions.js'

const p = (perm: PermissionSpec) => perm

describe('normalisePermissions', () => {
  it('accepts bare string permissions', () => {
    const { permissions, unknown } = normalisePermissions(['storage', 'ai.request'])
    expect(unknown).toEqual([])
    expect(permissions.map((x) => x.permission)).toEqual(['storage', 'ai.request'])
  })

  it('drops unknown permissions into `unknown`', () => {
    const { permissions, unknown } = normalisePermissions(['storage', 'nukes.launch' as never])
    expect(permissions.map((x) => x.permission)).toEqual(['storage'])
    expect(unknown).toEqual(['nukes.launch'])
  })

  it('dedupes equivalent entries', () => {
    const { permissions } = normalisePermissions(['storage', 'storage'])
    expect(permissions).toHaveLength(1)
  })

  it('normalises + dedupes network.fetch hosts', () => {
    const { permissions } = normalisePermissions([
      p({ permission: 'network.fetch', params: { hosts: ['API.example.com', 'api.example.com', 'b.example.com'] } }),
    ])
    expect(permissions[0].params.hosts).toEqual(['api.example.com', 'b.example.com'])
  })
})

describe('isValidHost', () => {
  it('accepts bare hosts and wildcards', () => {
    expect(isValidHost('api.example.com')).toBe(true)
    expect(isValidHost('*.example.com')).toBe(true)
  })
  it('rejects IPs, ports, schemes, double wildcards', () => {
    expect(isValidHost('127.0.0.1')).toBe(false)
    expect(isValidHost('api.example.com:8080')).toBe(false)
    expect(isValidHost('https://api.example.com')).toBe(false)
    expect(isValidHost('**.example.com')).toBe(false)
    expect(isValidHost('api.*.com')).toBe(false)
  })

  it('rejects integer/hex/octal IP-literal forms (SSRF defense)', () => {
    expect(isValidHost('2130706433')).toBe(false) // decimal 127.0.0.1
    expect(isValidHost('0x7f000001')).toBe(false) // hex
    expect(isValidHost('017700000001')).toBe(false) // octal
    expect(isValidHost('123')).toBe(false) // bare decimal label
  })
})

describe('diffPermissions', () => {
  const net = (hosts: string[]) => normalisePermissions([
    p({ permission: 'network.fetch', params: { hosts } }),
  ]).permissions

  it('added permission is an escalation', () => {
    const d = diffPermissions([], normalisePermissions(['storage']).permissions)
    expect(d.isEscalation).toBe(true)
    expect(d.added).toHaveLength(1)
  })

  it('removed permission is not an escalation', () => {
    const d = diffPermissions(normalisePermissions(['storage', 'ai.request']).permissions, normalisePermissions(['storage']).permissions)
    expect(d.isEscalation).toBe(false)
    expect(d.removed).toHaveLength(1)
  })

  it('broadened network host set is an escalation', () => {
    const d = diffPermissions(net(['a.example.com']), net(['a.example.com', 'b.example.com']))
    expect(d.isEscalation).toBe(true)
    expect(d.broadened).toHaveLength(1)
  })

  it('narrowed network host set is not an escalation', () => {
    const d = diffPermissions(net(['a.example.com', 'b.example.com']), net(['a.example.com']))
    expect(d.isEscalation).toBe(false)
  })
})

describe('git operation allowlists', () => {
  const git = (permission: 'git.write' | 'git.sync', operations?: string[]) =>
    normalisePermissions([
      p({ permission, params: operations === undefined ? {} : { operations: operations as never } }),
    ]).permissions

  it('keeps only operations that belong to the declared permission', () => {
    const granted = git('git.write', ['stage', 'pull', 'commit', 'bogus'])
    expect(granted[0].params.operations).toEqual(['commit', 'stage'])
  })

  it('an explicitly empty/invalid list fails closed (not a broad grant)', () => {
    const granted = git('git.write', ['bogus'])
    expect(granted[0].params.operations).toEqual([])
    expect(hasPermission(granted, 'git.write', { operation: 'stage' })).toBe(false)
  })

  it('omitted operations is a broad grant', () => {
    const granted = git('git.sync')
    expect(hasPermission(granted, 'git.sync', { operation: 'push' })).toBe(true)
  })

  it('checks the concrete operation, not just the permission', () => {
    const granted = git('git.write', ['stage'])
    expect(hasPermission(granted, 'git.write', { operation: 'stage' })).toBe(true)
    expect(hasPermission(granted, 'git.write', { operation: 'discard' })).toBe(false)
    expect(hasPermission(granted, 'git.write')).toBe(false)
  })

  it('expanding the allowlist is an escalation; narrowing is not', () => {
    const narrow = git('git.write', ['stage'])
    const broad = git('git.write', ['stage', 'commit'])
    expect(diffPermissions(narrow, broad)).toMatchObject({ isEscalation: true })
    expect(diffPermissions(broad, narrow)).toMatchObject({ isEscalation: false })
    expect(diffPermissions(narrow, git('git.write')).isEscalation).toBe(true)
  })
})

describe('hasPermission', () => {
  const granted = normalisePermissions([
    'storage',
    p({ permission: 'network.fetch', params: { hosts: ['*.example.com', 'api.foo.io'] } }),
  ]).permissions

  it('non-network permission is plain membership', () => {
    expect(hasPermission(granted, 'storage')).toBe(true)
    expect(hasPermission(granted, 'ai.request')).toBe(false)
  })

  it('network.fetch matches exact + wildcard', () => {
    expect(hasPermission(granted, 'network.fetch', { host: 'api.example.com' })).toBe(true)
    expect(hasPermission(granted, 'network.fetch', { host: 'sub.api.example.com' })).toBe(true)
    expect(hasPermission(granted, 'network.fetch', { host: 'api.foo.io' })).toBe(true)
  })

  it('network.fetch rejects unlisted host', () => {
    expect(hasPermission(granted, 'network.fetch', { host: 'evil.example.org' })).toBe(false)
  })

  it('hostMatches direct + wildcard', () => {
    expect(hostMatches('api.example.com', 'api.example.com')).toBe(true)
    expect(hostMatches('sub.example.com', '*.example.com')).toBe(true)
    expect(hostMatches('example.com', '*.example.com')).toBe(false) // wildcard needs a sub-label
    expect(hostMatches('notexample.com', '*.example.com')).toBe(false)
  })
})

describe('connector permission allowlists', () => {
  const connector = (
    permission: 'mcp.register' | 'process.execute' | 'skills.upstream',
    params?: Record<string, unknown>,
  ) => normalisePermissions([
    p({ permission, params: params as never }),
  ]).permissions

  it('accepts the new permissions and normalises their allowlists', () => {
    expect(normalisePermissions(['mcp.register', 'skills.upstream']).unknown).toEqual([])
    expect(connector('mcp.register', { servers: ['linear', ' linear ', 'acme-notion'] })[0].params.servers)
      .toEqual(['acme-notion', 'linear'])
    expect(connector('process.execute', { programs: ['lark-cli', 'lark-cli', ''] })[0].params.programs)
      .toEqual(['lark-cli'])
    expect(connector('skills.upstream', { repositories: ['WecomTeam/wecom-cli'] })[0].params.repositories)
      .toEqual(['WecomTeam/wecom-cli'])
  })

  it('omitted list is a broad grant; explicitly empty/invalid list fails closed', () => {
    const broad = connector('mcp.register')
    expect(broad[0].params.servers).toBeUndefined()
    expect(hasPermission(broad, 'mcp.register', { server: 'anything' })).toBe(true)
    const empty = connector('mcp.register', { servers: ['NOT A SERVER'] })
    expect(empty[0].params.servers).toEqual([])
    expect(hasPermission(empty, 'mcp.register', { server: 'linear' })).toBe(false)
  })

  it('checks the named server / program / repository', () => {
    const granted = normalisePermissions([
      p({ permission: 'mcp.register', params: { servers: ['linear'] } }),
      p({ permission: 'process.execute', params: { programs: ['lark-cli'] } }),
      p({ permission: 'skills.upstream', params: { repositories: ['WecomTeam/wecom-cli'] } }),
    ]).permissions
    expect(hasPermission(granted, 'mcp.register', { server: 'linear' })).toBe(true)
    expect(hasPermission(granted, 'mcp.register', { server: 'notion' })).toBe(false)
    expect(hasPermission(granted, 'process.execute', { program: 'lark-cli' })).toBe(true)
    expect(hasPermission(granted, 'process.execute', { program: 'other-cli' })).toBe(false)
    expect(hasPermission(granted, 'skills.upstream', { repository: 'WecomTeam/wecom-cli' })).toBe(true)
    expect(hasPermission(granted, 'skills.upstream', { repository: 'other/repo' })).toBe(false)
  })

  it('expanding the allowlist is an escalation; narrowing is not', () => {
    const narrow = connector('mcp.register', { servers: ['linear'] })
    const broad = connector('mcp.register', { servers: ['linear', 'notion'] })
    expect(diffPermissions(narrow, broad).isEscalation).toBe(true)
    expect(diffPermissions(broad, narrow).isEscalation).toBe(false)
    expect(diffPermissions(narrow, connector('mcp.register')).isEscalation).toBe(true)
  })
})
