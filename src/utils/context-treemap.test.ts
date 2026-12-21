import { describe, expect, it } from 'vitest'
import type { ContextUsage } from '../types/context-usage'
import { buildContextView } from './context-view'
import { buildContextMapItems, layoutTreemap } from './context-treemap'

const usage: ContextUsage = {
  totalTokens: 10_000,
  maxTokens: 100_000,
  rawMaxTokens: 100_000,
  percentage: 10,
  window: { measured: 10_000, limit: 100_000, lastOutput: 0, lastReasoning: 0 },
  estimatedTotal: 10_000,
  reconcile: { kind: 'under' },
  unattributedTokens: 0,
  buckets: [
    { id: 'chat', tokens: 5000, estimatedTokens: 5000, count: 1, items: [] },
    { id: 'baseline', tokens: 4000, estimatedTokens: 4000, count: 1, items: [] },
    { id: 'files', tokens: 100, estimatedTokens: 100, count: 1, items: [] },
    { id: 'skills', tokens: 100, estimatedTokens: 100, count: 1, items: [] },
  ],
}

describe('context treemap', () => {
  it('folds small buckets into a Setup/Session tile', () => {
    const view = buildContextView(usage)
    const items = buildContextMapItems(view)
    const small = items.find((item) => item.kind === 'small')
    expect(small?.value).toBe(200)
    expect(small?.allSetup).toBe(false) // files is a Session bucket
    expect(small?.bucketIds.sort()).toEqual(['files', 'skills'])
    expect(items.filter((item) => item.kind === 'bucket').map((item) => item.id)).toEqual(['chat', 'baseline'])
  })

  it('marks a small-set tile as Setup when every folded bucket is Setup', () => {
    const view = buildContextView({
      ...usage,
      buckets: [
        { id: 'chat', tokens: 8000, estimatedTokens: 8000, count: 1, items: [] },
        { id: 'skills', tokens: 100, estimatedTokens: 100, count: 1, items: [] },
        { id: 'memory', tokens: 100, estimatedTokens: 100, count: 1, items: [] },
      ],
    })
    const small = buildContextMapItems(view).find((item) => item.kind === 'small')
    expect(small?.allSetup).toBe(true)
  })

  it('adds an Unattributed tile when its share crosses the threshold', () => {
    const view = buildContextView({ ...usage, unattributedTokens: 300 })
    const items = buildContextMapItems(view)
    expect(items.some((item) => item.kind === 'other' && item.id === 'unattributed')).toBe(true)
  })

  it('lays out non-overlapping rectangles that cover the canvas', () => {
    const view = buildContextView(usage)
    const items = buildContextMapItems(view)
    const rects = layoutTreemap(items.map((item) => ({ key: item.key, value: item.value })))
    expect(rects).toHaveLength(items.length)
    let area = 0
    for (const rect of rects) {
      expect(rect.x).toBeGreaterThanOrEqual(0)
      expect(rect.y).toBeGreaterThanOrEqual(0)
      expect(rect.x + rect.w).toBeLessThanOrEqual(1.0001)
      expect(rect.y + rect.h).toBeLessThanOrEqual(1.0001)
      expect(rect.w).toBeGreaterThan(0)
      expect(rect.h).toBeGreaterThan(0)
      area += rect.w * rect.h
    }
    expect(area).toBeCloseTo(1, 5)
    // No two rectangles overlap.
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i]!
        const b = rects[j]!
        const overlapW = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
        const overlapH = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
        expect(Math.max(0, overlapW) * Math.max(0, overlapH)).toBeLessThan(1e-9)
      }
    }
    // Larger values get larger areas.
    const byKey = new Map(rects.map((rect) => [rect.key, rect]))
    const chat = byKey.get('bucket:chat')!
    const base = byKey.get('bucket:baseline')!
    expect(chat.w * chat.h).toBeGreaterThan(base.w * base.h)
  })

  it('returns no rectangles for empty or zero-value input', () => {
    expect(layoutTreemap([])).toEqual([])
    expect(layoutTreemap([{ key: 'a', value: 0 }])).toEqual([])
  })
})
