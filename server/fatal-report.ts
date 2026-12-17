// Durable death reporting for the server process.
//
// Every exit path used to print to the terminal only: signals via console.log,
// uncaught exceptions via Node's default stderr dump, boot fatals via
// console.error. Once the dev terminal scrolled past (or the tab closed), a
// death left NO trace anywhere — the file log showed the process simply stop,
// indistinguishable from an external kill. That made the recurring "WS keeps
// failing to reconnect" outages undiagnosable after the fact: the backend was
// provably down, but nothing recorded WHY.
//
// Death records are independent of the logger BY CONSTRUCTION:
//  - The install captures the state dir, so records land in the same daily
//    `logs/server-YYYY-MM-DD.log` whether or not opt-in file logging is on,
//    and even after shutdown's disableFileLogging() destroyed the stream.
//    A death is exactly when the record must not depend on the logger's
//    level/scope filters or its async WriteStream (process.exit() drops
//    pending stream writes — reporting failures needs an independent fallback).
//  - Every write is a SYNCHRONOUS append, so it survives process.exit().
//  - Crash semantics are preserved: report, then exit non-zero. An uncaught
//    exception leaves state undefined — logging alone is not recovery, and
//    continuing would mask the defect.
//
// The diagnostic decision tree a death leaves behind:
//   fatal record + exit code=1  → JS crash (uncaughtException / unhandledRejection / boot fatal)
//   signal record + exit code=0 → graceful shutdown (SIGINT / SIGTERM / SIGHUP / daemon-stop)
//   exit code=0 alone           → natural event-loop drain (no signal, no error)
//   NO record                   → external kill / hard native abort (no handlers run)
//
// cli.ts installs this once at server boot, before loadConfig so even a
// config-load crash is recorded. The Electron desktop host installs the same
// reporters with `scope: 'desktop'` at main-module load (and re-points after
// state-dir resolution) and uses `recordDurable` for its lifecycle trail; see
// .agents/notes/implemented/architecture/2026-12-17-desktop-crash-forensics.md.

import { appendFileSync, mkdirSync } from 'node:fs'
import { join as joinPath } from 'node:path'
import { formatArg, formatFileLine, pruneOldLogs, serverLogFileName, todayKey } from './log.js'

/** Captured at install; null until then (a pre-install fatal still prints to
 *  the terminal, which is all that exists that early). */
let deathDir: string | null = null

/** Tag written in front of every durable record's message. `cli` keeps the
 *  original terminal-scoped tag; the desktop host installs with `desktop` so
 *  its lifecycle records are greppable next to the logger's `[desktop]` lines. */
let recordScope = 'cli'

/** Handlers are process-global: a second install only re-points the directory
 *  and scope (the desktop re-points after state-dir migration resolves the
 *  real root), never stacks a duplicate set of listeners. */
let armed = false

/** Append one `[ts] [<scope>] msg` line (log.ts's file shape) synchronously.
 *  Creates the logs dir on demand — a default install's first death may be
 *  the first thing ever written under stateDir/logs. A failing append reports
 *  to the terminal (the one channel that always works) and never throws over
 *  the death it is reporting. */
function appendRecord(msg: string): void {
  if (!deathDir) return
  const tag = `[${recordScope}]`
  try {
    const dir = joinPath(deathDir, 'logs')
    mkdirSync(dir, { recursive: true })
    appendFileSync(joinPath(dir, serverLogFileName(todayKey())), formatFileLine(tag, msg))
    // Death records share the logger's retention-managed directory even when
    // opt-in file logging is off (openStream never runs to prune) — honor the
    // same cap here so a crash-looping default install cannot accumulate files.
    pruneOldLogs(dir)
  } catch (err) {
    console.error(`${tag} could not write death record:`, err)
  }
}

/** Append a durable line synchronously under the installed scope. For
 *  lifecycle records (boot, quit decisions, child-process exits) that must
 *  survive an abrupt exit and must not be filtered by `logLevel`. */
export function recordDurable(msg: string): void {
  appendRecord(msg)
}

/** Print a fatal condition to the terminal AND record it durably. Bare
 *  console.error is the documented process-death exception to the logger rule
 *  (see CLAUDE.md Logging): the process is dying, and the report must not ride
 *  the logger's filtered async path. */
export function reportFatal(kind: string, err: unknown): void {
  console.error(`[${recordScope}] ${kind}:`, err)
  // formatArg handles Error→stack, string→verbatim, object→JSON; the outer
  // guard keeps a pathological reason (e.g. a circular null-prototype object)
  // from throwing inside the death handler itself.
  let msg: string
  try {
    msg = formatArg(err)
  } catch {
    msg = '<unformattable>'
  }
  appendRecord(`${kind}: ${msg}`)
}

/** Record a graceful-shutdown signal synchronously. Called from cli.ts's
 *  shutdown() BEFORE disableFileLogging(), but correctness does not depend on
 *  that ordering — the record is independent of the log stream. */
export function recordShutdown(signal: string): void {
  appendRecord(`received ${signal}, shutting down`)
}

/** Arm the process-wide death reporters against `stateDir`. Idempotent: a
 *  later call only re-points the directory/scope (handlers stay installed
 *  once), so hosts that resolve their real state dir after an early safety
 *  install can call it again without stacking listeners. A call without
 *  `options.scope` keeps the installed scope (initially `cli`). */
export function installFatalReporting(stateDir: string, options: { scope?: string } = {}): void {
  deathDir = stateDir
  if (options.scope !== undefined) recordScope = options.scope
  if (armed) return
  armed = true
  process.on('uncaughtException', (err) => {
    reportFatal('uncaughtException', err)
    process.exit(1)
  })
  process.on('unhandledRejection', (reason) => {
    reportFatal('unhandledRejection', reason)
    process.exit(1)
  })
  process.on('exit', (code) => {
    appendRecord(`process exit code=${code}`)
  })
}
