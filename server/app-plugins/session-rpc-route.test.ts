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
export default {
  activate(ctx) {
    ctx.commands.register('rpc', async (context) => {
      const op = context.op
      if (op === 'echo') {
        return { type: 'notification', invocationId: context.invocationId, level: 'info', content: { kind: 'text', text: JSON.stringify(context.params ?? null) } }
      }
      if (op === 'bad') {
        return { type: 'notification', invocationId: context.invocationId, level: 'info', content: { kind: 'text', text: 'not json' } }
      }
      if (op === 'big') {
        return { type: 'notification', invocationId: context.invocationId, level: 'info', content: { kind: 'text', text: JSON.stringify({ big: 'x'.repeat(2 * 1024 * 1024 + 64) }) } }
      }
      if (op === 'throw') throw new Error('boom')
      return { type: 'notification', invocationId: context.invocationId, level: 'info', content: { kind: 'text', text: JSON.stringify({ op }) } }
    })
    ctx.commands.register('run', async (context) => ({ type: 'none', invocationId: context.invocationId }))
  },
  deactivate() {},
}
`

function writePlugin(dir: string, id: string, commands: Array<Record<string, unknown>>): void {
  mkdirSync(join(dir, 'dist'), { recursive: true })
  writeFileSync(join(dir, 'dist', 'service.mjs'), SERVICE)
  writeFileSync(
    join(dir, 'crw-plugin.json'),
    JSON.stringify({
      manifestVersion: 2,
      id,
      name: id,
      version: '1.0.0',
      engines: { claudeReactWeb: '^0.8.0', pluginApi: '^2.0.0', node: '>=20' },
      runtime: { service: 'dist/service.mjs' },
      permissions: [],
      contributes: { commands },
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

describe('session RPC route', () => {
  let stateDir: string
  let pluginDir: string
  let manager: AppPluginManager
  let app: Hono

  const rpc = (pluginId: string, sessionId: string, body: string, contentType = 'application/json') =>
    app.request(`/${pluginId}/sessions/${sessionId}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body,
    })

  beforeEach(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'rpc-route-'))
    pluginDir = mkdtempSync(join(tmpdir(), 'rpc-plugin-'))
    writePlugin(pluginDir, 'test.rpc', [
      { id: 'test.rpc.rpc', title: 'RPC', showInPalette: false, clientData: true },
      { id: 'test.rpc.run', title: 'Run' },
    ])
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

  it('invokes the clientData command with a session context and unwraps JSON data', async () => {
    const res = await rpc('test.rpc', 'sess-1', JSON.stringify({ op: 'echo', params: { a: 1 } }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, data: { a: 1 } })
  })

  it('404s an unknown plugin', async () => {
    const res = await rpc('test.missing', 'sess-1', JSON.stringify({ op: 'echo' }))
    expect(res.status).toBe(404)
  })

  it('409s a disabled plugin', async () => {
    await manager.disable('test.rpc')
    const res = await rpc('test.rpc', 'sess-1', JSON.stringify({ op: 'echo' }))
    expect(res.status).toBe(409)
  })

  it('404s an unknown session', async () => {
    const res = await rpc('test.rpc', 'missing', JSON.stringify({ op: 'echo' }))
    expect(res.status).toBe(404)
  })

  it('404s a session without a cwd', async () => {
    const res = await rpc('test.rpc', 'no-cwd', JSON.stringify({ op: 'echo' }))
    expect(res.status).toBe(404)
  })

  it('403s when the plugin declares no clientData rpc command', async () => {
    const bareDir = mkdtempSync(join(tmpdir(), 'rpc-bare-'))
    try {
      writePlugin(bareDir, 'test.bare', [{ id: 'test.bare.rpc', title: 'RPC' }])
      await manager.install({ type: 'local', path: bareDir })
      await manager.enable('test.bare')
      const res = await rpc('test.bare', 'sess-1', JSON.stringify({ op: 'echo' }))
      expect(res.status).toBe(403)
    } finally {
      rmSync(bareDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })

  it('400s a malformed or non-object body and 415s a non-JSON content type', async () => {
    expect((await rpc('test.rpc', 'sess-1', '{not json')).status).toBe(400)
    expect((await rpc('test.rpc', 'sess-1', '[]')).status).toBe(400)
    expect((await rpc('test.rpc', 'sess-1', JSON.stringify({ params: {} }))).status).toBe(400)
    expect((await rpc('test.rpc', 'sess-1', JSON.stringify({ op: 'echo' }), 'text/plain')).status).toBe(415)
  })

  it('413s a request body over 64 KiB', async () => {
    const body = JSON.stringify({ op: 'echo', params: 'x'.repeat(64 * 1024) })
    const res = await rpc('test.rpc', 'sess-1', body)
    expect(res.status).toBe(413)
  })

  it('502s when the command result is not JSON text', async () => {
    const res = await rpc('test.rpc', 'sess-1', JSON.stringify({ op: 'bad' }))
    expect(res.status).toBe(502)
  })

  it('502s when the JSON response exceeds 2 MiB', async () => {
    const res = await rpc('test.rpc', 'sess-1', JSON.stringify({ op: 'big' }))
    expect(res.status).toBe(502)
  })

  it('maps a handler failure to 422 with the typed command error', async () => {
    const res = await rpc('test.rpc', 'sess-1', JSON.stringify({ op: 'throw' }))
    expect(res.status).toBe(422)
    const body = (await res.json()) as { ok: false; error: { code: string; message: string } }
    expect(body.ok).toBe(false)
    expect(body.error.code).toBeTruthy()
    expect(body.error.message).toContain('boom')
  })
})