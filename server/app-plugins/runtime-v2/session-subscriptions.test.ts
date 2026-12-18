import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHostServices } from './host-services.js'
import { PluginSessionSubscriptions, toPluginSessionEvent } from './session-subscriptions.js'
import type { SessionManager } from '../../session-manager.js'
import type { SessionLiveFrame } from '../../session-types.js'
import type { NormalisedPermission } from '../../../shared/app-plugins/permissions.js'
import type { PluginSessionEvent } from './types.js'

const SESSIONS_READ: NormalisedPermission = { permission: 'sessions.read', params: {} }

function fakeSessionHub() {
  const entries = new Map<
    string,
    { onFrame: (frame: SessionLiveFrame) => void; onEnd?: () => void }
  >()
  let next = 0
  const subscribePluginFrames = vi.fn(
    (_id: string, onFrame: (frame: SessionLiveFrame) => void, onEnd?: () => void) => {
      const key = `sub-${next++}`
      entries.set(key, { onFrame, onEnd })
      return {
        unsubscribe: () => {
          entries.delete(key)
        },
      }
    },
  )
  return {
    sm: { subscribePluginFrames } as unknown as SessionManager,
    subscribePluginFrames,
    emit(frame: SessionLiveFrame) {
      for (const entry of [...entries.values()]) entry.onFrame(frame)
    },
    /** Session teardown: drop every subscriber and run their onEnd callbacks. */
    endAll() {
      const all = [...entries.values()]
      entries.clear()
      for (const entry of all) entry.onEnd?.()
    },
    size: () => entries.size,
  }
}

describe('toPluginSessionEvent', () => {
  it('wraps an SDK frame as a message event', () => {
    const event = toPluginSessionEvent('s1', { type: 'assistant', uuid: 'u1' } as unknown as SessionLiveFrame)
    expect(event).toEqual({
      kind: 'message',
      sessionId: 's1',
      message: { type: 'assistant', uuid: 'u1' },
    })
  })

  it('forwards the ordered-rebase reset envelope and drops rebuild-waiting', () => {
    const rebased = toPluginSessionEvent('s1', {
      kind: 'transcript-rebased',
      sessionId: 's1',
      reason: 'ordered-rebuild',
      generation: 3,
      headSeq: 42,
      rebaseEpoch: 2,
    } as SessionLiveFrame)
    expect(rebased).toEqual({
      kind: 'transcript-rebased',
      sessionId: 's1',
      reason: 'ordered-rebuild',
      generation: 3,
      headSeq: 42,
      rebaseEpoch: 2,
    })
    expect(
      toPluginSessionEvent('s1', {
        kind: 'rebuild-waiting',
        sessionId: 's1',
        blockers: [],
        pendingOperationCount: 0,
      } as SessionLiveFrame),
    ).toBeNull()
  })
})

