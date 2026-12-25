// SessionTerminalService: embedded-terminal slots, persisted screens,
// terminal-channel subscribers and terminal metrics extracted from
// SessionManager.
//
// Every public op works on live AND dormant sessions: the slot resolves from
// the live map or the persisted meta (never requireLive/requireRunnable — a
// dormant session's terminal must not spawn a Query). The slot owns the shell,
// the headless screen and its persistence; this service owns the channel
// fan-out and lifecycle broadcasts. Output never enters the history ring or
// message channel.

import { HttpError } from './errors.js'
import { metrics } from './metrics.js'
import { createPushable, type Pushable } from './pushable.js'
import { terminalCapability } from './terminal-capability.js'
import { TerminalSession } from './terminal.js'
import { TerminalScreenStore } from './terminal-store.js'
import type {
  WsTerminalOutput,
  WsTerminalSnapshot,
  WsTerminalState,
} from './ws-protocol.js'
import type { TerminalSnapshot } from '../shared/terminal.js'

/** One frame on the per-session terminal channel. Ephemeral: never enters
 *  the history ring or the message channel — the service fans it out to the
 *  terminal-channel pushables only. */
export type TerminalChannelFrame = WsTerminalSnapshot | WsTerminalOutput | WsTerminalState

/** Narrow host slice needed by the terminal service. The manager resolves
 *  live and dormant metadata and projects the lifecycle update; the service
 *  itself never imports SessionManager. */
export interface SessionTerminalHost {
  resolveSession(id: string): { exists: true; cwd?: string } | { exists: false }
  notifyLifecycleChanged(id: string): void
}

export interface SessionTerminalDeps {
  stateDir: string
  host: SessionTerminalHost
}

export class SessionTerminalService {
  /** Embedded terminal: one PTY shell slot per session, keyed by session id
   *  — deliberately NOT on the live Session: terminal ops serve dormant
   *  sessions too (meta.cwd), without ever waking the SDK. Lazy: materialized
   *  on the first terminal op; dropped on unload/shutdown (dispose + flush
   *  KEEPS the persisted screen for restart restore); delete additionally
   *  removes the file. */
  private readonly slots = new Map<string, TerminalSession>()
  /** Durable screen persistence: <stateDir>/terminal-screens/<id>.json. */
  private readonly store: TerminalScreenStore
  /** Per-session terminal-channel subscribers (snapshot/output/state frames).
   *  Service-owned like `slots` — the channel serves dormant sessions, so it
   *  cannot live on the live Session or the SessionEventBroadcaster. Each WS
   *  subscriber gets its own pushable so a slow viewer never blocks the
   *  producer or another tab; a viewer that detects a seq gap resyncs. */
  private readonly subscribers = new Map<string, Set<Pushable<TerminalChannelFrame>>>()

  constructor(private readonly deps: SessionTerminalDeps) {
    this.store = new TerminalScreenStore(deps.stateDir)
  }

  /** Whether the host can host terminals at all (node-pty probe). */
  isSupported(): boolean {
    return terminalCapability().supported
  }

  /** The sleep-guard / working-phase signal: a live shell blocks sleep. */
  isRunning(id: string): boolean {
    return this.slots.get(id)?.running === true
  }

  /** terminal_active gauge — running PTY slots, sampled on the GC tick
   *  where the other retention gauges ride. */
  recordActiveGauge(): void {
    let n = 0
    for (const terminal of this.slots.values()) if (terminal.running) n++
    metrics.gauge('terminal_active', n)
  }

  /** The session's terminal slot, materialized lazily on first use. Single
   *  capability gate for every public terminal op (HttpError 400 when the
   *  node-pty probe failed); unknown session → 404; a session without a cwd
   *  cannot host a shell (same contract as execInSession). The constructor
   *  restores any persisted screen but never spawns — create() does. */
  private terminalSlot(
    id: string,
    resolved?: { exists: true; cwd?: string } | { exists: false },
  ): TerminalSession {
    if (!terminalCapability().supported) throw new HttpError(400, 'terminal not supported')
    const existing = this.slots.get(id)
    if (existing) return existing
    const session = resolved ?? this.deps.host.resolveSession(id)
    if (!session.exists) throw new HttpError(404, `session ${id} not found`)
    const cwd = session.cwd
    if (!cwd) throw new HttpError(400, 'session has no cwd — cannot open a terminal')
    const slot = new TerminalSession({
      sessionId: id,
      cwd,
      store: this.store,
      events: {
        onOutput: (terminalId, seq, data) => {
          metrics.count('terminal_output_bytes', undefined, Buffer.byteLength(data, 'utf8'))
          this.pushTerminalFrame(id, { kind: 'terminal-output', sessionId: id, terminalId, seq, data })
        },
        onState: (terminalId, state) => {
          this.pushTerminalFrame(id, { kind: 'terminal-state', sessionId: id, terminalId, state })
          // Lifecycle fact for every tab (the composer indicator reads
          // SessionInfo.terminalRunning without a terminal subscription).
          this.deps.host.notifyLifecycleChanged(id)
        },
      },
    })
    this.slots.set(id, slot)
    return slot
  }

  /** Fan one frame out to the session's terminal-channel subscribers. */
  private pushTerminalFrame(id: string, frame: TerminalChannelFrame): void {
    const subs = this.subscribers.get(id)
    if (!subs) return
    for (const sub of subs) {
      try { sub.push(frame) } catch { /* subscriber dead — skip */ }
    }
  }

