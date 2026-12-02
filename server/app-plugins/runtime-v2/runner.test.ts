import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { InProcessPluginRuntime } from './runner.js'
import { PluginRuntimeError } from './types.js'
import type { PluginCtx } from './types.js'
import * as zod from 'zod'

const noopLog = { info() {}, warn() {}, error() {}, debug() {} }

function baseCtx(pluginId: string, register: (id: string, h: unknown) => void): PluginCtx {
  const deny = (): never => {
    throw new Error('not implemented in runner test')
  }
  return {
    pluginId,
    dataDir: '/tmp',
    log: noopLog,
    ai: { request: deny },
    storage: { get: deny, set: deny, delete: deny },
    secrets: { get: deny, set: deny },
    config: { get: async () => ({}) },
    session: { read: deny, send: deny, interrupt: deny, list: deny, contextUsage: deny, compact: deny },
    workspace: { read: deny, write: deny },
    git: { forSession: deny, read: deny },
    network: { fetch: deny },
    commands: { register: register as PluginCtx['commands']['register'] },
    transcripts: { register: deny },
    widgets: { update: deny },
    tools: {
      z: zod as unknown as typeof import('zod'),
      defineTool: (def) => def,
      register: deny,
    },
  }
}

describe('InProcessPluginRuntime', () => {
  let dir: string

  const write = (name: string, body: string): string => {
    const file = join(dir, name)
    writeFileSync(file, body)
    return file
  }

  const runtimeFor = (servicePath: string, bustCache = false): InProcessPluginRuntime =>
    new InProcessPluginRuntime({
      pluginId: 'com.example.v2',
      servicePath,
      bustCache,
      createContext: (register) => baseCtx('com.example.v2', register as (id: string, h: unknown) => void),
    })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'runtime-v2-'))
    mkdirSync(join(dir, 'dist'), { recursive: true })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('activates and dispatches a registered command', async () => {
    const file = write(
      'dist/service.mjs',
      `export default {
        activate(ctx) {
          ctx.commands.register('com.example.v2.run', (context) => ({
            type: 'notification', invocationId: context.invocationId, level: 'info', title: 'ok',
          }))
        },
      }
      `,
    )
    const runtime = runtimeFor(file)
    await runtime.activate()
    const result = await runtime.executeCommand('com.example.v2.run', {
      invocationId: 'inv-1',
      commandId: 'com.example.v2.run',
      invokedAt: Date.now(),
      source: 'global',
    })
    expect(result).toMatchObject({ type: 'notification', invocationId: 'inv-1', title: 'ok' })
    expect(runtime.commandIds).toEqual(['com.example.v2.run'])
  })

  it('normalises an activate() throw into activate-failed and clears handlers', async () => {
    const file = write(
      'dist/service.mjs',
      `export default { activate(ctx) { ctx.commands.register('x', () => ({ type: 'none', invocationId: 'i' })); throw new Error('boom') } }`,
    )
    const runtime = runtimeFor(file)
    await expect(runtime.activate()).rejects.toMatchObject({ code: 'activate-failed' })
    expect(runtime.active).toBe(false)
    expect(runtime.commandIds).toEqual([])
  })

  it('rejects a module with no activate export', async () => {
    const file = write('dist/service.mjs', `export const nothing = 1\n`)
    const runtime = runtimeFor(file)
    await expect(runtime.activate()).rejects.toBeInstanceOf(PluginRuntimeError)
    await expect(runtime.activate()).rejects.toMatchObject({ code: 'no-activate' })
  })

  it('fails an unknown command without touching the runtime', async () => {
    const file = write('dist/service.mjs', `export default { activate() {} }`)
    const runtime = runtimeFor(file)
    await runtime.activate()
    await expect(
      runtime.executeCommand('missing', { invocationId: 'i', commandId: 'missing', invokedAt: 0, source: 'global' }),
    ).rejects.toMatchObject({ code: 'command-not-found' })
    expect(runtime.active).toBe(true)
  })

  it('wraps a throwing handler as command-failed but keeps the runtime active', async () => {
    const file = write(
      'dist/service.mjs',
      `export default { activate(ctx) { ctx.commands.register('x', () => { throw new Error('nope') }) } }`,
    )
    const runtime = runtimeFor(file)
    await runtime.activate()
    await expect(
      runtime.executeCommand('x', { invocationId: 'i', commandId: 'x', invokedAt: 0, source: 'global' }),
    ).rejects.toMatchObject({ code: 'command-failed' })
    expect(runtime.active).toBe(true)
  })

  it('turns an aborted invocation into a cancelled command-failed', async () => {
    const file = write(
      'dist/service.mjs',
      `export default {
        activate(ctx) {
          ctx.commands.register('x', (_c, api) => new Promise((resolve, reject) => {
            api.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          }))
        },
      }
    `,
    )
    const runtime = runtimeFor(file)
    await runtime.activate()
    const controller = new AbortController()
    const pending = runtime.executeCommand(
      'x',
      { invocationId: 'i', commandId: 'x', invokedAt: 0, source: 'global' },
      controller.signal,
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'command-failed', message: expect.stringContaining('cancelled') })
  })

  it('reload tears down then loads and activates a fresh module instance', async () => {
    const events: string[] = []
    const runtime = new InProcessPluginRuntime({
      pluginId: 'com.example.v2',
      servicePath: join(dir, 'dist', 'service.mjs'),
      bustCache: true,
      createContext: (register) => baseCtx('com.example.v2', register as (id: string, h: unknown) => void),
      loadModule: async (_file, bust) => {
        events.push(`load:${bust}`)
        return {
          default: {
            activate: (ctx: PluginCtx) => {
              events.push('activate')
              ctx.commands.register('x', (c) => ({ type: 'none', invocationId: c.invocationId }))
            },
            deactivate: () => {
              events.push('deactivate')
            },
          },
        }
      },
    })
    await runtime.activate()
    await runtime.reload()
    expect(events).toEqual(['load:true', 'activate', 'deactivate', 'load:true', 'activate'])
    expect(runtime.active).toBe(true)
    expect(runtime.commandIds).toEqual(['x'])
  })

  it('deactivate is idempotent and swallows a throwing deactivate()', async () => {
    const file = write(
      'dist/service.mjs',
      `export default { activate() {}, deactivate() { throw new Error('teardown boom') } }`,
    )
    const runtime = runtimeFor(file)
    await runtime.activate()
    await expect(runtime.deactivate('disable')).resolves.toBeUndefined()
    await expect(runtime.deactivate('disable')).resolves.toBeUndefined()
    expect(runtime.active).toBe(false)
  })
})
