import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  PLUGIN_RPC_CALL_BURST,
  PLUGIN_RPC_EVENT_BURST,
} from '../../../shared/app-plugins/rpc.js'
import { PluginRpcRegistry, type RpcEventEmission } from './rpc-registry.js'

const contract = {
  id: 'quota',
  methods: {
    snapshot: {
      input: z.object({ force: z.boolean().optional() }),
      output: z.object({ percent: z.number() }),
    },
    echoSession: {
      scope: 'session' as const,
      input: z.object({ text: z.string() }),
      output: z.object({ sessionId: z.string(), cwd: z.string(), text: z.string() }),
    },
    echoSettings: {
      scope: 'session' as const,
      input: z.object({}),
      output: z.object({ enabled: z.boolean().optional() }),
    },
    failDeclared: {
      input: z.object({}),
      output: z.object({ ok: z.literal(true) }),
      errors: { rate_limited: z.object({ retryAfterMs: z.number() }) },
    },
    failUndeclared: {
      input: z.object({}),
      output: z.object({ ok: z.literal(true) }),
    },
    badOutput: {
      input: z.object({}),
      output: z.string(),
    },
    hang: {
      input: z.object({}),
      output: z.string(),
      timeoutMs: 20,
    },
    slow: {
      input: z.object({}),
      output: z.string(),
    },
  },
  events: {
    changed: { data: z.object({ percent: z.number() }).passthrough() },
    sessionChanged: { scope: 'session' as const, data: z.object({ at: z.number() }) },
  },
} as const

function registry(onEvent?: (emission: RpcEventEmission) => void) {
  return new PluginRpcRegistry({ pluginId: 'test.plugin', ...(onEvent ? { onEvent } : {}) })
}

function handlers(overrides: Record<string, unknown> = {}) {
  return {
    snapshot: async (input: { force?: boolean }) => ({ percent: input.force ? 90 : 50 }),
    echoSession: async (input: { text: string }, call: any) => ({
      sessionId: call.sessionId,
      cwd: call.session.cwd,
      text: input.text,
    }),
    echoSettings: async (_input: unknown, call: any) => ({ ...call.sessionSettings }),
    failDeclared: async (_input: unknown, call: any) =>
      call.error('rate_limited', 'Try later', { retryAfterMs: 5000 }),
    failUndeclared: async (_input: unknown, call: any) => call.error('nope', 'X'),
    badOutput: async () => 42,
    hang: async (_input: unknown, call: any) =>
      new Promise<string>((_resolve, reject) => {
        call.signal.addEventListener('abort', () => reject(new Error('aborted')))
      }),
    slow: async (_input: unknown, call: any) =>
      new Promise<string>((resolve) => {
        call.signal.addEventListener('abort', () => resolve('aborted'))
      }),
    ...overrides,
  } as any
}

const session = { provider: 'native', cwd: '/repo', model: 'm' }

describe('PluginRpcRegistry.register', () => {
  it('rejects duplicate ids, missing handlers, and unknown handlers', () => {
    const reg = registry()
    reg.register(contract, handlers())
    expect(() => reg.register(contract, handlers())).toThrow(/already registered/)
    const fresh = registry()
    expect(() => fresh.register(contract, { snapshot: handlers().snapshot } as any)).toThrow(
      /missing a handler for method 'echoSession'/,
    )
    expect(() => fresh.register(contract, { ...handlers(), extra: () => 1 } as any)).toThrow(
      /declares no method 'extra'/,
    )
  })
})

