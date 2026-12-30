import { describe, it, expect, vi } from 'vitest'
import { Hono } from 'hono'
import { buildStorageStatsRouter } from './storage-stats.js'
import { createErrorHandler } from '../errors.js'
import type { StorageStatsSnapshot } from '../../shared/storage-stats.js'

function makeSnapshot(sessionCount: number): StorageStatsSnapshot {
  return {
    scannedAt: 1000,
    scanMs: 5,
    totals: { bytes: sessionCount * 10, files: sessionCount, sessions: sessionCount },
    categories: [
      { key: 'sessionLog', bytes: sessionCount * 10, files: sessionCount },
    ],
    sessions: Array.from({ length: sessionCount }, (_, i) => ({
      id: `s${i}`,
      bytes: (sessionCount - i) * 10,
      breakdown: { sessionLog: (sessionCount - i) * 10 },
    })),
    sessionCount,
    sessionsTruncated: false,
    warnings: [],
  }
}

function appWith(deps: Parameters<typeof buildStorageStatsRouter>[0]): Hono {
  const app = new Hono()
  app.onError(createErrorHandler('[test]'))
  app.route('/', buildStorageStatsRouter(deps))
  return app
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('GET /storage-stats', () => {
  it('returns the snapshot sliced to the requested top (default 20)', async () => {
    const scan = vi.fn(async () => makeSnapshot(30))
    const app = appWith({ stateDir: '/state', scan })
    const res = await app.request('/storage-stats')
    expect(res.status).toBe(200)
    const body = (await res.json()) as StorageStatsSnapshot
    expect(body.sessions).toHaveLength(20)
    expect(body.sessionCount).toBe(30)
    expect(body.sessionsTruncated).toBe(true)

    const res3 = await app.request('/storage-stats?top=3')
    const body3 = (await res3.json()) as StorageStatsSnapshot
    expect(body3.sessions.map((s) => s.id)).toEqual(['s0', 's1', 's2'])
    expect(body3.sessionsTruncated).toBe(true)
    expect(scan).toHaveBeenCalledTimes(1)
  })

  it('passes session metadata to the scanner', async () => {
    const scan = vi.fn(async (opts) => {
      expect(opts.sessions).toEqual([{ id: 's1', title: 'Chat', cwd: 'D:\\work' }])
      return makeSnapshot(1)
    })
    const app = appWith({
      stateDir: '/state',
      sessions: () => [{ id: 's1', title: 'Chat', cwd: 'D:\\work' }],
      scan,
    })
    const res = await app.request('/storage-stats')
    expect(res.status).toBe(200)
    expect(scan).toHaveBeenCalledOnce()
  })

  it('rejects out-of-range or non-integer top values', async () => {
    const scan = vi.fn(async () => makeSnapshot(1))
    const app = appWith({ stateDir: '/state', scan })
    for (const value of ['0', '201', 'abc', '1.5', '-1']) {
      const res = await app.request(`/storage-stats?top=${encodeURIComponent(value)}`)
      expect(res.status).toBe(400)
    }
    expect(scan).not.toHaveBeenCalled()
  })

  it('caches within the TTL and refresh=1 bypasses the cache', async () => {
    let clock = 10_000
    const scan = vi.fn(async () => makeSnapshot(2))
    const app = appWith({ stateDir: '/state', scan, ttlMs: 1000, now: () => clock })

    await app.request('/storage-stats')
    await app.request('/storage-stats')
    expect(scan).toHaveBeenCalledTimes(1)

    clock += 2000
    await app.request('/storage-stats')
    expect(scan).toHaveBeenCalledTimes(2)

    await app.request('/storage-stats?refresh=1')
    expect(scan).toHaveBeenCalledTimes(3)
  })

  it('shares one in-flight scan between concurrent requests', async () => {
    const pending = deferred<StorageStatsSnapshot>()
    const scan = vi.fn(() => pending.promise)
    const app = appWith({ stateDir: '/state', scan })

    const a = app.request('/storage-stats')
    const b = app.request('/storage-stats?top=1')
    await Promise.resolve()
    expect(scan).toHaveBeenCalledTimes(1)
    pending.resolve(makeSnapshot(5))

    const [resA, resB] = await Promise.all([a, b])
    expect(resA.status).toBe(200)
    expect(resB.status).toBe(200)
    expect(((await resA.json()) as StorageStatsSnapshot).sessions).toHaveLength(5)
    expect(((await resB.json()) as StorageStatsSnapshot).sessions).toHaveLength(1)
    expect(scan).toHaveBeenCalledTimes(1)
  })

  it('refresh=1 waits for an in-flight scan and then rescans', async () => {
    const first = deferred<StorageStatsSnapshot>()
    const second = deferred<StorageStatsSnapshot>()
    const scan = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
    const app = appWith({ stateDir: '/state', scan })

    const initial = app.request('/storage-stats')
    await Promise.resolve()
    expect(scan).toHaveBeenCalledTimes(1)

    const forced = app.request('/storage-stats?refresh=1')
    await Promise.resolve()
    expect(scan).toHaveBeenCalledTimes(1)

    first.resolve(makeSnapshot(1))
    expect((await initial).status).toBe(200)
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(2))

    second.resolve(makeSnapshot(2))
    const forcedBody = (await (await forced).json()) as StorageStatsSnapshot
    expect(forcedBody.sessionCount).toBe(2)
    expect(scan).toHaveBeenCalledTimes(2)
  })

  it('surfaces a scan failure as 500 and retries on the next request', async () => {
    const scan = vi.fn()
      .mockRejectedValueOnce(new Error('scan boom'))
      .mockResolvedValueOnce(makeSnapshot(1))
    const app = appWith({ stateDir: '/state', scan })
    const failed = await app.request('/storage-stats')
    expect(failed.status).toBe(500)
    const ok = await app.request('/storage-stats')
    expect(ok.status).toBe(200)
    expect(scan).toHaveBeenCalledTimes(2)
  })
})
