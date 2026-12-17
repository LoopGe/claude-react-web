import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ManagedMcpStore } from './managed-store.js'
import { ManagedMcpRegistry, type ManagedMcpChange } from './managed-registry.js'
import type { ManagedMcpServerEntry } from '../../shared/app-plugins/connector.js'

vi.mock('../mcp-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../mcp-config.js')>()
  return {
    ...actual,
    testMcpConnection: vi.fn(),
    startMcpOAuth: vi.fn(),
    finishMcpOAuth: vi.fn(),
    refreshMcpOAuth: vi.fn(),
    createMcpOAuthProvider: vi.fn(),
  }
})

import {
  createMcpOAuthProvider,
  finishMcpOAuth,
  refreshMcpOAuth,
  startMcpOAuth,
  testMcpConnection,
} from '../mcp-config.js'

const OWNER = 'com.acme.connector'

function oauthEntry(server = 'linear', extra: Partial<ManagedMcpServerEntry> = {}): ManagedMcpServerEntry {
  return {
    server,
    transport: { type: 'http', url: `https://${server}.example/mcp` },
    oauth: {},
    ...extra,
  }
}

function plainEntry(server = 'acme-docs'): ManagedMcpServerEntry {
  return {
    server,
    transport: { type: 'sse', url: `https://${server}.example/sse` },
    headers: { 'X-Tenant': 't1' },
  }
}

