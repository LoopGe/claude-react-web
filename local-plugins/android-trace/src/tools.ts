// The agent-facing M1 tool surface. Every tool is read-only; failures come
// back as MCP `isError` results (never thrown), and every call lands in the
// session's activity log for the panel.

import {
  fail,
  ok,
  type CallToolResult,
  type PluginToolContext,
  type PluginToolDefinition,
} from '@claude-react-web/plugin-api'
import type { TraceService } from './trace-service.js'

type DefineTool = <Input extends Record<string, unknown>>(
  def: PluginToolDefinition<Input>,
) => PluginToolDefinition<Input>

const ARGS_SUMMARY_MAX = 200

function summarize(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (!text) return ''
  return text.length > ARGS_SUMMARY_MAX ? `${text.slice(0, ARGS_SUMMARY_MAX)}…` : text
}

export function buildTraceTools(
  z: typeof import('zod'),
  defineTool: DefineTool,
  service: TraceService,
): PluginToolDefinition[] {
  const readOnly = { readOnlyHint: true } as const

  /** Run one tool body with uniform activity logging + error mapping. */
  async function run(
    ctx: PluginToolContext,
    tool: string,
    argsSummary: string,
    traceId: string | undefined,
    body: () => Promise<unknown>,
  ): Promise<CallToolResult> {
    const started = Date.now()
    try {
      const value = await body()
      service.recordActivity(ctx.sessionId, {
        tool,
        argsSummary,
        durationMs: Date.now() - started,
        ok: true,
        resultSummary: summarize(value),
        traceId,
        ts: Date.now(),
      })
      return ok(value)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      service.recordActivity(ctx.sessionId, {
        tool,
        argsSummary,
        durationMs: Date.now() - started,
        ok: false,
        resultSummary: summarize(message),
        traceId,
        ts: Date.now(),
      })
      return fail(message)
    }
  }

  const traceIdArg = z.string().optional().describe('trace id from trace_open; omit for the session active trace')

  return [
    defineTool({
      name: 'trace_open',
      description:
        'Open a Perfetto/Android trace for analysis. The path is relative to the session cwd and must stay inside it. ' +
        'Call this first; it returns a trace_id, a summary, and which data sources are present. ' +
        'Missing data sources are reported as available:false, never as silent zero rows.',
      input: {
        path: z.string().describe('trace path relative to the session cwd (no absolute paths, no ..)'),
      },
      annotations: readOnly,
      handler: async (args: { path: string }, ctx) =>
        run(ctx, 'trace_open', summarize(args), undefined, async () => {
          if (!ctx.cwd) throw new Error('session has no cwd; trace paths are resolved against it')
          return service.open(ctx.sessionId, ctx.cwd, args.path)
        }),
    }),

    defineTool({
      name: 'trace_summary',
      description:
        'Show platform, duration, process/thread counts, and the Android build fingerprint for an opened trace. ' +
        'trace_id may be omitted to use the session active trace.',
      input: { trace_id: traceIdArg },
      annotations: readOnly,
      handler: async (args: { trace_id?: string }, ctx) =>
        run(ctx, 'trace_summary', summarize(args), args.trace_id, async () =>
          service.summary(ctx.sessionId, args.trace_id),
        ),
    }),

    defineTool({
      name: 'trace_data_sources',
      description:
        'Report whether startup, frame/jank, binder, and GC/heap data sources are present in an opened trace, ' +
        'with row counts. Unavailable sources carry a reason. trace_id may be omitted for the session active trace.',
      input: { trace_id: traceIdArg },
      annotations: readOnly,
      handler: async (args: { trace_id?: string }, ctx) =>
        run(ctx, 'trace_data_sources', summarize(args), args.trace_id, async () =>
          service.dataSources(ctx.sessionId, args.trace_id),
        ),
    }),

    defineTool({
      name: 'trace_sql',
      description:
        'Run a PerfettoSQL query against an opened trace. Prefer aggregate queries. ' +
        'Query text is capped at 20,000 characters, rows at 5,000, and the query times out after 30 seconds ' +
        '(a timeout disposes the trace; call trace_open again). trace_id may be omitted for the session active trace.',
      input: {
        sql: z.string().min(1).max(20_000).describe('PerfettoSQL query'),
        limit: z.number().int().min(1).max(5_000).optional().describe('row cap (default 5,000)'),
        trace_id: traceIdArg,
      },
      annotations: readOnly,
      handler: async (args: { sql: string; limit?: number; trace_id?: string }, ctx) =>
        run(ctx, 'trace_sql', summarize(args), args.trace_id, async () =>
          service.sql(ctx.sessionId, { sql: args.sql, limit: args.limit, traceId: args.trace_id }),
        ),
    }),
  ]
}