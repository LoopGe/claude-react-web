import { describe, expect, it, vi } from 'vitest'
import { buildSessionRouter } from './sessions.js'
import type { SessionManager } from '../session-manager.js'

function makeApp() {
  const sm = {
    readTaskOutput: vi.fn(async () => ({
      available: true as const,
      taskId: 't1', earliest: 0, total: 2, pageStart: 0,
      chunks: [{ at: 0, bytes: 2, channel: 'stdout', text: 'ok' }],
      pruned: false, complete: true,
    })),
  }
  return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
}

describe('session task output route', () => {
  it('forwards no paging parameters and lets the store pick its defaults', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/tasks/t1/output')
    expect(res.status).toBe(200)
    expect(sm.readTaskOutput).toHaveBeenCalledWith('s1', 't1', { runId: undefined })
    await expect(res.json()).resolves.toMatchObject({ available: true, taskId: 't1' })
  })

  it('forwards before, bytes and runId as numbers', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/tasks/t1/output?before=100&bytes=4096&runId=run-a')
    expect(res.status).toBe(200)
    expect(sm.readTaskOutput).toHaveBeenCalledWith('s1', 't1', {
      runId: 'run-a', before: 100, bytes: 4096,
    })
  })

  it('accepts a zero before (the run start) and rejects malformed paging', async () => {
    const { app, sm } = makeApp()
    const ok = await app.request('/sessions/s1/tasks/t1/output?before=0')
    expect(ok.status).toBe(200)
    for (const query of ['before=-1', 'before=abc', 'before=1.5', 'bytes=0', 'bytes=-4', 'bytes=1e9x']) {
      const res = await app.request(`/sessions/s1/tasks/t1/output?${query}`)
      expect(res.status, query).toBe(400)
    }
  })
})
