// Unit tests for the frame bridge's App Plugin binary panel-media channel.
//
// Drives SessionConnection directly against an in-memory FrameSink (with an
// optional binary path) and the real AppPluginMediaHub wired through an
// AppPluginBroadcaster double — the same shape AppPluginManager exposes.

import { describe, expect, it, vi } from 'vitest'
import { SessionConnection, type FrameSink } from './frame-bridge.js'
import type { AppPluginBroadcaster } from './app-plugins/event-bus.js'
import { AppPluginMediaHub } from './app-plugins/media-hub.js'
import {
  decodePluginPanelMediaFrame,
  type PluginPanelMediaFrameInput,
} from '../shared/app-plugins/media.js'
import type { SessionBroadcaster } from './session-types.js'
import type { WsClientFrame, WsServerFrame } from './ws-protocol.js'

const smStub = {} as unknown as SessionBroadcaster

class MediaSink implements FrameSink {
  frames: WsServerFrame[] = []
  binaries: Uint8Array[] = []
  dropBinary = false
  closed = false
  send(frame: WsServerFrame): void {
    if (!this.closed) this.frames.push(frame)
  }
  sendRaw(data: string): void {
    if (!this.closed) this.frames.push(JSON.parse(data) as WsServerFrame)
  }
  sendBinary(data: Uint8Array): boolean {
    if (this.closed || this.dropBinary) return false
    this.binaries.push(data)
    return true
  }
  close(): void {
    this.closed = true
  }
  errors(): string[] {
    return this.frames.filter((f) => f.kind === 'error').map((f) => (f as { message: string }).message)
  }
}

/** A FrameSink double predating the binary path (no sendBinary). */
class LegacySink implements FrameSink {
  frames: WsServerFrame[] = []
  send(frame: WsServerFrame): void { this.frames.push(frame) }
  sendRaw(data: string): void { this.frames.push(JSON.parse(data) as WsServerFrame) }
  close(): void {}
}

function broadcaster(hub: AppPluginMediaHub | null): AppPluginBroadcaster {
  const base: AppPluginBroadcaster = {
    subscribeAppPlugins: () => ({
      iterable: (async function* () {})(),
      snapshot: [],
      unsubscribe: () => {},
    }),
  }
  if (!hub) return base
  return {
    ...base,
    subscribePanelMedia: (pluginId, panelId, sessionId, send) => hub.subscribe(pluginId, panelId, sessionId, send),
  }
}

function frame(overrides: Partial<PluginPanelMediaFrameInput> = {}): PluginPanelMediaFrameInput {
  return {
    streamId: 'screen',
    seq: 1,
    mimeType: 'image/jpeg',
    width: 320,
    height: 200,
    capturedAt: 1234,
    bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    ...overrides,
  }
}

const subscribe = (pluginId = 'p1', panelId = 'viewer', sessionId = 's1'): WsClientFrame => ({
  kind: 'app-plugin-media-subscribe',
  pluginId,
  panelId,
  sessionId,
})
const unsubscribe = (pluginId = 'p1', panelId = 'viewer', sessionId = 's1'): WsClientFrame => ({
  kind: 'app-plugin-media-unsubscribe',
  pluginId,
  panelId,
  sessionId,
})

function setup(hub = new AppPluginMediaHub()) {
  const sink = new MediaSink()
  const plugins = broadcaster(hub)
  const conn = new SessionConnection({ sm: smStub, appPlugins: plugins }, sink)
  return { hub, sink, plugins, conn }
}