describe('PluginSessionSubscriptions', () => {
  it('delivers message and reset events and releases on unsubscribe', () => {
    const hub = fakeSessionHub()
    const subs = new PluginSessionSubscriptions(hub.sm)
    const events: PluginSessionEvent[] = []
    const res = subs.subscribe('s1', (ev) => events.push(ev))
    expect(res.ok).toBe(true)
    expect(hub.subscribePluginFrames).toHaveBeenCalledWith('s1', expect.any(Function), expect.any(Function))

    hub.emit({ type: 'assistant', uuid: 'a1' } as unknown as SessionLiveFrame)
    hub.emit({
      kind: 'transcript-rebased',
      sessionId: 's1',
      reason: 'ordered-rebuild',
      generation: 1,
      headSeq: 0,
    } as SessionLiveFrame)
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ kind: 'message', sessionId: 's1', message: { type: 'assistant' } })
    expect(events[1]).toMatchObject({ kind: 'transcript-rebased', sessionId: 's1', generation: 1 })

    if (!res.ok) throw new Error('expected ok')
    res.unsubscribe()
    res.unsubscribe() // idempotent
    expect(hub.size()).toBe(0)
    hub.emit({ type: 'assistant', uuid: 'a2' } as unknown as SessionLiveFrame)
    expect(events).toHaveLength(2)
    // Explicit unsubscribe is silent — onEnd is reserved for session teardown.
    expect(events.some((e) => e.kind === 'session-ended')).toBe(false)
  })

  it('reports an unknown or dormant session without attaching', () => {
    const sm = {
      subscribePluginFrames: vi.fn(() => null),
    } as unknown as SessionManager
    const subs = new PluginSessionSubscriptions(sm)
    expect(subs.subscribe('missing', () => {})).toEqual({
      ok: false,
      error: 'session not found or not live: missing',
    })
    expect(sm.subscribePluginFrames).toHaveBeenCalledTimes(1)
    expect(() => subs.subscribe('', () => {})).toThrow(/sessionId is required/)
    expect(() => subs.subscribe('s1', undefined as unknown as () => void)).toThrow(/onEvent/)
  })

  it('notifies session-ended when the session tears down and drops its entry', () => {
    const hub = fakeSessionHub()
    const subs = new PluginSessionSubscriptions(hub.sm)
    const events: PluginSessionEvent[] = []
    const res = subs.subscribe('s1', (ev) => events.push(ev))
    expect(res.ok).toBe(true)
    hub.endAll()
    expect(events).toEqual([{ kind: 'session-ended', sessionId: 's1' }])
    if (res.ok) res.unsubscribe() // late release after teardown is a no-op
    expect(hub.size()).toBe(0)
    // The registry dropped the entry: dispose has nothing left to release.
    const unsubscribe = hub.subscribePluginFrames.mock.results.length
    subs.dispose()
    expect(hub.subscribePluginFrames.mock.results.length).toBe(unsubscribe)
  })

  it('isolates a throwing handler and keeps delivering later frames', () => {
    const hub = fakeSessionHub()
    const onError = vi.fn()
    const subs = new PluginSessionSubscriptions(hub.sm, onError)
    let calls = 0
    subs.subscribe('s1', () => {
      calls += 1
      throw new Error('plugin bug')
    })
    expect(() => hub.emit({ type: 'result' } as unknown as SessionLiveFrame)).not.toThrow()
    expect(() => hub.emit({ type: 'result' } as unknown as SessionLiveFrame)).not.toThrow()
    expect(calls).toBe(2)
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('plugin bug'))
  })

  it('isolates a rejecting async handler', async () => {
    const hub = fakeSessionHub()
    const onError = vi.fn()
    const subs = new PluginSessionSubscriptions(hub.sm, onError)
    subs.subscribe('s1', (async () => {
      throw new Error('async plugin bug')
    }) as unknown as (event: PluginSessionEvent) => void)
    hub.emit({ type: 'result' } as unknown as SessionLiveFrame)
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining('async plugin bug')))
  })

  it('dispose releases every remaining subscription', () => {
    const hub = fakeSessionHub()
    const subs = new PluginSessionSubscriptions(hub.sm)
    const h1 = subs.subscribe('s1', () => {})
    subs.subscribe('s2', () => {})
    expect(h1.ok).toBe(true)
    expect(hub.size()).toBe(2)
    subs.dispose()
    expect(hub.size()).toBe(0)
    if (h1.ok) h1.unsubscribe() // late release after dispose is a no-op
    expect(hub.size()).toBe(0)
  })
})

describe('host services session.subscribe', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crw-host-session-sub-'))
    mkdirSync(join(dir, 'data'), { recursive: true })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function makeBundle(grants: NormalisedPermission[]) {
    const hub = fakeSessionHub()
    const onLog = vi.fn()
    const bundle = createHostServices({
      pluginId: 'demo.plugin',
      dataDir: join(dir, 'data'),
      stateDir: dir,
      grants,
      sm: hub.sm,
      onLog,
    })
    return { hub, onLog, bundle }
  }

  it('requires the sessions.read grant', () => {
    const { hub, bundle } = makeBundle([])
    expect(() => bundle.services.session.subscribe('s1', () => {})).toThrow(/sessions\.read/)
    expect(hub.subscribePluginFrames).not.toHaveBeenCalled()
  })

  it('forwards a granted subscription and logs handler failures through onLog', () => {
    const { hub, onLog, bundle } = makeBundle([SESSIONS_READ])
    const events: PluginSessionEvent[] = []
    const res = bundle.services.session.subscribe('s1', (ev) => {
      events.push(ev)
      if (ev.kind === 'message') throw new Error('handler exploded')
    })
    expect(res.ok).toBe(true)
    expect(() => hub.emit({ type: 'assistant' } as unknown as SessionLiveFrame)).not.toThrow()
    expect(events).toHaveLength(1)
    expect(onLog).toHaveBeenCalledWith(expect.stringContaining('handler exploded'))
    bundle.sessionSubscriptions.dispose()
    expect(hub.size()).toBe(0)
  })
})
