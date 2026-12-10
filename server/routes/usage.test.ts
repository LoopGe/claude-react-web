import { describe, expect, it, vi } from 'vitest'
import { buildSessionRouter } from './sessions.js'
import type { SessionManager } from '../session-manager.js'

function makeApp() {
  const sm = {
    list: vi.fn(() => []),
    create: vi.fn(() => ({ id: 's1' })),
    mergeMcpServersAsync: vi.fn(async () => undefined),
    usage: vi.fn(async () => ({
      session: { model_usage: { m: { inputTokens: 10, outputTokens: 2 } } },
      auxiliary: { recap: { calls: 1, inputTokens: 100, outputTokens: 20 } },
    })),
  }
  return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
}

describe('session usage route', () => {
  it('passes the session id through to sm.usage and wraps the payload', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/usage')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      usage: {
        session?: { model_usage?: Record<string, { inputTokens?: number }> }
        auxiliary?: Record<string, { calls?: number }>
      }
    }
    expect(body.usage.session?.model_usage?.m.inputTokens).toBe(10)
    expect(body.usage.auxiliary?.recap.calls).toBe(1)
    expect(sm.usage).toHaveBeenCalledWith('s1')
  })
})
