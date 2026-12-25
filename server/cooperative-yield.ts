// Cooperative macrotask yielding for tight async producer/consumer loops.
//
// `await Promise.resolve()` only drains microtasks; a turn loop, an SSE parser
// and a pump exchanging already-resolved promises can therefore spin through a
// whole buffered stream before timers, I/O or another session's HTTP callback
// gets a macrotask. SliceBudget bounds each slice by item count (and, when a
// caller opts in, elapsed work time), then yields a real macrotask
// (`setImmediate` on Node, `setTimeout(0)` in DOM-only test/bundle contexts).

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    const g = globalThis as {
      setImmediate?: (callback: () => void) => unknown
    }
    if (typeof g.setImmediate === 'function') {
      g.setImmediate(resolve)
    } else {
      setTimeout(resolve, 0)
    }
  })
}

export interface SliceBudgetOptions {
  /** Optional wall-clock cap for the slice. Defaults to item-count only:
   *  async loops often include idle input waits in wall time, so count is the
   *  reliable fair-scheduling bound unless every iteration is synchronous
   *  CPU-bound work. */
  maxMs?: number
  /** Yield once this many `beforeWork()` calls happened in the slice. */
  maxItems?: number
  /** Test seams. */
  yieldFn?: () => Promise<void>
  now?: () => number
}

export class SliceBudget {
  private readonly maxMs: number
  private readonly maxItems: number
  private readonly yieldFn: () => Promise<void>
  private readonly now: () => number
  private startedAt: number
  private count = 0

  constructor(options: SliceBudgetOptions = {}) {
    this.maxMs = options.maxMs ?? Number.POSITIVE_INFINITY
    this.maxItems = options.maxItems ?? 64
    this.yieldFn = options.yieldFn ?? yieldToEventLoop
    this.now = options.now ?? (() => performance.now())
    this.startedAt = this.now()
  }

  /** Call at the top of each iteration. Yields a macrotask when the slice is
   *  exhausted; resets the slice afterwards. */
  async beforeWork(): Promise<void> {
    this.count += 1
    if (this.count < this.maxItems && this.now() - this.startedAt < this.maxMs) return
    await this.yieldFn()
    this.count = 0
    this.startedAt = this.now()
  }

  reset(): void {
    this.count = 0
    this.startedAt = this.now()
  }
}
