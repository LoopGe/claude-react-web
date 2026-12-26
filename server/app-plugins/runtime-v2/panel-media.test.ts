import { describe, expect, it, vi } from 'vitest'
import { createPanelMediaSink } from './pool.js'
import {
  PLUGIN_PANEL_MEDIA_MAX_BYTES,
  type PluginPanelMediaFrameInput,
} from '../../../shared/app-plugins/media.js'

function frame(overrides: Partial<PluginPanelMediaFrameInput> = {}): PluginPanelMediaFrameInput {
  return {
    streamId: 'screen',
    seq: 0,
    mimeType: 'image/jpeg',
    width: 640,
    height: 480,
    capturedAt: 1_700_000_000_000,
    bytes: new Uint8Array([1, 2, 3, 4]),
    ...overrides,
  }
}

function setup(opts?: Parameters<typeof createPanelMediaSink>[3]) {
  const emitted: Array<[string, string, string, PluginPanelMediaFrameInput]> = []
  let watched = true
  const emit = vi.fn((pluginId: string, panelId: string, sessionId: string, f: PluginPanelMediaFrameInput) => {
    emitted.push([pluginId, panelId, sessionId, f])
    return watched
  })
  const sink = createPanelMediaSink('plugin.a', ['panel', 'second'], emit, opts)
  return {
    sink,
    emit,
    emitted,
    setWatched: (next: boolean) => { watched = next },
  }
}

