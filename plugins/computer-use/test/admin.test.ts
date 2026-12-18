import { describe, expect, it, vi } from 'vitest'
import type { PluginCommandContext, PluginCommandResult } from '@claude-react-web/plugin-api'
import { createComputerUseAdminCommands } from '../src/admin.js'
import type { ComputerUseService } from '../src/computer-use-service.js'

function context(command: string, params?: unknown): PluginCommandContext {
  return {
    invocationId: 'inv-1',
    commandId: `computer-use.claude-react-web.${command}`,
    invokedAt: 1,
    source: 'global',
    ...(params !== undefined ? { params } : {}),
  } as PluginCommandContext
}

function resultData(result: PluginCommandResult): { level?: string; data: unknown } {
  if (result.type !== 'notification' || result.content?.kind !== 'text') {
    throw new Error('expected text notification')
  }
  return { level: result.level, data: JSON.parse(result.content.text) }
}

function setup() {
  const state = {
    allowedApps: [{ id: 'a1', name: 'Editor', executablePath: 'C:\\Apps\\Editor.exe' }],
    blockedApps: [{ id: 'a2', name: 'Second' }],
    persistent: true,
    audit: [
      {
        ts: 1000,
        action: 'allow-always',
        appId: 'a1',
        appName: 'Editor',
        executablePath: 'C:\\Apps\\Editor.exe',
        sessionId: 's1',
      },
    ],
  }
  const service = {
    permissionState: vi.fn(async () => state),
    revokeAlways: vi.fn(async (appId: string) => appId === 'a1'),
    clearDenial: vi.fn(async (appId: string) => appId === 'a2'),
  }
  const commands = createComputerUseAdminCommands(service as unknown as ComputerUseService)
  return { state, service, commands }
}

describe('computer-use admin commands', () => {
  it('returns the permission state and recent audit', async () => {
    const { commands, service, state } = setup()
    const result = await commands.permissions(context('permissions'), { signal: new AbortController().signal })
    expect(service.permissionState).toHaveBeenCalledTimes(1)
    expect(resultData(result)).toEqual({ level: 'info', data: state })
  })

  it('revokes always-allow and clears persistent denials by app id', async () => {
    const { commands, service } = setup()
    const signal = new AbortController().signal

    const revoked = await commands['revoke-always'](
      context('revoke-always', { appId: 'a1' }),
      { signal },
    )
    expect(service.revokeAlways).toHaveBeenCalledWith('a1')
    expect(resultData(revoked)).toEqual({ level: 'info', data: { ok: true, changed: true } })

    const unchanged = await commands['revoke-always'](
      context('revoke-always', { appId: 'missing' }),
      { signal },
    )
    expect(resultData(unchanged)).toEqual({ level: 'info', data: { ok: true, changed: false } })

    const cleared = await commands['clear-denied'](
      context('clear-denied', { appId: 'a2' }),
      { signal },
    )
    expect(service.clearDenial).toHaveBeenCalledWith('a2')
    expect(resultData(cleared)).toEqual({ level: 'info', data: { ok: true, changed: true } })
  })

  it('returns structured errors for missing or malformed app ids', async () => {
    const { commands, service } = setup()
    const signal = new AbortController().signal
    const missing = await commands['revoke-always'](context('revoke-always'), { signal })
    expect(service.revokeAlways).not.toHaveBeenCalled()
    expect(resultData(missing)).toEqual({ level: 'error', data: { error: 'appId is required' } })

    const blank = await commands['clear-denied'](
      context('clear-denied', { appId: '   ' }),
      { signal },
    )
    expect(service.clearDenial).not.toHaveBeenCalled()
    expect(resultData(blank)).toEqual({ level: 'error', data: { error: 'appId is required' } })
  })
})