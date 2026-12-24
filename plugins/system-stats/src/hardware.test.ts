import { describe, expect, it, vi } from 'vitest'
import { createEmptyCollector, createNativeCollector } from './hardware.js'
import type { StatsHelperRequestClient } from './helper-client.js'

function fakeSnapshot() {
  return {
    cpu: { currentLoad: 21.5, brand: 'Native CPU' },
    mem: { total: 1000, used: 400 },
    disks: [{ fs: 'C:', mount: 'C:', size: 500, used: 100 }],
    gpus: [{ model: 'Native GPU', utilizationGpu: 12.5 }],
  }
}

function fakeClient(sample: () => Promise<unknown>): { client: StatsHelperRequestClient; sample: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> } {
  const sampleFn = vi.fn(sample)
  const dispose = vi.fn()
  return { client: { sample: sampleFn, dispose }, sample: sampleFn, dispose }
}

describe('createNativeCollector', () => {
  it('returns null off Windows or when the helper executable is absent', () => {
    expect(createNativeCollector({ platform: 'linux', helperPath: 'x', exists: () => true })).toBeNull()
    expect(createNativeCollector({ platform: 'win32', helperPath: 'x', exists: () => false })).toBeNull()
  })

  it('empty collector yields an empty snapshot', async () => {
    const collector = createEmptyCollector()
    expect(await collector.collect([])).toEqual({})
    collector.dispose()
  })

  it('collects through one coalesced helper sample', async () => {
    const fake = fakeClient(async () => fakeSnapshot())
    const onFailure = vi.fn()
    const collector = createNativeCollector({
      platform: 'win32',
      helperPath: 'C:/fake-helper.exe',
      exists: () => true,
      createClient: () => fake.client,
      onFailure,
    })
    expect(collector).not.toBeNull()
    const snapshot = await collector!.collect([])
    expect(snapshot.cpu).toEqual({ currentLoad: 21.5, brand: 'Native CPU' })
    expect(snapshot.mem).toEqual({ total: 1000, used: 400 })
    expect(snapshot.disks).toEqual([{ fs: 'C:', mount: 'C:', size: 500, used: 100 }])
    expect(snapshot.gpus).toEqual([{ model: 'Native GPU', utilizationGpu: 12.5 }])
    expect(fake.sample).toHaveBeenCalledTimes(1)
    expect(onFailure).not.toHaveBeenCalled()
    expect(fake.dispose).not.toHaveBeenCalled()

    collector!.dispose()
    expect(fake.dispose).toHaveBeenCalledTimes(1)
  })

  it('disables a failed helper, returns empty metrics (never legacy), and retries after cooldown', async () => {
    let clock = 1_000
    let calls = 0
    const createdClients: Array<{ sample: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }> = []
    const createClient = (): StatsHelperRequestClient => {
      calls += 1
      const first = calls === 1
      const fake = fakeClient(async () => {
        if (first) throw new Error('helper unavailable')
        return fakeSnapshot()
      })
      createdClients.push(fake)
      return fake.client
    }
    const onFailure = vi.fn()
    const collector = createNativeCollector({
      platform: 'win32',
      helperPath: 'C:/fake-helper.exe',
      exists: () => true,
      createClient,
      onFailure,
      retryAfterMs: 30_000,
      now: () => clock,
    })!

    const first = await collector.collect([])
    expect(first).toEqual({})
    expect(calls).toBe(1)
    expect(createdClients[0].sample).toHaveBeenCalledTimes(1)
    expect(createdClients[0].dispose).toHaveBeenCalledTimes(1)
    expect(onFailure).toHaveBeenCalledTimes(1)

    // During cooldown no new helper is created and no legacy/script runs.
    clock += 10_000
    expect(await collector.collect([])).toEqual({})
    expect(calls).toBe(1)
    expect(onFailure).toHaveBeenCalledTimes(1)

    // After cooldown a fresh client is created; success returns metrics.
    clock += 25_000
    const retried = await collector.collect([])
    expect(calls).toBe(2)
    expect(retried.cpu?.brand).toBe('Native CPU')
    expect(onFailure).toHaveBeenCalledTimes(1)

    collector.dispose()
    expect(createdClients[1].dispose).toHaveBeenCalledTimes(1)
  })

  it('treats a synchronous client-creation failure as a cooldown failure', async () => {
    const onFailure = vi.fn()
    const collector = createNativeCollector({
      platform: 'win32',
      helperPath: 'C:/fake-helper.exe',
      exists: () => true,
      createClient: () => {
        throw new Error('cannot construct client')
      },
      onFailure,
      retryAfterMs: 1000,
      now: () => 500,
    })!
    expect(await collector.collect([])).toEqual({})
    expect(onFailure).toHaveBeenCalledTimes(1)
    collector.dispose()
  })
})
