import { describe, expect, it, vi } from 'vitest'
import { createNativeCollector, type HardwareCollector } from './hardware.js'
import type { StatsHelperRequestClient } from './helper-client.js'

function fakeSnapshot() {
  return {
    cpu: { currentLoad: 21.5, brand: 'Native CPU' },
    mem: { total: 1000, used: 400 },
    disks: [{ fs: 'C:', mount: 'C:', size: 500, used: 100 }],
    gpus: [{ model: 'Native GPU', utilizationGpu: 12.5 }],
  }
}

function fakeLegacy(): { collector: HardwareCollector; collect: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> } {
  const collect = vi.fn(async () => ({ cpu: { currentLoad: 1 }, mem: { total: 10, used: 5 } }))
  const dispose = vi.fn()
  return { collector: { collect, dispose }, collect, dispose }
}

describe('createNativeCollector', () => {
  it('returns null off Windows or when the helper executable is absent', () => {
    expect(createNativeCollector({ platform: 'linux', helperPath: 'x', exists: () => true })).toBeNull()
    expect(createNativeCollector({ platform: 'win32', helperPath: 'x', exists: () => false })).toBeNull()
  })

  it('collects through one coalesced helper sample and does not touch the legacy backend', async () => {
    const client: StatsHelperRequestClient = { sample: vi.fn(async () => fakeSnapshot()), dispose: vi.fn() }
    const legacy = fakeLegacy()
    const onFallback = vi.fn()
    const collector = createNativeCollector({
      platform: 'win32',
      helperPath: 'C:/fake-helper.exe',
      exists: () => true,
      createClient: () => client,
      legacy: () => legacy.collector,
      onFallback,
    })
    expect(collector).not.toBeNull()
    const snapshot = await collector!.collect([])
    expect(snapshot.cpu).toEqual({ currentLoad: 21.5, brand: 'Native CPU' })
    expect(snapshot.mem).toEqual({ total: 1000, used: 400 })
    expect(snapshot.disks).toEqual([{ fs: 'C:', mount: 'C:', size: 500, used: 100 }])
    expect(snapshot.gpus).toEqual([{ model: 'Native GPU', utilizationGpu: 12.5 }])
    expect(client.sample).toHaveBeenCalledTimes(1)
    expect(legacy.collect).not.toHaveBeenCalled()
    expect(onFallback).not.toHaveBeenCalled()
    expect(client.dispose).not.toHaveBeenCalled()

    collector!.dispose()
    expect(client.dispose).toHaveBeenCalledTimes(1)
    expect(legacy.dispose).not.toHaveBeenCalled()
  })

  it('disables a failed helper, falls back to the legacy collector, and stays on legacy', async () => {
    const client: StatsHelperRequestClient = {
      sample: vi.fn(async () => {
        throw new Error('helper unavailable')
      }),
      dispose: vi.fn(),
    }
    const legacy = fakeLegacy()
    const onFallback = vi.fn()
    const collector = createNativeCollector({
      platform: 'win32',
      helperPath: 'C:/fake-helper.exe',
      exists: () => true,
      createClient: () => client,
      legacy: () => legacy.collector,
      onFallback,
    })!

    const first = await collector.collect([])
    expect(first.cpu?.currentLoad).toBe(1)
    expect(client.sample).toHaveBeenCalledTimes(1)
    expect(client.dispose).toHaveBeenCalledTimes(1)
    expect(legacy.collect).toHaveBeenCalledTimes(1)
    expect(onFallback).toHaveBeenCalledTimes(1)

    const second = await collector.collect([])
    expect(second.cpu?.currentLoad).toBe(1)
    expect(client.sample).toHaveBeenCalledTimes(1) // no respawn loop
    expect(legacy.collect).toHaveBeenCalledTimes(2)
    expect(onFallback).toHaveBeenCalledTimes(1)

    collector.dispose()
    expect(legacy.dispose).toHaveBeenCalledTimes(1)
  })
})
