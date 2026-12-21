import { describe, expect, it } from 'vitest'
import type { ContextUsage } from '../types/context-usage'
import { buildContextView, formatContextShare } from './context-view'

const structured: ContextUsage = {
  totalTokens: 1000,
  maxTokens: 10_000,
  rawMaxTokens: 10_000,
  percentage: 10,
  autoCompactThreshold: 8000,
  autoCompactEnabled: true,
  window: { measured: 1000, limit: 10_000, compactionTrigger: 8000, lastOutput: 10, lastReasoning: 0, model: 'm' },
  estimatedTotal: 1000,
  reconcile: { kind: 'under', residualPct: 0 },
  unattributedTokens: 100,
  compacted: true,
  compactionCount: 2,
  media: { count: 2, bytes: 3000, dims: [{ width: 10, height: 20, mime: 'image/png' }] },
  cache: {
    last: { input: 100, cacheRead: 700, cacheWrite: 200 },
    session: { input: 300, cacheRead: 1400, cacheWrite: 300 },
    misses: 2,
  },
  steps: [
    { seq: 1, messageId: 'a1', model: 'm', prompt: 1000, input: 100, output: 10, reasoning: 0, cacheRead: 700, cacheWrite: 200, delta: 1000, primary: 'chat', label: 'hi' },
    { seq: 2, messageId: 'a2', model: 'm', prompt: 1000, input: 100, output: 5, reasoning: 0, cacheRead: 700, cacheWrite: 200, delta: 0, primary: 'chat', label: 'hi' },
    { seq: 3, messageId: 'a3', model: 'm', prompt: 1000, input: 100, output: 5, reasoning: 0, cacheRead: 700, cacheWrite: 200, delta: 0, primary: 'chat', label: 'hi' },
  ],
  buckets: [
    { id: 'chat', tokens: 600, estimatedTokens: 600, count: 1, items: [] },
    { id: 'files', tokens: 100, estimatedTokens: 100, count: 1, items: [] },
    { id: 'baseline', tokens: 200, estimatedTokens: 200, count: 1, items: [] },
    { id: 'skills', tokens: 100, estimatedTokens: 100, count: 1, items: [] },
  ],
  categories: [
    { name: 'Messages', tokens: 600, kind: 'used' },
    { name: 'Deferred tool', tokens: 50, kind: 'deferred' },
  ],
}

describe('buildContextView', () => {
  it('builds grouped buckets, shares, unattributed, cache and media from the structured payload', () => {
    const view = buildContextView(structured)
    expect(view.hasStructured).toBe(true)
    expect(view.sessionBuckets.map((b) => b.id)).toEqual(['chat', 'files'])
    expect(view.setupBuckets.map((b) => b.id)).toEqual(['baseline', 'skills'])
    expect(view.buckets.find((b) => b.id === 'chat')?.share).toBeCloseTo(0.6)
    expect(view.unattributed).toEqual({ tokens: 100, share: 0.1 })
    expect(view.deferred).toEqual([{ name: 'Deferred tool', tokens: 50 }])
    expect(view.compacted).toBe(true)
    expect(view.cache).toMatchObject({
      lastHit: 70,
      sessionHit: 70,
      low: false,
      scope: 'compaction',
      stepCount: 3,
      misses: 2,
    })
    expect(view.media?.count).toBe(2)
    expect(view.usedPct).toBe(10)
    expect(view.bufferTokens).toBe(2000)
    expect(view.freeTokens).toBe(7000)
  })

  it('flags low cache hit rate after at least three steps', () => {
    const usage: ContextUsage = {
      ...structured,
      cache: {
        last: { input: 300, cacheRead: 700, cacheWrite: 0 },
        session: { input: 600, cacheRead: 400, cacheWrite: 0 },
        misses: 1,
      },
    }
    expect(buildContextView(usage).cache?.low).toBe(true)
  })

  it('keeps legacy categories working when buckets are absent', () => {
    const legacy: ContextUsage = {
      totalTokens: 1000,
      maxTokens: 10_000,
      rawMaxTokens: 10_000,
      percentage: 10,
      categories: [
        { name: 'System prompt', tokens: 200, kind: 'used' },
        { name: 'Messages', tokens: 800, kind: 'used' },
        { name: 'Free space', tokens: 9000, kind: 'free' },
      ],
    }
    const view = buildContextView(legacy)
    expect(view.hasStructured).toBe(false)
    expect(view.setupBuckets.map((b) => b.id)).toEqual(['baseline'])
    expect(view.sessionBuckets.map((b) => b.id)).toEqual(['chat'])
    expect(view.setupBuckets[0]?.tokens).toBe(200)
    expect(view.reconcile.kind).toBe('no_request')
  })

  it('keeps unknown legacy categories under Setup as merged unattributed rows', () => {
    const legacy: ContextUsage = {
      totalTokens: 1000,
      maxTokens: 10_000,
      rawMaxTokens: 10_000,
      percentage: 10,
      categories: [
        { name: 'Custom section A', tokens: 100, kind: 'used' },
        { name: 'Custom section B', tokens: 50, kind: 'used' },
      ],
    }
    const view = buildContextView(legacy)
    expect(view.setupBuckets).toHaveLength(1)
    expect(view.setupBuckets[0]).toMatchObject({ id: 'unattributed', tokens: 150, count: 2 })
    expect(view.setupBuckets[0]?.items.map((item) => item.label)).toEqual(['Custom section A', 'Custom section B'])
    expect(view.sessionBuckets).toEqual([])
  })

  it('formats small shares without misleading zeroes', () => {
    expect(formatContextShare(0.5)).toBe('50%')
    expect(formatContextShare(0.001)).toBe('0.1%')
    expect(formatContextShare(null)).toBe('—')
  })

  it('measures mismatch shares against the unscaled estimate total', () => {
    const view = buildContextView({
      ...structured,
      reconcile: { kind: 'mismatch', overPct: 30 },
      estimatedTotal: 2000,
      buckets: [
        { id: 'chat', tokens: 1500, estimatedTokens: 1500, count: 1, items: [] },
        { id: 'baseline', tokens: 500, estimatedTokens: 500, count: 1, items: [] },
      ],
    })
    expect(view.buckets.reduce((sum, bucket) => sum + bucket.share, 0)).toBeCloseTo(1)
    expect(view.buckets.every((bucket) => bucket.share <= 1)).toBe(true)
  })
})
