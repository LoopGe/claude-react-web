// server/sandbox/service.test.ts
import { describe, expect, it, vi } from 'vitest'
import { SandboxService } from './service.js'
import { SandboxUnavailableError } from './unavailable.js'
import type { SandboxProvider } from './provider.js'

function fakeProvider(overrides: Partial<SandboxProvider> = {}): SandboxProvider {
  return {
    backend: 'windows-acl',
    enforcement: 'partial',
    confine: vi.fn(async (argv) => ({
      argv: ['runner', ...argv],
      env: { ...process.env, TMP: 'C:\\private-temp' },
      enforcement: 'partial' as const,
      denialSignatures: ['access is denied'],
    })),
    releaseSession: vi.fn(async () => {}),
    ...overrides,
  }
}

const input = { sessionId: 's1', cwd: 'C:\\work\\app', writableRoots: ['C:\\work\\shared'] }

describe('SandboxService', () => {
  it('off resolves no execution and no status', () => {
    const service = new SandboxService({ mode: 'off', provider: fakeProvider() })
    expect(service.mode()).toBe('off')
    expect(service.status()).toBeUndefined()
    expect(service.executionFor(input)).toBeUndefined()
  })

  it('workspace-write without a backend fails closed and reports why', async () => {
    const service = new SandboxService({ mode: 'workspace-write' })
    expect(service.status()).toEqual({
      mode: 'workspace-write',
      backend: null,
      unavailableReason: 'no sandbox backend is available on this host',
    })
    const execution = service.executionFor(input)
    expect(execution).toMatchObject({ mode: 'workspace-write', workspaceRoot: 'C:\\work\\app' })
    await expect(execution!.confine(['bash', '-c', 'echo hi'])).rejects.toBeInstanceOf(SandboxUnavailableError)
    await expect(execution!.confine(['bash', '-c', 'echo hi'])).rejects.toMatchObject({
      code: 'SANDBOX_UNAVAILABLE',
    })
  })

  it('forwards the per-call policy to the provider and returns its launch', async () => {
    const provider = fakeProvider()
    const service = new SandboxService({ mode: 'workspace-write', provider })
    expect(service.status()).toEqual({
      mode: 'workspace-write',
      enforcement: 'partial',
      backend: 'windows-acl',
    })
    const execution = service.executionFor(input)!
    expect(execution.writableRoots).toEqual(['C:\\work\\shared'])
    const confined = await execution.confine(['bash', '-c', 'echo hi'])
    expect(provider.confine).toHaveBeenCalledWith(
      ['bash', '-c', 'echo hi'],
      {
        mode: 'workspace-write',
        workspaceRoot: 'C:\\work\\app',
        writableRoots: ['C:\\work\\shared'],
        sessionId: 's1',
      },
    )
    expect(confined).toMatchObject({
      argv: ['runner', 'bash', '-c', 'echo hi'],
      enforcement: 'partial',
      env: { TMP: 'C:\\private-temp' },
    })
  })

  it('reads the mode live so a config reload applies to the next call', () => {
    let mode: 'off' | 'workspace-write' = 'off'
    const service = new SandboxService({ mode: () => mode, provider: fakeProvider() })
    expect(service.executionFor(input)).toBeUndefined()
    mode = 'workspace-write'
    expect(service.executionFor(input)).toBeDefined()
    expect(service.status()).toMatchObject({ mode: 'workspace-write' })
  })

  it('releases per-session state only through the provider', async () => {
    const provider = fakeProvider()
    const service = new SandboxService({ mode: 'workspace-write', provider })
    await service.release('s1')
    expect(provider.releaseSession).toHaveBeenCalledWith('s1')
    const noBackend = new SandboxService({ mode: 'workspace-write' })
    await expect(noBackend.release('s1')).resolves.toBeUndefined()
  })
})