describe('PluginRpcRegistry.invoke', () => {
  it('validates input, calls the handler, and validates output', async () => {
    const reg = registry()
    reg.register(contract, handlers())
    const req = { rpcId: 'quota', method: 'snapshot', getSession: () => session }
    expect(await reg.invoke({ ...req, params: {} })).toEqual({ ok: true, data: { percent: 50 } })
    expect(await reg.invoke({ ...req, params: { force: true } })).toEqual({ ok: true, data: { percent: 90 } })

    const bad = await reg.invoke({ ...req, params: { force: 'yes' } })
    expect(bad).toMatchObject({
      ok: false,
      status: 400,
      error: { type: 'invalid-params' },
    })
    if (!bad.ok) expect(bad.error.data).toMatchObject({ issues: expect.any(Array) })
  })

  it('404s unknown rpc and method, and requires a real session for session scope', async () => {
    const reg = registry()
    reg.register(contract, handlers())
    expect(await reg.invoke({ rpcId: 'nope', method: 'snapshot', params: {}, getSession: () => session })).toMatchObject({
      ok: false,
      status: 404,
      error: { type: 'rpc-not-found' },
    })
    expect(await reg.invoke({ rpcId: 'quota', method: 'nope', params: {}, getSession: () => session })).toMatchObject({
      ok: false,
      status: 404,
      error: { type: 'method-not-found' },
    })
    expect(
      await reg.invoke({ rpcId: 'quota', method: 'echoSession', params: { text: 'x' }, getSession: () => session }),
    ).toMatchObject({ ok: false, status: 404, error: { type: 'unknown-session' } })
    expect(
      await reg.invoke({
        rpcId: 'quota',
        method: 'echoSession',
        params: { text: 'x' },
        sessionId: 'missing',
        getSession: () => null,
      }),
    ).toMatchObject({ ok: false, status: 404, error: { type: 'unknown-session' } })
    expect(
      await reg.invoke({
        rpcId: 'quota',
        method: 'echoSession',
        params: { text: 'x' },
        sessionId: 's1',
        getSession: () => session,
      }),
    ).toEqual({ ok: true, data: { sessionId: 's1', cwd: '/repo', text: 'x' } })
    expect(
      await reg.invoke({
        rpcId: 'quota',
        method: 'echoSettings',
        params: {},
        sessionId: 's1',
        getSession: () => session,
        getSessionSettings: () => ({ enabled: true }),
      }),
    ).toEqual({ ok: true, data: { enabled: true } })
  })

  it('maps declared errors to 422 with validated data and undeclared ones to 500', async () => {
    const reg = registry()
    reg.register(contract, handlers())
    const base = { rpcId: 'quota', getSession: () => session, params: {} }
    const declared = await reg.invoke({ ...base, method: 'failDeclared' })
    expect(declared).toEqual({
      ok: false,
      status: 422,
      error: { type: 'rate_limited', message: 'Try later', data: { retryAfterMs: 5000 } },
    })
    const undeclared = await reg.invoke({ ...base, method: 'failUndeclared' })
    expect(undeclared).toMatchObject({ ok: false, status: 500, error: { type: 'rpc-handler-failed' } })
    const thrown = registry()
    thrown.register(contract, handlers({
      failDeclared: async () => {
        throw new Error('boom')
      },
    }))
    expect(await thrown.invoke({ ...base, method: 'failDeclared' })).toMatchObject({
      ok: false,
      status: 500,
      error: { type: 'rpc-handler-failed' },
    })
    // declared error with invalid data is an internal failure
    const badData = registry()
    badData.register(contract, handlers({
      failDeclared: async (_i: unknown, call: any) => call.error('rate_limited', 'x', { nope: true }),
    }))
    expect(await badData.invoke({ ...base, method: 'failDeclared' })).toMatchObject({
      ok: false,
      status: 500,
      error: { type: 'rpc-handler-failed' },
    })
  })

  it('502s invalid output and responses over the size cap', async () => {
    const reg = registry()
    reg.register(contract, handlers())
    const base = { rpcId: 'quota', getSession: () => session, params: {} }
    expect(await reg.invoke({ ...base, method: 'badOutput' })).toMatchObject({
      ok: false,
      status: 502,
      error: { type: 'invalid-output' },
    })
    const bigContract = {
      id: 'big',
      methods: { go: { input: z.object({}), output: z.string() } },
    }
    const big = registry()
    big.register(bigContract, {
      go: async () => 'x'.repeat(2 * 1024 * 1024 + 10),
    })
    const res = await big.invoke({ rpcId: 'big', method: 'go', params: {}, getSession: () => session })
    expect(res).toMatchObject({ ok: false, status: 502, error: { type: 'response-too-large' } })
  })

  it('times out a hung handler with 504 and aborts call.signal', async () => {
    const reg = registry()
    let signal: AbortSignal | undefined
    reg.register(contract, handlers({
      hang: async (_i: unknown, call: any) => {
        signal = call.signal
        await new Promise(() => {})
      },
    }))
    const res = await reg.invoke({
      rpcId: 'quota',
      method: 'hang',
      params: {},
      getSession: () => session,
    })
    expect(res).toMatchObject({ ok: false, status: 504, error: { type: 'rpc-timeout' } })
    expect(signal?.aborted).toBe(true)
  })

  it('removes registrations on dispose and aborts in-flight calls', async () => {
    const reg = registry()
    const registration = reg.register(contract, handlers())
    const pending = reg.invoke({
      rpcId: 'quota',
      method: 'slow',
      params: {},
      getSession: () => session,
      signal: new AbortController().signal,
    })
    registration.dispose()
    const res = await pending
    expect(res).toMatchObject({ ok: false, status: 409, error: { type: 'plugin-not-active' } })
    expect(
      await reg.invoke({ rpcId: 'quota', method: 'snapshot', params: {}, getSession: () => session }),
    ).toMatchObject({ ok: false, status: 404, error: { type: 'rpc-not-found' } })
    reg.dispose()
    expect(() => reg.register(contract, handlers())).toThrow(/after teardown/)
  })

  it('bounds bursts per rpc', async () => {
    const reg = registry()
    reg.register(contract, handlers())
    const results = []
    for (let i = 0; i < PLUGIN_RPC_CALL_BURST + 1; i += 1) {
      results.push(await reg.invoke({ rpcId: 'quota', method: 'snapshot', params: {}, getSession: () => session }))
    }
    expect(results[PLUGIN_RPC_CALL_BURST]).toMatchObject({
      ok: false,
      status: 429,
      error: { type: 'rpc-rate-limited' },
    })
  })

  it('cancels with 503 when the caller signal aborts', async () => {
    const reg = registry()
    reg.register(contract, handlers())
    const ctrl = new AbortController()
    const pending = reg.invoke({
      rpcId: 'quota',
      method: 'slow',
      params: {},
      getSession: () => session,
      signal: ctrl.signal,
    })
    ctrl.abort()
    expect(await pending).toMatchObject({ ok: false, status: 503, error: { type: 'rpc-cancelled' } })
  })
})

