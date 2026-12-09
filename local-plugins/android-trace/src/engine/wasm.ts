// WASM adapter around the vendored Perfetto Trace Processor.
//
// The engine is one instance per loaded trace: `parse` ingests bytes,
// `notifyEof` seals the stream, `query` runs PerfettoSQL. The adapter owns
// the row cap, per-cell text cap, BigInt stringification, and the wall-clock
// timeout (a timed-out engine is disposed and must be re-created).

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { EngineBase } from '../../vendor/perfetto/engine.js'
import type { QueryResult as PerfettoQueryResult, SqlValue } from '../../vendor/perfetto/engine.js'
import { WasmBridge } from '../../vendor/perfetto/wasm_bridge.js'
import {
  DEFAULT_QUERY_LIMIT,
  DEFAULT_QUERY_TIMEOUT_MS,
  MAX_CELL_CHARS,
  type EngineQueryOptions,
  type EngineQueryResult,
  type SqlCell,
  type TraceSummary,
} from './types.js'

export interface WasmTraceEngineOptions {
  /** Override the wasm path (tests). Defaults to `dist/trace_processor.wasm`
   *  beside the bundled service, then `vendor/perfetto/` for source runs. */
  wasmPath?: string
  /** Parse chunk size. The engine RPC frames a message at 64 MiB; larger
   *  files must be streamed in chunks. Default 32 MiB. */
  chunkBytes?: number
}

/** Keep every parse RPC comfortably under the engine's 64 MiB frame cap. */
const DEFAULT_CHUNK_BYTES = 32 * 1024 * 1024
const MAX_CHUNK_BYTES = 48 * 1024 * 1024

/** Resolve the vendored wasm for both the bundled service and source tests. */
export function resolveWasmPath(override?: string): string {
  const candidates = override
    ? [override]
    : [
        fileURLToPath(new URL('./trace_processor.wasm', import.meta.url)),
        fileURLToPath(new URL('../../vendor/perfetto/trace_processor.wasm', import.meta.url)),
      ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`trace_processor.wasm not found (tried: ${candidates.join(', ')})`)
}

function normalizeCell(value: SqlValue): SqlCell {
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Uint8Array) return `<${value.length} bytes>`
  if (typeof value === 'string' && value.length > MAX_CELL_CHARS) {
    return `${value.slice(0, MAX_CELL_CHARS)}…`
  }
  return value
}

function toNumber(value: SqlCell | undefined): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

/** The raw bridge: inheriting EngineBase is what makes the RPC protocol work.
 *  It is internal so the public adapter can use the plan's `query(sql, opts)`
 *  signature (EngineBase.query takes a tag string). */
class PerfettoWasmEngine extends EngineBase {
  readonly id: string
  readonly mode = 'WASM' as const
  private readonly port: MessagePort
  private closed = false

  constructor(id: string, wasmBinary: Uint8Array) {
    super()
    this.id = id
    const bridge = new WasmBridge(wasmBinary)
    const channel = new MessageChannel()
    bridge.initialize(channel.port1)
    this.port = channel.port2
    this.port.onmessage = (message: MessageEvent) => {
      if (message.data instanceof Uint8Array) {
        this.onRpcResponseBytes(message.data)
      } else {
        throw new Error('trace engine received a non-bytes message')
      }
    }
  }

  rpcSendRequestBytes(data: Uint8Array): void {
    this.port.postMessage(data)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.port.close()
  }

  [Symbol.dispose](): void {
    this.close()
  }
}

export class WasmTraceEngine {
  readonly kind = 'wasm' as const
  readonly id: string
  private engine: PerfettoWasmEngine | null
  private disposed = false
  private readonly chunkBytes: number

  constructor(id: string, opts: WasmTraceEngineOptions = {}) {
    this.id = id
    this.chunkBytes = Math.min(Math.max(1, opts.chunkBytes ?? DEFAULT_CHUNK_BYTES), MAX_CHUNK_BYTES)
    const wasm = readFileSync(resolveWasmPath(opts.wasmPath))
    this.engine = new PerfettoWasmEngine(id, new Uint8Array(wasm))
  }

  /** Ingest a trace file and return its coarse summary. */
  async open(path: string): Promise<TraceSummary> {
    const engine = this.requireEngine()
    const bytes = readFileSync(path)
    // Stream the file in views: the engine RPC frames one message at 64 MiB,
    // so a real Android trace (hundreds of MB) cannot be parsed in one call.
    for (let offset = 0; offset < bytes.length; offset += this.chunkBytes) {
      const end = Math.min(offset + this.chunkBytes, bytes.length)
      await engine.parse(new Uint8Array(bytes.buffer, bytes.byteOffset + offset, end - offset))
    }
    await engine.notifyEof()

    const stats = await this.tryQuery(
      `select
         (select count(*) from process) as processes,
         (select count(*) from thread) as threads,
         (select coalesce(max(ts + dur), 0) from slice) as duration_ns`,
    )
    const row = stats?.rows[0] ?? {}
    const fingerprint = await this.tryQuery(
      `select str_value from metadata where name = 'android_build_fingerprint' limit 1`,
    )
    const value = fingerprint?.rows[0]?.str_value
    return {
      platform: typeof value === 'string' && value.length > 0 ? 'android' : 'unknown',
      durationNs: toNumber(row.duration_ns),
      processCount: toNumber(row.processes),
      threadCount: toNumber(row.threads),
      ...(typeof value === 'string' && value.length > 0 ? { androidBuildFingerprint: value } : {}),
    }
  }

  async query(sql: string, opts: EngineQueryOptions = {}): Promise<EngineQueryResult> {
    const engine = this.requireEngine()
    const limit = opts.limit ?? DEFAULT_QUERY_LIMIT
    const timeoutMs = opts.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(new Error(`query timed out after ${timeoutMs} ms`))
      }, timeoutMs)
    })
    // A rejected successor after the timeout wins must not surface as an
    // unhandled rejection.
    const pending = engine.query(sql)
    pending.catch(() => {})
    let raw: PerfettoQueryResult
    try {
      raw = await Promise.race([pending, timeout])
    } catch (err) {
      // Only a timeout poisons the engine: the RPC request still owns it.
      // Ordinary SQL errors (unknown table, syntax) leave it usable.
      if (timedOut) this.dispose()
      throw err
    } finally {
      if (timer) clearTimeout(timer)
    }

    const columns = raw.columns()
    const iterator = raw.iter({})
    const rows: Array<Record<string, SqlCell>> = []
    while (rows.length < limit && iterator.valid()) {
      const row: Record<string, SqlCell> = {}
      for (const column of columns) row[column] = normalizeCell(iterator.get(column))
      rows.push(row)
      iterator.next()
    }
    const total = Math.max(raw.numRows(), rows.length)
    return { columns, rows, rowCount: rows.length, truncated: total > rows.length }
  }

  /** Best-effort query for summary probes; a missing table is not fatal. */
  private async tryQuery(sql: string): Promise<EngineQueryResult | null> {
    try {
      return await this.query(sql, { limit: 1, timeoutMs: DEFAULT_QUERY_TIMEOUT_MS })
    } catch {
      return null
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.engine?.close()
    this.engine = null
  }

  [Symbol.dispose](): void {
    this.dispose()
  }

  private requireEngine(): PerfettoWasmEngine {
    if (!this.engine) throw new Error('trace engine is disposed')
    return this.engine
  }
}