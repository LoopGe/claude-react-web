import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { Hono } from 'hono'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AppPluginStore } from './app-plugin-store.js'
import { AppPluginManager } from './app-plugin-manager.js'
import { buildAppPluginRouter } from './routes.js'
import type { SessionManager } from '../session-manager.js'

const SERVICE = `
const schema = (check) => ({
  '~standard': {
    version: 1,
    vendor: 'test',
    validate(value) {
      try { return { value: check(value) } }
      catch (err) { return { issues: [{ message: err instanceof Error ? err.message : String(err) }] } }
    },
  },
})
const textIn = schema((v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v) || typeof v.text !== 'string') throw new Error('text required')
  return { text: v.text }
})
const textOut = schema((v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v) || typeof v.text !== 'string') throw new Error('text output required')
  return { text: v.text }
})
const sessionOut = schema((v) => {
  if (!v || typeof v.sessionId !== 'string' || typeof v.cwd !== 'string') throw new Error('bad session output')
  return { sessionId: v.sessionId, cwd: v.cwd }
})
const busyData = schema((v) => {
  if (!v || typeof v.retryAfterMs !== 'number') throw new Error('bad busy data')
  return { retryAfterMs: v.retryAfterMs }
})
const anySchema = schema((v) => v)
const stringOut = schema((v) => {
  if (typeof v !== 'string') throw new Error('expected string')
  return v
})
const contract = {
  id: 'quota',
  methods: {
    echo: { input: textIn, output: textOut },
    sessionInfo: { scope: 'session', input: anySchema, output: sessionOut },
    declared: { input: anySchema, output: anySchema, errors: { busy: busyData } },
    undeclared: { input: anySchema, output: anySchema },
    badOutput: { input: anySchema, output: stringOut },
    throwErr: { input: anySchema, output: anySchema },
    slow: { input: anySchema, output: stringOut, timeoutMs: 20 },
    notify: { input: anySchema, output: anySchema },
  },
  events: {
    changed: { data: schema((v) => { if (!v || typeof v.at !== 'number') throw new Error('at required'); return { at: v.at } }) },
  },
}
let registration
export default {
  activate(ctx) {
    registration = ctx.rpc.register(contract, {
      echo: async (input) => ({ text: input.text.toUpperCase() }),
      sessionInfo: async (_input, call) => ({ sessionId: call.sessionId, cwd: call.session.cwd }),
      declared: async (_input, call) => call.error('busy', 'try later', { retryAfterMs: 42 }),
      undeclared: async (_input, call) => call.error('nope', 'x'),
      badOutput: async () => 42,
      throwErr: async () => { throw new Error('secret internal detail') },
      slow: async (_input, call) => new Promise((resolve) => call.signal.addEventListener('abort', () => resolve('aborted'))),
      notify: async () => {
        registration.events.emit('changed', { at: 7 })
        return { notified: true }
      },
    })
  },
  deactivate() {},
}
`

function writePlugin(dir: string, id: string): void {
  mkdirSync(join(dir, 'dist'), { recursive: true })
  writeFileSync(join(dir, 'dist', 'service.mjs'), SERVICE)
  writeFileSync(
    join(dir, 'crw-plugin.json'),
    JSON.stringify({
      manifestVersion: 2,
      id,
      name: id,
      version: '1.0.0',
      engines: { claudeReactWeb: '^0.8.0', pluginApi: '^2.13.0', node: '>=20' },
      runtime: { service: 'dist/service.mjs' },
      permissions: [],
      contributes: {},
    }),
  )
}

const sessions = new Map<string, { id: string; provider: string; cwd?: string; model?: string }>([
  ['sess-1', { id: 'sess-1', provider: 'native', cwd: tmpdir(), model: 'test-model' }],
  ['no-cwd', { id: 'no-cwd', provider: 'native' }],
])

const smStub = {
  subscribeSessionCleared: () => null,
  schedulePendingRebuilds: () => {},
  get: (id: string) => {
    const s = sessions.get(id)
    if (!s) throw new Error(`session ${id} not found`)
    return s
  },
} as unknown as SessionManager

