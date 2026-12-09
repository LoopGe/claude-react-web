// Per-session trace registry. One active trace per session, at most four
// loaded engines globally (LRU), and at most one native engine (a native shell
// holds the trace plus its parsed tables in memory). Eviction or dispose
// closes the engine.

import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import { isPathInside, validateRelativePath } from '../../../shared/app-plugins/path-security.js'
import { NativeTraceEngine } from './engine/native.js'
import { DEFAULT_QUERY_LIMIT, type TraceEngine, type TraceSummary } from './engine/types.js'
import { WasmTraceEngine } from './engine/wasm.js'

const MAX_TOTAL_TRACES = 4
const MAX_NATIVE_TRACES = 1
const MAX_SQL_CHARS = 20_000
const MAX_ACTIVITY_ENTRIES = 100
/** Kept below the host's 30 s command envelope so the plugin's typed SQL
 *  timeout wins and the panel gets a real error instead of command-timeout. */
const SQL_TIMEOUT_MS = 20_000
/** Native shell handles real Android traces (hundreds of MB to >1 GB);
 *  the WASM engine is only used below the native threshold. */
const NATIVE_THRESHOLD_BYTES = 48 * 1024 * 1024
const DEFAULT_MAX_TRACE_BYTES = 2 * 1024 * 1024 * 1024
const IS_WINDOWS = process.platform === 'win32'

export interface TraceServiceOptions {
  /** Override the input trace-size cap (tests). */
  maxTraceBytes?: number
  /** Files at or above this size use the native shell (tests). */
  nativeThresholdBytes?: number
  shellPath?: string
  nativeStartupTimeoutMs?: number
}

export type DataSourceKey = 'startup' | 'frames' | 'binder' | 'gc'

export interface DataSourceStatus {
  available: boolean
  count: number
  reason?: string
}

export type DataSources = Record<DataSourceKey, DataSourceStatus>

export interface OpenedTrace {
  trace_id: string
  path: string
  summary: TraceSummary
  data_sources: DataSources
}

export interface TraceSummaryView {
  trace_id: string
  path: string
  summary: TraceSummary
}

export interface DataSourcesView {
  trace_id: string
  data_sources: DataSources
}

export interface TraceSqlParams {
  sql: string
  limit?: number
  traceId?: string
}

export interface SqlView {
  trace_id: string
  columns: string[]
  rows: Array<Record<string, string | number | null>>
  row_count: number
  truncated: boolean
}

export interface ActivityEntry {
  tool: string
  argsSummary: string
  durationMs: number
  ok: boolean
  resultSummary: string
  traceId?: string
  ts: number
}

export interface TraceStatusView {
  session_id: string
  active_trace_id: string | null
  loaded: number
}

export interface TraceListEntry {
  trace_id: string
  path: string
  summary: TraceSummary
}

export interface TraceListView {
  traces: TraceListEntry[]
}

export interface CloseView {
  ok: true
  closed: string
}

interface LoadedTrace {
  traceId: string
  sessionId: string
  path: string
  summary: TraceSummary
  dataSources: DataSources
  engine: TraceEngine
  lastUsed: number
}

const DATA_SOURCE_TABLES: ReadonlyArray<readonly [DataSourceKey, readonly string[]]> = [
  ['startup', ['android_startups']],
  ['frames', ['actual_frame_timeline_slice', 'frame_slice']],
  ['binder', ['android_binder_txns']],
  ['gc', ['heap_graph_object', 'android_garbage_collection_events']],
]

function countFrom(value: string | number | null | undefined): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

export class TraceService {
  private readonly traces = new Map<string, LoadedTrace>()
  private readonly active = new Map<string, string>()
  private readonly activityLog = new Map<string, ActivityEntry[]>()
  private readonly startedAt = Date.now()
  private readonly maxTraceBytes: number
  private readonly nativeThresholdBytes: number
  private readonly shellPath: string | undefined
  private readonly nativeStartupTimeoutMs: number | undefined
  private sequence = 0
  private clock = 0

