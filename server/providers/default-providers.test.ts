import { describe, it, expect, vi } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpConfigStore } from '../mcp-config.js'
import type { AgentDefinitionStore } from '../agent-definition-store.js'
import { createDefaultProviders } from './default-providers.js'
import type { NativeProvider } from './native/native-provider.js'
import { nativeCoreOf } from './native-host-frame-adapter.js'

function nativeProvider(opts: Parameters<typeof createDefaultProviders>[0]): NativeProvider {
  return createDefaultProviders(opts).get('native') as NativeProvider
}

/** A real store on a temp dir with one OAuth-enabled remote server. */
async function seededStore() {
  const dir = await mkdtemp(join(tmpdir(), 'crw-default-providers-'))
  const store = new McpConfigStore({ stateDir: dir })
  await store.load()
  store.upsert({
    name: 'oauth-server',
    type: 'http',
    url: 'https://x',
    oauth: { redirectUrl: 'http://127.0.0.1:9/cb' },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await store.flush()
  return { dir, store }
}

describe('createDefaultProviders native authFor wiring', () => {
  it('resolves an OAuth provider only for servers with stored oauth state', () => {
    const table: Record<string, unknown> = {
      'oauth-server': {
        name: 'oauth-server',
        type: 'http',
        url: 'https://x',
        oauth: { redirectUrl: 'http://127.0.0.1:9/cb' },
      },
      plain: { name: 'plain', type: 'stdio', command: 'node' },
    }
    const store = { get: vi.fn((n: string) => table[n]) } as unknown as McpConfigStore
    const provider = nativeProvider({ mcpStore: store })

    expect(provider.authFor).toBeTypeOf('function')
    expect(provider.authFor?.('oauth-server')).toBeDefined()
    expect(provider.authFor?.('plain')).toBeUndefined()
    expect(provider.authFor?.('missing')).toBeUndefined()
  })

  it('leaves authFor undefined when no MCP store is configured', () => {
    const provider = nativeProvider({ managedMcpRegistry: undefined })

    expect(provider.authFor).toBeUndefined()
  })

  it('falls back to the managed connector registry when the user store has no server', () => {
    const managedProvider = { saveTokens: vi.fn() }
    const managed = {
      authFor: vi.fn((name: string) => (name === 'linear' ? managedProvider : undefined)),
    }
    const provider = nativeProvider({ managedMcpRegistry: managed as never })

    expect(provider.authFor).toBeTypeOf('function')
    expect(provider.authFor?.('linear')).toBe(managedProvider)
    expect(provider.authFor?.('missing')).toBeUndefined()
    expect(managed.authFor).toHaveBeenCalledWith('linear')
  })

  it('prefers the user store over the managed registry for the same name', () => {
    const store = {
      get: vi.fn((name: string) => (name === 'linear'
        ? { name: 'linear', type: 'http', url: 'https://user.example/mcp', oauth: {} }
        : undefined)),
    } as unknown as McpConfigStore
    const managed = { authFor: vi.fn(() => ({ managed: true })) }
    const provider = nativeProvider({ mcpStore: store, managedMcpRegistry: managed as never })

    expect(provider.authFor?.('linear')).toBeDefined()
    expect(managed.authFor).not.toHaveBeenCalled()
  })
})

describe('createDefaultProviders native agent store', () => {
  it('forwards the agent definition store into native sessions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'crw-default-providers-'))
    try {
      const store = { get: vi.fn(), list: vi.fn(() => []) } as unknown as AgentDefinitionStore
      const provider = createDefaultProviders({ agentStore: store, stateDir: dir }).get('native') as NativeProvider
      expect(provider.agentStore).toBe(store)
      const session = provider.createSession({ id: 'agent-store', cwd: dir })
      expect((nativeCoreOf(session) as unknown as { opts: { agentStore?: AgentDefinitionStore } }).opts.agentStore).toBe(store)
      await session.destroy()
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })
})

describe('createDefaultProviders native OAuth persistence', () => {
  it('persists tokens saved through the resolved provider', async () => {
    const { dir, store } = await seededStore()
    try {
      const provider = nativeProvider({ mcpStore: store })
      provider.authFor?.('oauth-server')?.saveTokens({ access_token: 'tok', token_type: 'Bearer' })

      // onTokensSaved queues the write; flush() is a no-op once the store is
      // no longer dirty, so poll until the queued atomic write lands.
      await vi.waitFor(async () => {
        const raw = JSON.parse(await readFile(join(dir, 'mcp-config.json'), 'utf8'))
        expect(raw['oauth-server'].oauth.tokens.access_token).toBe('tok')
        expect(raw['oauth-server'].oauth.lastAuthorizedAt).toBeTypeOf('number')
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('does not re-insert a server deleted after the provider was resolved', async () => {
    const { dir, store } = await seededStore()
    try {
      const provider = nativeProvider({ mcpStore: store })
      const auth = provider.authFor?.('oauth-server')
      expect(auth).toBeDefined()

      store.remove('oauth-server')
      await store.flush()
      auth?.saveTokens({ access_token: 'tok', token_type: 'Bearer' })

      // Synchronous discriminator: the callback must not insert an entry.
      // `upsert` would re-add it here; `patch` inserts nothing.
      expect(store.has('oauth-server')).toBe(false)

      const raw = JSON.parse(await readFile(join(dir, 'mcp-config.json'), 'utf8'))
      expect(raw['oauth-server']).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
