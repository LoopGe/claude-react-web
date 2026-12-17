// Desktop crash forensics: a durable lifecycle trail + a run breadcrumb that
// makes an unclean termination visible on the next boot.
//
// Why this exists: the Electron main process can end without leaving a trace
// anywhere (external TerminateProcess, a window teardown, a native abort, a
// clean exit path nobody recorded). The server host already writes synchronous
// death records (server/fatal-report.ts); the desktop host gets the same
// records under its own scope, plus this breadcrumb for the one case no
// user-space handler can observe. See
// .agents/notes/implemented/architecture/2026-12-17-desktop-crash-forensics.md.

import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

const RUNTIME_FILE = 'desktop-runtime.json'

/** On-disk run record. `clean` is only written by finish(): a file left
 *  without it (or one whose process is gone) means the run did not exit
 *  through the quit flow. */
export interface DesktopRuntimeRecord {
  v: 1
  pid: number
  startedAt: number
  lastSeenAt: number
  version: string
  electron: string
  lastEvent: string
  clean?: boolean
  cleanReason?: string
}

export interface DesktopRunBreadcrumbOptions {
  /** State root; the breadcrumb lives at `<stateDir>/desktop-runtime.json`
   *  (shared with the web host's state, but written by the desktop only). */
  readonly stateDir: string
  readonly version: string
  readonly electron: string
  readonly pid?: number
  readonly now?: () => number
  /** Synchronous durable record sink (fatal-report's recordDurable). */
  readonly record: (msg: string) => void
  /** Heartbeat period bounding the death-time window; 0 disables the timer. */
  readonly heartbeatMs?: number
}

function isRuntimeRecord(value: unknown): value is DesktopRuntimeRecord {
  if (typeof value !== 'object' || value === null) return false
  const r = value as Record<string, unknown>
  return (
    r.v === 1
    && typeof r.pid === 'number'
    && typeof r.startedAt === 'number'
    && typeof r.lastSeenAt === 'number'
    && typeof r.version === 'string'
    && typeof r.electron === 'string'
    && typeof r.lastEvent === 'string'
  )
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

/**
 * Run breadcrumb: written at boot, refreshed on lifecycle events and a
 * heartbeat, marked clean on the quit flow. `begin()` compares the previous
 * run's file and records how that run ended before starting this one.
 */
export class DesktopRunBreadcrumb {
  private readonly path: string
  private readonly now: () => number
  private readonly recordLine: (msg: string) => void
  private readonly heartbeatMs: number
  private entry: DesktopRuntimeRecord
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(options: DesktopRunBreadcrumbOptions) {
    this.path = join(options.stateDir, RUNTIME_FILE)
    this.now = options.now ?? Date.now
    this.recordLine = options.record
    this.heartbeatMs = options.heartbeatMs ?? 60_000
    const startedAt = this.now()
    this.entry = {
      v: 1,
      pid: options.pid ?? process.pid,
      startedAt,
      lastSeenAt: startedAt,
      version: options.version,
      electron: options.electron,
      lastEvent: 'boot',
    }
  }

  /** Report how the previous run ended, write this run's breadcrumb, start
   *  the heartbeat. */
  begin(): void {
    this.reportPrevious()
    this.write()
    if (this.heartbeatMs > 0 && this.timer === undefined) {
      this.timer = setInterval(() => { this.touch() }, this.heartbeatMs)
      this.timer.unref?.()
    }
  }

  /** Record a lifecycle event and refresh lastSeenAt (synchronous write). */
  event(lastEvent: string): void {
    this.update({ lastEvent })
  }

  /** Mark the run as exited through the quit flow. The next boot records it
   *  as a clean end instead of an unclean termination. */
  finish(reason: string): void {
    this.stopHeartbeat()
    this.update({ lastEvent: `quit:${reason}`, clean: true, cleanReason: reason })
  }

  private touch(): void {
    this.update({})
  }

  private update(patch: Partial<DesktopRuntimeRecord>): void {
    this.entry = { ...this.entry, ...patch, lastSeenAt: this.now() }
    this.write()
  }

  private stopHeartbeat(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  private write(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(this.path, JSON.stringify(this.entry))
    } catch (err) {
      // Diagnostics must never abort a lifecycle handler (e.g. window close);
      // surface the failure as a durable record instead of throwing.
      this.recordLine(`could not write run breadcrumb ${this.path}: ${(err as Error).message}`)
    }
  }

  private reportPrevious(): void {
    let raw: string
    try {
      raw = readFileSync(this.path, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return
      this.recordLine(`previous run breadcrumb unreadable: ${(err as Error).message}`)
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      this.recordLine(`previous run breadcrumb corrupt (not JSON): ${raw.slice(0, 200)}`)
      return
    }
    if (!isRuntimeRecord(parsed)) {
      this.recordLine(`previous run breadcrumb malformed: ${raw.slice(0, 200)}`)
      return
    }
    const summary = `pid=${parsed.pid} startedAt=${iso(parsed.startedAt)} lastSeenAt=${iso(parsed.lastSeenAt)} lastEvent=${parsed.lastEvent}`
    if (parsed.clean === true) {
      this.recordLine(`previous run exited cleanly: ${summary} reason=${parsed.cleanReason ?? 'unknown'}`)
    } else {
      this.recordLine(`previous run did not exit cleanly: ${summary}`)
    }
  }
}

/** Collect `.dmp` files under `dir` recursively: crashpad keeps dumps in
 *  `reports/`, `pending/` and `completed/` subdirectories, not at the root. */
function collectDumpFiles(dir: string, out: string[]): void {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) collectDumpFiles(path, out)
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.dmp')) out.push(path)
  }
}

/** Delete all but the newest `keep` crash dumps under `dir`, together with
 *  their sibling crashpad metadata (`<id>.meta`). A missing directory (no
 *  crash ever produced a dump) is not an error. Returns dumps removed. */
export function pruneCrashDumps(dir: string, keep = 20): number {
  const dumps: string[] = []
  collectDumpFiles(dir, dumps)
  if (dumps.length <= keep) return 0
  const entries: Array<{ path: string; mtimeMs: number }> = []
  for (const path of dumps) {
    try {
      entries.push({ path, mtimeMs: statSync(path).mtimeMs })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const excess = entries.slice(keep)
  for (const entry of excess) {
    rmSync(entry.path, { force: true })
    const dumpName = basename(entry.path)
    const id = dumpName.replace(/\.dmp$/i, '')
    const siblings = dirname(entry.path)
    for (const name of readdirSync(siblings)) {
      if (name !== dumpName && name.startsWith(`${id}.`)) {
        rmSync(join(siblings, name), { force: true })
      }
    }
  }
  return excess.length
}
