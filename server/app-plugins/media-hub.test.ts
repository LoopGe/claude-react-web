import { describe, expect, it, vi } from 'vitest'
import { AppPluginMediaHub } from './media-hub.js'
import { decodePluginPanelMediaFrame, type PluginPanelMediaFrameInput } from '../../shared/app-plugins/media.js'

function frame(overrides: Partial<PluginPanelMediaFrameInput> = {}): PluginPanelMediaFrameInput {
  return {
    streamId: 'screen',
    seq: 1,
    mimeType: 'image/jpeg',
    width: 320,
    height: 200,
    capturedAt: 1234,
    bytes: new Uint8Array([0xff, 0xd8, 0x01, 0x02]),
    ...overrides,
  }
}

describe('AppPluginMediaHub', () => {
  it('publish returns false when nobody is subscribed', () => {
    const hub = new AppPluginMediaHub()
    expect(hub.publish('p1', 'panel', 's1', frame())).toBe(false)
  })

  it('encodes once and fans the same envelope to every subscriber of the key', () => {
    const hub = new AppPluginMediaHub()
    const a: Uint8Array[] = []
    const b: Uint8Array[] = []
    hub.subscribe('p1', 'panel', 's1', (data) => { a.push(data); return true })
    hub.subscribe('p1', 'panel', 's1', (data) => { b.push(data); return true })

    const sent = frame()
    expect(hub.publish('p1', 'panel', 's1', sent)).toBe(true)
    expect(a).toHaveLength(1)
    expect(b).toHaveLength(1)
    // Encode happens ONCE: both subscribers receive the identical Uint8Array.
    expect(a[0]).toBe(b[0])

    const decoded = decodePluginPanelMediaFrame(a[0]!)
    expect(decoded).not.toBeNull()
    expect(decoded!.header).toEqual({
      pluginId: 'p1',
      panelId: 'panel',
      sessionId: 's1',
      streamId: 'screen',
      seq: 1,
      mimeType: 'image/jpeg',
      width: 320,
      height: 200,
      capturedAt: 1234,
      byteLength: 4,
    })
    expect(Array.from(decoded!.bytes)).toEqual([0xff, 0xd8, 0x01, 0x02])
  })

  it('returns true while a subscriber is present even if every sink drops (backpressure)', () => {
    const hub = new AppPluginMediaHub()
    const drop = vi.fn(() => false)
    hub.subscribe('p1', 'panel', 's1', drop)
    expect(hub.publish('p1', 'panel', 's1', frame())).toBe(true)
    expect(drop).toHaveBeenCalledTimes(1)
  })

  it('unsubscribe stops delivery, is idempotent, and is scoped to one subscriber', () => {
    const hub = new AppPluginMediaHub()
    const a: Uint8Array[] = []
    const b: Uint8Array[] = []
    const offA = hub.subscribe('p1', 'panel', 's1', (data) => { a.push(data); return true })
    hub.subscribe('p1', 'panel', 's1', (data) => { b.push(data); return true })

    expect(hub.publish('p1', 'panel', 's1', frame())).toBe(true)
    offA()
    offA() // idempotent
    expect(hub.publish('p1', 'panel', 's1', frame({ seq: 2 }))).toBe(true)
    expect(a).toHaveLength(1)
    expect(b).toHaveLength(2)
  })

  it('returns false after the last subscriber unsubscribes', () => {
    const hub = new AppPluginMediaHub()
    const off = hub.subscribe('p1', 'panel', 's1', () => true)
    expect(hub.publish('p1', 'panel', 's1', frame())).toBe(true)
    off()
    expect(hub.publish('p1', 'panel', 's1', frame())).toBe(false)
  })

  it('isolates keys by plugin, panel and session', () => {
    const hub = new AppPluginMediaHub()
    const received: string[] = []
    hub.subscribe('p1', 'panel', 's1', () => { received.push('p1/panel/s1'); return true })
    hub.subscribe('p2', 'panel', 's1', () => { received.push('p2/panel/s1'); return true })
    hub.subscribe('p1', 'other', 's1', () => { received.push('p1/other/s1'); return true })
    hub.subscribe('p1', 'panel', 's2', () => { received.push('p1/panel/s2'); return true })

    expect(hub.publish('p1', 'panel', 's1', frame())).toBe(true)
    expect(received).toEqual(['p1/panel/s1'])
    expect(hub.publish('p3', 'panel', 's1', frame())).toBe(false)
  })

  it('contains a throwing subscriber so the rest still receive the frame', () => {
    const hub = new AppPluginMediaHub()
    const good = vi.fn(() => true)
    hub.subscribe('p1', 'panel', 's1', () => { throw new Error('boom') })
    hub.subscribe('p1', 'panel', 's1', good)
    expect(hub.publish('p1', 'panel', 's1', frame())).toBe(true)
    expect(good).toHaveBeenCalledTimes(1)
  })

  it('returns false (never throws) when a frame cannot be encoded', () => {
    const hub = new AppPluginMediaHub()
    hub.subscribe('p1', 'panel', 's1', () => true)
    expect(hub.publish('p1', 'panel', 's1', frame({ bytes: 'nope' as unknown as Uint8Array }))).toBe(false)
  })
})
