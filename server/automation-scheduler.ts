// Per-host automation scheduler loop.
//
// Every host sharing the state dir runs this loop; correctness across hosts
// comes from AutomationStore's per-run claim (a due record carries a lease
// claim, and peers skip an unexpired claim), not from a global leader. The
// loop ticks once a second (unref'd) so triggers fire within ~1s of due time,
// adopts another host's writes on the poll cadence, and wakes immediately
// after a local create / edit / resume / run-now.

import { createLogger } from './log.js'
import type { AutomationService } from './automation-service.js'

const log = createLogger('automation')

export interface AutomationSchedulerOptions {
  service: AutomationService
  /** Tick cadence (default 1000 ms). */
  tickMs?: number
  /** Peer-store sync cadence (default 2000 ms, matching the other shared stores). */
  syncMs?: number
  now?: () => number
}

export class AutomationScheduler {
  private readonly service: AutomationService
  private readonly tickMs: number
  private readonly syncMs: number
  private readonly now: () => number
  private timer: ReturnType<typeof setInterval> | null = null
  private unsubscribeWake: (() => void) | null = null
  private stopped = true
  private lastSync = 0
  private ticking: Promise<void> | null = null
  private pendingTick = false

  constructor(opts: AutomationSchedulerOptions) {
    this.service = opts.service
    this.tickMs = opts.tickMs ?? 1_000
    this.syncMs = opts.syncMs ?? 2_000
    this.now = opts.now ?? (() => Date.now())
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.lastSync = this.now()
    this.service.publishSnapshot()
    this.unsubscribeWake = this.service.onScheduleChanged(() => this.requestTick())
    this.timer = setInterval(() => this.requestTick(), this.tickMs)
    this.timer.unref?.()
    this.requestTick()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.unsubscribeWake?.()
    this.unsubscribeWake = null
    this.pendingTick = false
  }

  /** Resolves when any in-flight tick settles (tests / shutdown). */
  async drain(): Promise<void> {
    await this.ticking
  }

  private requestTick(): void {
    if (this.stopped) return
    if (this.ticking) {
      this.pendingTick = true
      return
    }
    this.ticking = this.run().finally(() => {
      this.ticking = null
      if (this.pendingTick && !this.stopped) {
        this.pendingTick = false
        this.requestTick()
      }
    })
  }

  private async run(): Promise<void> {
    try {
      const now = this.now()
      if (now - this.lastSync >= this.syncMs) {
        this.lastSync = now
        await this.service.refreshFromDisk()
      }
      await this.service.tick(this.now())
    } catch (err) {
      log.warn(`automation tick failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}
