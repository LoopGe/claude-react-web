import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ManagedMcpStore } from '../mcp/managed-store.js'
import { ManagedMcpRegistry } from '../mcp/managed-registry.js'
import { ConnectorAccountRegistry } from './registry.js'
import { createMcpAccountSource } from './mcp-account.js'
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

const OWNER = 'com.acme.linear'
const KEY = 'mcp:linear'
const BASE = 'http://127.0.0.1:3456'

function entry(): ManagedMcpServerEntry {
  return {
    server: 'linear',
    transport: { type: 'http', url: 'https://mcp.linear.example/mcp' },
    oauth: {},
  }
}

describe('MCP connector account source', () => {
  let dir: string
  let store: ManagedMcpStore
  let mcpRegistry: ManagedMcpRegistry
  let accounts: ConnectorAccountRegistry

  beforeEach(async () => {
    vi.clearAllMocks()
    dir = mkdtempSync(join(tmpdir(), 'crw-mcp-account-'))
    store = new ManagedMcpStore({ stateDir: dir })
    await store.load()
    mcpRegistry = new ManagedMcpRegistry({ store, now: () => 1_000 })
    accounts = new ConnectorAccountRegistry()

    vi.mocked(testMcpConnection).mockResolvedValue({ success: true, status: 'connected' })
    vi.mocked(startMcpOAuth).mockImplementation(async (server) => {
      server.oauth = { ...(server.oauth ?? {}), state: 'st-1' }
      return { authorizationUrl: 'https://auth.linear.example/authorize' }
    })
    vi.mocked(finishMcpOAuth).mockImplementation(async (server) => {
      server.oauth = {
        ...(server.oauth ?? {}),
        tokens: { access_token: 'tok-1', token_type: 'Bearer' },
        lastAuthorizedAt: 2_000,
      }
    })
    vi.mocked(refreshMcpOAuth).mockResolvedValue(false)
    vi.mocked(createMcpOAuthProvider).mockImplementation(() => ({}) as never)
  })

  afterEach(() => {
    accounts.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  function setup(e: ManagedMcpServerEntry = entry()) {
    mcpRegistry.register(e, OWNER)
    accounts.register(createMcpAccountSource(mcpRegistry, e.server, OWNER))
  }

  it('shows disconnected/connect for a server without a grant and completes connect on the OAuth callback', async () => {
    setup()
    expect(accounts.get(KEY)).toMatchObject({
      key: KEY,
      pluginId: OWNER,
      phase: 'disconnected',
      activation: { operation: 'connect' },
      buttons: [{ action: { kind: 'start', operation: 'connect' } }],
    })

    const { operationId } = accounts.startOperation(KEY, 'connect', { baseUrl: BASE })
    await vi.waitFor(() => {
      const op = accounts.get(KEY)?.operation
      expect(op).toMatchObject({
        id: operationId,
        status: 'running',
        phase: 'authorizing',
        authorizationUrl: 'https://auth.linear.example/authorize',
      })
    })
    expect(accounts.get(KEY)?.phase).toBe('connecting')
    expect(accounts.get(KEY)?.buttons.map((b) => b.action.kind)).toEqual(['cancel', 'open-auth'])
    expect(startMcpOAuth).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'linear', type: 'http', url: 'https://mcp.linear.example/mcp' }),
      `${BASE}/api/connectors/oauth/callback?server=linear`,
    )

    await mcpRegistry.finishAuthorization('linear', 'code-1', 'st-1', `${BASE}/cb`)
    const done = accounts.get(KEY)
    expect(done?.phase).toBe('connected')
    expect(done?.operation).toMatchObject({ id: operationId, status: 'done' })
    expect(done?.buttons.map((b) => b.id)).toEqual(['connect', 'sign-out'])
  })

  it('signs out, then rejects disconnect buttons until re-authorized', async () => {
    setup()
    accounts.startOperation(KEY, 'connect', { baseUrl: BASE })
    await vi.waitFor(() => expect(accounts.get(KEY)?.operation?.phase).toBe('authorizing'))
    await mcpRegistry.finishAuthorization('linear', 'code-1', 'st-1', `${BASE}/cb`)
    expect(accounts.get(KEY)?.phase).toBe('connected')

    const { operationId } = accounts.startOperation(KEY, 'sign-out')
    await vi.waitFor(() => expect(accounts.get(KEY)?.operation?.status).toBe('done'))
    expect(accounts.get(KEY)?.operation?.id).toBe(operationId)
    expect(accounts.get(KEY)?.phase).toBe('disconnected')
    expect(accounts.get(KEY)?.buttons.map((b) => b.id)).toEqual(['connect'])
  })

  it('cancels a running connect, aborts the attempt, and returns to disconnected', async () => {
    setup()
    const { operationId } = accounts.startOperation(KEY, 'connect', { baseUrl: BASE })
    await vi.waitFor(() => expect(accounts.get(KEY)?.operation?.phase).toBe('authorizing'))
    expect(accounts.cancelOperation(KEY, operationId)).toBe(true)
    await vi.waitFor(() => expect(accounts.get(KEY)?.phase).toBe('disconnected'))
    expect(accounts.get(KEY)?.operation?.status).toBe('cancelled')
    expect(accounts.get(KEY)?.buttons.map((b) => b.id)).toEqual(['connect'])
  })

  it('fails the running connect when the authorization page is rejected or start throws', async () => {
    setup()
    vi.mocked(startMcpOAuth).mockResolvedValueOnce({ authorizationUrl: 'http://evil.example/authorize' })
    accounts.startOperation(KEY, 'connect', { baseUrl: BASE })
    await vi.waitFor(() => expect(accounts.get(KEY)?.operation?.status).toBe('failed'))
    expect(accounts.get(KEY)?.operation?.authorizationUrl).toBeUndefined()
    await vi.waitFor(() => expect(accounts.get(KEY)?.phase).toBe('disconnected'))

    vi.mocked(startMcpOAuth).mockRejectedValueOnce(new Error('discovery failed'))
    accounts.startOperation(KEY, 'connect', { baseUrl: BASE })
    await vi.waitFor(() => expect(accounts.get(KEY)?.operation?.status).toBe('failed'))
    expect(accounts.get(KEY)?.phase).toBe('disconnected')
  })

  it('shows unavailable + retry for a failed server and completes retry when it reconnects', async () => {
    store.upsert({
      credentialKey: 'mcp-client/linear',
      server: 'linear',
      oauth: { tokens: { access_token: 'tok-old', token_type: 'Bearer' } },
      updatedAt: 1,
    })
    await store.flush()
    vi.mocked(testMcpConnection).mockResolvedValueOnce({ success: false, status: 'failed', error: 'network down' })
    setup()
    await mcpRegistry.whenSettled('linear')

    expect(accounts.get(KEY)).toMatchObject({
      phase: 'unavailable',
      detail: 'network down',
      buttons: [{ action: { kind: 'start', operation: 'retry' } }],
    })
    vi.mocked(testMcpConnection).mockResolvedValue({ success: true, status: 'connected' })
    const { operationId } = accounts.startOperation(KEY, 'retry')
    await vi.waitFor(() => expect(accounts.get(KEY)?.operation?.status).toBe('done'))
    expect(accounts.get(KEY)?.operation?.id).toBe(operationId)
    expect(accounts.get(KEY)?.phase).toBe('connected')
  })
})
