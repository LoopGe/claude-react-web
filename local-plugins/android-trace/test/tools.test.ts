import { copyFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as z from 'zod'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallToolResult, PluginToolContext, PluginToolDefinition } from '@claude-react-web/plugin-api'
import { TraceService } from '../src/trace-service.js'
import { buildTraceTools } from '../src/tools.js'

const fixture = resolve(__dirname, 'fixtures/tiny.json')

describe('trace tools', () => {
  let root: string
  let cwd: string
  let service: TraceService
  let tools: Map<string, PluginToolDefinition>

  const ctx = () => ({ sessionId: 'sess-1', cwd }) as unknown as PluginToolContext
  const call = async (name: string, args: Record<string, unknown>, context = ctx()) => {
    const tool = tools.get(name)
    if (!tool) throw new Error(`missing tool ${name}`)
    return tool.handler(args, context)
  }
  const textOf = (result: CallToolResult): string => {
    const block = result.content[0]
    if (!block || block.type !== 'text') throw new Error('expected a text content block')
    return block.text
  }
  const payload = (result: CallToolResult) => JSON.parse(textOf(result))

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'trace-tools-'))
    cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })
    copyFileSync(fixture, join(cwd, 'tiny.json'))
    service = new TraceService()
    tools = new Map(buildTraceTools(z, (def) => def, service).map((tool) => [tool.name, tool]))
  })

  afterEach(() => {
    service.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('registers the four read-only tools', () => {
    expect([...tools.keys()].sort()).toEqual(['trace_data_sources', 'trace_open', 'trace_sql', 'trace_summary'])
    for (const tool of tools.values()) expect(tool.annotations?.readOnlyHint).toBe(true)
  })

  it('opens, summarizes, reports data sources, queries, and records activity', async () => {
    const opened = payload(await call('trace_open', { path: 'tiny.json' }))
    expect(opened.trace_id).toMatch(/^trace_/)
    expect(opened.summary.processCount).toBeGreaterThanOrEqual(1)
    expect(opened.data_sources.frames.available).toBe(false)

    const summary = payload(await call('trace_summary', {}))
    expect(summary.trace_id).toBe(opened.trace_id)

    const sources = payload(await call('trace_data_sources', { trace_id: opened.trace_id }))
    expect(sources.data_sources.gc.available).toBe(false)

    const sql = payload(await call('trace_sql', { sql: 'select name from slice order by ts', limit: 1 }))
    expect(sql.rows).toHaveLength(1)
    expect(sql.truncated).toBe(true)

    const activity = service.activity('sess-1')
    expect(activity.map((entry) => entry.tool)).toEqual([
      'trace_open',
      'trace_summary',
      'trace_data_sources',
      'trace_sql',
    ])
    expect(activity.every((entry) => entry.ok)).toBe(true)
  }, 60_000)

  it('returns an isError result for a path escape and records the failure', async () => {
    const result = await call('trace_open', { path: '../outside.json' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/relative to the session cwd/)
    expect(service.activity('sess-1')[0]).toMatchObject({ tool: 'trace_open', ok: false })
  })

  it('returns an isError result when the session has no cwd', async () => {
    const result = await call('trace_open', { path: 'tiny.json' }, { sessionId: 'sess-1', cwd: null } as unknown as PluginToolContext)
    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/no cwd/)
  })

  it('rejects a SQL string over 20,000 characters before querying', async () => {
    const result = await call('trace_sql', { sql: 'x'.repeat(20_001) })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/20000 characters/)
  })
})