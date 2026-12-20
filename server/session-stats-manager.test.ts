import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from './session-manager.js'
import { SessionStore } from './persistence.js'
import { ProviderRegistry } from './providers/registry.js'
import { NativeSessionLog } from './providers/native/session-log/log.js'
import type { Session } from './session-types.js'
import { makeSessionRuntime } from './__test-utils__/session.js'
import type { SessionStats } from '../shared/session-stats.js'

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

const dirs: string[] = []
const managers: Array<{ sm: SessionManager; session: Session }> = []

afterEach(async () => {
  for (const { sm, session } of managers.splice(0)) {
    // Drop the injected fake session before shutdown so teardown does not try
    // to destroy its minimal handle (which only carries getSessionStats).
    ;(sm as unknown as { sessions: Map<string, Session> }).sessions.delete(session.meta.id)
    await sm.shutdown()
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function setup(handle: { getSessionStats?: () => Promise<unknown> } | null, opts: { terminated?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'crw-stats-'))
  dirs.push(dir)
  const store = new SessionStore({ stateDir: dir })
  await store.load()
  const registry = new ProviderRegistry()
  registry.register({
    name: 'test',
    capabilities: { supportsSessionStats: handle?.getSessionStats !== undefined },
  } as never)
  const sm = new SessionManager({ store, providers: registry })
  const push = vi.fn()
  const runtime = makeSessionRuntime()
  runtime.channels.sessionStatsSubscribers = new Set([{ push }]) as unknown as Session['runtime']['channels']['sessionStatsSubscribers']
  runtime.usage.sessionStatsRefreshSeq = 0
  const session = {
    meta: {
      id: 's-live',
      provider: 'test',
      createdAt: 0,
      lastActivityAt: 0,
      messageCount: 0,
      terminated: opts.terminated ?? false,
    },
    runtime,
    services: { handle: handle ?? {} },
  } as unknown as Session
  managers.push({ sm, session })
  ;(sm as unknown as { sessions: Map<string, Session> }).sessions.set('s-live', session)
  return { sm, session, push, dir }
}

describe('SessionManager session stats', () => {
  it('reads the provider fold for a live session', async () => {
    const getSessionStats = vi.fn(async () => STATS)
    const { sm } = await setup({ getSessionStats })
    await expect(sm.sessionStats('s-live')).resolves.toEqual(STATS)
    expect(getSessionStats).toHaveBeenCalledTimes(1)
  })

  it('falls back to the durable log for a terminated session and null when no log exists', async () => {
    const getSessionStats = vi.fn(async () => { throw new Error('terminated handle must not be called') })
    const { sm } = await setup({ getSessionStats }, { terminated: true })
    await expect(sm.sessionStats('s-live')).resolves.toBeNull()
    expect(getSessionStats).not.toHaveBeenCalled()
    await expect(sm.sessionStats('unknown')).resolves.toBeNull()
  })

  it('falls back to the durable log when the provider lacks the capability', async () => {
    const { sm } = await setup(null)
    await expect(sm.sessionStats('s-live')).resolves.toBeNull()
  })

  it('refreshSessionStats pushes only real movement to subscribers', async () => {
    let current: SessionStats = STATS
    const getSessionStats = vi.fn(async () => current)
    const { sm, session, push } = await setup({ getSessionStats })
    sm.refreshSessionStats('s-live')
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    expect(push).toHaveBeenCalledWith(STATS)
    expect(session.runtime.usage.lastSessionStats).toEqual(STATS)
    // Same fold again: equality guard skips the redundant push.
    sm.refreshSessionStats('s-live')
    await Promise.resolve()
    expect(push).toHaveBeenCalledTimes(1)
    // Real movement pushes.
    current = { ...STATS, turns: 2 }
    sm.refreshSessionStats('s-live')
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2))
    expect(push).toHaveBeenLastCalledWith(current)
  })

  it('refreshSessionStats is a no-op without the capability or for an unknown session', async () => {
    const getSessionStats = vi.fn(async () => STATS)
    const { sm, push } = await setup({ getSessionStats })
    const noCap = await setup(null)
    noCap.sm.refreshSessionStats('s-live')
    sm.refreshSessionStats('missing')
    await Promise.resolve()
    expect(noCap.push).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it('drops a stale refresh that resolves after a newer one', async () => {
    const resolvers: Array<(value: unknown) => void> = []
    const getSessionStats = vi.fn(() => new Promise<unknown>((resolve) => { resolvers.push(resolve) }))
    const { sm, push } = await setup({ getSessionStats })
    sm.refreshSessionStats('s-live') // seq 1 (older)
    sm.refreshSessionStats('s-live') // seq 2 (newer)
    const newer = { ...STATS, turns: 5 }
    const older = { ...STATS, turns: 4 }
    resolvers[1](newer)
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    expect(push).toHaveBeenLastCalledWith(newer)
    resolvers[0](older)
    await Promise.resolve()
    await Promise.resolve()
    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenLastCalledWith(newer)
  })

  it('folds the durable log on disk for a non-live session', async () => {
    const { sm, dir } = await setup(null)
    const log = NativeSessionLog.open({
      stateDir: dir,
      id: 'disk-1',
      cwd: '/repo',
      resume: false,
      seed: {
        events: [
          {
            type: 'assistant/message',
            time: 4800,
            parentToolUseId: null,
            data: {
              message: {
                id: 'a1',
                role: 'assistant',
                content: [{ type: 'text', text: 'reply' }],
                source: { kind: 'model', provider: 'anthropic', model: 'm' },
              },
              stream: [],
              usage: { inputTokens: 10, outputTokens: 60 },
              timing: { requestStartedAt: 1000, firstTokenAt: 1800 },
            },
          },
          { type: 'turn/end', time: 4900, data: { reason: 'completed' } },
        ] as never,
        inheritedEventCount: 0,
        isSeeded: false,
        version: 3,
      },
    })
    await log.flush()
    await log.close()
    await expect(sm.sessionStats('disk-1')).resolves.toMatchObject({
      turns: 1,
      steps: 1,
      llmMs: 3800,
      ttftMs: 800,
      ttftSteps: 1,
      decodeMs: 3000,
      decodeTokens: 60,
      toolMs: 0,
      usage: { uncachedInputTokens: 10, outputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0 },
    })
  })
})