// Native Trace Processor adapter for large traces.
//
// The vendored WASM build hits its 32-bit heap ceiling on real Android traces
// (~1 GB), and its RPC frames cap a single message at 64 MiB. For those files
// the plugin spawns a vendored `trace_processor_shell` as a local, warm HTTP
// session and runs each query through the shell's `query --remote` client.
// One process per loaded trace; `dispose()` kills it.

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_QUERY_LIMIT,
  DEFAULT_QUERY_TIMEOUT_MS,
  type EngineQueryOptions,
  type EngineQueryResult,
  type SqlCell,
  type TraceEngine,
  type TraceSummary,
} from './types.js'

const IS_WINDOWS = process.platform === 'win32'
const SHELL_NAME = IS_WINDOWS ? 'trace_processor_shell.exe' : 'trace_processor_shell'
const STARTUP_TIMEOUT_MS = 180_000
const CLIENT_MAX_BUFFER = 64 * 1024 * 1024

export interface NativeTraceEngineOptions {
  /** Override the shell path (tests / non-vendored installs). */
  shellPath?: string
  startupTimeoutMs?: number
}

/** Resolve the vendored native shell for both the bundled service and source
 *  tests. The plugin ships a Windows x64 binary; other platforms need their
 *  own build under the same path. */
export function resolveNativeShellPath(override?: string): string {
  const candidates = override
    ? [override]
    : [
        fileURLToPath(new URL(`./${SHELL_NAME}`, import.meta.url)),
        // Bundled service: dist/service.mjs → plugin root/vendor.
        fileURLToPath(new URL(`../vendor/perfetto/bin/${SHELL_NAME}`, import.meta.url)),
        // Source tests: src/engine/native.ts → plugin root/vendor.
        fileURLToPath(new URL(`../../vendor/perfetto/bin/${SHELL_NAME}`, import.meta.url)),
      ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return resolvePath(candidate)
  }
  throw new Error(`native trace_processor_shell not found (tried: ${candidates.join(', ')})`)
}

export function nativeShellAvailable(): boolean {
  try {
    resolveNativeShellPath()
    return true
  } catch {
    return false
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('no free port'))))
    })
  })
}

/** Parse the first CSV result set emitted by `query --format csv`. Later result
 *  sets (separated by a blank line) are ignored. */
export function parseFirstCsvTable(text: string): { columns: string[]; rows: Array<Record<string, SqlCell>> } | null {
  const records: string[][] = []
  let field = ''
  let row: string[] = []
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          quoted = false
        }
      } else {
        field += ch
      }
    } else if (ch === '"') {
      quoted = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\n') {
      row.push(field)
      field = ''
      records.push(row)
      row = []
    } else if (ch !== '\r') {
      field += ch
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    records.push(row)
  }

  const header = records.shift()
  if (!header || header.length === 0) return null
  const rows: Array<Record<string, SqlCell>> = []
  for (const record of records) {
    if (record.length === 1 && record[0] === '') break
    const obj: Record<string, SqlCell> = {}
    header.forEach((column, index) => {
      const value = record[index] ?? ''
      obj[column] = value === '' ? null : value
    })
    rows.push(obj)
  }
  return { columns: header, rows }
}

function toNumber(value: SqlCell | undefined): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

export class NativeTraceEngine implements TraceEngine {
  readonly kind = 'native' as const
  readonly id: string
  private readonly shellPath: string
  private readonly startupTimeoutMs: number
  private child: ChildProcess | null = null
  private port = 0
  private disposed = false
  private exited = false
  private exitCode: number | null = null
  private stderrTail = ''

  constructor(id: string, opts: NativeTraceEngineOptions = {}) {
    this.id = id
    this.shellPath = resolveNativeShellPath(opts.shellPath)
    this.startupTimeoutMs = opts.startupTimeoutMs ?? STARTUP_TIMEOUT_MS
  }

  async open(path: string): Promise<TraceSummary> {
    await this.startServer(path)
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
    if (this.disposed) throw new Error('trace engine is disposed')
    if (!this.port) throw new Error('native trace engine is not open')
    const limit = opts.limit ?? DEFAULT_QUERY_LIMIT
    const timeoutMs = opts.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS
    const { stdout, stderr } = await this.runClient(sql, limit, timeoutMs)
    const table = parseFirstCsvTable(stdout)
    if (!table) return { columns: [], rows: [], rowCount: 0, truncated: false }
    const truncated = /first \d+ of \d+ rows/.test(stderr)
    return {
      columns: table.columns,
      rows: table.rows,
      rowCount: table.rows.length,
      truncated,
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const child = this.child
    this.child = null
    if (!child) return
    try {
      child.kill()
    } catch {
      // already gone
    }
    // Windows occasionally needs the tree kill for console binaries; only
    // after a short grace period, and never for a PID that already exited.
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.pid) {
        const kill = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
          windowsHide: true,
          stdio: 'ignore',
        })
        kill.on('error', () => {})
      }
    }, 500)
    timer.unref()
  }

  private async startServer(tracePath: string): Promise<void> {
    const port = await getFreePort()
    this.port = port
    const child = spawn(
      this.shellPath,
      ['server', 'http', '--port', String(port), '--ip-address', '127.0.0.1', '--no-ftrace-raw', '--quiet', tracePath],
      {
        cwd: dirname(this.shellPath),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    this.child = child
    child.stdout?.on('data', () => {})
    child.stderr?.on('data', (data: Buffer) => {
      this.stderrTail = `${this.stderrTail}${data.toString()}`.slice(-4_000)
    })
    child.on('exit', (code) => {
      this.exited = true
      this.exitCode = code
    })
    child.on('error', (err) => {
      this.exited = true
      this.stderrTail = `${this.stderrTail}${err.message}`.slice(-4_000)
    })

    const deadline = Date.now() + this.startupTimeoutMs
    while (Date.now() < deadline) {
      if (this.exited) {
        this.dispose()
        throw new Error(
          `native trace_processor_shell exited (${this.exitCode ?? 'unknown'}): ${this.stderrTail.trim()}`,
        )
      }
      try {
        await this.runClient('select 1 as ok', 1, 3_000)
        return
      } catch {
        await sleep(300)
      }
    }
    this.dispose()
    throw new Error(
      `native trace_processor_shell did not become ready in ${this.startupTimeoutMs} ms: ${this.stderrTail.trim()}`,
    )
  }

  private runClient(sql: string, limit: number, timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      execFile(
        this.shellPath,
        [
          'query',
          '--remote',
          `127.0.0.1:${this.port}`,
          '--format',
          'csv',
          '--max-rows',
          String(limit),
          '--quiet',
          sql,
        ],
        {
          cwd: dirname(this.shellPath),
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: CLIENT_MAX_BUFFER,
        },
        (err, stdout, stderr) => {
          if (err) {
            const timedOut =
              (err as { killed?: boolean }).killed === true ||
              (err as NodeJS.ErrnoException).code === 'ETIMEDOUT'
            if (timedOut) {
              reject(new Error(`query timed out after ${timeoutMs} ms`))
              return
            }
            reject(new Error(stderr.trim() || err.message))
            return
          }
          resolve({ stdout, stderr })
        },
      )
    })
  }

  private async tryQuery(sql: string): Promise<EngineQueryResult | null> {
    try {
      return await this.query(sql, { limit: 1, timeoutMs: DEFAULT_QUERY_TIMEOUT_MS })
    } catch {
      return null
    }
  }
}