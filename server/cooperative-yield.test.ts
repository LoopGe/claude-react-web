import { describe, expect, it, vi } from 'vitest'
import { SliceBudget, yieldToEventLoop } from './cooperative-yield.js'

describe('SliceBudget', () => {
  it('yields after maxItems iterations and resets the slice', async () => {
    const yieldFn = vi.fn(async () => {})
    const budget = new SliceBudget({ maxItems: 3, maxMs: 10_000, yieldFn, now: () => 0 })
    for (let i = 0; i < 7; i++) await budget.beforeWork()
    // Items 1,2 are free; item 3 yields; items 4,5 free; item 6 yields; item 7 free.
    expect(yieldFn).toHaveBeenCalledTimes(2)
  })

  it('yields when elapsed time exceeds maxMs even below maxItems', async () => {
    let now = 0
    const yieldFn = vi.fn(async () => {})
    const budget = new SliceBudget({ maxItems: 100, maxMs: 5, yieldFn, now: () => now })
    await budget.beforeWork()
    now = 3
    await budget.beforeWork()
    expect(yieldFn).not.toHaveBeenCalled()
    now = 6
    await budget.beforeWork()
    expect(yieldFn).toHaveBeenCalledTimes(1)
    // The slice restarted after the yield.
    now = 10
    await budget.beforeWork()
    expect(yieldFn).toHaveBeenCalledTimes(1)
  })

  it('reset restarts the item/time slice', async () => {
    const yieldFn = vi.fn(async () => {})
    const budget = new SliceBudget({ maxItems: 2, maxMs: 10_000, yieldFn, now: () => 0 })
    await budget.beforeWork()
    budget.reset()
    await budget.beforeWork()
    expect(yieldFn).not.toHaveBeenCalled()
    await budget.beforeWork()
    expect(yieldFn).toHaveBeenCalledTimes(1)
  })

  it('defaults to item-count only so idle waits between items do not yield', async () => {
    let now = 0
    const yieldFn = vi.fn(async () => {})
    const budget = new SliceBudget({ maxItems: 100, yieldFn, now: () => now })
    await budget.beforeWork()
    now = 1_000_000
    await budget.beforeWork()
    expect(yieldFn).not.toHaveBeenCalled()
  })
})

describe('yieldToEventLoop', () => {
  it('lets a previously queued macrotask run before the next slice', async () => {
    const order: string[] = []
    setImmediate(() => order.push('queued'))
    order.push('work')
    await yieldToEventLoop()
    order.push('after')
    expect(order).toEqual(['work', 'queued', 'after'])
  })
})