describe('createPanelMediaSink', () => {
  it('accepts declared panels (local or qualified), normalizes the panel id, and echoes the frame', () => {
    const { sink, emitted } = setup()
    const f1 = frame({ seq: 1 })
    const f2 = frame({ seq: 2 })
    expect(sink.publish('panel', 's1', f1)).toBe(true)
    expect(sink.publish('plugin.a.panel', 's1', f2)).toBe(true)
    expect(sink.publish('second', 's1', f1)).toBe(true)
    expect(emitted).toEqual([
      ['plugin.a', 'panel', 's1', f1],
      ['plugin.a', 'panel', 's1', f2],
      ['plugin.a', 'second', 's1', f1],
    ])
  })

  it('returns true iff at least one viewer is subscribed (emit result), never throws', () => {
    const { sink, setWatched } = setup()
    expect(sink.publish('panel', 's1', frame())).toBe(true)
    setWatched(false)
    expect(sink.publish('panel', 's1', frame({ seq: 1 }))).toBe(false)
  })

  it('returns false when emit throws', () => {
    const sink = createPanelMediaSink('plugin.a', ['panel'], () => {
      throw new Error('hub exploded')
    })
    expect(sink.publish('panel', 's1', frame())).toBe(false)
  })

  it('drops undeclared panels, empty ids, and malformed frames with false', () => {
    const { sink, emit } = setup()
    expect(sink.publish('other', 's1', frame())).toBe(false)
    expect(sink.publish('', 's1', frame())).toBe(false)
    expect(sink.publish('panel', '', frame())).toBe(false)
    expect(sink.publish('panel', 's1', null as unknown as PluginPanelMediaFrameInput)).toBe(false)
    expect(sink.publish('panel', 's1', frame({ streamId: '' }))).toBe(false)
    expect(sink.publish('panel', 's1', frame({ streamId: 'x'.repeat(129) }))).toBe(false)
    expect(sink.publish('panel', 's1', frame({ seq: -1 }))).toBe(false)
    expect(sink.publish('panel', 's1', frame({ seq: 1.5 }))).toBe(false)
    expect(sink.publish('panel', 's1', frame({ mimeType: 'image/png' as never }))).toBe(false)
    expect(sink.publish('panel', 's1', frame({ width: 0 }))).toBe(false)
    expect(sink.publish('panel', 's1', frame({ height: 16385 }))).toBe(false)
    expect(sink.publish('panel', 's1', frame({ capturedAt: Number.NaN }))).toBe(false)
    expect(sink.publish('panel', 's1', frame({ bytes: new Uint8Array(0) }))).toBe(false)
    expect(sink.publish('panel', 's1', frame({ bytes: 'nope' as unknown as Uint8Array }))).toBe(false)
    expect(emit).not.toHaveBeenCalled()
  })

  it('caps payload bytes at 256 KiB inclusive', () => {
    const { sink, emitted } = setup()
    const exact = new Uint8Array(PLUGIN_PANEL_MEDIA_MAX_BYTES)
    expect(sink.publish('panel', 's1', frame({ bytes: exact }))).toBe(true)
    expect(emitted).toHaveLength(1)
    expect(sink.publish('panel', 's1', frame({ seq: 1, bytes: new Uint8Array(PLUGIN_PANEL_MEDIA_MAX_BYTES + 1) }))).toBe(false)
    expect(emitted).toHaveLength(1)
  })

  it('enforces the fps budget (<= 12 frames in any 1000 ms window) per panel+session', () => {
    let now = 1_000
    const { sink, emit } = setup({ now: () => now })
    for (let i = 0; i < 12; i += 1) {
      expect(sink.publish('panel', 's1', frame({ seq: i }))).toBe(true)
    }
    expect(sink.publish('panel', 's1', frame({ seq: 12 }))).toBe(false)
    expect(emit).toHaveBeenCalledTimes(12)

    // A different panel/session has its own budget.
    expect(sink.publish('panel', 's2', frame({ seq: 0 }))).toBe(true)
    expect(sink.publish('second', 's1', frame({ seq: 0 }))).toBe(true)

    // Window slides: once the whole burst is older than 1000 ms, the budget is
    // fresh again (12 accepted, the 13th in the new window refused).
    now += 1000
    for (let i = 0; i < 12; i += 1) {
      expect(sink.publish('panel', 's1', frame({ seq: 13 + i }))).toBe(true)
    }
    expect(sink.publish('panel', 's1', frame({ seq: 25 }))).toBe(false)
    expect(emit).toHaveBeenCalledTimes(26)
  })

  it('enforces the bytes-per-second budget (<= 4 MiB in any 1000 ms window)', () => {
    // The default limits cap 12 fps * 256 KiB at 3 MiB/s, so the byte budget
    // only binds with overridden limits; exercise it directly.
    let now = 5_000
    const { sink, emit } = setup({ now: () => now, maxFps: 100, maxBytesPerSec: 1000 })
    expect(sink.publish('panel', 's1', frame({ bytes: new Uint8Array(600) }))).toBe(true)
    expect(sink.publish('panel', 's1', frame({ seq: 1, bytes: new Uint8Array(401) }))).toBe(false)
    // Exactly filling the budget is allowed.
    expect(sink.publish('panel', 's1', frame({ seq: 2, bytes: new Uint8Array(400) }))).toBe(true)
    expect(sink.publish('panel', 's1', frame({ seq: 3, bytes: new Uint8Array(1) }))).toBe(false)
    expect(emit).toHaveBeenCalledTimes(2)

    now += 1000
    expect(sink.publish('panel', 's1', frame({ seq: 4, bytes: new Uint8Array(1000) }))).toBe(true)
    expect(sink.publish('panel', 's1', frame({ seq: 5, bytes: new Uint8Array(1) }))).toBe(false)
  })

  it('uses the default 4 MiB/s budget with the real limits', () => {
    const { sink } = setup()
    // 12 x 256 KiB = 3 MiB fits the fps budget; the 13th is refused.
    const big = new Uint8Array(PLUGIN_PANEL_MEDIA_MAX_BYTES)
    let accepted = 0
    for (let i = 0; i < 20; i += 1) {
      if (sink.publish('panel', 's1', frame({ seq: i, bytes: big }))) accepted += 1
    }
    expect(accepted).toBe(12)
  })
})
