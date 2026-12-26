// Opt-in checks for multi-monitor and mixed-DPI behaviour against real desktop
// windows. Run on an interactive Windows desktop with CUA_INTERACTIVE_TESTS=1;
// normal test runs stay headless and never move the pointer or keyboard.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CuaHelperClient, CuaHelperError } from '../src/helper-client.js'

const helperPath = fileURLToPath(new URL('../dist/win-x64/CuaHelper.exe', import.meta.url))
const fixtureScript = fileURLToPath(new URL('./fixtures/fixture-window.ps1', import.meta.url))
const enabled =
  process.platform === 'win32' && process.env.CUA_INTERACTIVE_TESTS === '1' && existsSync(helperPath)

interface MonitorInfo {
  id: string
  deviceName: string
  bounds: { x: number; y: number; width: number; height: number }
  dpi: number
  scale: number
  primary: boolean
}

interface ListedWindow {
  windowId: string
  title: string
  minimized: boolean
  bounds: { x: number; y: number; width: number; height: number }
  dpi: number
  monitor: MonitorInfo
}

interface ObservedElement {
  elementId: string
  role: string
  name?: string
  value?: string
  bounds?: { x: number; y: number; width: number; height: number }
}

interface ObserveResult {
  snapshotId: string
  width: number
  height: number
  dpi: number
  monitor: MonitorInfo
  bounds: { x: number; y: number; width: number; height: number }
  elements: ObservedElement[]
}

interface ScreenshotResult {
  captureId: string
  data: string
  pixelWidth: number
  pixelHeight: number
  windowWidth: number
  windowHeight: number
  scale: number
  dpi: number
  monitor: MonitorInfo
}

interface ClickResult {
  clicked: boolean
  x: number
  y: number
}

