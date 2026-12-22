import { describe, expect, it } from 'vitest'
import type { ContextStep } from '../../shared/context-usage'
import { buildAddedBins, buildCacheSeries, buildTotalSeries, addedTokensOf, primaryOfStep } from './context-temporal'

const step = (index: number, prompt: number, delta: number, cacheRead = 0): ContextStep => ({
  seq: index,
  messageId: `m${index}`,
  model: 'm',
  prompt,
  input: Math.max(0, prompt - cacheRead),
  output: 1,
  reasoning: 0,
  cacheRead,
  cacheWrite: 0,
  delta,
  primary: 'chat',
  label: `s${index}`,
})

const steps: ContextStep[] = [
  step(1, 1000, 1000, 0),
  step(2, 1400, 400, 700),
  step(3, 1500, 100, 1400),
  step(4, 2100, 600, 300),
]

describe('context temporal series', () => {
  it('computes added tokens and default primary per step', () => {
    expect(addedTokensOf(steps[0]!, 0)).toBe(1000)
    expect(addedTokensOf(steps[1]!, 1)).toBe(400)
    expect(addedTokensOf({ ...steps[1]!, delta: -50 }, 1)).toBe(0)
    expect(primaryOfStep(steps[0]!, 0)).toBe('chat')
    const bare = { ...steps[0]!, primary: undefined }
    expect(primaryOfStep(bare, 0)).toBe('baseline')
    expect(primaryOfStep(bare, 2)).toBe('chat')
  })

  it('bins Added steps, excludes the first bin from the peak, and labels the axis', () => {
    const bins = buildAddedBins(steps, 4)
    expect(bins.bins).toHaveLength(4)
    expect(bins.bins.map((bin) => bin.tokens)).toEqual([1000, 400, 100, 600])
    expect(bins.peak).toBe(600)
    expect(bins.peakIndex).toBe(3)
    expect(bins.leftText).toBe('#1 · 1.0k')
    expect(bins.rightText).toBe('#4 · 2.1k')
    expect(bins.bins[0]?.buckets).toContain('chat')
    // Bar heights are clamped to the 40px plot height: the first bin's initial
    // prompt (excluded from peak) would otherwise grow far past the chart.
    expect(bins.bins.map((bin) => bin.height)).toEqual([40, 27, 7, 40])
  })

  it('clamps a first-bin prompt that dwarfs the delta peak', () => {
    const hugeStart: ContextStep[] = [
      step(1, 88_000, 88_000),
      step(2, 99_000, 11_000),
      step(3, 100_000, 1_000),
      step(4, 100_500, 500),
    ]
    const bins = buildAddedBins(hugeStart, 4)
    expect(bins.peak).toBe(11_000)
    expect(bins.bins[0]?.height).toBe(40)
    expect(bins.bins.every((bin) => bin.height <= 40)).toBe(true)
  })

  it('limits the number of columns to the step count', () => {
    const bins = buildAddedBins(steps.slice(0, 2), 48)
    expect(bins.bins).toHaveLength(2)
    expect(bins.count).toBe(2)
  })

  it('builds cumulative growth and cache-hit series', () => {
    const total = buildTotalSeries(steps, 2000)
    expect(total.points).toEqual([1000, 1400, 1500, 2100])
    expect(total.max).toBe(2100)
    expect(total.leftText).toContain('#1')
    const cache = buildCacheSeries(steps)
    expect(cache.points).toEqual([0, 50, 93, 14])
    expect(cache.lastPct).toBe(14)
    expect(buildCacheSeries([]).lastPct).toBeNull()
  })
})
