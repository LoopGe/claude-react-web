import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  StatsHelperClient,
  StatsHelperError,
  redirectAsarPath,
  resolveHelperPath,
  type StatsHelperRequestClient,
} from './helper-client.js'
import { createNativeSi, normalizeSnapshot } from './native-si.js'

const fixture = fileURLToPath(new URL('../test/fixtures/fake-helper.mjs', import.meta.url))
const realHelper = resolveHelperPath(import.meta.url)

function fixtureClient(env: Record<string, string> = {}, options: { requestTimeoutMs?: number; shutdownGraceMs?: number } = {}) {
  return new StatsHelperClient({
    helperPath: process.execPath,
    args: [fixture],
    env: { ...process.env, ...env },
    ...options,
  })
}

const clients: StatsHelperClient[] = []
function track(client: StatsHelperClient): StatsHelperClient {
  clients.push(client)
  return client
}

afterEach(() => {
  for (const client of clients.splice(0)) client.dispose()
})

describe('helper path resolution', () => {
  it('redirects the app.asar segment nearest the module for both separators', () => {
    expect(
      redirectAsarPath(
        'C:\\Users\\app.asar\\resources\\app.asar\\dist\\plugins\\system-stats\\dist\\win-x64\\crw-system-stats-helper.exe',
        '\\',
      ),
    ).toBe(
      'C:\\Users\\app.asar\\resources\\app.asar.unpacked\\dist\\plugins\\system-stats\\dist\\win-x64\\crw-system-stats-helper.exe',
    )
    expect(redirectAsarPath('/opt/resources/app.asar/dist/x/helper', '/')).toBe(
      '/opt/resources/app.asar.unpacked/dist/x/helper',
    )
    expect(redirectAsarPath('/opt/resources/plain/dist/x/helper', '/')).toBe('/opt/resources/plain/dist/x/helper')
  })

  it('resolves the helper beside the plugin dist from source and packaged module URLs', () => {
    const resources = join(tmpdir(), 'crw-stats-asar-test', 'resources')
    const moduleUrl = pathToFileURL(join(resources, 'app.asar', 'dist', 'plugins', 'system-stats', 'dist', 'service.mjs')).href
    expect(resolveHelperPath(moduleUrl)).toBe(
      join(
        resources,
        'app.asar.unpacked',
        'dist',
        'plugins',
        'system-stats',
        'dist',
        'win-x64',
        'crw-system-stats-helper.exe',
      ),
    )
    const sourceUrl = pathToFileURL(join(resources, 'plain', 'plugins', 'system-stats', 'src', 'service.ts')).href
    expect(resolveHelperPath(sourceUrl)).toBe(
      join(resources, 'plain', 'plugins', 'system-stats', 'dist', 'win-x64', 'crw-system-stats-helper.exe'),
    )
  })
})

describe('normalizeSnapshot', () => {
  it('normalizes a valid helper snapshot', () => {
    expect(
      normalizeSnapshot({
        cpu: { currentLoad: 12.345, brand: '  Fake CPU  ' },
        mem: { total: 1000, used: 250 },
        disks: [{ fs: 'C:', mount: 'C:', size: 500, used: 100 }],
        gpus: [{ model: ' Fake GPU ', utilizationGpu: 37.5 }],
      }),
    ).toEqual({
      cpu: { currentLoad: 12.345, brand: 'Fake CPU' },
      mem: { total: 1000, used: 250 },
      disks: [{ fs: 'C:', mount: 'C:', size: 500, used: 100 }],
      gpus: [{ model: 'Fake GPU', utilizationGpu: 37.5 }],
    })
  })

  it('drops malformed fields and clamps out-of-range numbers', () => {
    const snapshot = normalizeSnapshot({
      cpu: { currentLoad: 140 },
      mem: { total: 100, used: 200 },
      disks: [
        { fs: 'C:', mount: 'C:', size: 100, used: 80 },
        { fs: 1, mount: 'D:', size: 100, used: 1 },
        { fs: 'E:', mount: 'E:', size: -1, used: 0 },
      ],
      gpus: [{ utilizationGpu: -4 }, { model: 'G', utilizationGpu: 160 }, 'bad'],
      cpuTemp: 'hot',
    })
    expect(snapshot).toEqual({
      cpu: { currentLoad: 100 },
      mem: { total: 100, used: 100 },
      disks: [{ fs: 'C:', mount: 'C:', size: 100, used: 80 }],
      gpus: [{ utilizationGpu: 0 }, { model: 'G', utilizationGpu: 100 }],
    })
  })

  it('rejects non-object or empty snapshots', () => {
    expect(() => normalizeSnapshot(null)).toThrow(/non-object/)
    expect(() => normalizeSnapshot([])).toThrow(/non-object/)
    expect(() => normalizeSnapshot({})).toThrow(/no metrics/)
  })
})

