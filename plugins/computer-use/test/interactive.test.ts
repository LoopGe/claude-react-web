// Opt-in checks against a real desktop window. Run on an interactive Windows
// desktop with CUA_INTERACTIVE_TESTS=1; normal test runs stay headless.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CuaHelperClient, CuaHelperError } from '../src/helper-client.js'

const helperPath = fileURLToPath(new URL('../dist/win-x64/CuaHelper.exe', import.meta.url))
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
  password?: boolean
  offscreen?: boolean
  bounds?: { x: number; y: number; width: number; height: number }
}

interface ObserveResult {
  snapshotId: string
  nodeCount: number
  truncated: boolean
  elements: ObservedElement[]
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

function launchFixture(title: string): ChildProcess {
  return spawn(
    'powershell.exe',
    ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', fixtureScript, title],
    { stdio: 'ignore' },
  )
}

async function waitForFixtureWindow(client: CuaHelperClient, title: string): Promise<string> {
  for (let attempt = 0; attempt < 80; attempt++) {
    const listed = await client.call<{ windows: ListedWindow[] }>('listWindows', {}, { retryOnExit: true })
    const match = listed.windows.find((window) => window.title === title && !window.minimized)
    if (match) return match.windowId
    await sleep(250)
  }
  throw new Error(`fixture window '${title}' did not appear`)
}

describe.skipIf(!enabled)('interactive fixture window', () => {
  it('observes accessibility elements and captures a budgeted screenshot', async () => {
    const title = `CRW CUA Fixture Interactive ${process.pid}-${Date.now()}`
    const fixture = launchFixture(title)
    const client = new CuaHelperClient({ executablePath: helperPath, cancelGraceMs: 500, shutdownGraceMs: 2_000 })
    try {
      const info = await client.start()
      expect(['wgc', 'printWindow']).toContain(info.capabilities.capture)
      expect(info.capabilities.interactiveDesktop).toBe(true)
      const windowId = await waitForFixtureWindow(client, title)

      const observed = await client.call<ObserveResult>('observe', { windowId, maxNodes: 200 }, { retryOnExit: true })
      expect(observed.truncated).toBe(false)
      expect(observed.nodeCount).toBeGreaterThanOrEqual(5)
      expect(observed.elements.find((element) => element.role === 'Edit')?.value).toBe('hello')
      const button = observed.elements.find((element) => element.role === 'Button' && element.name === 'Click Me')
      expect(button?.patterns).toContain('Invoke')
      expect(observed.elements.find((element) => element.role === 'CheckBox')?.value).toBe('Off')
      expect(observed.elements.find((element) => element.password === true)?.value).toBeUndefined()
      expect(observed.elements.some((element) => element.value === 'secret123')).toBe(false)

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
        const smallWindowId = await waitForFixtureWindow(smallCap, title)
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

  it('performs clicks, key input, text input and UIA element actions', async () => {
    const title = `CRW CUA Fixture Actions ${process.pid}-${Date.now()}`
    const fixture = launchFixture(title)
    const client = new CuaHelperClient({ executablePath: helperPath, cancelGraceMs: 500, shutdownGraceMs: 2_000 })
    try {
      await client.start()
      const windowId = await waitForFixtureWindow(client, title)
      const observe = () =>
        client.call<ObserveResult>('observe', { windowId, maxNodes: 200 }, { retryOnExit: true })
      const labelText = (result: ObserveResult, text: string) =>
        result.elements.some((element) => element.role === 'Text' && element.name === text)
      const nameValue = (result: ObserveResult) =>
        result.elements.find((element) => element.role === 'Edit' && !element.password)?.value
      const observeUntil = async (predicate: (result: ObserveResult) => boolean): Promise<ObserveResult> => {
        let last = await observe()
        for (let attempt = 0; attempt < 30 && !predicate(last); attempt++) {
          await sleep(100)
          last = await observe()
        }
        return last
      }

      const initial = await observe()
      const initialButton = initial.elements.find(
        (element) => element.role === 'Button' && element.name === 'Click Me',
      )
      expect(initialButton?.elementId).toBeTruthy()

      await expect(
        client.call('click', {
          windowId,
          target: { snapshotId: initial.snapshotId, elementId: initialButton?.elementId },
        }),
      ).resolves.toMatchObject({ clicked: true })
      let current = await observeUntil((result) => labelText(result, 'clicks: 1'))
      expect(labelText(current, 'clicks: 1')).toBe(true)

      const invokeButton = current.elements.find(
        (element) => element.role === 'Button' && element.name === 'Click Me',
      )
      await expect(
        client.call('invokeElement', {
          windowId,
          snapshotId: current.snapshotId,
          elementId: invokeButton?.elementId,
        }),
      ).resolves.toMatchObject({ performed: 'Invoke' })
      current = await observeUntil((result) => labelText(result, 'clicks: 2'))
      expect(labelText(current, 'clicks: 2')).toBe(true)

      const editElement = current.elements.find((element) => element.role === 'Edit')
      await expect(
        client.call('setValue', {
          windowId,
          snapshotId: current.snapshotId,
          elementId: editElement?.elementId,
          value: 'updated',
        }),
      ).resolves.toMatchObject({ valueSet: true })
      current = await observeUntil((result) => nameValue(result) === 'updated')
      expect(nameValue(current)).toBe('updated')

      const checkbox = current.elements.find((element) => element.role === 'CheckBox')
      await expect(
        client.call('invokeElement', {
          windowId,
          snapshotId: current.snapshotId,
          elementId: checkbox?.elementId,
        }),
      ).resolves.toMatchObject({ performed: 'Toggle' })
      current = await observeUntil(
        (result) => result.elements.find((element) => element.role === 'CheckBox')?.value === 'On',
      )
      expect(current.elements.find((element) => element.role === 'CheckBox')?.value).toBe('On')

      const shot = await client.call<ScreenshotResult>('screenshot', { windowId })
      // A WinForms Button ignores a second mouse press within the double-click interval.
      await sleep(600)
      const buttonAfterToggle = current.elements.find(
        (element) => element.role === 'Button' && element.name === 'Click Me',
      )
      expect(buttonAfterToggle?.bounds).toBeTruthy()
      const bounds = buttonAfterToggle!.bounds!
      await expect(
        client.call('click', {
          windowId,
          target: {
            captureId: shot.captureId,
            x: (bounds.x + bounds.width / 2) * shot.scale,
            y: (bounds.y + bounds.height / 2) * shot.scale,
          },
        }),
      ).resolves.toMatchObject({ clicked: true })
      current = await observeUntil((result) => labelText(result, 'clicks: 3'))
      expect(labelText(current, 'clicks: 3')).toBe(true)

      const scaledShot = await client.call<ScreenshotResult>('screenshot', { windowId, maxSide: 160 })
      await sleep(600)
      expect(scaledShot.scale).toBeLessThan(1)
      const scaledButton = current.elements.find(
        (element) => element.role === 'Button' && element.name === 'Click Me',
      )
      const scaledBounds = scaledButton!.bounds!
      await expect(
        client.call('click', {
          windowId,
          target: {
            captureId: scaledShot.captureId,
            x: (scaledBounds.x + scaledBounds.width / 2) * scaledShot.scale,
            y: (scaledBounds.y + scaledBounds.height / 2) * scaledShot.scale,
          },
        }),
      ).resolves.toMatchObject({ clicked: true })
      current = await observeUntil((result) => labelText(result, 'clicks: 4'))
      expect(labelText(current, 'clicks: 4')).toBe(true)

      const editForTyping = current.elements.find((element) => element.role === 'Edit' && !element.password)
      await expect(
        client.call('click', {
          windowId,
          target: { snapshotId: current.snapshotId, elementId: editForTyping?.elementId },
        }),
      ).resolves.toMatchObject({ clicked: true })
      await expect(client.call('pressKey', { windowId, chord: 'end' })).resolves.toMatchObject({
        pressed: 'end',
      })
      await expect(client.call('pressKey', { windowId, chord: 'shift+home' })).resolves.toMatchObject({
        pressed: 'shift+home',
      })
      await expect(client.call('typeText', { windowId, text: 'typed 你好' })).resolves.toMatchObject({
        typed: 8,
      })
      current = await observeUntil((result) => nameValue(result) === 'typed 你好')
      expect(nameValue(current)).toBe('typed 你好')

      await expect(client.call('activateWindow', { windowId })).resolves.toMatchObject({ activated: true })
      await expect(
        client.call('scroll', {
          windowId,
          dy: 1,
          at: { captureId: shot.captureId, x: 50, y: 50 },
        }),
      ).resolves.toMatchObject({ scrolled: true, dy: 1 })
      await expect(
        client.call('drag', {
          windowId,
          from: { captureId: shot.captureId, x: 50, y: 50 },
          to: { captureId: shot.captureId, x: 120, y: 80 },
          durationMs: 120,
        }),
      ).resolves.toMatchObject({ dragged: true })

      await expect(
        client.call('invokeElement', { windowId, snapshotId: 's999999', elementId: 'e1' }),
      ).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' })
      await expect(
        client.call('invokeElement', {
          windowId,
          snapshotId: current.snapshotId,
          elementId: 'e999999',
        }),
      ).rejects.toMatchObject({ code: 'ELEMENT_NOT_FOUND' })
      const passwordElement = current.elements.find((element) => element.password === true)
      expect(passwordElement?.value).toBeUndefined()
      await expect(
        client.call('setValue', {
          windowId,
          snapshotId: current.snapshotId,
          elementId: passwordElement?.elementId,
          value: 'changed',
        }),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })

      await expect(client.call('launchApp', { path: 'relative.exe' })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      })
      await expect(client.call('launchApp', { path: 'C:relative.exe' })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      })
      const cmdPath = join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'cmd.exe')
      const launched = await client.call<{ pid: number }>('launchApp', { path: cmdPath, args: ['/c', 'exit 0'] })
      expect(launched.pid).toBeGreaterThan(0)
      await expect(client.call('typeText', { windowId, text: '' })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      })
    } finally {
      await client.dispose().catch(() => undefined)
      try { fixture.kill() } catch { /* ignore */ }
    }
  }, 30_000)
})