// Bounded, cancellable process execution for vendor CLIs registered by
// connector plugins. Not a sandbox: plugins are trusted in-process code. This
// is the uniform runner that enforces timeouts, output caps, line streaming
// for authorization links, and process-tree teardown.

import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { existsSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { captureBirthTime } from '../win32-job.js'
import { killTree } from '../providers/native/tools/process-output.js'
import { createLogger } from '../log.js'
import type { CliCommandResult } from '../../shared/app-plugins/connector.js'

const log = createLogger('connector-cli')

export const CLI_STDIO_CAP_BYTES = 1024 * 1024
export const CLI_STDERR_TAIL_BYTES = 4 * 1024
export const CLI_DEFAULT_TIMEOUT_MS = 30_000
export const CLI_AWAITS_USER_TIMEOUT_MS = 10 * 60_000
/** After the child exits, keep draining inherited pipes for at most this long. */
const DRAIN_AFTER_EXIT_MS = 2_000
const MAX_LINE_CHARS = 64 * 1024

export interface ManagedCommandOptions {
  executable: string
  args?: readonly string[]
  signal: AbortSignal
  /** Defaults to CLI_DEFAULT_TIMEOUT_MS; awaitsUser gives the 10-minute cap. */
  awaitsUser?: boolean
  timeoutMs?: number
  onLine?: (line: string) => void
}

class LineSplitter {
  private buffer = ''
  private discarding = false

  constructor(private readonly emit: (line: string) => void) {}

  push(text: string): void {
    this.buffer += text
    for (;;) {
      let index = -1
      for (let i = 0; i < this.buffer.length; i++) {
        const ch = this.buffer[i]
        if (ch === '\n' || ch === '\r') { index = i; break }
      }
      if (index === -1) {
        if (this.buffer.length > MAX_LINE_CHARS) {
          // Over-budget line: skip it entirely until the next terminator.
          this.buffer = ''
          this.discarding = true
        }
        return
      }
      const line = this.buffer.slice(0, index)
      let rest = this.buffer.slice(index + 1)
      if (this.buffer[index] === '\r' && rest.startsWith('\n')) rest = rest.slice(1)
      this.buffer = rest
      const wasDiscarding = this.discarding
      this.discarding = false
      if (!wasDiscarding && line.length <= MAX_LINE_CHARS) this.emit(line)
    }
  }

  flush(): void {
    if (this.buffer.length > 0 && !this.discarding && this.buffer.length <= MAX_LINE_CHARS) {
      this.emit(this.buffer)
    }
    this.buffer = ''
    this.discarding = false
  }
}

/** Keep the trailing bytes without starting inside a UTF-8 continuation run. */
function tailUtf8(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf
  let start = buf.length - maxBytes
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1
  return buf.subarray(start)
}

/**
 * Run one vendor CLI command without a shell.
 *
 * - The executable must be an absolute path to an existing file (no PATH lookup).
 * - stderr is read for its tail only; stdout is capped at 1 MiB (exceeding it
 *   kills the process and rejects).
 * - Timeout, abort signal and output overflow all kill the process tree and reject.
 */
export function runManagedCommand(opts: ManagedCommandOptions): Promise<CliCommandResult> {
  return new Promise<CliCommandResult>((resolve, reject) => {
    if (!opts.executable || !isAbsolute(opts.executable)) {
      reject(new Error('CLI executable must be an absolute path'))
      return
    }
    let isFile = false
    try {
      isFile = existsSync(opts.executable) && statSync(opts.executable).isFile()
    } catch {
      isFile = false
    }
    if (!isFile) {
      reject(new Error(`CLI executable is not available: ${opts.executable}`))
      return
    }
    if (opts.signal.aborted) {
      reject(new Error('operation cancelled'))
      return
    }

    const timeoutMs = opts.awaitsUser
      ? CLI_AWAITS_USER_TIMEOUT_MS
      : Math.min(CLI_AWAITS_USER_TIMEOUT_MS, Math.max(1, opts.timeoutMs ?? CLI_DEFAULT_TIMEOUT_MS))

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(opts.executable, [...(opts.args ?? [])], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)))
      return
    }
    const birthTime = process.platform === 'win32' && child.pid !== undefined
      ? captureBirthTime(child.pid)
      : null

    let settled = false
    let exitCode: number | null = null
    let exitSeen = false
    let drainTimer: ReturnType<typeof setTimeout> | null = null
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    const stdoutChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrTail = Buffer.alloc(0)
    const emitLine = (line: string): void => {
      try { opts.onLine?.(line) } catch { /* a throwing line handler must not crash the stream */ }
    }
    const stdoutLines = new LineSplitter(emitLine)
    const stderrLines = new LineSplitter(emitLine)
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')

    const cleanup = (): void => {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (drainTimer) clearTimeout(drainTimer)
      timeoutTimer = null
      drainTimer = null
      opts.signal.removeEventListener('abort', onAbort)
    }
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      try { killTree(child, birthTime) } catch { /* already gone */ }
      try { child.stdout?.destroy() } catch { /* best effort */ }
      try { child.stderr?.destroy() } catch { /* best effort */ }
      reject(err)
    }
    const finish = (): void => {
      if (settled) return
      settled = true
      cleanup()
      stdoutLines.push(stdoutDecoder.end())
      stderrLines.push(stderrDecoder.end())
      stdoutLines.flush()
      stderrLines.flush()
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: stderrTail.length > 0 ? stderrTail.toString('utf8') : '',
      })
    }
    const onAbort = (): void => { fail(new Error('operation cancelled')) }
    opts.signal.addEventListener('abort', onAbort, { once: true })
    timeoutTimer = setTimeout(() => {
      fail(new Error(`command timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timeoutTimer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      stdoutBytes += chunk.length
      if (stdoutBytes > CLI_STDIO_CAP_BYTES) {
        fail(new Error('stdout exceeded 1 MiB'))
        return
      }
      stdoutChunks.push(chunk)
      stdoutLines.push(stdoutDecoder.write(chunk))
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled) return
      const merged = stderrTail.length === 0 ? chunk : Buffer.concat([stderrTail, chunk])
      stderrTail = Buffer.from(tailUtf8(merged, CLI_STDERR_TAIL_BYTES))
      stderrLines.push(stderrDecoder.write(chunk))
    })
    child.on('error', (err) => { fail(err instanceof Error ? err : new Error(String(err))) })
    child.on('exit', (code) => {
      exitCode = code
      exitSeen = true
      // The process has exited; inherited pipes may still be open. Give them a
      // short drain window, then finish with what we captured.
      drainTimer = setTimeout(finish, DRAIN_AFTER_EXIT_MS)
      drainTimer.unref?.()
    })
    child.on('close', (code) => {
      if (!exitSeen) exitCode = code
      finish()
    })
    log.debug?.(`spawned ${opts.executable}`)
  })
}
