// Engine-neutral shapes for the trace service. The WASM adapter is the only
// implementation in M1; a native `trace_processor_shell` adapter can satisfy
// the same interface later.

export type SqlCell = string | number | null

export interface TraceSummary {
  /** `android` when the trace carries an Android build fingerprint. */
  platform: 'android' | 'unknown'
  durationNs: number
  processCount: number
  threadCount: number
  androidBuildFingerprint?: string
}

export interface EngineQueryOptions {
  /** Row cap (default 5,000). */
  limit?: number
  /** Wall-clock cap (default 30 s). A timeout disposes the engine. */
  timeoutMs?: number
}

export interface EngineQueryResult {
  columns: string[]
  rows: Array<Record<string, SqlCell>>
  rowCount: number
  /** True when the engine returned more rows than the limit. */
  truncated: boolean
}

export const DEFAULT_QUERY_LIMIT = 5_000
export const DEFAULT_QUERY_TIMEOUT_MS = 30_000
/** Per-cell text cap so one huge string cannot dominate a tool result. */
export const MAX_CELL_CHARS = 4_096

/** Common surface for the WASM and native engine adapters. */
export interface TraceEngine {
  readonly kind: 'wasm' | 'native'
  open(path: string): Promise<TraceSummary>
  query(sql: string, opts?: EngineQueryOptions): Promise<EngineQueryResult>
  dispose(): void
}