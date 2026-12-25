import { describe, expect, it } from 'vitest'
import { createPanelStateSink } from './pool.js'
import { PLUGIN_PANEL_STATE_BURST, PLUGIN_PANEL_STATE_MAX_BYTES } from '../../../shared/app-plugins/panel-state.js'

describe('createPanelStateSink', () => {
  it('accepts declared panels, assigns per-panel/session revisions, and echoes state', () => {
    const emitted: Array<[string, string, string, number, unknown]> = []
    const sink = createPanelStateSink('plugin.a', ['panel'], (...args) => emitted.push(args))
    sink.publish('panel', 's1', { n: 1 })
    sink.publish('plugin.a.panel', 's1', { n: 2 })
    sink.publish('panel', 's2', { n: 3 })
    expect(emitted).toEqual([
      ['plugin.a', 'panel', 's1', 1, { n: 1 }],
      ['plugin.a', 'panel', 's1', 2, { n: 2 }],
      ['plugin.a', 'panel', 's2', 1, { n: 3 }],
    ])
  })

  it('drops undeclared panels, empty sessions, non-objects, and oversize payloads', () => {
    const emitted: unknown[] = []
    const sink = createPanelStateSink('plugin.a', ['panel'], (...args) => emitted.push(args))
    sink.publish('other', 's1', { n: 1 })
    sink.publish('panel', '', { n: 1 })
    sink.publish('panel', 's1', null)
    sink.publish('panel', 's1', [1, 2])
    sink.publish('panel', 's1', { blob: 'x'.repeat(PLUGIN_PANEL_STATE_MAX_BYTES) })
    expect(emitted).toEqual([])
  })

  it('bounds bursts', () => {
    const emitted: unknown[] = []
    const sink = createPanelStateSink('plugin.a', ['panel'], (...args) => emitted.push(args))
    for (let i = 0; i < 60; i += 1) sink.publish('panel', 's1', { i })
    expect(emitted.length).toBe(PLUGIN_PANEL_STATE_BURST)
  })
})
