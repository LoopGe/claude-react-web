import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nativeShellAvailable } from '../src/engine/native.js'
import { WasmTraceEngine } from '../src/engine/wasm.js'
import { TraceService } from '../src/trace-service.js'

const fixture = resolve(__dirname, 'fixtures/tiny.json')

describe('TraceService', () => {
  let root: string
  let cwd: string
  let outside: string
  let service: TraceService

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'trace-service-'))
    cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })
    copyFileSync(fixture, join(cwd, 'tiny.json'))
    outside = join(root, 'outside.json')
    writeFileSync(outside, '{}')
    service = new TraceService()
  })

  afterEach(() => {
    service.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('opens a trace relative to the session cwd and returns summary + data sources', async () => {
    const opened = await service.open('sess-1', cwd, 'tiny.json')
    expect(opened.trace_id).toMatch(/^trace_[0-9a-f]+$/)
    expect(opened.path).toBe(join(cwd, 'tiny.json'))
    expect(opened.summary.processCount).toBeGreaterThanOrEqual(1)
    expect(opened.summary.durationNs).toBeGreaterThan(0)
    expect(opened.data_sources.startup.available).toBe(false)
    expect(opened.data_sources.startup.count).toBe(0)
  }, 60_000)

  it('resolves the active trace when trace_id is omitted and rejects unknown ids', async () => {
    const opened = await service.open('sess-1', cwd, 'tiny.json')
    const summary = service.summary('sess-1')
    expect(summary.trace_id).toBe(opened.trace_id)
    expect(summary.summary.processCount).toBe(opened.summary.processCount)

    expect(() => service.summary('sess-1', 'trace_missing')).toThrow(/unknown trace/)
    expect(() => service.summary('sess-2')).toThrow(/no active trace/)
  }, 60_000)

  it('rejects a path outside the session cwd and absolute paths', async () => {
    await expect(service.open('sess-1', cwd, '../outside.json')).rejects.toThrow(/must be relative to the session cwd/)
    await expect(service.open('sess-1', cwd, outside)).rejects.toThrow(/must be relative to the session cwd/)
  })

  it('rejects a trace larger than the configured byte cap', async () => {
    const capped = new TraceService({ maxTraceBytes: 100 })
    try {
      await expect(capped.open('sess-1', cwd, 'tiny.json')).rejects.toThrow(/exceeds 100 bytes/)
    } finally {
      capped.dispose()
    }
  })

  it('caps SQL length and row count', async () => {
    const opened = await service.open('sess-1', cwd, 'tiny.json')
    await expect(
      service.sql('sess-1', { sql: `select ${'1+'.repeat(10_050)}1` }),
    ).rejects.toThrow(/20000 characters/)

    const result = await service.sql('sess-1', {
      sql: 'select name from slice order by ts',
      limit: 2,
      traceId: opened.trace_id,
    })
    expect(result.rows).toHaveLength(2)
    expect(result.row_count).toBe(2)
    expect(result.truncated).toBe(true)
  }, 60_000)

  it('evicts the previous trace when a session opens a new one', async () => {
    const dispose = vi.spyOn(WasmTraceEngine.prototype, 'dispose')
    try {
      const first = await service.open('sess-1', cwd, 'tiny.json')
      const second = await service.open('sess-1', cwd, 'tiny.json')
      expect(second.trace_id).not.toBe(first.trace_id)
      expect(() => service.summary('sess-1', first.trace_id)).toThrow(/unknown trace/)
      expect(service.summary('sess-1').trace_id).toBe(second.trace_id)
      expect(dispose).toHaveBeenCalled()
    } finally {
      dispose.mockRestore()
    }
  }, 60_000)

  it('keeps the last 100 activity entries per session', () => {
    for (let i = 0; i < 105; i++) {
      service.recordActivity('sess-1', {
        tool: 'trace_sql',
        argsSummary: `call ${i}`,
        durationMs: 1,
        ok: true,
        resultSummary: 'ok',
        ts: i,
      })
    }
    const activity = service.activity('sess-1')
    expect(activity).toHaveLength(100)
    expect(activity[0].ts).toBe(5)
    expect(activity.at(-1)?.ts).toBe(104)
  })

  it('disposes every engine on dispose', async () => {
    const opened = await service.open('sess-1', cwd, 'tiny.json')
    service.dispose()
    expect(() => service.summary('sess-1', opened.trace_id)).toThrow(/no active trace|unknown trace/)
  }, 60_000)

  it('reports status, lists the session traces, and closes them', async () => {
    expect(service.status('sess-1')).toEqual({ session_id: 'sess-1', active_trace_id: null, loaded: 0 })

    const opened = await service.open('sess-1', cwd, 'tiny.json')
    expect(service.status('sess-1')).toEqual({ session_id: 'sess-1', active_trace_id: opened.trace_id, loaded: 1 })
    expect(service.list('sess-1').traces.map((trace) => trace.trace_id)).toEqual([opened.trace_id])

    expect(service.close('sess-1')).toEqual({ ok: true, closed: opened.trace_id })
    expect(service.status('sess-1')).toEqual({ session_id: 'sess-1', active_trace_id: null, loaded: 0 })
    expect(service.list('sess-1').traces).toEqual([])
  }, 60_000)

  it.skipIf(!nativeShellAvailable())('routes large traces to the native engine', async () => {
    const native = new TraceService({ nativeThresholdBytes: 1 })
    try {
      const opened = await native.open('sess-native', cwd, 'tiny.json')
      expect(opened.summary.processCount).toBeGreaterThanOrEqual(1)
      const result = await native.sql('sess-native', {
        sql: 'select name from slice order by ts',
        traceId: opened.trace_id,
      })
      expect(result.rows.map((row) => row.name)).toEqual(['Alpha', 'Beta', 'Gamma'])
    } finally {
      native.dispose()
    }
  }, 60_000)
})