describe('SessionConnection — app-plugin panel media channel', () => {
  it('fans published frames to a subscribed connection as encoded binary envelopes', () => {
    const { hub, sink, conn } = setup()
    conn.handleClientFrame(subscribe())

    expect(hub.publish('p1', 'viewer', 's1', frame())).toBe(true)
    expect(sink.binaries).toHaveLength(1)
    const decoded = decodePluginPanelMediaFrame(sink.binaries[0]!)
    expect(decoded).not.toBeNull()
    expect(decoded!.header).toMatchObject({
      pluginId: 'p1',
      panelId: 'viewer',
      sessionId: 's1',
      streamId: 'screen',
      seq: 1,
      mimeType: 'image/jpeg',
      width: 320,
      height: 200,
      capturedAt: 1234,
      byteLength: 4,
    })
    expect(Array.from(decoded!.bytes)).toEqual([0xff, 0xd8, 0xff, 0xd9])

    // A different key does not reach this connection.
    conn.handleClientFrame(subscribe('p2', 'viewer', 's1'))
    expect(hub.publish('p1', 'viewer', 's1', frame({ seq: 2 }))).toBe(true)
    expect(hub.publish('p2', 'viewer', 's1', frame({ seq: 3 }))).toBe(true)
    expect(sink.binaries).toHaveLength(3)
  })

  it('accepts the subscribe/unsubscribe frames as JSON strings too', () => {
    const { hub, sink, conn } = setup()
    conn.handleClientFrame(JSON.stringify(subscribe()))
    expect(hub.publish('p1', 'viewer', 's1', frame())).toBe(true)
    expect(sink.binaries).toHaveLength(1)
    conn.handleClientFrame(JSON.stringify(unsubscribe()))
    expect(hub.publish('p1', 'viewer', 's1', frame())).toBe(false)
  })

  it('unsubscribe stops delivery without closing the connection', () => {
    const { hub, sink, conn } = setup()
    conn.handleClientFrame(subscribe())
    expect(hub.publish('p1', 'viewer', 's1', frame())).toBe(true)
    conn.handleClientFrame(unsubscribe())
    expect(hub.publish('p1', 'viewer', 's1', frame({ seq: 2 }))).toBe(false)
    expect(sink.binaries).toHaveLength(1)
    // Safe when not subscribed.
    conn.handleClientFrame(unsubscribe())
    expect(sink.errors()).toEqual([])
  })

  it('reports panel media unavailable when the broadcaster lacks subscribePanelMedia', () => {
    const sink = new MediaSink()
    const conn = new SessionConnection({ sm: smStub, appPlugins: broadcaster(null) }, sink)
    conn.handleClientFrame(subscribe())
    expect(sink.errors()).toEqual(['panel media unavailable'])

    // Construction without any appPlugins double also stays fine.
    const bare = new MediaSink()
    const bareConn = new SessionConnection({ sm: smStub }, bare)
    bareConn.handleClientFrame(subscribe())
    expect(bare.errors()).toEqual(['panel media unavailable'])
  })

  it('rejects malformed subscribe frames', () => {
    const { sink, conn } = setup()
    conn.handleClientFrame({ kind: 'app-plugin-media-subscribe', pluginId: '', panelId: 'viewer', sessionId: 's1' })
    conn.handleClientFrame({ kind: 'app-plugin-media-subscribe', pluginId: 'p1', panelId: '', sessionId: 's1' })
    conn.handleClientFrame({ kind: 'app-plugin-media-subscribe', pluginId: 'p1', panelId: 'viewer' } as unknown as WsClientFrame)
    expect(sink.errors()).toHaveLength(3)
    expect(sink.errors()[0]).toContain('pluginId/panelId/sessionId required')
  })

  it('caps active subscriptions at 8 per connection; a duplicate key replaces without counting twice', () => {
    const { hub, sink, conn } = setup()
    for (let i = 0; i < 8; i += 1) conn.handleClientFrame(subscribe('p1', `panel-${i}`, 's1'))
    expect(sink.errors()).toEqual([])

    // 9th distinct key is refused with an error frame.
    conn.handleClientFrame(subscribe('p1', 'panel-8', 's1'))
    expect(sink.errors()).toEqual(['panel media subscription limit reached'])
    expect(hub.publish('p1', 'panel-8', 's1', frame())).toBe(false)

    // Re-subscribing an existing key at the cap replaces the previous callback
    // (still 8 active; no error) and delivers exactly one frame.
    conn.handleClientFrame(subscribe('p1', 'panel-0', 's1'))
    expect(sink.errors()).toHaveLength(1)
    expect(hub.publish('p1', 'panel-0', 's1', frame())).toBe(true)
    expect(sink.binaries).toHaveLength(1)
  })

  it('unsubscribing frees a slot under the cap', () => {
    const { hub, conn } = setup()
    for (let i = 0; i < 8; i += 1) conn.handleClientFrame(subscribe('p1', `panel-${i}`, 's1'))
    conn.handleClientFrame(unsubscribe('p1', 'panel-0', 's1'))
    conn.handleClientFrame(subscribe('p1', 'panel-8', 's1'))
    expect(hub.publish('p1', 'panel-8', 's1', frame())).toBe(true)
    expect(hub.publish('p1', 'panel-0', 's1', frame())).toBe(false)
  })

  it('cleans up every media subscription on connection close', () => {
    const hub = new AppPluginMediaHub()
    const subscribeSpy = vi.spyOn(hub, 'subscribe')
    const { sink, conn } = setup(hub)
    conn.handleClientFrame(subscribe('p1', 'a', 's1'))
    conn.handleClientFrame(subscribe('p1', 'b', 's1'))
    expect(subscribeSpy).toHaveBeenCalledTimes(2)
    expect(hub.publish('p1', 'a', 's1', frame())).toBe(true)

    conn.close()
    expect(hub.publish('p1', 'a', 's1', frame())).toBe(false)
    expect(hub.publish('p1', 'b', 's1', frame())).toBe(false)
    expect(sink.binaries).toHaveLength(1)
  })

  it('treats a backpressured sendBinary drop as still watched (publish returns true)', () => {
    const { hub, sink, conn } = setup()
    conn.handleClientFrame(subscribe())
    sink.dropBinary = true
    expect(hub.publish('p1', 'viewer', 's1', frame())).toBe(true)
    expect(sink.binaries).toHaveLength(0)
  })

  it('keeps working with a legacy sink that has no sendBinary', () => {
    const hub = new AppPluginMediaHub()
    const sink = new LegacySink()
    const conn = new SessionConnection({ sm: smStub, appPlugins: broadcaster(hub) }, sink)
    conn.handleClientFrame(subscribe())
    // The subscriber is present, so the plugin service sees a watcher; the
    // frame itself cannot be delivered by this sink and is dropped safely.
    expect(hub.publish('p1', 'viewer', 's1', frame())).toBe(true)
    conn.close()
    expect(hub.publish('p1', 'viewer', 's1', frame())).toBe(false)
  })
})
