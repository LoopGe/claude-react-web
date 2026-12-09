import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { EngineBase } from '../vendor/perfetto/engine.js'
import { WasmTraceEngine } from '../src/engine/wasm.js'

const fixture = resolve(__dirname, 'fixtures/tiny.json')

describe('WasmTraceEngine', () => {
  it('parses a JSON trace, summarizes it, and queries slices', async () => {
    const engine = new WasmTraceEngine('engine-test')
    try {
      const summary = await engine.open(fixture)
      expect(summary.processCount).toBeGreaterThanOrEqual(1)
      expect(summary.threadCount).toBeGreaterThanOrEqual(1)
      expect(summary.durationNs).toBeGreaterThan(0)
      expect(summary.platform).toBe('unknown')

      const result = await engine.query('select ts, dur, name from slice order by ts', {
        limit: 100,
        timeoutMs: 30_000,
      })
      expect(result.columns).toEqual(['ts', 'dur', 'name'])
      expect(result.rowCount).toBe(3)
      expect(result.truncated).toBe(false)
      expect(result.rows.map((row) => row.name)).toEqual(['Alpha', 'Beta', 'Gamma'])
    } finally {
      engine.dispose()
    }
  }, 60_000)

  it('caps rows at the requested limit and marks the result truncated', async () => {
    const engine = new WasmTraceEngine('engine-test-limit')
    try {
      await engine.open(fixture)
      const result = await engine.query('select name from slice order by ts', { limit: 2, timeoutMs: 30_000 })
      expect(result.rows).toHaveLength(2)
      expect(result.rowCount).toBe(2)
      expect(result.truncated).toBe(true)
    } finally {
      engine.dispose()
    }
  }, 60_000)

  it('streams the file in chunks under the engine RPC frame limit', async () => {
    const parse = vi.spyOn(EngineBase.prototype, 'parse')
    const engine = new WasmTraceEngine('engine-test-chunks', { chunkBytes: 100 })
    try {
      await engine.open(fixture)
      expect(parse.mock.calls.length).toBeGreaterThan(1)
      const result = await engine.query('select count(*) as n from slice', { limit: 1, timeoutMs: 30_000 })
      expect(result.rows[0]?.n).toBe('3')
    } finally {
      engine.dispose()
      parse.mockRestore()
    }
  }, 60_000)
})