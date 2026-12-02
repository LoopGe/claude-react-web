// runtime-v2 wiring for the quota-monitor service: command registration,
// widget pushes, and teardown. Adapter HTTP behaviour is covered by the
// per-platform tests next to it.
import { describe, expect, it, vi } from 'vitest'
import service, { createCheckHandler, deactivate } from './service.js'

const WIDGET_ID = 'quota-monitor.claude-react-web.overview'

function makeCtx(config: Record<string, unknown> = {}) {
  const registered = new Map<string, (context: { invocationId?: string }) => Promise<unknown>>()
  const updates: Array<{ widgetId: string; payload: unknown }> = []
  const ctx = {
    pluginId: 'quota-monitor.claude-react-web',
    config: { get: async () => config },
    network: { fetch: vi.fn() },
    widgets: { update: (widgetId: string, payload: unknown) => updates.push({ widgetId, payload }) },
    commands: { register: (id: string, handler: (c: { invocationId?: string }) => Promise<unknown>) => registered.set(id, handler) },
    log: { info: vi.fn(), warn: vi.fn() },
  }
  return { ctx, registered, updates }
}

describe('quota-monitor v2 — activation', () => {
  it('registers the check command under its local slug and pushes an unconfigured widget', async () => {
    const { ctx, registered, updates } = makeCtx()
    await service.activate(ctx as never)
    expect([...registered.keys()]).toEqual(['check'])

    // The first poll is fire-and-forget; wait for its widget push.
    await vi.waitFor(() => expect(updates.length).toBeGreaterThan(0))
    expect(updates[0].widgetId).toBe(WIDGET_ID)
    expect(updates[0].payload).toEqual({
      values: [{ id: 'status', label: 'Quota', value: 'Configure in settings', tone: 'warn' }],
    })
    deactivate()
  })

  it('deactivate stops the poller (no timer keeps the process alive)', async () => {
    const { ctx, updates } = makeCtx()
    await service.activate(ctx as never)
    await vi.waitFor(() => expect(updates.length).toBeGreaterThan(0))
    deactivate()
    const count = updates.length
    await new Promise((r) => setTimeout(r, 20))
    expect(updates.length).toBe(count)
  })
})

describe('quota-monitor v2 — check command', () => {
  it('returns the "not configured" dialog and stamps the host invocation id', async () => {
    const { ctx } = makeCtx()
    const handler = createCheckHandler(ctx as never)
    const result = (await handler({ invocationId: 'inv-42' })) as {
      type: string
      invocationId: string
      content: { kind: string; markdown: string }
    }
    expect(result.type).toBe('dialog')
    expect(result.invocationId).toBe('inv-42')
    expect(result.content.markdown).toContain('No quota platforms configured')
  })

  it('honours a configured platform and emits a markdown table for it', async () => {
    const fetchMock = vi.fn(async () => ({ status: 200, headers: {}, body: '{"data":{}}' }))
    const config = { 'quota-monitor.claude-react-web.kimiApiKey': 'k-1' }
    const { ctx } = makeCtx(config)
    ctx.network.fetch = fetchMock as never
    await service.activate(ctx as never)
    const handler = createCheckHandler(ctx as never)
    const result = (await handler({ invocationId: 'inv-7' })) as {
      invocationId: string
      content: { markdown: string }
    }
    expect(result.invocationId).toBe('inv-7')
    // Kimi is configured, so it is queried through the host broker; an
    // unparsable response still produces a section (error), never a throw.
    expect(fetchMock).toHaveBeenCalled()
    expect(result.content.markdown).toContain('Kimi')
    deactivate()
  })
})