describe('createNativeSi', () => {
  it('coalesces concurrent probes into one sample and caches within the TTL', async () => {
    let calls = 0
    const client: StatsHelperRequestClient = {
      sample: async () => {
        calls += 1
        return {
          cpu: { currentLoad: 10 + calls, brand: 'CPU' },
          mem: { total: 1000, used: 250 + calls },
          disks: [{ fs: 'C:', mount: 'C:', size: 500, used: 100 }],
          gpus: [{ model: 'GPU', utilizationGpu: 20 + calls }],
        }
      },
      dispose: () => {},
    }
    const native = createNativeSi(client, { ttlMs: 40 })
    const [load, mem, disks, graphics, temp, cpu] = await Promise.all([
      native.currentLoad(),
      native.mem(),
      native.fsSize(),
      native.graphics(),
      native.cpuTemperature(),
      native.cpu(),
    ])
    expect(calls).toBe(1)
    expect(load).toEqual({ currentLoad: 11 })
    expect(mem).toEqual({ total: 1000, used: 251 })
    expect(disks).toHaveLength(1)
    expect(graphics.controllers[0]).toMatchObject({ model: 'GPU', utilizationGpu: 21 })
    expect(temp).toEqual({ main: null })
    expect(cpu).toEqual({ brand: 'CPU' })
    expect(native.consumeFailure()).toBe(false)

    // Same TTL window → cached, no second request.
    expect(await native.currentLoad()).toEqual({ currentLoad: 11 })
    expect(calls).toBe(1)

    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(await native.currentLoad()).toEqual({ currentLoad: 12 })
    expect(calls).toBe(2)
  })

  it('flags a failed load and recovers on the next sample', async () => {
    let fail = true
    let calls = 0
    const client: StatsHelperRequestClient = {
      sample: async () => {
        calls += 1
        if (fail) throw new Error('helper down')
        return { cpu: { currentLoad: 5 } }
      },
      dispose: () => {},
    }
    const native = createNativeSi(client, { ttlMs: 0 })
    await expect(native.currentLoad()).rejects.toThrow('helper down')
    expect(native.consumeFailure()).toBe(true)
    expect(native.consumeFailure()).toBe(false)
    fail = false
    expect(await native.currentLoad()).toEqual({ currentLoad: 5 })
    expect(native.consumeFailure()).toBe(false)
    expect(calls).toBe(2)
  })
})