describe('PluginRpcRegistry events', () => {
  it('validates and emits declared global and session events', () => {
    const emitted: RpcEventEmission[] = []
    const reg = registry((ev) => emitted.push(ev))
    const registration = reg.register(contract, handlers())
    registration.events.emit('changed', { percent: 10 })
    registration.events.emit('sessionChanged', { at: 5 }, { sessionId: 's1' })
    expect(emitted).toEqual([
      { pluginId: 'test.plugin', rpcId: 'quota', event: 'changed', data: { percent: 10 } },
      { pluginId: 'test.plugin', rpcId: 'quota', event: 'sessionChanged', sessionId: 's1', data: { at: 5 } },
    ])
  })

  it('rejects undeclared events, invalid data, and missing sessionIds; drops oversize', () => {
    const emitted: RpcEventEmission[] = []
    const reg = registry((ev) => emitted.push(ev))
    const registration = reg.register(contract, handlers())
    expect(() => (registration.events.emit as any)('nope', {})).toThrow(/declares no event/)
    expect(() => registration.events.emit('changed', { percent: 'x' as never })).toThrow(/payload is invalid/)
    expect(() => (registration.events.emit as any)('sessionChanged', { at: 1 })).toThrow(/requires sessionId/)
    expect(() => registration.events.emit('changed', { percent: 1, blob: 'x'.repeat(70 * 1024) } as never)).toThrow(
      /payload is invalid|exceeds/,
    )
    expect(emitted).toEqual([])
  })

  it('bounds event bursts and ignores emits after dispose', () => {
    const emitted: RpcEventEmission[] = []
    const reg = registry((ev) => emitted.push(ev))
    const registration = reg.register(contract, handlers())
    for (let i = 0; i < PLUGIN_RPC_EVENT_BURST + 5; i += 1) {
      registration.events.emit('changed', { percent: i })
    }
    expect(emitted).toHaveLength(PLUGIN_RPC_EVENT_BURST)
    registration.dispose()
    registration.events.emit('changed', { percent: 99 })
    expect(emitted).toHaveLength(PLUGIN_RPC_EVENT_BURST)
  })
})