  constructor(opts: TraceServiceOptions = {}) {
    this.maxTraceBytes = opts.maxTraceBytes ?? DEFAULT_MAX_TRACE_BYTES
    this.nativeThresholdBytes = opts.nativeThresholdBytes ?? NATIVE_THRESHOLD_BYTES
    this.shellPath = opts.shellPath
    this.nativeStartupTimeoutMs = opts.nativeStartupTimeoutMs
  }

  /** Resolve a session-cwd-relative path, realpath it, and enforce containment. */
  private resolvePath(cwd: string, path: string): string {
    const problem = validateRelativePath(path, { isWindows: IS_WINDOWS })
    if (problem) throw new Error(`trace path must be relative to the session cwd: ${problem}`)
    if (isAbsolute(path)) throw new Error('trace path must be relative to the session cwd (got absolute)')

    const realCwd = realpathSync(cwd)
    let realTarget: string
    try {
      realTarget = realpathSync(resolvePath(cwd, path))
    } catch {
      throw new Error(`trace file not found: ${path}`)
    }
    if (!isPathInside(realTarget, realCwd, { isWindows: IS_WINDOWS })) {
      throw new Error('trace path is outside the session cwd')
    }
    const stat = statSync(realTarget)
    if (!stat.isFile()) throw new Error(`trace path is not a file: ${path}`)
    if (stat.size > this.maxTraceBytes) {
      throw new Error(`trace file exceeds ${this.maxTraceBytes} bytes (size ${stat.size})`)
    }
    return realTarget
  }

  private nextTraceId(realPath: string): string {
    const hash = createHash('sha256')
      .update(`${realPath}\0${this.startedAt}\0${this.sequence++}`)
      .digest('hex')
      .slice(0, 12)
    return `trace_${hash}`
  }

  private async detectDataSources(engine: TraceEngine): Promise<DataSources> {
    const out = {} as DataSources
    for (const [key, tables] of DATA_SOURCE_TABLES) {
      let status: DataSourceStatus | undefined
      let empty: string | undefined
      for (const table of tables) {
        try {
          const result = await engine.query(`select count(*) as n from ${table}`, { limit: 1, timeoutMs: SQL_TIMEOUT_MS })
          const count = countFrom(result.rows[0]?.n)
          if (count > 0) {
            status = { available: true, count }
            break
          }
          // A stdlib view can exist with zero rows; that is still "no data"
          // for analysis purposes.
          empty ??= `${table} has 0 rows in this trace`
        } catch {
          // Table absent in this trace — try the next candidate.
        }
      }
      out[key] = status ?? {
        available: false,
        count: 0,
        reason: empty ?? `${tables.join(' / ')} not present in this trace`,
      }
    }
    return out
  }

  async open(sessionId: string, cwd: string, path: string): Promise<OpenedTrace> {
    const realPath = this.resolvePath(cwd, path)
    const traceId = this.nextTraceId(realPath)
    const size = statSync(realPath).size
    const engine: TraceEngine =
      size >= this.nativeThresholdBytes
        ? new NativeTraceEngine(traceId, {
            shellPath: this.shellPath,
            startupTimeoutMs: this.nativeStartupTimeoutMs,
          })
        : new WasmTraceEngine(traceId)
    try {
      const summary = await engine.open(realPath)
      const dataSources = await this.detectDataSources(engine)
      const loaded: LoadedTrace = {
        traceId,
        sessionId,
        path: realPath,
        summary,
        dataSources,
        engine,
        lastUsed: ++this.clock,
      }
      this.insert(loaded)
      return { trace_id: traceId, path: realPath, summary, data_sources: dataSources }
    } catch (err) {
      engine.dispose()
      throw err
    }
  }

  summary(sessionId: string, traceId?: string): TraceSummaryView {
    const trace = this.resolveTrace(sessionId, traceId)
    return { trace_id: trace.traceId, path: trace.path, summary: trace.summary }
  }

  dataSources(sessionId: string, traceId?: string): DataSourcesView {
    const trace = this.resolveTrace(sessionId, traceId)
    return { trace_id: trace.traceId, data_sources: trace.dataSources }
  }

  status(sessionId: string): TraceStatusView {
    const loaded = [...this.traces.values()].filter((trace) => trace.sessionId === sessionId).length
    return { session_id: sessionId, active_trace_id: this.active.get(sessionId) ?? null, loaded }
  }

