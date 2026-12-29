import { describe, expect, it, vi } from 'vitest'
import {
  AppPluginCommandService,
  mapCommandError,
  type AppPluginCommandHost,
} from './app-plugin-command-service.js'
import { PluginRuntimeError } from './runtime-v2/types.js'
import type { AppPluginRecord } from '../../shared/app-plugins/runtime-state.js'
import type { PluginCommandContext } from '../../shared/app-plugins/command-context.js'

const record = { id: 'com.example.cmd' } as AppPluginRecord

function makeHost(overrides: Partial<AppPluginCommandHost> = {}): AppPluginCommandHost {
  return {
    usableRecord: vi.fn(() => record),
    getEffectiveSessionSettings: vi.fn(() => ({ autoMemoryEnabled: false })),
    ensureRuntimeActive: vi.fn(async () => ({
      executeCommand: vi.fn(async () => ({ type: 'none' as const, invocationId: 'i' })),
    })),
    subscribeSessionCleared: vi.fn(() => null),
    schedulePendingRebuilds: vi.fn(),
    ...overrides,
  }
}

const globalContext = (): PluginCommandContext => ({
  invocationId: 'client-id',
  commandId: 'com.example.cmd.run',
  invokedAt: 1,
  source: 'global',
})

const sessionContext = (): PluginCommandContext => ({
  invocationId: 'client-id',
  commandId: 'com.example.cmd.run',
  invokedAt: 1,
  source: 'session',
  sessionId: 's1',
  session: { provider: 'native', cwd: '/work' },
})

describe('mapCommandError', () => {
  it.each([
    [new PluginRuntimeError('timeout', 'timed out'), undefined, 'command-timeout'],
    [new PluginRuntimeError('not-active', 'inactive'), undefined, 'plugin-crashed'],
    [new Error('rpc call foo cancelled'), undefined, 'command-cancelled'],
    [new Error('spawn ENOENT'), undefined, 'plugin-crashed'],
    [new Error('permission denied'), undefined, 'permission-denied'],
    [new Error('anything'), 'disabled' as const, 'disabled'],
    [new Error('user exited the flow'), undefined, 'unknown'],
  ])('maps %s to %s', (err, override, code) => {
    const mapped = mapCommandError(err, override)
    expect(mapped.status).toBe(422)
    expect(mapped.body).toMatchObject({ error: { code, message: (err as Error).message } })
  })
})

describe('AppPluginCommandService', () => {
  it('executes with a server-generated invocationId, session settings and stripped command prefix', async () => {
    let capturedArgs: unknown[] = []
    const executeCommand = vi.fn(async (...args: unknown[]) => {
      capturedArgs = args
      return { type: 'none' as const, invocationId: String(args[1] && (args[1] as { invocationId: string }).invocationId) }
    })
    const host = makeHost({
      ensureRuntimeActive: vi.fn(async () => ({ executeCommand: executeCommand as never })),
    })
    const service = new AppPluginCommandService(host)

    const result = await service.executeCommand({
      pluginId: 'com.example.cmd',
      commandId: 'com.example.cmd.run',
      context: sessionContext(),
    })

    expect(host.usableRecord).toHaveBeenCalledWith('com.example.cmd')
    expect(host.getEffectiveSessionSettings).toHaveBeenCalledWith('s1', 'com.example.cmd')
    expect(host.subscribeSessionCleared).toHaveBeenCalledWith('s1')
    expect(host.schedulePendingRebuilds).toHaveBeenCalledWith('s1')
    expect(capturedArgs[0]).toBe('run')
    const sentContext = capturedArgs[1] as { invocationId: string; sessionSettings: unknown }
    expect(sentContext.invocationId).not.toBe('client-id')
    expect(sentContext.sessionSettings).toEqual({ autoMemoryEnabled: false })
    expect(capturedArgs[2]).toBeInstanceOf(AbortSignal)
    expect(result.invocationId).toBe(sentContext.invocationId)
    expect(service.hasInFlightInvocation('s1')).toBe(false)
  })

  it('tracks in-flight invocations per session and cancels only the matching plugin', async () => {
    let rejectFn!: (err: Error) => void
    let seenSignal!: AbortSignal
    const executeCommand = vi.fn((_cmd: string, _ctx: PluginCommandContext, signal: AbortSignal) => {
      seenSignal = signal
      return new Promise<never>((_resolve, reject) => {
        rejectFn = reject
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    const host = makeHost({ ensureRuntimeActive: vi.fn(async () => ({ executeCommand: executeCommand as never })) })
    const service = new AppPluginCommandService(host)

    const pending = service.executeCommand({
      pluginId: 'com.example.cmd',
      commandId: 'com.example.cmd.run',
      context: sessionContext(),
    })
    await vi.waitFor(() => expect(executeCommand).toHaveBeenCalledTimes(1))
    expect(service.hasInFlightInvocation('s1')).toBe(true)
    expect(service.hasInFlightInvocation('other')).toBe(false)

    service.cancelPluginCommands('other.plugin', 'disabled')
    expect(seenSignal.aborted).toBe(false)
    service.cancelPluginCommands('com.example.cmd', 'disabled')
    expect(seenSignal.aborted).toBe(true)
    await expect(pending).rejects.toMatchObject({
      status: 422,
      body: { error: { code: 'disabled' } },
    })
    expect(service.hasInFlightInvocation('s1')).toBe(false)
    expect(rejectFn).toBeTypeOf('function')
    expect(host.schedulePendingRebuilds).toHaveBeenCalledWith('s1')
  })

  it('cancels on session-cleared and unsubscribes the cleared channel', async () => {
    let emitCleared!: () => void
    const unsubscribe = vi.fn()
    const subscribeSessionCleared = vi.fn(() => ({
      iterable: {
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise<IteratorResult<unknown>>((resolve) => {
            emitCleared = () => resolve({ value: {}, done: false })
          }),
        }),
      },
      unsubscribe,
    }))
    const executeCommand = vi.fn((_cmd: string, _ctx: PluginCommandContext, signal: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
      }),
    )
    const host = makeHost({
      subscribeSessionCleared: subscribeSessionCleared as never,
      ensureRuntimeActive: vi.fn(async () => ({ executeCommand: executeCommand as never })),
    })
    const service = new AppPluginCommandService(host)

    const pending = service.executeCommand({
      pluginId: 'com.example.cmd',
      commandId: 'com.example.cmd.run',
      context: sessionContext(),
    })
    await vi.waitFor(() => expect(executeCommand).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(emitCleared).toBeTypeOf('function'))
    emitCleared()
    await expect(pending).rejects.toMatchObject({
      status: 422,
      body: { error: { code: 'session-cleared' } },
    })
    expect(unsubscribe).toHaveBeenCalled()
  })

  it('global commands do not subscribe to session cleared or schedule rebuilds', async () => {
    const host = makeHost()
    const service = new AppPluginCommandService(host)
    await service.executeCommand({
      pluginId: 'com.example.cmd',
      commandId: 'com.example.cmd.run',
      context: globalContext(),
    })
    expect(host.subscribeSessionCleared).not.toHaveBeenCalled()
    expect(host.getEffectiveSessionSettings).not.toHaveBeenCalled()
    expect(host.schedulePendingRebuilds).not.toHaveBeenCalled()
  })
})
