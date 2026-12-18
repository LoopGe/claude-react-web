import { describe, expect, it } from 'vitest'
import { SessionBadgeRegistry, type SessionBadgeEvent } from './session-badges.js'

function collect(iterable: AsyncIterable<SessionBadgeEvent>): SessionBadgeEvent[] {
  const out: SessionBadgeEvent[] = []
  void (async () => {
    for await (const ev of iterable) out.push(ev)
  })()
  return out
}

const tick = () => new Promise<void>((r) => setImmediate(r))

describe('SessionBadgeRegistry', () => {
  it('dedupes sets, flattens snapshots and emits one changed event per transition', async () => {
    const reg = new SessionBadgeRegistry()
    const sub = reg.subscribeSessionBadges()
    const events = collect(sub.iterable)
    await tick()
    expect(events).toEqual([{ kind: 'snapshot', badges: [] }])

    reg.set('com.acme.feishu', 'com.acme.feishu.feishu', 's1')
    reg.set('com.acme.feishu', 'com.acme.feishu.feishu', 's1')
    reg.set('com.acme.feishu', 'com.acme.feishu.feishu', 's2')
    await tick()
    expect(events.slice(1)).toEqual([
      {
        kind: 'changed',
        badge: { pluginId: 'com.acme.feishu', badgeId: 'com.acme.feishu.feishu', sessionId: 's1' },
        present: true,
      },
      {
        kind: 'changed',
        badge: { pluginId: 'com.acme.feishu', badgeId: 'com.acme.feishu.feishu', sessionId: 's2' },
        present: true,
      },
    ])
    expect(reg.snapshot()).toEqual([
      { pluginId: 'com.acme.feishu', badgeId: 'com.acme.feishu.feishu', sessionId: 's1' },
      { pluginId: 'com.acme.feishu', badgeId: 'com.acme.feishu.feishu', sessionId: 's2' },
    ])
    sub.unsubscribe()
  })

  it('clears one session, a whole badge, and every badge of a plugin', async () => {
    const reg = new SessionBadgeRegistry()
    reg.set('p', 'p.a', 's1')
    reg.set('p', 'p.a', 's2')
    reg.set('p', 'p.b', 's1')
    reg.set('q', 'q.x', 's1')
    const sub = reg.subscribeSessionBadges()
    const events = collect(sub.iterable)
    await tick()
    expect(events[0]).toEqual({
      kind: 'snapshot',
      badges: [
        { pluginId: 'p', badgeId: 'p.a', sessionId: 's1' },
        { pluginId: 'p', badgeId: 'p.a', sessionId: 's2' },
        { pluginId: 'p', badgeId: 'p.b', sessionId: 's1' },
        { pluginId: 'q', badgeId: 'q.x', sessionId: 's1' },
      ],
    })

    reg.clear('p', 'p.a', 's1')
    await tick()
    expect(events.at(-1)).toEqual({
      kind: 'changed',
      badge: { pluginId: 'p', badgeId: 'p.a', sessionId: 's1' },
      present: false,
    })

    reg.clear('p', 'p.b')
    await tick()
    expect(reg.snapshot()).toEqual([
      { pluginId: 'p', badgeId: 'p.a', sessionId: 's2' },
      { pluginId: 'q', badgeId: 'q.x', sessionId: 's1' },
    ])

    reg.clearPlugin('p')
    await tick()
    expect(reg.snapshot()).toEqual([{ pluginId: 'q', badgeId: 'q.x', sessionId: 's1' }])
    expect(events.flatMap((e) => (e.kind === 'changed' && !e.present ? [e.badge] : []))).toEqual([
      { pluginId: 'p', badgeId: 'p.a', sessionId: 's1' },
      { pluginId: 'p', badgeId: 'p.b', sessionId: 's1' },
      { pluginId: 'p', badgeId: 'p.a', sessionId: 's2' },
    ])
    sub.unsubscribe()
  })

  it('replays current state in a fresh snapshot and stops emitting after unsubscribe', async () => {
    const reg = new SessionBadgeRegistry()
    reg.set('p', 'p.a', 's1')
    const sub = reg.subscribeSessionBadges()
    const events = collect(sub.iterable)
    await tick()
    expect(events).toEqual([
      { kind: 'snapshot', badges: [{ pluginId: 'p', badgeId: 'p.a', sessionId: 's1' }] },
    ])
    sub.unsubscribe()
    await tick()
    reg.clear('p', 'p.a')
    await tick()
    expect(events).toHaveLength(1)
  })

  it('dispose ends subscribers and clears state', () => {
    const reg = new SessionBadgeRegistry()
    reg.set('p', 'p.a', 's1')
    reg.subscribeSessionBadges()
    reg.dispose()
    expect(reg.snapshot()).toEqual([])
  })
})