interface DisplayEnvironment {
  monitors: number
  primaryDpi: number
  mixedDpi: boolean
  monitorScales: number[]
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Reads the unfiltered hello environment so display metadata is available even
// when the typed client has not learned about the additive fields yet.
function readDisplayEnvironment(): Promise<DisplayEnvironment> {
  return new Promise((resolve, reject) => {
    const child = spawn(helperPath, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    let buffer = Buffer.alloc(0)
    let stderr = ''
    let settled = false
    const finish = (error?: Error, value?: DisplayEnvironment) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.kill() } catch { /* ignore */ }
      if (error) reject(error)
      else resolve(value as DisplayEnvironment)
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
          result?: { environment?: Record<string, unknown> }
          error?: unknown
        }
        const environment = frame.result?.environment
        if (!frame.ok || !environment) {
          finish(new Error(`hello failed: ${JSON.stringify(frame.error)}`))
          return
        }
        finish(undefined, {
          monitors: typeof environment.monitors === 'number' ? environment.monitors : 1,
          primaryDpi: typeof environment.primaryDpi === 'number' ? environment.primaryDpi : 96,
          mixedDpi: environment.mixedDpi === true,
          monitorScales: Array.isArray(environment.monitorScales)
            ? environment.monitorScales.filter((item): item is number => typeof item === 'number')
            : [1],
        })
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

function launchFixture(title: string, monitorIndex = -1): ChildProcess {
  const args = ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', fixtureScript, '-Title', title]
  if (monitorIndex >= 0) args.push('-MonitorIndex', String(monitorIndex))
  return spawn('powershell.exe', args, { stdio: 'ignore' })
}

async function waitForFixtureWindow(client: CuaHelperClient, title: string): Promise<ListedWindow> {
  for (let attempt = 0; attempt < 80; attempt++) {
    const listed = await client.call<{ windows: ListedWindow[] }>('listWindows', {}, { retryOnExit: true })
    const match = listed.windows.find((window) => window.title === title && !window.minimized)
    if (match) return match
    await sleep(250)
  }
  throw new Error(`fixture window '${title}' did not appear`)
}

async function waitForWindowOnMonitor(
  client: CuaHelperClient,
  title: string,
  monitorId: string,
): Promise<ListedWindow> {
  for (let attempt = 0; attempt < 60; attempt++) {
    const listed = await client.call<{ windows: ListedWindow[] }>('listWindows', {}, { retryOnExit: true })
    const match = listed.windows.find((window) => window.title === title && !window.minimized)
    if (match && match.monitor?.id === monitorId) return match
    await sleep(150)
  }
  throw new Error(`fixture window '${title}' did not reach monitor ${monitorId}`)
}

function moveWindowTo(title: string, x: number, y: number): void {
  const escaped = title.replace(/'/g, "''")
  const script = [
    "Add-Type -Namespace Native -Name Win -MemberDefinition '[DllImport(\"user32.dll\", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowW(string lpClassName, string lpWindowName); [DllImport(\"user32.dll\")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);'",
    `$h = [Native.Win]::FindWindowW($null, '${escaped}')`,
    'if ($h -eq [IntPtr]::Zero) { exit 2 }',
    `[Native.Win]::SetWindowPos($h, [IntPtr]::Zero, ${x}, ${y}, 0, 0, 0x0015) | Out-Null`,
  ].join('; ')
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`could not move fixture window: ${result.stderr || result.status}`)
}

function monitorCenter(monitor: MonitorInfo, windowWidth: number, windowHeight: number): { x: number; y: number } {
  return {
    x: monitor.bounds.x + Math.round((monitor.bounds.width - windowWidth) / 2),
    y: monitor.bounds.y + Math.round((monitor.bounds.height - windowHeight) / 2),
  }
}

function assertPointInside(rect: { x: number; y: number; width: number; height: number }, x: number, y: number): void {
  expect(x).toBeGreaterThanOrEqual(rect.x)
  expect(x).toBeLessThan(rect.x + rect.width)
  expect(y).toBeGreaterThanOrEqual(rect.y)
  expect(y).toBeLessThan(rect.y + rect.height)
}

function assertWindowMetadata(window: ListedWindow): void {
  expect(window.monitor).toBeTruthy()
  expect(window.dpi).toBeGreaterThanOrEqual(96)
  expect(window.dpi).toBe(window.monitor.dpi)
  expect(window.monitor.deviceName).toBe(window.monitor.id)
  expect(window.monitor.scale).toBeCloseTo(window.dpi / 96, 2)
  expect(window.bounds.width).toBeGreaterThan(0)
  expect(window.bounds.height).toBeGreaterThan(0)
}

describe.skipIf(!enabled)('interactive multi-monitor display', () => {
  it('observes, screenshots and clicks consistently on each monitor', async () => {
    const environment = await readDisplayEnvironment()
    expect(environment.monitors).toBeGreaterThanOrEqual(1)
    // With a single monitor only the primary is exercised; with more, place the
    // fixture on every monitor in turn.
    const indices = environment.monitors >= 2
      ? Array.from({ length: environment.monitors }, (_, index) => index)
      : [0]

    for (const monitorIndex of indices) {
      const title = `CRW CUA Display M${monitorIndex} ${process.pid}-${Date.now()}`
      const fixture = launchFixture(title, monitorIndex)
      const client = new CuaHelperClient({ executablePath: helperPath, cancelGraceMs: 500, shutdownGraceMs: 2_000 })
      try {
        await client.start()
        const listed = await waitForFixtureWindow(client, title)
        assertWindowMetadata(listed)
        const monitor = listed.monitor
        const centerX = listed.bounds.x + listed.bounds.width / 2
        const centerY = listed.bounds.y + listed.bounds.height / 2
        assertPointInside(monitor.bounds, centerX, centerY)

        const observed = await client.call<ObserveResult>('observe', { windowId: listed.windowId, maxNodes: 200 }, { retryOnExit: true })
        expect(observed.dpi).toBe(listed.dpi)
        expect(observed.monitor).toEqual(monitor)
        expect(observed.width).toBe(listed.bounds.width)
        expect(observed.height).toBe(listed.bounds.height)
        const button = observed.elements.find((element) => element.role === 'Button' && element.name === 'Click Me')
        expect(button?.bounds).toBeTruthy()
        const elementBounds = button!.bounds!
        expect(elementBounds.x).toBeGreaterThanOrEqual(0)
        expect(elementBounds.y).toBeGreaterThanOrEqual(0)
        expect(elementBounds.x + elementBounds.width).toBeLessThanOrEqual(observed.width)
        expect(elementBounds.y + elementBounds.height).toBeLessThanOrEqual(observed.height)

        const shot = await client.call<ScreenshotResult>('screenshot', { windowId: listed.windowId }, { retryOnExit: true })
        expect(shot.data.startsWith('iVBORw0KGgo')).toBe(true)
        expect(shot.dpi).toBe(listed.dpi)
        expect(shot.monitor).toEqual(monitor)
        expect(shot.windowWidth).toBe(listed.bounds.width)
        expect(shot.windowHeight).toBe(listed.bounds.height)
        expect(shot.pixelWidth).toBeGreaterThan(0)
        expect(shot.pixelHeight).toBeGreaterThan(0)

        const click = await client.call<ClickResult>('click', {
          windowId: listed.windowId,
          target: { snapshotId: observed.snapshotId, elementId: button!.elementId },
        })
        expect(click.clicked).toBe(true)
        assertPointInside(listed.bounds, click.x, click.y)
        assertPointInside(monitor.bounds, click.x, click.y)

        let label = ''
        for (let attempt = 0; attempt < 30 && label !== 'clicks: 1'; attempt++) {
          await sleep(100)
          const current = await client.call<ObserveResult>('observe', { windowId: listed.windowId, maxNodes: 200 }, { retryOnExit: true })
          label = current.elements.find((element) => element.role === 'Text' && element.name === 'clicks: 1')?.name ?? ''
        }
        expect(label).toBe('clicks: 1')
      } finally {
        await client.dispose().catch(() => undefined)
        try { fixture.kill() } catch { /* ignore */ }
      }
    }
  }, 60_000)

  it('reports DISPLAY_CHANGED when the window moves across mixed-DPI monitors', async (context) => {
    const environment = await readDisplayEnvironment()
    if (environment.monitors < 2 || !environment.mixedDpi) {
      context.skip()
      return
    }

    const client = new CuaHelperClient({ executablePath: helperPath, cancelGraceMs: 500, shutdownGraceMs: 2_000 })
    const fixtures: ChildProcess[] = []
    let activeFixture: ChildProcess | null = null
    try {
      await client.start()
      // Discover which screen indices expose different effective DPIs.
      const monitorsByIndex: MonitorInfo[] = []
      for (let index = 0; index < environment.monitors; index++) {
        const probeTitle = `CRW CUA Display Probe ${index} ${process.pid}-${Date.now()}`
        const probe = launchFixture(probeTitle, index)
        fixtures.push(probe)
        try {
          const listed = await waitForFixtureWindow(client, probeTitle)
          assertWindowMetadata(listed)
          monitorsByIndex.push(listed.monitor)
        } finally {
          try { probe.kill() } catch { /* ignore */ }
        }
      }
      let sourceIndex = -1
      let targetIndex = -1
      for (let i = 0; i < monitorsByIndex.length && sourceIndex < 0; i++) {
        for (let j = 0; j < monitorsByIndex.length; j++) {
          if (i !== j && monitorsByIndex[i].dpi !== monitorsByIndex[j].dpi && monitorsByIndex[i].id !== monitorsByIndex[j].id) {
            sourceIndex = i
            targetIndex = j
            break
          }
        }
      }
      if (sourceIndex < 0 || targetIndex < 0) {
        context.skip()
        return
      }
      const sourceMonitor = monitorsByIndex[sourceIndex]
      const targetMonitor = monitorsByIndex[targetIndex]

      const title = `CRW CUA Display Move ${process.pid}-${Date.now()}`
      activeFixture = launchFixture(title, sourceIndex)
      const listed = await waitForFixtureWindow(client, title)
      expect(listed.monitor.id).toBe(sourceMonitor.id)
      expect(listed.dpi).toBe(sourceMonitor.dpi)

      const observed = await client.call<ObserveResult>('observe', { windowId: listed.windowId, maxNodes: 200 }, { retryOnExit: true })
      expect(observed.dpi).toBe(sourceMonitor.dpi)
      expect(observed.monitor.id).toBe(sourceMonitor.id)
      const shot = await client.call<ScreenshotResult>('screenshot', { windowId: listed.windowId }, { retryOnExit: true })
      const button = observed.elements.find((element) => element.role === 'Button' && element.name === 'Click Me')
      expect(button?.elementId).toBeTruthy()

      const destination = monitorCenter(targetMonitor, listed.bounds.width, listed.bounds.height)
      moveWindowTo(title, destination.x, destination.y)
      const moved = await waitForWindowOnMonitor(client, title, targetMonitor.id)
      expect(moved.monitor.id).toBe(targetMonitor.id)
      expect(moved.dpi).toBe(targetMonitor.dpi)

      const captureError = await client
        .call('click', { windowId: listed.windowId, target: { captureId: shot.captureId, x: 10, y: 10 } })
        .catch((caught: unknown) => caught)
      expect(captureError).toBeInstanceOf(CuaHelperError)
      expect(captureError).toMatchObject({ code: 'DISPLAY_CHANGED' })

      const elementError = await client
        .call('click', { windowId: listed.windowId, target: { snapshotId: observed.snapshotId, elementId: button!.elementId } })
        .catch((caught: unknown) => caught)
      expect(elementError).toBeInstanceOf(CuaHelperError)
      expect(elementError).toMatchObject({ code: 'DISPLAY_CHANGED' })

      const reobserved = await client.call<ObserveResult>('observe', { windowId: listed.windowId, maxNodes: 200 }, { retryOnExit: true })
      expect(reobserved.dpi).toBe(targetMonitor.dpi)
      expect(reobserved.monitor.id).toBe(targetMonitor.id)
      const freshShot = await client.call<ScreenshotResult>('screenshot', { windowId: listed.windowId }, { retryOnExit: true })
      expect(freshShot.dpi).toBe(targetMonitor.dpi)
      expect(freshShot.monitor.id).toBe(targetMonitor.id)
      // The fresh screenshot must be usable for a point click on the moved window.
      const freshButton = reobserved.elements.find((element) => element.role === 'Button' && element.name === 'Click Me')
      expect(freshButton?.bounds).toBeTruthy()
      const freshBounds = freshButton!.bounds!
      const freshClick = await client.call<ClickResult>('click', {
        windowId: listed.windowId,
        target: {
          captureId: freshShot.captureId,
          x: (freshBounds.x + freshBounds.width / 2) * freshShot.scale,
          y: (freshBounds.y + freshBounds.height / 2) * freshShot.scale,
        },
      })
      expect(freshClick.clicked).toBe(true)
      assertPointInside(moved.bounds, freshClick.x, freshClick.y)
      assertPointInside(targetMonitor.bounds, freshClick.x, freshClick.y)
    } finally {
      await client.dispose().catch(() => undefined)
      try { activeFixture?.kill() } catch { /* ignore */ }
      for (const fixture of fixtures) {
        try { fixture.kill() } catch { /* ignore */ }
      }
    }
  }, 60_000)
})
