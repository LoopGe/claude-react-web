import { describe, expect, it, vi } from 'vitest'
import { buildSessionRouter } from './sessions.js'
import type { SessionManager } from '../session-manager.js'
import type { SessionStats } from '../../shared/session-stats.js'

const STATS: SessionStats = {
  turns: 1,
  steps: 2,
  llmMs: 3800,
  toolMs: 1500,
  ttftMs: 800,
  ttftSteps: 1,
  decodeMs: 3000,
  decodeTokens: 60,
  usage: { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 90, cacheWriteTokens: 0 },
}

function makeApp(stats: SessionStats | null) {
  const sm = {
    list: vi.fn(() => []),
    sessionStats: vi.fn(async () => stats),
  }
  return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
}

describe('session stats route', () => {
  it('passes the session id through to sm.sessionStats and wraps the payload', async () => {
    const { app, sm } = makeApp(STATS)
    const res = await app.request('/sessions/s1/stats')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { stats: SessionStats | null }
    expect(body.stats).toEqual(STATS)
    expect(sm.sessionStats).toHaveBeenCalledWith('s1')
  })

  it('returns a null stats payload when the session has no native log', async () => {
    const { app } = makeApp(null)
    const res = await app.request('/sessions/legacy/stats')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ stats: null })
  })
})