  /** End every terminal-channel subscriber for a session and drop the set.
   *  The channel is service-owned (dormant-capable), so it is NOT part of
   *  endAllSubscribers — unload/delete/shutdown call this explicitly. */
  private endTerminalSubscribers(id: string): void {
    const subs = this.subscribers.get(id)
    if (!subs) return
    for (const sub of subs) {
      try { sub.end() } catch { /* subscriber dead — skip */ }
    }
    this.subscribers.delete(id)
  }

  /** Dispose one terminal slot on the unload/shutdown path: kill the tree
   *  (dispose flushes pending persistence FIRST — KEEP the file, a later
   *  create restores it), end its channel subscribers, drop the slot so the
   *  next terminal op re-materializes from meta (a disposed slot would not
   *  re-load the file). The flush is best-effort inside dispose(): unload
   *  runs from caller-less contexts (GC force-unload, shutdown) where a
   *  write failure (ENOSPC, Windows EPERM on a locked tmp) must log, never
   *  crash.
   *
   *  Attached viewers heal BEFORE the channel ends: an idle terminal-state
   *  frame is pushed first (a keep-alive client otherwise freezes at
   *  'running' with no frame to transition it), and the session-update
   *  terminalRunning fact heals tabs with no terminal subscription. */
  dispose(id: string): void {
    const terminal = this.slots.get(id)
    if (terminal) {
      terminal.dispose()
      this.slots.delete(id)
      this.pushTerminalFrame(id, {
        kind: 'terminal-state',
        sessionId: id,
        terminalId: '',
        state: terminal.snapshot().state,
      })
      this.deps.host.notifyLifecycleChanged(id)
    }
    this.endTerminalSubscribers(id)
  }

  /** Dispose every remaining slot on shutdown (dormant slots outlive the live
   *  map). Snapshot the ids because dispose removes each entry as it goes. */
  disposeAll(): void {
    for (const id of [...this.slots.keys()]) this.dispose(id)
  }

  /** Terminal delete semantics: kill the tree AND remove the persisted screen
   *  (close), unlike unload's keep-file dispose. Away from the caller's
   *  rollback paths, the meta removal + this teardown are one synchronous
   *  block, so no terminal op can re-materialize a slot for the deleted id
   *  afterwards. A live session's slot was already disposed by unload(); a
   *  dormant session's slot (terminal ops never wake the SDK) is closed here,
   *  and a bare persisted file with no slot is removed directly. Every call is
   *  idempotent when its target is absent. */
  delete(id: string): void {
    this.slots.get(id)?.close()
    this.slots.delete(id)
    this.endTerminalSubscribers(id)
    this.store.remove(id)
  }

  /** Spawn the session's shell (idle/exited) or attach to the live one
   *  (running — idempotent, no second spawn). Works on dormant sessions. */
  terminalCreate(id: string, cols: number, rows: number): TerminalSnapshot {
    const slot = this.terminalSlot(id)
    const wasRunning = slot.running
    const snapshot = slot.create(cols, rows)
    // spawn_total counts real spawns — create while running is an attach.
    if (!wasRunning) metrics.count('terminal_spawn_total')
    return snapshot
  }

  /** Raw keystroke/paste data for the live generation (stale/dead → 409). */
  terminalInput(id: string, terminalId: string, data: string): void {
    this.terminalSlot(id).input(terminalId, data)
  }

  /** Resize the live shell and its headless screen (stale/dead → 409). */
  terminalResize(id: string, terminalId: string, cols: number, rows: number): void {
    this.terminalSlot(id).resize(terminalId, cols, rows)
  }

  /** Explicit close: kill the tree, remove the persisted screen, idle. */
  terminalClose(id: string): void {
    this.terminalSlot(id).close()
  }

  /** The current attach/resync seed (serialized screen + generation + seq). */
  terminalSnapshot(id: string): TerminalSnapshot {
    return this.terminalSlot(id).snapshot()
  }

  /** Per-session terminal-channel subscription. Mirrors
   *  subscribePromptSuggestion's shape: null when the session is unknown,
   *  the current snapshot alongside the live iterable. Materializes the slot
   *  so a dormant session's persisted screen seeds the snapshot (restart
   *  restore) before any create. Each subscriber gets its own pushable. */
  subscribeTerminal(id: string): {
    iterable: AsyncIterable<TerminalChannelFrame>
    snapshot: TerminalSnapshot | null
    unsubscribe: () => void
  } | null {
    if (!terminalCapability().supported) throw new HttpError(400, 'terminal not supported')
    const resolved = this.deps.host.resolveSession(id)
    if (!resolved.exists) return null
    const slot = this.terminalSlot(id, resolved)
    let subs = this.subscribers.get(id)
    if (!subs) {
      subs = new Set()
      this.subscribers.set(id, subs)
    }
    // Bounded drop-oldest queue: a slow viewer falls behind and resyncs
    // (terminal-resync) rather than blocking the producer or growing RAM.
    const pushable = createPushable<TerminalChannelFrame>(`term-${id.slice(0, 8)}`, 256)
    subs.add(pushable)
    return {
      iterable: pushable.iterable,
      snapshot: slot.snapshot(),
      unsubscribe: () => {
        subs.delete(pushable)
        pushable.end()
        // Identity guard: endTerminalSubscribers (unload/sleep) drops the map
        // entry but leaves this set intact, so a stale unsubscribe running
        // after a re-subscribe must not delete the NEWER set the map now
        // holds — only retire the entry when it is still THIS set.
        if (subs.size === 0 && this.subscribers.get(id) === subs) {
          this.subscribers.delete(id)
        }
      },
    }
  }
}
