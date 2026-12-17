import { describe, expect, it, vi } from 'vitest'
import {
  ConnectorAccountError,
  ConnectorAccountRegistry,
  isAllowedAuthorizationUrl,
  type ConnectorAccountSource,
  type ConnectorOperationControl,
  type ConnectorOperationContext,
} from './registry.js'
import type { ConnectorAccountDisplay } from '../../shared/app-plugins/connector.js'

interface Deferred {
  resolve: () => void
  reject: (err: Error) => void
}

function fakeSource(overrides: Partial<ConnectorAccountSource> = {}) {
  let display: ConnectorAccountDisplay = {
    phase: 'disconnected',
    buttons: [{ id: 'connect', action: { kind: 'start', operation: 'connect' } }],
    activation: { operation: 'connect' },
  }
  const listeners = new Set<() => void>()
  let captured: { control: ConnectorOperationControl; context: ConnectorOperationContext } | null = null
  let deferred: Deferred | null = null
  let pending: Promise<void> | null = null
  const source: ConnectorAccountSource = {
    key: 'mcp:acme',
    pluginId: 'com.acme.connector',
    snapshot: () => display,
    observe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    perform: (operation, control, context) => {
      captured = { control, context }
      if (operation === 'connect') {
        pending = new Promise<void>((resolve, reject) => { deferred = { resolve, reject } })
        return pending
      }
      if (operation === 'sign-out') {
        control.succeed()
      }
      if (operation === 'retry') {
        control.fail(undefined, ['cmd', 'exit 3'])
      }
    },
    cancel: vi.fn(() => true),
    operationSettled: vi.fn(),
    ...overrides,
  }
  return {
    source,
    setDisplay: (next: ConnectorAccountDisplay) => {
      display = next
      for (const listener of listeners) listener()
    },
    emitObserve: () => { for (const listener of listeners) listener() },
    captured: () => captured,
    settlePending: (err?: Error) => {
      if (!deferred) throw new Error('no pending operation')
      if (err) deferred.reject(err)
      else deferred.resolve()
    },
  }
}

