import { existsSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CuaHelperClient } from '../src/helper-client.js'

const helperPath = fileURLToPath(new URL('../dist/win-x64/CuaHelper.exe', import.meta.url))
const available = process.platform === 'win32' && existsSync(helperPath)

interface RawMonitor {
  id: string
  deviceName: string
  bounds: { x: number; y: number; width: number; height: number }
  dpi: number
  scale: number
  primary: boolean
}

// Reads the unfiltered hello result straight from the helper frame stream so
// additive display fields are asserted even when the typed client has not
// learned about them yet.
function readRawHello(): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(helperPath, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    let buffer = Buffer.alloc(0)
    let stderr = ''
    let settled = false
    const finish = (error?: Error, value?: Record<string, unknown>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.kill() } catch { /* ignore */ }
      if (error) reject(error)
      else resolve(value as Record<string, unknown>)
    }
    const timer = setTimeout(() => finish(new Error(`helper hello timed out${stderr ? `: ${stderr}` : ''}`)), 10_000)
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.stdout.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length < 4) return
      const length = buffer.readUInt32LE(0)
      if (buffer.length < 4 + length) return
      try {
        const frame = JSON.parse(buffer.subarray(4, 4 + length).toString('utf8')) as {
          ok?: boolean
          result?: Record<string, unknown>
          error?: { code?: string; message?: string }
        }
        if (!frame.ok || !frame.result) finish(new Error(`hello failed: ${JSON.stringify(frame.error)}`))
        else finish(undefined, frame.result)
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
    child.on('error', (error) => finish(error))
    const payload = Buffer.from(JSON.stringify({ id: 1, method: 'hello', params: { protocol: 1, parentPid: 0 } }), 'utf8')
    const header = Buffer.alloc(4)
    header.writeUInt32LE(payload.length, 0)
    child.stdin.write(Buffer.concat([header, payload]))
  })
}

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
      capabilities: { input: string; capture: string; dpiAwareness?: string }
    }
    expect(parsed.protocol).toBe(1)
    expect(parsed.supported).toBe(true)
    expect(parsed.osBuild).toBeGreaterThanOrEqual(19041)
    expect(parsed.capabilities.input).toBe('sendInput')
    expect(parsed.capabilities.dpiAwareness).toBe('perMonitorV2')
  })

  it('reports display environment and dpi awareness in hello', async () => {
    const hello = await readRawHello()
    const capabilities = hello.capabilities as Record<string, unknown>
    expect(capabilities.dpiAwareness).toBe('perMonitorV2')
    const environment = hello.environment as Record<string, unknown>
    expect(typeof environment.monitors).toBe('number')
    expect(environment.monitors as number).toBeGreaterThanOrEqual(1)
    expect(typeof environment.primaryDpi).toBe('number')
    expect(environment.primaryDpi as number).toBeGreaterThanOrEqual(96)
    expect(typeof environment.mixedDpi).toBe('boolean')
    expect(Array.isArray(environment.monitorScales)).toBe(true)
    const scales = environment.monitorScales as number[]
    expect(scales.length).toBeGreaterThanOrEqual(1)
    for (let index = 0; index < scales.length; index++) {
      expect(typeof scales[index]).toBe('number')
      expect(scales[index]).toBeGreaterThan(0)
      if (index > 0) expect(scales[index]).toBeGreaterThanOrEqual(scales[index - 1])
    }
    const primaryScale = (environment.primaryDpi as number) / 96
    expect(scales.some((scale) => Math.abs(scale - primaryScale) < 0.01)).toBe(true)
    // The distinct scale list must match the distinct DPI list: mixedDpi iff >1 scale.
    expect(environment.mixedDpi).toBe(scales.length > 1)

    const stream = capabilities.stream as Record<string, unknown>
    expect(stream).toBeTruthy()
    expect(typeof stream.supported).toBe('boolean')
    expect(stream.maxFps).toBe(8)
    expect(stream.maxSide).toBe(960)
    expect(stream.maxFrameBytes).toBe(131072)
    expect(stream.formats).toContain('image/jpeg')
    expect(stream.targets).toContain('monitor')
    expect(stream.targets).toContain('desktop')

    const displays = environment.displays as RawMonitor[]
    expect(Array.isArray(displays)).toBe(true)
    expect(displays.length).toBeGreaterThanOrEqual(1)
    expect(displays.length).toBe(environment.monitors)
    for (const display of displays) {
      expect(typeof display.id).toBe('string')
      expect(display.deviceName).toBe(display.id)
      expect(display.id).toMatch(/^\\\\\.\\DISPLAY\d+$/)
      expect(display.dpi).toBeGreaterThanOrEqual(96)
      expect(typeof display.scale).toBe('number')
      expect(display.scale).toBeCloseTo(display.dpi / 96, 2)
      expect(typeof display.primary).toBe('boolean')
      expect(display.bounds.width).toBeGreaterThan(0)
      expect(display.bounds.height).toBeGreaterThan(0)
      for (const key of ['x', 'y', 'width', 'height'] as const) {
        expect(typeof display.bounds[key]).toBe('number')
      }
    }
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
          dpi?: number
          monitor?: RawMonitor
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
        expect(typeof window.dpi).toBe('number')
        expect(window.dpi as number).toBeGreaterThanOrEqual(96)
        const monitor = window.monitor
        expect(monitor).toBeTruthy()
        if (monitor) {
          expect(typeof monitor.id).toBe('string')
          expect(monitor.deviceName).toBe(monitor.id)
          expect(monitor.id).toMatch(/^\\\\\.\\DISPLAY\d+$/)
          expect(monitor.dpi).toBe(window.dpi)
          expect(typeof monitor.scale).toBe('number')
          expect(monitor.scale).toBeCloseTo(monitor.dpi / 96, 2)
          expect(typeof monitor.primary).toBe('boolean')
          expect(monitor.bounds.width).toBeGreaterThan(0)
          expect(monitor.bounds.height).toBeGreaterThan(0)
          for (const key of ['x', 'y', 'width', 'height'] as const) {
            expect(typeof monitor.bounds[key]).toBe('number')
          }
        }
      }

      const icon = await client.call<{ icon: string | null }>('appIcon', { path: process.execPath })
      expect(icon.icon === null || icon.icon.startsWith('data:image/png;base64,')).toBe(true)

      await expect(client.call('observe', { windowId: 'w999999' })).rejects.toMatchObject({ code: 'WINDOW_NOT_FOUND' })
      await expect(client.call('screenshot', { windowId: 'w999999' })).rejects.toMatchObject({ code: 'WINDOW_NOT_FOUND' })
      await expect(client.call('doesNotExist')).rejects.toMatchObject({ code: 'UNKNOWN_METHOD' })
      await expect(client.call('launchApp', { path: 'relative.exe' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      await expect(client.call('launchApp', { path: 'C:relative.exe' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

      // Stream protocol errors that are decided before any capture starts.
      await expect(client.call('streamFrame', { streamId: 'st999999' })).rejects.toMatchObject({ code: 'STREAM_NOT_FOUND' })
      await expect(client.call('streamStop', { streamId: 'st999999' })).resolves.toEqual({ stopped: false })
      await expect(client.call('streamStart', { target: 'window' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      await expect(client.call('streamStart', { target: 'desktop', fps: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      await expect(client.call('streamStart', { target: 'desktop', maxSide: 961 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      await expect(client.call('streamStart', { target: 'desktop', quality: 81 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      await expect(client.call('streamStart', { target: 'desktop', maxFrameBytes: 4096 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      await expect(client.call('streamStart', { target: 'monitor' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      await expect(client.call('streamStart', { target: 'monitor', monitorId: '\\\\.\\DISPLAY999' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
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