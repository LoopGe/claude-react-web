import { describe, expect, it, vi } from 'vitest'
import { __resetLocalSandboxProviderForTest, createLocalSandboxProvider, selectLocalSandboxProvider } from './local.js'
import type { SandboxProvider } from './provider.js'

const windowsAcl: SandboxProvider = {
  backend: 'windows-acl',
  enforcement: 'partial',
  confine: async (argv) => ({
    argv: [...argv],
    env: process.env,
    enforcement: 'partial',
    denialSignatures: ['access is denied'],
  }),
  releaseSession() {},
}

const cwd = process.cwd()

describe('selectLocalSandboxProvider', () => {
  it('win32 keeps the Windows ACL provider and probes nothing', () => {
    const probeBwrap = vi.fn(() => true)
    const probeLandlock = vi.fn(() => 'full' as const)
    const probeSeatbelt = vi.fn(() => true)
    const provider = selectLocalSandboxProvider({
      platform: 'win32',
      createWindowsProvider: () => windowsAcl,
      probeBwrap,
      probeLandlock,
      probeSeatbelt,
    })
    expect(provider).toBe(windowsAcl)
    expect(probeBwrap).not.toHaveBeenCalled()
    expect(probeLandlock).not.toHaveBeenCalled()
    expect(probeSeatbelt).not.toHaveBeenCalled()
  })

  it('linux prefers bwrap when its probe passes and skips the Landlock probe', async () => {
    const probeBwrap = vi.fn(() => true)
    const probeLandlock = vi.fn(() => 'full' as const)
    const provider = selectLocalSandboxProvider({
      platform: 'linux',
      probeBwrap,
      probeLandlock,
      landlockLauncher: '/fake/landlock-run',
      bwrapExec: '/fake/bwrap',
    })!
    expect(provider.backend).toBe('bwrap')
    expect(provider.enforcement).toBe('full')
    expect(probeBwrap).toHaveBeenCalledTimes(1)
    expect(probeLandlock).not.toHaveBeenCalled()
    const confined = await provider.confine(['true'], { mode: 'workspace-write', workspaceRoot: cwd, writableRoots: [], sessionId: 's1' })
    expect(confined.argv[0]).toBe('/fake/bwrap')
  })

  it.each(['full', 'partial'] as const)(
    'linux falls back to Landlock reporting %s enforcement when bwrap is unavailable',
    async (enforcement) => {
      const probeBwrap = vi.fn(() => false)
      const probeLandlock = vi.fn(() => enforcement)
      const provider = selectLocalSandboxProvider({
        platform: 'linux',
        probeBwrap,
        probeLandlock,
        landlockLauncher: '/fake/landlock-run',
        bwrapExec: '/fake/bwrap',
      })!
      expect(probeLandlock).toHaveBeenCalledWith('/fake/landlock-run')
      expect(provider.backend).toBe('landlock')
      expect(provider.enforcement).toBe(enforcement)
      const confined = await provider.confine(['true'], { mode: 'workspace-write', workspaceRoot: cwd, writableRoots: [], sessionId: 's1' })
      expect(confined.argv[0]).toBe('/fake/landlock-run')
      expect(confined.enforcement).toBe(enforcement)
    },
  )

  it('linux fails closed when no Landlock launcher is present', () => {
    const probeLandlock = vi.fn(() => 'full' as const)
    expect(selectLocalSandboxProvider({
      platform: 'linux',
      probeBwrap: () => false,
      probeLandlock,
      landlockLauncher: null,
    })).toBeUndefined()
    expect(probeLandlock).not.toHaveBeenCalled()
  })

  it('linux fails closed when the Landlock probe reports unusable', () => {
    expect(selectLocalSandboxProvider({
      platform: 'linux',
      probeBwrap: () => false,
      probeLandlock: () => 'unusable',
      landlockLauncher: '/fake/landlock-run',
    })).toBeUndefined()
  })

  it('darwin uses Seatbelt when sandbox-exec probes usable', async () => {
    const probeSeatbelt = vi.fn(() => true)
    const provider = selectLocalSandboxProvider({
      platform: 'darwin',
      probeSeatbelt,
      seatbeltExec: '/usr/bin/sandbox-exec',
    })!
    expect(probeSeatbelt).toHaveBeenCalledWith('/usr/bin/sandbox-exec')
    expect(provider.backend).toBe('seatbelt')
    expect(provider.enforcement).toBe('full')
    const confined = await provider.confine(['true'], { mode: 'workspace-write', workspaceRoot: cwd, writableRoots: [], sessionId: 's1' })
    expect(confined.argv[0]).toBe('/usr/bin/sandbox-exec')
  })

  it('darwin fails closed when sandbox-exec probes unusable', () => {
    expect(selectLocalSandboxProvider({
      platform: 'darwin',
      probeSeatbelt: () => false,
      seatbeltExec: '/usr/bin/sandbox-exec',
    })).toBeUndefined()
  })

  it('a platform with no chain fails closed without probing', () => {
    const probeBwrap = vi.fn(() => true)
    const probeLandlock = vi.fn(() => 'full' as const)
    const probeSeatbelt = vi.fn(() => true)
    expect(selectLocalSandboxProvider({
      platform: 'freebsd',
      probeBwrap,
      probeLandlock,
      probeSeatbelt,
    })).toBeUndefined()
    expect(probeBwrap).not.toHaveBeenCalled()
    expect(probeLandlock).not.toHaveBeenCalled()
    expect(probeSeatbelt).not.toHaveBeenCalled()
  })

  it('caches the production selection for the process lifetime', () => {
    __resetLocalSandboxProviderForTest()
    const first = createLocalSandboxProvider()
    const second = createLocalSandboxProvider()
    expect(second).toBe(first)
    __resetLocalSandboxProviderForTest()
  })
})