import { copyFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PluginCommandContext, PluginCommandHandler, PluginCommandResult, PluginCtx } from '@claude-react-web/plugin-api'
import { TraceService } from '../src/trace-service.js'
import { registerTraceRpc } from '../src/rpc.js'

const fixture = resolve(__dirname, 'fixtures/tiny.json')

describe('trace rpc command', () => {
  let root: string
  let cwd: string
  let service: TraceService
  let handler: PluginCommandHandler

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'trace-rpc-'))
    cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })
    copyFileSync(fixture, join(cwd, 'tiny.json'))
    service = new TraceService()
    const ctx = {
      commands: {
        register: (id: string, h: PluginCommandHandler) => {
          if (id !== 'rpc') throw new Error(`unexpected command ${id}`)
          handler = h
        },
      },
    } as unknown as PluginCtx
    registerTraceRpc(ctx, service)
  })

  afterEach(() => {
    service.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  const call = async (op: string, params?: unknown, override: Partial<PluginCommandContext> = {}) => {
    const context = {
      invocationId: 'inv-1',
      commandId: 'dev.example.android-trace.rpc',
      invokedAt: Date.now(),
      source: 'session',
      sessionId: 'sess-1',
      session: { provider: 'native', cwd },
      op,
      params,
      ...override,
    } as unknown as PluginCommandContext
    return handler(context, { signal: new AbortController().signal })
  }

  const data = (result: PluginCommandResult) => {
    expect(result.type).toBe('notification')
    if (result.type !== 'notification') throw new Error('not a notification')
    expect(result.content?.kind).toBe('text')
    if (result.content?.kind !== 'text') throw new Error('not text')
    return JSON.parse(result.content.text)
  }

  it('dispatches the full panel op chain', async () => {
    const opened = data(await call('open', { path: 'tiny.json' }))
    expect(opened.trace_id).toMatch(/^trace_/)

    const status = data(await call('status'))
    expect(status).toMatchObject({ session_id: 'sess-1', active_trace_id: opened.trace_id, loaded: 1 })

    expect(data(await call('list')).traces.map((t: { trace_id: string }) => t.trace_id)).toEqual([opened.trace_id])
    expect(data(await call('summary', { traceId: opened.trace_id })).summary.processCount).toBeGreaterThanOrEqual(1)
    expect(data(await call('dataSources')).data_sources.startup.available).toBe(false)

    const sql = data(await call('sql', { sql: 'select name from slice order by ts', limit: 1 }))
    expect(sql.rows).toHaveLength(1)
    expect(sql.row_count).toBe(1)

    expect(data(await call('activity'))).toEqual([])
    expect(data(await call('close'))).toEqual({ ok: true, closed: opened.trace_id })
    expect(data(await call('status')).active_trace_id).toBeNull()
  }, 60_000)

  it('rejects an unknown op', async () => {
    await expect(call('nope')).rejects.toThrow(/unknown rpc op/)
  })

  it('rejects a non-session context', async () => {
    await expect(call('status', undefined, { source: 'global' } as Partial<PluginCommandContext>)).rejects.toThrow(
      /session context/,
    )
  })

  it('rejects open without a path', async () => {
    await expect(call('open', {})).rejects.toThrow(/path is required/)
  })
})