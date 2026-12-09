import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NativeTraceEngine, nativeShellAvailable } from '../src/engine/native.js'

const fixture = resolve(__dirname, 'fixtures/tiny.json')

describe.skipIf(!nativeShellAvailable())('NativeTraceEngine', () => {
  it('parses a trace, summarizes it, and queries slices', async () => {
    const engine = new NativeTraceEngine('native-engine-test')
    try {
      const summary = await engine.open(fixture)
      expect(summary.processCount).toBeGreaterThanOrEqual(1)
      expect(summary.durationNs).toBeGreaterThan(0)

      const result = await engine.query('select name from slice order by ts', { limit: 10, timeoutMs: 30_000 })
      expect(result.columns).toEqual(['name'])
      expect(result.rows.map((row) => row.name)).toEqual(['Alpha', 'Beta', 'Gamma'])
      expect(result.truncated).toBe(false)
    } finally {
      engine.dispose()
    }
  }, 60_000)

  it('marks a capped result as truncated', async () => {
    const engine = new NativeTraceEngine('native-engine-trunc')
    try {
      await engine.open(fixture)
      const result = await engine.query('select name from slice order by ts', { limit: 2, timeoutMs: 30_000 })
      expect(result.rows).toHaveLength(2)
      expect(result.truncated).toBe(true)
    } finally {
      engine.dispose()
    }
  }, 60_000)
})