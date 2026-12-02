// Runtime-v2 wiring for the system-stats service: config merge → sampler →
// `ctx.widgets.update`. The hardware probes themselves are covered by
// collect/pdh/sensor-cache tests with injected fakes, so this file injects a
// fake collect too and never touches systeminformation.
import { describe, expect, it, vi } from 'vitest'
import { createSystemStatsService } from './service.js'
import type { RawSnapshot } from './collect.js'

const WIDGET_ID = 'system-stats.claude-react-web.overview'

const snapshot: RawSnapshot = {
  cpu: { currentLoad: 12.5, brand: 'Test CPU' },
  mem: { total: 16 * 1024 ** 3, used: 4 * 1024 ** 3 },
  disks: [],
  gpus: [],
}

function makeCtx(config: Record<string, unknown> = {}) {
  const updates: Array<{ widgetId: string; payload: unknown }> = []
  const ctx = {
    pluginId: 'system-stats.claude-react-web',
    config: { get: async () => config },
    widgets: { update: (widgetId: string, payload: unknown) => updates.push({ widgetId, payload }) },
    log: { info: vi.fn(), warn: vi.fn() },
  }
  return { ctx, updates }
}

describe('system-stats v2 — sampler wiring', () => {
  it('pushes a stat-grid payload for the declared widget id after activate', async () => {
    const { ctx, updates } = makeCtx({ 'system-stats.claude-react-web.intervalMs': 200 })
    const service = createSystemStatsService(async () => snapshot)
    await service.activate(ctx as never)

    await vi.waitFor(() => expect(updates.length).toBeGreaterThan(0), { timeout: 2000 })
    expect(updates[0].widgetId).toBe(WIDGET_ID)
    const payload = updates[0].payload as { values: unknown[] }
    expect(Array.isArray(payload.values)).toBe(true)
    expect(payload.values.length).toBeGreaterThan(0)
    service.deactivate()
  })

  it('deactivate stops the sampler (no push after teardown)', async () => {
    const { ctx, updates } = makeCtx({ 'system-stats.claude-react-web.intervalMs': 200 })
    const service = createSystemStatsService(async () => snapshot)
    await service.activate(ctx as never)
    await vi.waitFor(() => expect(updates.length).toBeGreaterThan(0), { timeout: 2000 })
    service.deactivate()
    const count = updates.length
    await new Promise((r) => setTimeout(r, 350))
    expect(updates.length).toBe(count)
  })

  it('clamps a hostile interval instead of tight-looping', async () => {
    const { ctx, updates } = makeCtx({ 'system-stats.claude-react-web.intervalMs': 1 })
    let calls = 0
    const service = createSystemStatsService(async () => {
      calls += 1
      return snapshot
    })
    await service.activate(ctx as never)
    // MIN_INTERVAL_MS is 200: in 450 ms at most ~3 samples, never dozens.
    await new Promise((r) => setTimeout(r, 450))
    service.deactivate()
    expect(calls).toBeLessThanOrEqual(3)
    expect(updates.length).toBe(calls)
  })
})