  list(sessionId: string): TraceListView {
    const traces = [...this.traces.values()]
      .filter((trace) => trace.sessionId === sessionId)
      .map((trace) => ({ trace_id: trace.traceId, path: trace.path, summary: trace.summary }))
    return { traces }
  }

  close(sessionId: string, traceId?: string): CloseView {
    const trace = this.resolveTrace(sessionId, traceId)
    this.remove(trace.traceId)
    return { ok: true, closed: trace.traceId }
  }

  async sql(sessionId: string, params: TraceSqlParams): Promise<SqlView> {
    if (!params.sql || params.sql.trim() === '') throw new Error('sql is required')
    if (params.sql.length > MAX_SQL_CHARS) {
      throw new Error(`sql exceeds ${MAX_SQL_CHARS} characters`)
    }
    const trace = this.resolveTrace(sessionId, params.traceId)
    const limit = Math.min(Math.max(1, params.limit ?? DEFAULT_QUERY_LIMIT), DEFAULT_QUERY_LIMIT)
    try {
      const result = await trace.engine.query(params.sql, { limit, timeoutMs: SQL_TIMEOUT_MS })
      return {
        trace_id: trace.traceId,
        columns: result.columns,
        rows: result.rows,
        row_count: result.rowCount,
        truncated: result.truncated,
      }
    } catch (err) {
      // A timed-out query disposes its engine; drop the dead trace so the next
      // call cannot hand out a broken handle.
      if (/timed out/.test(err instanceof Error ? err.message : String(err))) {
        this.remove(trace.traceId)
      }
      throw err
    }
  }

  recordActivity(sessionId: string, entry: ActivityEntry): void {
    const list = this.activityLog.get(sessionId) ?? []
    list.push(entry)
    if (list.length > MAX_ACTIVITY_ENTRIES) list.splice(0, list.length - MAX_ACTIVITY_ENTRIES)
    this.activityLog.set(sessionId, list)
  }

  activity(sessionId: string): ActivityEntry[] {
    return [...(this.activityLog.get(sessionId) ?? [])]
  }

  dispose(): void {
    for (const trace of this.traces.values()) trace.engine.dispose()
    this.traces.clear()
    this.active.clear()
    this.activityLog.clear()
  }

  private insert(loaded: LoadedTrace): void {
    this.traces.set(loaded.traceId, loaded)
    this.active.set(loaded.sessionId, loaded.traceId)
    // One trace per session: a new open replaces the previous one.
    for (const trace of [...this.traces.values()]) {
      if (trace.sessionId === loaded.sessionId && trace.traceId !== loaded.traceId) {
        this.remove(trace.traceId)
      }
    }
    // Native shells hold the parsed tables in the server process; keep at most one.
    while ([...this.traces.values()].filter((trace) => trace.engine.kind === 'native').length > MAX_NATIVE_TRACES) {
      let oldestNative: LoadedTrace | undefined
      for (const trace of this.traces.values()) {
        if (trace.engine.kind !== 'native') continue
        if (!oldestNative || trace.lastUsed < oldestNative.lastUsed) oldestNative = trace
      }
      if (!oldestNative) break
      this.remove(oldestNative.traceId)
    }
    // Global LRU.
    while (this.traces.size > MAX_TOTAL_TRACES) {
      let oldest: LoadedTrace | undefined
      for (const trace of this.traces.values()) {
        if (!oldest || trace.lastUsed < oldest.lastUsed) oldest = trace
      }
      if (!oldest) break
      this.remove(oldest.traceId)
    }
  }

  private remove(traceId: string): void {
    const trace = this.traces.get(traceId)
    if (!trace) return
    trace.engine.dispose()
    this.traces.delete(traceId)
    if (this.active.get(trace.sessionId) === traceId) this.active.delete(trace.sessionId)
  }

  private resolveTrace(sessionId: string, traceId?: string): LoadedTrace {
    const id = traceId ?? this.active.get(sessionId)
    if (!id) throw new Error('no active trace for this session; call trace_open first')
    const trace = this.traces.get(id)
    if (!trace || trace.sessionId !== sessionId) {
      throw new Error(`unknown trace '${id}' for session ${sessionId}`)
    }
    trace.lastUsed = ++this.clock
    return trace
  }
}