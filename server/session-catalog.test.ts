import { describe, expect, it } from 'vitest'
import { makeTestSession } from './__test-utils__/session.js'
import { mergedSessionHistory, SessionCatalogService } from './session-catalog.js'

function catalogWith(opts: {
  live?: ReturnType<typeof makeTestSession>[]
  stored?: Array<{ id: string; lastActivityAt?: number }>
  deferred?: string[]
} = {}) {
  const live = opts.live ?? []
  const stored = opts.stored ?? []
  const deferred = new Set(opts.deferred ?? [])
  const liveMap = new Map(live.map((s) => [s.meta.id, s]))
  const storedMap = new Map(stored.map((m) => [m.id, m]))
  const info = (s: ReturnType<typeof makeTestSession>) => ({
    ...s.meta,
    running: s.runtime.turn.running,
    messageCount: 0,
    subscribers: 0,
    phase: 'idle',
    working: false,
  })
  const infoFromMeta = (meta: { id: string }) => ({
    ...meta,
    running: false,
    messageCount: 0,
    subscribers: 0,
    phase: 'dormant',
    working: false,
  })
  return new SessionCatalogService({
    providers: { list: () => [], get: () => ({}) } as never,
    transcriptImporters: {} as never,
    steeredStore: {} as never,
    store: () => ({
      get: (id: string) => storedMap.get(id),
      list: () => stored,
    } as never),
    mcpStore: () => undefined,
    defaultProvider: () => 'native',
    readProviderHistoryPage: async () => ({ messages: [], totalCount: 0, startIndex: 0, hasMore: false }),
    liveSessions: () => liveMap.values(),
    getLiveSession: (id) => liveMap.get(id),
    hasLiveSession: (id) => liveMap.has(id),
    hasDeferredPublication: (id) => deferred.has(id),
    info: info as never,
    infoFromMeta: infoFromMeta as never,
    broadcastGlobal: () => {},
    pendingPermissionCount: () => 0,
    runOpLock: async (_key, fn) => fn(),
    getCachedContextUsage: () => null,
    contextUsageOrNull: async () => null,
    getDiagnostics: async () => ({ cliDebug: { global: false, effective: false }, stderrTail: [], debugLog: { exists: false } }),
    toolServerStatus: () => [],
    getGlobalMcpServerNames: () => [],
  })
}

describe('SessionCatalogService', () => {
  it('merges main and subagent history by receivedAt ordering', () => {
    const session = makeTestSession()
    session.runtime.transcript.history = [
      { type: 'user', receivedAt: 10 } as never,
      { type: 'assistant', receivedAt: 30 } as never,
    ]
    session.runtime.transcript.subagentHistory = [
      { type: 'assistant', receivedAt: 20, parent_tool_use_id: 't1' } as never,
    ]
    expect(mergedSessionHistory(session).map((m) => (m as { receivedAt?: number }).receivedAt)).toEqual([10, 20, 30])
  })

  it('lists live + stored sessions without duplicates or deferred publications', () => {
    const live = makeTestSession({ meta: { id: 'live', lastActivityAt: 5 } })
    const catalog = catalogWith({
      live: [live],
      stored: [{ id: 'live', lastActivityAt: 5 }, { id: 'stored', lastActivityAt: 10 }],
      deferred: ['hidden'],
    })
    expect(catalog.list().map((s) => s.id).sort()).toEqual(['live', 'stored'])
    expect(() => catalog.get('missing')).toThrowError(expect.objectContaining({ status: 404 }))
  })
})
