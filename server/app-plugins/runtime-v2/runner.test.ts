import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { InProcessPluginRuntime } from './runner.js'
import { PluginRuntimeError } from './types.js'
import type { PluginCtx } from './types.js'
import type { EffectScope } from '../../../shared/app-plugins/effect-scope.js'
import * as zod from 'zod'

const noopLog = { info() {}, warn() {}, error() {}, debug() {} }

function baseCtx(
  pluginId: string,
  register: (id: string, h: unknown) => void,
  registerMention: (id: string, h: unknown) => void = () => {},
  scope?: EffectScope,
): PluginCtx {
  const deny = (): never => {
    throw new Error('not implemented in runner test')
  }
  return {
    pluginId,
    dataDir: '/tmp',
    paths: { stateDir: '/tmp/state' },
    log: noopLog,
    ai: { request: deny },
    storage: { get: deny, set: deny, delete: deny },
    secrets: { get: deny, set: deny },
    config: { get: async () => ({}) },
    session: { read: deny, send: deny, interrupt: deny, list: deny, contextUsage: deny, compact: deny, subscribe: deny },
    workspace: { read: deny, write: deny },
    git: { forSession: deny },
    network: { fetch: deny },
    dialogs: { approve: deny },
    commands: { register: register as PluginCtx['commands']['register'] },
    rpc: { register: deny },
    mentions: { register: registerMention as PluginCtx['mentions']['register'] },
    transcripts: { register: deny },
    memory: { register: deny },
    memoryStores: { register: deny },
    memoryProvider: { register: deny },
    contributions: {
      register: deny,
      getSessionSelection: () => undefined,
      setSessionSelection: async () => {},
      getEnabledTokens: () => [],
      refresh: () => {},
    },
    widgets: { update: deny },
    panelState: { publish: deny },
    panelMedia: { publish: deny },
    sessionBadges: { set: deny, clear: deny },
    mcpServers: { register: deny },
    cliAccounts: { register: deny },
    upstreamSkills: { register: deny },
    tools: {
      z: zod as unknown as typeof import('zod'),
      defineTool: (def) => def,
      register: deny,
    },
    effect: scope ? (execute, label) => scope.effect(execute, label) : () => () => {},
    signal: scope?.signal ?? new AbortController().signal,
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
      createContext: (register, registerMention, scope) =>
        baseCtx(
          'com.example.v2',
          register as (id: string, h: unknown) => void,
          registerMention as (id: string, h: unknown) => void,
          scope,
        ),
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

  it('dispatches candidates and resolve to the registered mention source', async () => {
    const file = write(
      'dist/service.mjs',
      `export default {
        activate(ctx) {
          ctx.mentions.register('com.example.v2.issues', {
            candidates: (params) => ({ items: [{ id: 'i-' + params.query, label: params.query, kind: 'mention' }] }),
            resolve: (params) => ({ text: 'issue ' + params.id }),
          })
        },
      }
      `,
    )
    const runtime = runtimeFor(file)
    await runtime.activate()
    const candidates = await runtime.mentionCandidates('com.example.v2.issues', {
      sourceId: 'com.example.v2.issues',
      query: '42', limit: 20,
    })
    expect(candidates).toMatchObject({ items: [{ id: 'i-42', label: '42' }] })
    const resolved = await runtime.mentionResolve('com.example.v2.issues', {
      sourceId: 'com.example.v2.issues',
      id: 'i-42',
      token: '@plugin:issues:i-42',
    })
    expect(resolved).toMatchObject({ text: 'issue i-42' })
  })

  it('fails an undeclared or unregistered mention source as mention-not-found', async () => {
    const file = write(
      'dist/service.mjs',
      `export default { activate(ctx) { ctx.mentions.register('com.example.v2.issues', { candidates: () => ({ items: [] }) }) } }`,
    )
    const runtime = runtimeFor(file)
    await runtime.activate()
    // Registered with candidates only: resolve has no handler.
    await expect(
      runtime.mentionResolve('com.example.v2.issues', { sourceId: 'com.example.v2.issues', id: 'x', token: 't' }),
    ).rejects.toMatchObject({ code: 'mention-not-found' })
    await expect(
      runtime.mentionCandidates('com.example.v2.other', { sourceId: 'com.example.v2.other', query: 'q', limit: 20 }),
    ).rejects.toMatchObject({ code: 'mention-not-found' })
    expect(runtime.active).toBe(true)
  })

  it('wraps a throwing mention handler as mention-failed and keeps the runtime active', async () => {
    const file = write(
      'dist/service.mjs',
      `export default { activate(ctx) { ctx.mentions.register('com.example.v2.src', { candidates: () => { throw new Error('nope') } }) } }`,
    )
    const runtime = runtimeFor(file)
    await runtime.activate()
    await expect(
      runtime.mentionCandidates('com.example.v2.src', { sourceId: 'com.example.v2.src', query: 'q', limit: 20 }),
    ).rejects.toMatchObject({ code: 'mention-failed' })
    expect(runtime.active).toBe(true)
  })

  it('turns an aborted mention call into a cancelled mention-failed', async () => {
    const file = write(
      'dist/service.mjs',
      `export default {
        activate(ctx) {
          ctx.mentions.register('com.example.v2.src', {
            resolve: (_p, api) => new Promise((_resolve, reject) => {
              api.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
            }),
          })
        },
      }
      `,
    )
    const runtime = runtimeFor(file)
    await runtime.activate()
    const controller = new AbortController()
    const call = runtime.mentionResolve(
      'com.example.v2.src',
      { sourceId: 'com.example.v2.src', id: 'x', token: 't' },
      controller.signal,
    )
    setTimeout(() => controller.abort(), 10)
    await expect(call).rejects.toMatchObject({ code: 'mention-failed' })
    expect(runtime.active).toBe(true)
  })

  it('turns an aborted invocation into a cancelled command-failed', async () => {    const file = write(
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
      createContext: (register, registerMention, scope) =>
        baseCtx(
          'com.example.v2',
          register as (id: string, h: unknown) => void,
          registerMention as (id: string, h: unknown) => void,
          scope,
        ),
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

  it('tears down in order: signal abort, module deactivate, effects LIFO, host sweep', async () => {
    const events: string[] = []
    const runtime = new InProcessPluginRuntime({
      pluginId: 'com.example.v2',
      servicePath: '/virtual.mjs',
      disposeTools: () => events.push('host-sweep'),
      createContext: (register, registerMention, scope) =>
        baseCtx('com.example.v2', register as any, registerMention as any, scope),
      loadModule: async () => ({
        default: {
          activate: (ctx: PluginCtx) => {
            ctx.signal.addEventListener('abort', () => events.push('abort'))
            ctx.effect(() => () => {
              events.push('effect-1')
            }, 'one')
            ctx.effect(() => () => {
              events.push('effect-2')
            }, 'two')
          },
          deactivate: () => events.push('module'),
        },
      }),
    })
    await runtime.activate()
    await runtime.deactivate('disable')
    expect(events).toEqual(['abort', 'module', 'effect-2', 'effect-1', 'host-sweep'])
  })

  it('rolls back effects when activation throws', async () => {
    const events: string[] = []
    const runtime = new InProcessPluginRuntime({
      pluginId: 'com.example.v2',
      servicePath: '/virtual.mjs',
      createContext: (register, registerMention, scope) =>
        baseCtx('com.example.v2', register as any, registerMention as any, scope),
      loadModule: async () => ({
        default: {
          activate: (ctx: PluginCtx) => {
            ctx.effect(() => () => {
              events.push('rollback')
            })
            throw new Error('boom')
          },
        },
      }),
    })
    await expect(runtime.activate()).rejects.toMatchObject({ code: 'activate-failed' })
    expect(events).toEqual(['rollback'])
  })

  it('refuses effects registered after deactivation', async () => {
    const run = vi.fn(() => () => {})
    let captured: PluginCtx | undefined
    const runtime = new InProcessPluginRuntime({
      pluginId: 'com.example.v2',
      servicePath: '/virtual.mjs',
      createContext: (register, registerMention, scope) =>
        baseCtx('com.example.v2', register as any, registerMention as any, scope),
      loadModule: async () => ({ default: { activate: (ctx: PluginCtx) => { captured = ctx } } }),
    })
    await runtime.activate()
    await runtime.deactivate('disable')
    captured!.effect(run, 'late')
    expect(run).not.toHaveBeenCalled()
  })

  it('ignores a command registration after deactivation', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let captured: PluginCtx | undefined
    const runtime = new InProcessPluginRuntime({
      pluginId: 'com.example.v2',
      servicePath: '/virtual.mjs',
      createContext: (register, registerMention, scope) =>
        baseCtx('com.example.v2', register as any, registerMention as any, scope),
      loadModule: async () => ({ default: { activate: (ctx: PluginCtx) => { captured = ctx } } }),
    })
    await runtime.activate()
    await runtime.deactivate('disable')
    captured!.commands.register('late', () => ({ type: 'none', invocationId: 'i' }))
    expect(runtime.commandIds).toEqual([])
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[app-plugins:v2]'),
      expect.stringContaining("command 'late'"),
    )
    warn.mockRestore()
  })

  it('bounds effect teardown without rejecting deactivate', async () => {
    const runtime = new InProcessPluginRuntime({
      pluginId: 'com.example.v2',
      servicePath: '/virtual.mjs',
      teardownTimeoutMs: 10,
      createContext: (register, registerMention, scope) =>
        baseCtx('com.example.v2', register as any, registerMention as any, scope),
      loadModule: async () => ({
        default: { activate: (ctx: PluginCtx) => { ctx.effect(() => () => new Promise<void>(() => {})) } },
      }),
    })
    await runtime.activate()
    await expect(runtime.deactivate('disable')).resolves.toBeUndefined()
  })

  it('sweeps host contributions directly when a plugin cleanup hangs past the budget', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const disposeTools = vi.fn()
    const runtime = new InProcessPluginRuntime({
      pluginId: 'com.example.v2',
      servicePath: '/virtual.mjs',
      disposeTools,
      teardownTimeoutMs: 10,
      createContext: (register, registerMention, scope) =>
        baseCtx('com.example.v2', register as any, registerMention as any, scope),
      loadModule: async () => ({
        default: {
          activate: (ctx: PluginCtx) => {
            ctx.effect(() => () => new Promise<void>(() => {}), 'hung')
          },
        },
      }),
    })
    await runtime.activate()
    await expect(runtime.deactivate('disable')).resolves.toBeUndefined()
    expect(disposeTools).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[app-plugins:v2]'),
      expect.stringContaining('sweeping host contributions directly'),
    )
    warn.mockRestore()
  })

  it('rolls back effects and sweeps host contributions when activate() times out', async () => {
    const disposeTools = vi.fn()
    const cleanup = vi.fn()
    const runtime = new InProcessPluginRuntime({
      pluginId: 'com.example.v2',
      servicePath: '/virtual.mjs',
      disposeTools,
      timeoutMs: 10,
      createContext: (register, registerMention, scope) =>
        baseCtx('com.example.v2', register as any, registerMention as any, scope),
      loadModule: async () => ({
        default: {
          activate: (ctx: PluginCtx) => {
            ctx.effect(() => cleanup)
            return new Promise<void>(() => {})
          },
        },
      }),
    })
    await expect(runtime.activate()).rejects.toMatchObject({ code: 'activate-failed' })
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(disposeTools).toHaveBeenCalledTimes(1)
  })
})
