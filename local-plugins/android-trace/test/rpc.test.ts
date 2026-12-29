import { copyFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PluginCtx, RpcCallContext } from '@claude-react-web/plugin-api'
import { RpcHandlerError, type RpcContract } from '@claude-react-web/plugin-api/rpc'
import { validateRpcSchema } from '../../../shared/app-plugins/rpc.js'
import { TraceService } from '../src/trace-service.js'
import { registerTraceRpc } from '../src/rpc.js'

const fixture = resolve(__dirname, 'fixtures/tiny.json')

type Handler = (input: unknown, call: RpcCallContext) => unknown | Promise<unknown>

describe('trace typed RPC contract', () => {
  let root: string
  let cwd: string
  let service: TraceService
  let contract: RpcContract
  let handlers: Record<string, Handler>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'trace-rpc-'))
    cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })
    copyFileSync(fixture, join(cwd, 'tiny.json'))
    service = new TraceService()
    const ctx = {
      rpc: {
        register: (c: RpcContract, h: Record<string, Handler>) => {
          contract = c
          handlers = h
          return { dispose() {}, events: { emit() {} } }
        },
      },
    } as unknown as Pick<PluginCtx, 'rpc'>
    registerTraceRpc(ctx, service)
  })

  afterEach(() => {
    service.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  const call = async (
    op: string,
    params?: unknown,
    options: { sessionId?: string | undefined } = {},
  ): Promise<unknown> => {
    const def = contract.methods[op]
    const handler = handlers[op]
    if (!def || !handler) throw new Error(`unknown rpc op '${op}'`)
    const check = await validateRpcSchema(def.input, params)
    if (!check.ok) throw new Error(check.issues.join('; '))
    const sessionId = 'sessionId' in options ? options.sessionId : 'sess-1'
    const context: RpcCallContext = {
      invocationId: 'inv-1',
      pluginId: 'dev.example.android-trace',
      rpcId: contract.id,
      method: op,
      ...(sessionId === undefined
        ? {}
        : { sessionId, session: { provider: 'native', cwd } }),
      signal: new AbortController().signal,
      error: (type, message, data) => new RpcHandlerError(type, message, data),
    }
    const output = await handler(check.value, context)
    const outCheck = await validateRpcSchema(def.output, output)
    if (!outCheck.ok) throw new Error(`invalid output: ${outCheck.issues.join('; ')}`)
    return outCheck.value
  }

  it('dispatches the full panel method chain', async () => {
    const opened = (await call('open', { path: 'tiny.json' })) as { trace_id: string }
    expect(opened.trace_id).toMatch(/^trace_/)

    const status = (await call('status')) as Record<string, unknown>
    expect(status).toMatchObject({ session_id: 'sess-1', active_trace_id: opened.trace_id, loaded: 1 })

    const list = (await call('list')) as { traces: Array<{ trace_id: string }> }
    expect(list.traces.map((t) => t.trace_id)).toEqual([opened.trace_id])
    const summary = (await call('summary', { traceId: opened.trace_id })) as { summary: { processCount: number } }
    expect(summary.summary.processCount).toBeGreaterThanOrEqual(1)
    const sources = (await call('dataSources', {})) as { data_sources: { startup: { available: boolean } } }
    expect(sources.data_sources.startup.available).toBe(false)

    const sql = (await call('sql', { sql: 'select name from slice order by ts', limit: 1 })) as {
      rows: unknown[]
      row_count: number
    }
    expect(sql.rows).toHaveLength(1)
    expect(sql.row_count).toBe(1)

    expect(await call('activity')).toEqual([])
    expect(await call('close', {})).toEqual({ ok: true, closed: opened.trace_id })
    expect((await call('status')) as Record<string, unknown>).toMatchObject({ active_trace_id: null })
  }, 60_000)

  it('rejects an unknown op', async () => {
    await expect(call('nope')).rejects.toThrow(/unknown rpc op/)
  })

  it('rejects a call without a session context', async () => {
    await expect(call('status', undefined, { sessionId: undefined })).rejects.toThrow(/session context/)
  })

  it('rejects open without a path', async () => {
    await expect(call('open', {})).rejects.toThrow(/path is required/)
  })
})
