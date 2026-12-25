import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CuaHelperClient } from '../src/helper-client.js'

const helperPath = fileURLToPath(new URL('../dist/win-x64/CuaHelper.exe', import.meta.url))
const available = process.platform === 'win32' && existsSync(helperPath)

describe.skipIf(!available)('CuaHelper.exe integration', () => {
  it('reports its version and passes its self-test', () => {
    const version = spawnSync(helperPath, ['--version'], { encoding: 'utf8' })
    expect(version.status).toBe(0)
    const parsed = JSON.parse(version.stdout) as { name: string; version: string; protocol: number }
    expect(parsed.name).toBe('crw-cua-helper')
    expect(parsed.protocol).toBe(1)

    const selfTest = spawnSync(helperPath, ['--self-test'], { encoding: 'utf8' })
    expect(selfTest.status).toBe(0)
    expect(selfTest.stdout).toMatch(/SELFTEST OK \d+/)
  })

  it('runs the probe without a host', () => {
    const probe = spawnSync(helperPath, ['--probe'], { encoding: 'utf8' })
    expect(probe.status).toBe(0)
    const parsed = JSON.parse(probe.stdout) as {
      protocol: number
      supported: boolean
      osBuild: number
      capabilities: { input: string; capture: string }
    }
    expect(parsed.protocol).toBe(1)
    expect(parsed.supported).toBe(true)
    expect(parsed.osBuild).toBeGreaterThanOrEqual(19041)
    expect(parsed.capabilities.input).toBe('sendInput')
  })

  it('handshakes, pings, lists windows and shuts down', async () => {
    const client = new CuaHelperClient({ executablePath: helperPath, cancelGraceMs: 300, shutdownGraceMs: 2_000 })
    try {
      const info = await client.start()
      expect(info.protocol).toBe(1)
      expect(info.osBuild).toBeGreaterThanOrEqual(19041)
      expect(info.capabilities.uia).toBe(true)
      expect(['wgc', 'printWindow']).toContain(info.capabilities.capture)
      expect(info.capabilities.windowMetadata).toBe(true)
      expect(info.capabilities.captureBackends?.printWindow).toBe(true)
      expect(Array.isArray(info.capabilities.uiaPatterns)).toBe(true)
      expect(info.capabilities.metadata?.ownerWindow).toBe(true)
      expect(typeof info.environment?.sessionId).toBe('number')
      expect(typeof info.environment?.elevated).toBe('boolean')

      const pong = await client.call<{ pong: boolean; pid: number }>('ping')
      expect(pong.pong).toBe(true)
      expect(pong.pid).toBe(info.pid)

      const listed = await client.call<{
        windows: Array<{
          windowId: string
          aumid?: string | null
          packageFamilyName?: string | null
          ownerWindowId?: string | null
        }>
        truncated: boolean
      }>(
        'listWindows',
        {},
        { retryOnExit: true },
      )
      expect(Array.isArray(listed.windows)).toBe(true)
      expect(typeof listed.truncated).toBe('boolean')
      for (const window of listed.windows) {
        expect(window).toHaveProperty('aumid')
        expect(window).toHaveProperty('packageFamilyName')
        expect(window).toHaveProperty('ownerWindowId')
        if (window.aumid) expect(window.packageFamilyName === null || typeof window.packageFamilyName === 'string').toBe(true)
      }

      const icon = await client.call<{ icon: string | null }>('appIcon', { path: process.execPath })
      expect(icon.icon === null || icon.icon.startsWith('data:image/png;base64,')).toBe(true)

      await expect(client.call('observe', { windowId: 'w999999' })).rejects.toMatchObject({ code: 'WINDOW_NOT_FOUND' })
      await expect(client.call('screenshot', { windowId: 'w999999' })).rejects.toMatchObject({ code: 'WINDOW_NOT_FOUND' })
      await expect(client.call('doesNotExist')).rejects.toMatchObject({ code: 'UNKNOWN_METHOD' })
      await expect(client.call('launchApp', { path: 'relative.exe' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      await expect(client.call('launchApp', { path: 'C:relative.exe' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      if (!info.capabilities.interactiveDesktop && listed.windows.length > 0) {
        await expect(
          client.call('activateWindow', { windowId: listed.windows[0].windowId }),
        ).rejects.toMatchObject({ code: 'NO_INTERACTIVE_DESKTOP' })
      }
    } finally {
      await client.dispose()
    }
    expect(client.running).toBe(false)
  })
})