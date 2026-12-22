// Temporal-strip data model for the Context tab: Added-over-time bins,
// cumulative growth points and cache-hit-rate points. Pure.

import type { ContextBucketId, ContextStep } from '../../shared/context-usage'

export interface AddedBin {
  /** Inclusive step index range [start, end). */
  start: number
  end: number
  tokens: number
  /** Dominant bucket for the bin's bars. */
  primary: ContextBucketId
  /** Every bucket contributing to the bin (for focus highlighting). */
  buckets: ContextBucketId[]
  /** Bar height in px on the Added chart's 40px inner plot height. */
  height: number
}

/** Inner plot height of the Added-over-time bars: `.ctx-temporal-bars` is
 *  44px tall with 3px top + 1px bottom padding. Heights never exceed it. */
const ADDED_BAR_MAX_HEIGHT = 40

export interface AddedBins {
  bins: AddedBin[]
  peak: number
  peakIndex: number
  count: number
  leftText: string
  rightText: string
}

export function shortTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 10_000) return `${Math.round(value / 1000)}k`
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  return String(Math.round(value))
}

export function addedTokensOf(step: ContextStep, index: number): number {
  if (index === 0) return Math.max(0, step.prompt)
  return Math.max(0, step.delta)
}

export function primaryOfStep(step: ContextStep, index: number): ContextBucketId {
  if (step.primary) return step.primary
  return index === 0 ? 'baseline' : 'chat'
}

function forEachBin(cols: number, n: number, fn: (bin: number, start: number, end: number) => void): void {
  for (let b = 0; b < cols; b++) {
    const start = Math.floor((b / cols) * n)
    const end = Math.min(n, Math.max(start + 1, Math.floor(((b + 1) / cols) * n)))
    fn(b, start, end)
  }
}

/** Bin the measured steps into at most `maxCols` buckets for the Added chart. */
export function buildAddedBins(steps: readonly ContextStep[], maxCols: number): AddedBins {
  const n = steps.length
  const cols = Math.max(1, Math.min(maxCols, n))
  const bins: AddedBin[] = []
  if (n === 0) {
    return { bins: [], peak: 1, peakIndex: 0, count: 0, leftText: '', rightText: '' }
  }
  forEachBin(cols, n, (_b, start, end) => {
    let tokens = 0
    const byBucket = new Map<ContextBucketId, number>()
    for (let i = start; i < end; i++) {
      const step = steps[i]!
      const add = addedTokensOf(step, i)
      tokens += add
      const primary = primaryOfStep(step, i)
      byBucket.set(primary, (byBucket.get(primary) ?? 0) + Math.max(1, add))
    }
    let primary: ContextBucketId = 'chat'
    let best = -1
    for (const [id, amount] of byBucket) {
      if (amount > best) {
        best = amount
        primary = id
      }
    }
    bins.push({
      start,
      end,
      tokens,
      primary,
      buckets: [...byBucket.keys()],
      height: 0,
    })
  })

  let peak = 0
  let peakIndex = 0
  for (let b = cols >= 4 ? 1 : 0; b < cols; b++) {
    if (bins[b]!.tokens > peak) {
      peak = bins[b]!.tokens
      peakIndex = b
    }
  }
  if (peak <= 0) {
    peak = Math.max(1, bins[0]?.tokens ?? 0)
    peakIndex = 0
  }
  // The first bin holds the initial prompt and is excluded from `peak` when
  // the chart has enough steps, so its ratio can far exceed 1; clamp every
  // bar to the plot height instead of letting it grow out of the chart.
  for (const bin of bins) {
    bin.height = bin.tokens > 0
      ? Math.max(3, Math.min(ADDED_BAR_MAX_HEIGHT, Math.round((bin.tokens / peak) * ADDED_BAR_MAX_HEIGHT)))
      : 0
  }
  const first = steps[0]!
  const last = steps[n - 1]!
  return {
    bins,
    peak,
    peakIndex,
    count: n,
    leftText: `#1 · ${shortTokens(first.prompt)}`,
    rightText: `#${n} · ${shortTokens(last.prompt)}`,
  }
}

export interface TotalSeries {
  points: number[]
  max: number
  leftText: string
  rightText: string
}

/** Cumulative-growth points (one measured prompt per step). */
export function buildTotalSeries(steps: readonly ContextStep[], threshold?: number): TotalSeries {
  const points = steps.map((step) => step.prompt)
  const max = Math.max(1, threshold ?? 0, ...points)
  const first = steps[0]
  const last = steps[steps.length - 1]
  return {
    points,
    max,
    leftText: first ? `#1 · ${shortTokens(first.prompt)}` : '',
    rightText: last ? `#${steps.length} · ${shortTokens(last.prompt)}` : '',
  }
}

export interface CacheSeries {
  points: number[]
  lastPct: number | null
  max: number
}

/** Cache-hit percentage per measured step (0..100). */
export function buildCacheSeries(steps: readonly ContextStep[]): CacheSeries {
  const points = steps.map((step) => (step.prompt > 0 ? Math.round((step.cacheRead / step.prompt) * 100) : 0))
  return {
    points,
    lastPct: points.length > 0 ? points[points.length - 1]! : null,
    max: 100,
  }
}