describe('StatsHelperClient (fake helper process)', () => {
  it('runs one persistent helper for coalesced samples and reports its pid in the brand', async () => {
    const client = track(fixtureClient())
    const native = createNativeSi(client, { ttlMs: 5 })
    const [load, mem, cpu] = await Promise.all([native.currentLoad(), native.mem(), native.cpu()])
    expect(load.currentLoad).toBe(12.5)
    expect(mem.used).toBe(251)
    const pid = Number(/^Fake CPU (\d+)$/.exec(cpu.brand ?? '')?.[1])
    expect(pid).toBeGreaterThan(0)

    await new Promise((resolve) => setTimeout(resolve, 15))
    const second = await native.mem()
    expect(second.used).toBe(252) // same helper process, second sample
    const brandAgain = await native.cpu()
    expect(brandAgain.brand).toBe(`Fake CPU ${pid}`)
  })

  it('times out a hung helper, kills it, and spawns a fresh one for the next request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crw-stats-hang-'))
    try {
      const marker = join(dir, 'marker')
      const client = track(fixtureClient({ FAKE_STATS_MODE: 'hang-once', FAKE_STATS_MARKER: marker }, { requestTimeoutMs: 800, shutdownGraceMs: 50 }))
      await expect(client.sample()).rejects.toThrow(/timed out/)
      expect(existsSync(marker)).toBe(true)
      const snapshot = (await client.sample()) as { cpu?: { brand?: string } }
      expect(snapshot.cpu?.brand).toMatch(/^Fake CPU \d+$/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects when the helper exits mid-request and succeeds after respawning', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crw-stats-exit-'))
    try {
      const marker = join(dir, 'marker')
      const client = track(fixtureClient({ FAKE_STATS_MODE: 'exit-once', FAKE_STATS_MARKER: marker }, { requestTimeoutMs: 1000 }))
      await expect(client.sample()).rejects.toThrow(/exited/)
      const snapshot = (await client.sample()) as { mem?: { used?: number } }
      expect(snapshot.mem?.used).toBe(251)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects malformed protocol output and spawn failures', async () => {
    const bad = track(fixtureClient({ FAKE_STATS_MODE: 'invalid-json' }))
    await expect(bad.sample()).rejects.toThrow(/invalid JSON/)

    const missing = track(
      new StatsHelperClient({
        helperPath: join(tmpdir(), `crw-no-such-helper-${process.pid}-${Date.now()}.exe`),
        requestTimeoutMs: 1500,
      }),
    )
    await expect(missing.sample()).rejects.toThrow(/failed to start|ENOENT|exited/)
  })

  it('dispose rejects pending requests and refuses further work', async () => {
    const client = track(fixtureClient({ FAKE_STATS_MODE: 'hang' }, { requestTimeoutMs: 5000 }))
    const pending = client.sample()
    client.dispose()
    await expect(pending).rejects.toThrow(/disposed/)
    await expect(client.sample()).rejects.toBeInstanceOf(StatsHelperError)
  })

  it('dispose ends the persistent helper process', async () => {
    const client = track(fixtureClient())
    const native = createNativeSi(client)
    const brand = (await native.cpu()).brand ?? ''
    const pid = Number(/^Fake CPU (\d+)$/.exec(brand)?.[1])
    expect(pid).toBeGreaterThan(0)
    client.dispose()
    await vi.waitFor(
      () => {
        expect(() => process.kill(pid, 0)).toThrow()
      },
      { timeout: 2000 },
    )
  })
})

describe.runIf(process.platform === 'win32' && existsSync(realHelper))('native helper executable (Windows)', () => {
  it('self-test returns a snapshot with real metrics shape', () => {
    const out = execFileSync(realHelper, ['--self-test'], { encoding: 'utf8', windowsHide: true })
    const parsed = JSON.parse(out) as { ok: boolean; snapshot: Record<string, unknown> }
    expect(parsed.ok).toBe(true)
    expect(typeof parsed.snapshot).toBe('object')
    const snapshot = normalizeSnapshot(parsed.snapshot)
    expect(snapshot.cpu?.currentLoad).toBeGreaterThanOrEqual(0)
    expect(snapshot.cpu?.currentLoad).toBeLessThanOrEqual(100)
    expect(snapshot.mem?.total).toBeGreaterThan(0)
    expect((snapshot.disks ?? []).length).toBeGreaterThan(0)
  })

  it('answers a sample request over stdio', async () => {
    const client = track(new StatsHelperClient({ helperPath: realHelper }))
    const native = createNativeSi(client)
    const [load, mem, disks] = await Promise.all([native.currentLoad(), native.mem(), native.fsSize()])
    expect(Number.isFinite(load.currentLoad)).toBe(true)
    expect(mem.total).toBeGreaterThan(0)
    expect(disks.length).toBeGreaterThan(0)
    expect(native.consumeFailure()).toBe(false)
  })
})