describe('ConnectorAccountRegistry', () => {
  it('validates authorization URLs: HTTPS or loopback HTTP, never userinfo', () => {
    expect(isAllowedAuthorizationUrl('https://auth.example.com/authorize')).toBe(true)
    expect(isAllowedAuthorizationUrl('http://127.0.0.1:8080/authorize')).toBe(true)
    expect(isAllowedAuthorizationUrl('http://localhost:8080/authorize')).toBe(true)
    expect(isAllowedAuthorizationUrl('http://auth.example.com/authorize')).toBe(false)
    expect(isAllowedAuthorizationUrl('https://user:pass@auth.example.com/authorize')).toBe(false)
    expect(isAllowedAuthorizationUrl('javascript:alert(1)')).toBe(false)
    expect(isAllowedAuthorizationUrl('not a url')).toBe(false)
  })

  it('registers one account per key and per plugin and lists client entries', () => {
    const registry = new ConnectorAccountRegistry()
    const { source } = fakeSource()
    const first = registry.register(source)
    expect(registry.list()).toEqual([
      expect.objectContaining({ key: 'mcp:acme', pluginId: 'com.acme.connector', phase: 'disconnected' }),
    ])
    expect(() => registry.register(fakeSource().source))
      .toThrowError(ConnectorAccountError)
    const otherKeySamePlugin = fakeSource({ key: 'mcp:other', pluginId: 'com.acme.connector' }).source
    expect(() => registry.register(otherKeySamePlugin)).toThrow(/already has a connector account/)
    const otherPluginSameKey = fakeSource({ pluginId: 'com.other.connector' }).source
    expect(() => registry.register(otherPluginSameKey)).toThrow(/already registered/)

    first.dispose()
    first.dispose()
    expect(registry.list()).toEqual([])
  })

  it('re-snapshots and broadcasts when the source reports an observer change', () => {
    const registry = new ConnectorAccountRegistry()
    const fake = fakeSource()
    const sub = registry.subscribeConnectorAccounts()
    registry.register(fake.source)
    expect(sub.snapshot).toEqual([])
    fake.setDisplay({ phase: 'connected', buttons: [] })
    expect(registry.get('mcp:acme')?.phase).toBe('connected')
    sub.unsubscribe()
    registry.dispose()
  })

  it('starts only allowed operations and rejects a second running operation', async () => {
    const registry = new ConnectorAccountRegistry()
    const fake = fakeSource()
    registry.register(fake.source)

    expect(() => registry.startOperation('mcp:missing', 'connect')).toThrow(/not found/)
    expect(() => registry.startOperation('mcp:acme', 'not-allowed')).toThrow(/not available/)

    const { operationId } = registry.startOperation('mcp:acme', 'connect', { baseUrl: 'http://127.0.0.1:3456' })
    expect(fake.captured()?.context).toEqual({ baseUrl: 'http://127.0.0.1:3456' })
    expect(registry.get('mcp:acme')?.operation).toMatchObject({ id: operationId, status: 'running', phase: 'starting' })
    expect(() => registry.startOperation('mcp:acme', 'connect')).toThrow(/already has a running operation/)

    fake.captured()!.control.stage('authorizing')
    expect(registry.get('mcp:acme')?.operation?.phase).toBe('authorizing')
    expect(fake.captured()!.control.offerAuthorization('https://auth.example/authorize')).toBe(true)
    expect(fake.captured()!.control.offerAuthorization('https://user:pw@auth.example/authorize')).toBe(false)
    expect(registry.get('mcp:acme')?.operation?.authorizationUrl).toBe('https://auth.example/authorize')

    fake.captured()!.control.succeed('Connected')
    const entry = registry.get('mcp:acme')!
    expect(entry.operation).toMatchObject({ status: 'done', notice: 'Connected' })
    expect(fake.source.operationSettled).toHaveBeenCalledWith(operationId, 'done')
    // A later start replaces the finished operation.
    const second = registry.startOperation('mcp:acme', 'connect')
    expect(registry.get('mcp:acme')?.operation?.id).toBe(second.operationId)
    registry.dispose()
  })

  it('fails a throwing perform, and ignores a later settle after cancellation', async () => {
    const registry = new ConnectorAccountRegistry()
    const fake = fakeSource()
    registry.register(fake.source)
    const { operationId } = registry.startOperation('mcp:acme', 'connect')

    expect(registry.cancelOperation('mcp:acme', operationId)).toBe(true)
    expect(registry.get('mcp:acme')?.operation?.status).toBe('cancelled')
    expect(fake.source.operationSettled).toHaveBeenCalledWith(operationId, 'cancelled')
    // Settling the abandoned promise later is ignored.
    fake.captured()!.control.succeed('late')
    expect(registry.get('mcp:acme')?.operation?.status).toBe('cancelled')
    // Cancelling again does not re-settle.
    expect(registry.cancelOperation('mcp:acme', operationId)).toBe(false)
    expect(() => registry.cancelOperation('mcp:acme', 'nope')).toThrow(/not found/)

    // A rejecting perform fails the new operation.
    const failing = fakeSource({
      async perform(operation) {
        if (operation === 'connect') throw new Error('boom')
      },
    })
    const failingRegistry = new ConnectorAccountRegistry()
    failingRegistry.register(failing.source)
    failingRegistry.startOperation('mcp:acme', 'connect')
    await vi.waitFor(() => expect(failingRegistry.get('mcp:acme')?.operation?.status).toBe('failed'))
    failingRegistry.dispose()
    registry.dispose()
  })

  it('refuses cancel when the source says the phase is not cancellable', () => {
    const registry = new ConnectorAccountRegistry()
    const fake = fakeSource({ cancel: vi.fn(() => false) })
    registry.register(fake.source)
    const { operationId } = registry.startOperation('mcp:acme', 'connect')
    expect(registry.cancelOperation('mcp:acme', operationId)).toBe(false)
    expect(registry.get('mcp:acme')?.operation?.status).toBe('running')
    registry.dispose()
  })

  it('carries failure copy and diagnostics, and can fail the active operation from the host', () => {
    const registry = new ConnectorAccountRegistry()
    const fake = fakeSource()
    registry.register(fake.source)
    fake.setDisplay({
      phase: 'unavailable',
      buttons: [{ id: 'retry', action: { kind: 'start', operation: 'retry' } }],
    })
    registry.startOperation('mcp:acme', 'retry')
    const op = registry.get('mcp:acme')?.operation
    expect(op?.status).toBe('failed')
    expect(op?.failure).toEqual({ diagnostics: ['cmd', 'exit 3'] })

    fake.setDisplay({
      phase: 'disconnected',
      buttons: [{ id: 'connect', action: { kind: 'start', operation: 'connect' } }],
    })
    const second = registry.startOperation('mcp:acme', 'connect')
    expect(registry.failActiveOperation('mcp:acme', 'Auth failed')).toBe(true)
    expect(registry.get('mcp:acme')?.operation).toMatchObject({
      id: second.operationId,
      status: 'failed',
      failure: { message: 'Auth failed' },
    })
    expect(registry.failActiveOperation('mcp:acme')).toBe(false)
    registry.dispose()
  })

  it('emits a snapshot after an account is withdrawn', async () => {
    const registry = new ConnectorAccountRegistry()
    const fake = fakeSource()
    const sub = registry.subscribeConnectorAccounts()
    const events: Array<{ kind: string; accounts?: unknown[] }> = []
    void (async () => {
      for await (const ev of sub.iterable) events.push(ev)
    })()
    const handle = registry.register(fake.source)
    handle.dispose()
    await vi.waitFor(() => {
      expect(events.some((ev) => ev.kind === 'snapshot' && ev.accounts?.length === 0)).toBe(true)
    })
    sub.unsubscribe()
    registry.dispose()
  })
})
