// Opt-in checks against a real desktop window. Run on an interactive Windows
// desktop with CUA_INTERACTIVE_TESTS=1; normal test runs stay headless.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CuaHelperClient, CuaHelperError } from '../src/helper-client.js'

const helperPath = fileURLToPath(new URL('../bin/win-x64/CuaHelper.exe', import.meta.url))
const fixtureScript = fileURLToPath(new URL('./fixtures/fixture-window.ps1', import.meta.url))
const enabled =
  process.platform === 'win32' && process.env.CUA_INTERACTIVE_TESTS === '1' && existsSync(helperPath)

interface ListedWindow {
  windowId: string
  title: string
  minimized: boolean
}

interface ObservedElement {
  elementId: string
  role: string
  name?: string
  value?: string
  patterns?: string[]
}

interface ScreenshotResult {
  captureId: string
  mimeType: string
  data: string
  pixelWidth: number
  pixelHeight: number
  windowWidth: number
  windowHeight: number
  scale: number
  preview?: { mimeType: string; data: string; width: number; height: number }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!enabled)('interactive fixture window', () => {
  it('observes accessibility elements and captures a budgeted screenshot', async () => {
    const title = `CRW CUA Fixture Interactive ${process.pid}-${Date.now()}`
    const fixture: ChildProcess = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', fixtureScript, title],
      { stdio: 'ignore' },
    )
    const client = new CuaHelperClient({ executablePath: helperPath, cancelGraceMs: 500, shutdownGraceMs: 2_000 })
    try {
      const info = await client.start()
      expect(['wgc', 'printWindow']).toContain(info.capabilities.capture)
      expect(info.capabilities.interactiveDesktop).toBe(true)

      let windowId = ''
      for (let attempt = 0; attempt < 80 && !windowId; attempt++) {
        const listed = await client.call<{ windows: ListedWindow[] }>('listWindows', {}, { retryOnExit: true })
        const match = listed.windows.find((window) => window.title === title && !window.minimized)
        if (match) windowId = match.windowId
        else await sleep(250)
      }
      expect(windowId).not.toBe('')

      const observed = await client.call<{
        snapshotId: string
        nodeCount: number
        truncated: boolean
        elements: ObservedElement[]
      }>('observe', { windowId, maxNodes: 200 }, { retryOnExit: true })
      expect(observed.truncated).toBe(false)
      expect(observed.nodeCount).toBeGreaterThanOrEqual(5)
      expect(observed.elements.find((element) => element.role === 'Edit')?.value).toBe('hello')
      const button = observed.elements.find((element) => element.role === 'Button' && element.name === 'Click Me')
      expect(button?.patterns).toContain('Invoke')
      expect(observed.elements.find((element) => element.role === 'CheckBox')?.value).toBe('Off')

      const exact = await client.call<{ nodeCount: number; truncated: boolean }>(
        'observe',
        { windowId, maxNodes: observed.nodeCount },
        { retryOnExit: true },
      )
      expect(exact.nodeCount).toBe(observed.nodeCount)
      expect(exact.truncated).toBe(false)
      const limited = await client.call<{ nodeCount: number; truncated: boolean }>(
        'observe',
        { windowId, maxNodes: observed.nodeCount - 1 },
        { retryOnExit: true },
      )
      expect(limited.nodeCount).toBe(observed.nodeCount - 1)
      expect(limited.truncated).toBe(true)

      const shot = await client.call<ScreenshotResult>('screenshot', { windowId, preview: true }, { retryOnExit: true })
      expect(shot.mimeType).toBe('image/png')
      expect(shot.data.startsWith('iVBORw0KGgo')).toBe(true)
      expect(shot.windowWidth).toBeGreaterThan(0)
      expect(shot.pixelWidth).toBeLessThanOrEqual(info.limits.maxImageSide)
      expect(shot.scale).toBeGreaterThan(0)
      expect(shot.preview?.mimeType).toBe('image/jpeg')
      expect(shot.preview?.data.startsWith('/9j/')).toBe(true)
      expect(shot.preview?.width).toBeLessThanOrEqual(480)

      const small = await client.call<ScreenshotResult>(
        'screenshot',
        { windowId, maxSide: 160 },
        { retryOnExit: true },
      )
      expect(small.pixelWidth).toBeLessThanOrEqual(160)
      expect(small.scale).toBeLessThan(1)
      expect(small.captureId).not.toBe(shot.captureId)

      for (const method of ['observe', 'screenshot']) {
        const error = await client.call(method, { windowId: 'w999999' }).catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(CuaHelperError)
        expect(error).toMatchObject({ code: 'WINDOW_NOT_FOUND' })
      }

      const smallCap = new CuaHelperClient({
        executablePath: helperPath,
        maxResponseBytes: 64 * 1024,
        cancelGraceMs: 500,
        shutdownGraceMs: 2_000,
      })
      try {
        const smallInfo = await smallCap.start()
        expect(smallInfo.limits.maxResponseBytes).toBe(64 * 1024)
        const smallListed = await smallCap.call<{ windows: ListedWindow[] }>('listWindows', {}, { retryOnExit: true })
        const smallWindowId = smallListed.windows.find((window) => window.title === title)?.windowId ?? ''
        expect(smallWindowId).not.toBe('')
        const cappedShot = await smallCap.call<ScreenshotResult>(
          'screenshot',
          { windowId: smallWindowId, preview: true },
          { retryOnExit: true },
        )
        expect(cappedShot.data.length).toBeGreaterThan(0)
        expect(JSON.stringify(cappedShot).length).toBeLessThanOrEqual(64 * 1024)
        const cappedObserve = await smallCap.call<{ elements: ObservedElement[] }>(
          'observe',
          { windowId: smallWindowId },
          { retryOnExit: true },
        )
        expect(cappedObserve.elements.length).toBeGreaterThan(0)
      } finally {
        await smallCap.dispose().catch(() => undefined)
      }
    } finally {
      await client.dispose().catch(() => undefined)
      try { fixture.kill() } catch { /* ignore */ }
    }
  }, 20_000)
})