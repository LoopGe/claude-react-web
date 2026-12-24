// Transport for the Windows system-stats helper process: newline-delimited
// JSON over stdio. One persistent helper keeps PDH rate counters and CPU
// deltas warm across samples; requests are bounded by a timeout that kills and
// discards an unresponsive helper so the next request spawns a fresh one.
// stdin EOF on the helper side exits the process, so a dead host never leaves
// an orphan helper behind.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const HELPER_RELATIVE_PATH = '../dist/win-x64/crw-system-stats-helper.exe'
/** Below collectSnapshot's PROBE_MAX_MS (5s): a hung helper is detected and
 *  restarted before the outer probe budget would silently drop metrics. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 3000
export const DEFAULT_SHUTDOWN_GRACE_MS = 250
export const MAX_RESPONSE_LINE_CHARS = 256 * 1024

/** Redirect the `app.asar` segment nearest the module to its `asarUnpack`
 *  mirror. Electron's patched fs can read inside app.asar, but spawn hands the
 *  path to the OS, which cannot execute a file inside the archive. */
export function redirectAsarPath(filePath: string, separator: string = sep): string {
  const marker = `${separator}app.asar${separator}`
  const index = filePath.lastIndexOf(marker)
  if (index < 0) return filePath
  return `${filePath.slice(0, index)}${separator}app.asar.unpacked${separator}${filePath.slice(index + marker.length)}`
}

export function resolveHelperPath(moduleUrl: string, separator: string = sep): string {
  return redirectAsarPath(fileURLToPath(new URL(HELPER_RELATIVE_PATH, moduleUrl)), separator)
}

/** The narrow client surface the native Si adapter and hardware collector
 *  depend on (tests inject a fake). */
export interface StatsHelperRequestClient {
  sample(): Promise<unknown>
  dispose(): void
}

export class StatsHelperError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StatsHelperError'
  }
}

export interface StatsHelperClientOptions {
  helperPath: string
  /** Extra argv for test fixtures (`process.execPath` + script path). */
  args?: string[]
  env?: NodeJS.ProcessEnv
  requestTimeoutMs?: number
  shutdownGraceMs?: number
}

interface PendingRequest {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

export class StatsHelperClient implements StatsHelperRequestClient {
  private readonly helperPath: string
  private readonly args: string[]
  private readonly env: NodeJS.ProcessEnv | undefined
  private readonly requestTimeoutMs: number
  private readonly shutdownGraceMs: number
  private child: ChildProcessWithoutNullStreams | null = null
  private readonly pending = new Map<number, PendingRequest>()
  private nextId = 1
  private buffer = ''
  private lastStderr = ''
  private disposed = false

  constructor(options: StatsHelperClientOptions) {
    this.helperPath = options.helperPath
    this.args = options.args ?? []
    this.env = options.env
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS
  }

  sample(): Promise<unknown> {
    if (this.disposed) return Promise.reject(new StatsHelperError('stats helper disposed'))
    let child: ChildProcessWithoutNullStreams
    try {
      child = this.ensureChild()
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new StatsHelperError(String(err)))
    }
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new StatsHelperError(`stats helper sample timed out after ${this.requestTimeoutMs}ms`)
        // A silent helper is wedged: fail it and every other request together
        // so the next call starts a clean process.
        if (this.child === child) {
          this.killChild(child, error)
        } else {
          const pending = this.pending.get(id)
          if (pending) {
            this.pending.delete(id)
            clearTimeout(pending.timer)
            pending.reject(error)
          }
        }
      }, this.requestTimeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        child.stdin.write(`${JSON.stringify({ cmd: 'sample', id })}\n`)
      } catch (err) {
        const pending = this.pending.get(id)
        if (pending) {
          this.pending.delete(id)
          clearTimeout(pending.timer)
          pending.reject(err instanceof Error ? err : new StatsHelperError(String(err)))
        }
      }
    })
  }

  /** Stop the helper: ask it to quit, then force-kill after the grace window
   *  if it is still alive. Pending requests reject immediately. The process
   *  exits on stdin EOF as well, so a crashed host cannot orphan it. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const child = this.child
    this.child = null
    this.buffer = ''
    this.failAll(new StatsHelperError('stats helper disposed'))
    if (!child || child.exitCode !== null || child.killed) return
    try {
      child.stdin.write('{"cmd":"quit"}\n')
    } catch {
      // Fall through to the kill timer.
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null) {
        try {
          child.kill()
        } catch {
          // Already gone.
        }
      }
    }, this.shutdownGraceMs)
    timer.unref?.()
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) return this.child
    const child = spawn(this.helperPath, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: this.env ?? process.env,
    })
    this.child = child
    this.buffer = ''
    this.lastStderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child) return
      this.buffer += chunk
      if (this.buffer.length > MAX_RESPONSE_LINE_CHARS) {
        this.killChild(child, new StatsHelperError('stats helper response exceeded the line limit'))
        return
      }
      let newline = this.buffer.indexOf('\n')
      while (newline >= 0) {
        const line = this.buffer.slice(0, newline).trim()
        this.buffer = this.buffer.slice(newline + 1)
        if (line !== '' && !this.handleLine(line)) return
        newline = this.buffer.indexOf('\n')
      }
    })
    child.stderr.on('data', (chunk: string) => {
      if (this.child !== child) return
      this.lastStderr = (this.lastStderr + chunk).slice(-2048)
    })
    child.stdin.on('error', (err: Error) => {
      if (this.child !== child) return
      this.killChild(child, new StatsHelperError(`stats helper stdin error: ${err.message}`))
    })
    child.on('error', (err: Error) => {
      if (this.child !== child) return
      this.killChild(child, new StatsHelperError(`stats helper failed to start: ${err.message}`))
    })
    child.on('exit', (code, signal) => {
      if (this.child !== child) return
      this.child = null
      this.buffer = ''
      const detail = this.lastStderr.trim()
      this.failAll(
        new StatsHelperError(
          `stats helper exited (${signal ?? (code !== null ? `code ${code}` : 'unknown')})${detail ? `: ${detail}` : ''}`,
        ),
      )
    })
    return child
  }

  /** Returns false when the helper was killed and the data listener should
   *  stop processing the current chunk. */
  private handleLine(line: string): boolean {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      this.killCurrent(new StatsHelperError('stats helper sent invalid JSON'))
      return false
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.killCurrent(new StatsHelperError('stats helper sent a non-object response'))
      return false
    }
    const response = parsed as Record<string, unknown>
    const id = typeof response.id === 'number' && Number.isInteger(response.id) ? response.id : -1
    const pending = this.pending.get(id)
    if (!pending) return true
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if (response.ok === true) {
      pending.resolve(response.snapshot)
    } else {
      const message = typeof response.error === 'string' && response.error !== '' ? response.error : 'stats helper error'
      pending.reject(new StatsHelperError(message))
    }
    return true
  }

  private killCurrent(error: Error): void {
    const child = this.child
    if (!child) {
      this.failAll(error)
      return
    }
    this.killChild(child, error)
  }

  private killChild(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (this.child !== child) return
    this.child = null
    this.buffer = ''
    try {
      child.kill()
    } catch {
      // Already gone.
    }
    this.failAll(error)
  }

  private failAll(error: Error): void {
    const pending = [...this.pending.values()]
    this.pending.clear()
    for (const request of pending) {
      clearTimeout(request.timer)
      request.reject(error)
    }
  }
}