describe('typed plugin RPC route', () => {
  let stateDir: string
  let pluginDir: string
  let manager: AppPluginManager
  let app: Hono

  const rpc = (
    pluginId: string,
    rpcId: string,
    method: string,
    body: unknown,
    contentType = 'application/json',
  ) =>
    app.request(`/${pluginId}/rpc/${rpcId}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })

  beforeEach(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'rpc-contract-'))
    pluginDir = mkdtempSync(join(tmpdir(), 'rpc-contract-plugin-'))
    writePlugin(pluginDir, 'test.rpc')
    manager = new AppPluginManager({
      store: new AppPluginStore({ stateDir }),
      stateDir,
      hostVersion: '0.8.0',
      hostNodeMajor: 22,
      sm: smStub,
    })
    await manager.install({ type: 'local', path: pluginDir })
    await manager.enable('test.rpc')
    app = new Hono()
    app.route('/', buildAppPluginRouter(manager))
  })

  afterEach(async () => {
    await manager.shutdown().catch(() => {})
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    rmSync(pluginDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('invokes global methods without a manifest command or session', async () => {
    const res = await rpc('test.rpc', 'quota', 'echo', { params: { text: 'hi' } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, data: { text: 'HI' } })
  })

  it('binds session-scoped methods to a real session with a cwd', async () => {
    const ok = await rpc('test.rpc', 'quota', 'sessionInfo', { sessionId: 'sess-1', params: {} })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true, data: { sessionId: 'sess-1', cwd: tmpdir() } })

    const missing = await rpc('test.rpc', 'quota', 'sessionInfo', { params: {} })
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ ok: false, error: { type: 'unknown-session' } })

    const noCwd = await rpc('test.rpc', 'quota', 'sessionInfo', { sessionId: 'no-cwd', params: {} })
    expect(noCwd.status).toBe(404)
    expect(await noCwd.json()).toMatchObject({ ok: false, error: { type: 'unknown-session' } })
  })

  it('maps unknown plugin/rpc/method, disabled plugin, and invalid params', async () => {
    const unknownPlugin = await rpc('missing.plugin', 'quota', 'echo', { params: { text: 'x' } })
    expect(unknownPlugin.status).toBe(404)
    expect(await unknownPlugin.json()).toMatchObject({ ok: false, error: { type: 'unknown-plugin' } })

    const unknownRpc = await rpc('test.rpc', 'nope', 'echo', { params: { text: 'x' } })
    expect(unknownRpc.status).toBe(404)
    expect(await unknownRpc.json()).toMatchObject({ ok: false, error: { type: 'rpc-not-found' } })

    const unknownMethod = await rpc('test.rpc', 'quota', 'nope', { params: {} })
    expect(unknownMethod.status).toBe(404)
    expect(await unknownMethod.json()).toMatchObject({ ok: false, error: { type: 'method-not-found' } })

    const invalid = await rpc('test.rpc', 'quota', 'echo', { params: { text: 1 } })
    expect(invalid.status).toBe(400)
    const invalidBody = (await invalid.json()) as { ok: false; error: { type: string; data?: { issues: string[] } } }
    expect(invalidBody.ok).toBe(false)
    expect(invalidBody.error.type).toBe('invalid-params')
    expect(invalidBody.error.data?.issues.length).toBeGreaterThan(0)

    await manager.disable('test.rpc')
    const disabled = await rpc('test.rpc', 'quota', 'echo', { params: { text: 'x' } })
    expect(disabled.status).toBe(409)
    expect(await disabled.json()).toMatchObject({ ok: false, error: { type: 'plugin-not-active' } })
  })

  it('requires JSON object bodies and caps request size', async () => {
    expect((await rpc('test.rpc', 'quota', 'echo', { params: { text: 'x' } }, 'text/plain')).status).toBe(415)
    expect((await rpc('test.rpc', 'quota', 'echo', '{not json')).status).toBe(400)
    expect((await rpc('test.rpc', 'quota', 'echo', '[]')).status).toBe(400)
    expect((await rpc('test.rpc', 'quota', 'echo', { sessionId: '' })).status).toBe(400)
    expect((await rpc('test.rpc', 'quota', 'echo', { params: { text: 'x' } }, 'application/json; charset=utf-8')).status).toBe(200)

    const big = JSON.stringify({ params: { text: 'x'.repeat(65 * 1024) } })
    const over = await rpc('test.rpc', 'quota', 'echo', big)
    expect(over.status).toBe(413)
    expect(await over.json()).toMatchObject({ ok: false, error: { type: 'request-too-large' } })
  })

  it('maps declared errors to 422 and undeclared/invalid failures to sanitized 500', async () => {
    const declared = await rpc('test.rpc', 'quota', 'declared', { params: {} })
    expect(declared.status).toBe(422)
    expect(await declared.json()).toEqual({
      ok: false,
      error: { type: 'busy', message: 'try later', data: { retryAfterMs: 42 } },
    })

    const undeclared = await rpc('test.rpc', 'quota', 'undeclared', { params: {} })
    expect(undeclared.status).toBe(500)
    const undeclaredBody = (await undeclared.json()) as { ok: false; error: { type: string; message: string } }
    expect(undeclaredBody).toMatchObject({ ok: false, error: { type: 'rpc-handler-failed' } })
    expect(undeclaredBody.error.message).not.toContain('nope')

    const thrown = await rpc('test.rpc', 'quota', 'throwErr', { params: {} })
    expect(thrown.status).toBe(500)
    const thrownBody = (await thrown.json()) as { ok: false; error: { type: string; message: string } }
    expect(thrownBody.error.type).toBe('rpc-handler-failed')
    expect(thrownBody.error.message).not.toContain('secret internal detail')
  })

  it('forwards contract events through the app-plugin event bus', async () => {
    const sub = manager.subscribeAppPlugins()
    const events: unknown[] = []
    const collect = (async () => {
      for await (const ev of sub.iterable) {
        if (ev.kind === 'snapshot') continue
        events.push(ev)
        if (ev.kind === 'rpc-event') return
      }
    })()
    const res = await rpc('test.rpc', 'quota', 'notify', { params: {} })
    expect(res.status).toBe(200)
    await collect
    expect(events).toContainEqual({
      kind: 'rpc-event',
      pluginId: 'test.rpc',
      rpcId: 'quota',
      event: 'changed',
      data: { at: 7 },
    })
    sub.unsubscribe()
  })

  it('502s invalid output and 504s a timed-out handler', async () => {
    const bad = await rpc('test.rpc', 'quota', 'badOutput', { params: {} })
    expect(bad.status).toBe(502)
    expect(await bad.json()).toMatchObject({ ok: false, error: { type: 'invalid-output' } })

    const slow = await rpc('test.rpc', 'quota', 'slow', { params: {} })
    expect(slow.status).toBe(504)
    expect(await slow.json()).toMatchObject({ ok: false, error: { type: 'rpc-timeout' } })
  })
})
