import { describe, expect, it, vi } from 'vitest'
import { EffectScope } from '../../shared/app-plugins/effect-scope.js'
import { createPluginHostApi } from './plugin-api'
import { pluginPanelRegistry } from './panel-registry'

describe('createPluginHostApi', () => {
  it('POSTs a global context with the qualified command id and unwraps the result', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ result: { type: 'none', invocationId: 'srv-1' } }), { status: 200 })
    }) as unknown as typeof fetch
    const api = createPluginHostApi('com.example.ui', '1.0.0', { fetcher, scope: new EffectScope() })

    const result = await api.executeCommand('run', { source: 'global' })
    expect(result).toMatchObject({ type: 'none', invocationId: 'srv-1' })
    expect(calls[0]!.url).toBe('/api/app-plugins/com.example.ui/commands/run')
    const body = JSON.parse(String(calls[0]!.init?.body)) as {
      context: { commandId: string; source: string; invocationId: string }
    }
    expect(body.context).toMatchObject({ commandId: 'com.example.ui.run', source: 'global' })
    expect(body.context.invocationId).toBe('client')
  })

  it('keeps the qualified form when the caller already used it', async () => {
    const bodies: string[] = []
    const fetcher = (async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body))
      return new Response(JSON.stringify({ result: { type: 'none', invocationId: 'x' } }), { status: 200 })
    }) as unknown as typeof fetch
    const api = createPluginHostApi('com.example.ui', '1.0.0', { fetcher, scope: new EffectScope() })
    await api.executeCommand('com.example.ui.run')
    const body = JSON.parse(bodies[0]!) as { context: { commandId: string } }
    expect(body.context.commandId).toBe('com.example.ui.run')
  })

  it('surfaces the server error message for a typed command failure', async () => {
    const fetcher = (async () =>
      new Response(JSON.stringify({ error: { code: 'permission-denied', message: 'permission denied: network' } }), {
        status: 422,
      })) as unknown as typeof fetch
    const api = createPluginHostApi('com.example.ui', '1.0.0', { fetcher, scope: new EffectScope() })
    await expect(api.executeCommand('run')).rejects.toThrow('permission denied: network')
  })

  it('registers a panel scoped to this plugin and returns a disposer', () => {
    const mount = () => {}
    const api = createPluginHostApi('com.example.ui', '1.0.0', { scope: new EffectScope() })
    const dispose = api.registerPanel('git', mount)
    expect(pluginPanelRegistry.get('com.example.ui', 'git')).toBe(mount)
    dispose()
    expect(pluginPanelRegistry.get('com.example.ui', 'git')).toBeNull()
  })

  it('binds effect() and signal to the activation scope', async () => {
    const scope = new EffectScope()
    const api = createPluginHostApi('com.example.ui', '1.0.0', { scope })
    const cleanup = vi.fn()
    api.effect(() => cleanup)
    expect(api.signal).toBe(scope.signal)
    expect(api.signal.aborted).toBe(false)
    scope.abort()
    expect(api.signal.aborted).toBe(true)
    await scope.dispose()
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  describe('sessionRpc', () => {
    it('POSTs the session route with op/params and returns data', async () => {
      const calls: Array<{ url: string; init?: RequestInit }> = []
      const fetcher = (async (url: string, init?: RequestInit) => {
        calls.push({ url, init })
        return new Response(JSON.stringify({ ok: true, data: { rows: 2 } }), { status: 200 })
      }) as unknown as typeof fetch
      const api = createPluginHostApi('com.example.ui', '1.0.0', { fetcher, scope: new EffectScope() })

      const data = await api.sessionRpc('sess 1', 'summary', { traceId: 't1' })
      expect(data).toEqual({ rows: 2 })
      expect(calls[0]!.url).toBe('/api/app-plugins/com.example.ui/sessions/sess%201/rpc')
      expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ op: 'summary', params: { traceId: 't1' } })
    })

    it('throws a typed error carrying the server code and status', async () => {
      const fetcher = (async () =>
        new Response(JSON.stringify({ ok: false, error: { code: 'unknown-session', message: 'no such session' } }), {
          status: 404,
        })) as unknown as typeof fetch
      const api = createPluginHostApi('com.example.ui', '1.0.0', { fetcher, scope: new EffectScope() })

      await expect(api.sessionRpc('sess-1', 'summary')).rejects.toMatchObject({
        name: 'SessionRpcError',
        code: 'unknown-session',
        status: 404,
        message: 'no such session',
      })
    })

    it('falls back to the HTTP status when the error body is not JSON', async () => {
      const fetcher = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch
      const api = createPluginHostApi('com.example.ui', '1.0.0', { fetcher, scope: new EffectScope() })

      await expect(api.sessionRpc('sess-1', 'summary')).rejects.toMatchObject({
        name: 'SessionRpcError',
        code: 'rpc-error',
        status: 500,
      })
    })
  })
})