describe('ManagedMcpRegistry', () => {
  let dir: string
  let store: ManagedMcpStore
  let registry: ManagedMcpRegistry

  beforeEach(async () => {
    vi.clearAllMocks()
    dir = mkdtempSync(join(tmpdir(), 'crw-managed-mcp-'))
    store = new ManagedMcpStore({ stateDir: dir })
    await store.load()
    registry = new ManagedMcpRegistry({ store, now: () => 1_000 })

    vi.mocked(testMcpConnection).mockResolvedValue({ success: true, status: 'connected' })
    vi.mocked(startMcpOAuth).mockImplementation(async (server) => {
      server.oauth = { ...(server.oauth ?? {}), state: 'st-1' }
      return { authorizationUrl: `https://auth.example/authorize?state=st-1` }
    })
    vi.mocked(finishMcpOAuth).mockImplementation(async (server) => {
      server.oauth = {
        ...(server.oauth ?? {}),
        tokens: { access_token: 'tok-1', token_type: 'Bearer' },
        lastAuthorizedAt: 2_000,
      }
    })
    vi.mocked(refreshMcpOAuth).mockResolvedValue(false)
    vi.mocked(createMcpOAuthProvider).mockImplementation((server, onTokensSaved) => ({
      saveTokens: (tokens: { access_token?: string; token_type?: string }) => {
        server.oauth ??= {}
        server.oauth.tokens = tokens as never
        onTokensSaved?.()
      },
    }) as never)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  describe('validation and collisions', () => {
    it('rejects an invalid name, transport, url, or entry shape', () => {
      expect(() => registry.register(oauthEntry('Bad Name'), OWNER)).toThrow(/invalid managed MCP server name/)
      expect(() => registry.register(oauthEntry('bad.name'), OWNER)).toThrow(/invalid managed MCP server name/)
      expect(() => registry.register(oauthEntry('bad_name'), OWNER)).toThrow(/invalid managed MCP server name/)
      expect(() => registry.register({
        server: 'bad-transport',
        transport: { type: 'stdio', url: 'https://x' },
      } as never, OWNER)).toThrow(/transport must be 'http' or 'sse'/)
      expect(() => registry.register({
        server: 'bad-url',
        transport: { type: 'http', url: 'not a url' },
      }, OWNER)).toThrow(/invalid transport url/)
      expect(() => registry.register({
        server: 'bad-scheme',
        transport: { type: 'http', url: 'ftp://x' },
      }, OWNER)).toThrow(/http\(s\)/)
      expect(() => registry.register({
        server: 'bad-headers',
        transport: { type: 'http', url: 'https://x' },
        headers: { a: 1 } as never,
      }, OWNER)).toThrow(/headers must be a string record/)
    })

    it('rejects duplicate servers, user-server shadows, tool-server shadows, and reused credential keys', () => {
      const userStore = { get: (name: string) => (name === 'user-srv' ? {} : undefined) }
      const toolServers = { get: (name: string) => (name === 'git-tools' ? {} : undefined) }
      const scoped = new ManagedMcpRegistry({
        store,
        userStore: userStore as never,
        toolServers: toolServers as never,
      })
      expect(() => scoped.register(oauthEntry('user-srv'), OWNER)).toThrow(/conflicts with a configured MCP server/)
      expect(() => scoped.register(oauthEntry('git-tools'), OWNER)).toThrow(/conflicts with an in-process tool server/)

      const first = scoped.register(oauthEntry('linear', { oauth: { credentialKey: 'shared-key' } }), OWNER)
      expect(() => scoped.register(oauthEntry('linear', { oauth: { credentialKey: 'shared-key' } }), OWNER))
        .toThrow(/already registered/)
      expect(() => scoped.register(oauthEntry('notion', { oauth: { credentialKey: 'shared-key' } }), OWNER))
        .toThrow(/reuses credential key/)
      first.dispose()
    })
  })

  it('keeps an OAuth server without a token at needs-auth, unexposed, without probing', async () => {
    const handle = registry.register(oauthEntry('linear'), OWNER)
    expect(handle.snapshot()).toEqual({ status: 'needs-auth' })
    expect(registry.status('linear')).toBe('needs-auth')
    expect(registry.toSdkConfig()).toEqual({})
    expect(testMcpConnection).not.toHaveBeenCalled()
    handle.dispose()
  })

  it('probes a server that needs no OAuth, exposes it in sdk config, and notifies handle observers', async () => {
    const handle = registry.register(plainEntry(), OWNER)
    const seen: string[] = []
    handle.observe(() => seen.push(handle.snapshot().status))
    await registry.whenSettled('acme-docs')
    expect(handle.snapshot()).toEqual({ status: 'connected' })
    expect(seen).toContain('connected')
    expect(registry.toSdkConfig()).toEqual({
      'acme-docs': {
        type: 'sse',
        url: 'https://acme-docs.example/sse',
        headers: { 'X-Tenant': 't1' },
      },
    })
    expect(testMcpConnection).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'acme-docs', type: 'sse', url: 'https://acme-docs.example/sse' }),
      { includeTools: false },
    )
    handle.dispose()
  })

  it('records a failed probe and recovers on retry', async () => {
    vi.mocked(testMcpConnection)
      .mockResolvedValueOnce({ success: false, status: 'failed', error: 'boom' })
      .mockResolvedValue({ success: true, status: 'connected' })
    const changes: ManagedMcpChange[] = []
    registry.subscribe((change) => changes.push(change))
    const handle = registry.register(plainEntry(), OWNER)
    await registry.whenSettled('acme-docs')
    expect(handle.snapshot()).toEqual({ status: 'failed', error: 'boom' })
    expect(changes.some((change) => change.status === 'failed')).toBe(true)

    await handle.retry()
    expect(handle.snapshot()).toEqual({ status: 'connected' })
    expect(registry.toSdkConfig()).toHaveProperty('acme-docs')
    handle.dispose()
  })

  it('runs the OAuth authorization flow, verifies state, probes after finish, and persists the grant', async () => {
    // Pre-seed the dynamic client registration so sign-out can be checked
    // against its preservation.
    store.upsert({
      credentialKey: 'mcp-client/linear',
      server: 'linear',
      oauth: { clientInformation: { client_id: 'cid' } as never },
      updatedAt: 1,
    })
    await store.flush()

    const changes: ManagedMcpChange[] = []
    registry.subscribe((change) => changes.push(change))
    const handle = registry.register(oauthEntry('linear'), OWNER)
    expect(handle.snapshot().status).toBe('needs-auth')

    const started = await registry.startAuthorization('linear', 'http://127.0.0.1:9/api/connectors/oauth/callback?server=linear')
    expect(started.authorizationUrl).toContain('https://auth.example/authorize')
    expect(handle.snapshot().status).toBe('pending')
    expect(startMcpOAuth).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'linear' }),
      'http://127.0.0.1:9/api/connectors/oauth/callback?server=linear',
    )

    await expect(registry.finishAuthorization('linear', 'code-1', 'wrong-state', 'http://127.0.0.1:9/cb'))
      .rejects.toThrow(/state did not match/)
    await registry.finishAuthorization('linear', 'code-1', 'st-1', 'http://127.0.0.1:9/cb')

    expect(finishMcpOAuth).toHaveBeenCalledWith(expect.objectContaining({ name: 'linear' }), 'code-1', 'http://127.0.0.1:9/cb')
    expect(handle.snapshot().status).toBe('connected')
    expect(registry.toSdkConfig()).toEqual({
      linear: { type: 'http', url: 'https://linear.example/mcp' },
    })
    expect(changes.some((change) => change.reason === 'authorized' && change.status === 'connected')).toBe(true)

    await store.flush()
    expect(store.get('mcp-client/linear')?.oauth?.tokens?.access_token).toBe('tok-1')

    await registry.signOut('linear')
    expect(handle.snapshot().status).toBe('needs-auth')
    expect(registry.toSdkConfig()).toEqual({})
    await store.flush()
    const saved = store.get('mcp-client/linear')?.oauth
    expect(saved?.tokens).toBeUndefined()
    expect(saved?.state).toBeUndefined()
    expect(saved?.clientInformation).toEqual({ client_id: 'cid' })
    handle.dispose()
  })

  it('returns an OAuth provider from authFor and persists tokens saved through it', async () => {
    const handle = registry.register(oauthEntry('linear'), OWNER)
    expect(registry.authFor('missing')).toBeUndefined()
    const provider = registry.authFor('linear') as unknown as {
      saveTokens(tokens: { access_token: string; token_type: string }): void
    }
    expect(createMcpOAuthProvider).toHaveBeenCalledTimes(1)
    provider.saveTokens({ access_token: 'from-provider', token_type: 'Bearer' })
    await store.flush()
    expect(store.get('mcp-client/linear')?.oauth?.tokens?.access_token).toBe('from-provider')
    expect(registry.toSdkConfig()).toHaveProperty('linear')
    handle.dispose()

    const plain = registry.register(plainEntry('acme-docs'), OWNER)
    expect(registry.authFor('acme-docs')).toBeUndefined()
    await registry.whenSettled('acme-docs')
    plain.dispose()
  })

  it('passes registered OAuth clientId and scopes through to the provider helpers', async () => {
    const oauth = { clientId: 'fixed-client', scopes: ['read', 'write'] }
    const handle = registry.register(oauthEntry('linear', { oauth }), OWNER)
    expect(handle.snapshot().status).toBe('needs-auth')
    expect(createMcpOAuthProvider).not.toHaveBeenCalled()

    registry.authFor('linear')
    expect(createMcpOAuthProvider).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'linear' }),
      expect.any(Function),
      oauth,
    )

    await registry.startAuthorization('linear', 'http://127.0.0.1:9/cb')
    expect(startMcpOAuth).toHaveBeenCalledWith(expect.objectContaining({ name: 'linear' }), 'http://127.0.0.1:9/cb', oauth)
    await registry.finishAuthorization('linear', 'code-1', 'st-1', 'http://127.0.0.1:9/cb')
    expect(finishMcpOAuth).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'linear' }),
      'code-1',
      'http://127.0.0.1:9/cb',
      oauth,
    )
    expect(testMcpConnection).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'linear' }),
      { includeTools: false, oauthOptions: oauth },
    )
    await registry.whenSettled('linear')
    handle.dispose()
  })

  it('adopts a grant written by another host and withdraws it on remote sign-out', async () => {
    const handle = registry.register(oauthEntry('linear'), OWNER)
    expect(handle.snapshot().status).toBe('needs-auth')

    store.upsert({
      credentialKey: 'mcp-client/linear',
      server: 'linear',
      oauth: { tokens: { access_token: 'remote-token', token_type: 'Bearer' } },
      updatedAt: 50,
    })
    registry.syncFromStore()
    await registry.whenSettled('linear')
    expect(handle.snapshot().status).toBe('connected')
    expect(registry.toSdkConfig()).toHaveProperty('linear')
    expect(testMcpConnection).toHaveBeenCalled()

    store.patch('mcp-client/linear', {
      oauth: { clientInformation: { client_id: 'cid' } as never },
      updatedAt: 60,
    })
    registry.syncFromStore()
    expect(handle.snapshot().status).toBe('needs-auth')
    expect(registry.toSdkConfig()).toEqual({})
    handle.dispose()
  })

  it('refreshes a stored refresh token before probing', async () => {
    store.upsert({
      credentialKey: 'mcp-client/linear',
      server: 'linear',
      oauth: {
        tokens: { access_token: 'old', refresh_token: 'r1', token_type: 'Bearer' },
        clientInformation: { client_id: 'cid' } as never,
      },
      updatedAt: 1,
    })
    await store.flush()
    const handle = registry.register(oauthEntry('linear'), OWNER)
    await registry.whenSettled('linear')
    expect(refreshMcpOAuth).toHaveBeenCalled()
    expect(testMcpConnection).toHaveBeenCalled()
    expect(handle.snapshot().status).toBe('connected')
    handle.dispose()
  })

  it('unregisters through dispose, idempotently, without a stale handle removing a newer registration', async () => {
    const first = registry.register(oauthEntry('linear'), OWNER)
    const changes: ManagedMcpChange[] = []
    registry.subscribe((change) => changes.push(change))
    first.dispose()
    first.dispose()
    expect(registry.get('linear')).toBe(false)
    expect(changes.filter((change) => change.reason === 'unregistered')).toHaveLength(1)

    const second = registry.register(oauthEntry('linear'), OWNER)
    first.dispose()
    expect(registry.get('linear')).toBe(true)
    second.dispose()
    expect(registry.get('linear')).toBe(false)
  })
})
