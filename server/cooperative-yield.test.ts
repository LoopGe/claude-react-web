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

  it('resetAfterWait treats a long wait as idle time and does not yield', async () => {
    let now = 0
    const yieldFn = vi.fn(async () => {})
    const budget = new SliceBudget({ maxItems: 100, maxMs: 5, yieldFn, now: () => now })
    await budget.beforeWork()
    now = 100 // long idle wait before the next item
    budget.resetAfterWait(100)
    await budget.beforeWork()
    expect(yieldFn).not.toHaveBeenCalled()
    // A short wait still counts toward the slice budget.
    now = 106
    await budget.beforeWork()
    expect(yieldFn).toHaveBeenCalledTimes(1)
  })

  it('resetAfterWait ignores waits below the time budget', async () => {
    let now = 0
    const yieldFn = vi.fn(async () => {})
    const budget = new SliceBudget({ maxItems: 100, maxMs: 5, yieldFn, now: () => now })
    now = 3
    budget.resetAfterWait(3)
    await budget.beforeWork()
    now = 6
    await budget.beforeWork()
    expect(yieldFn).toHaveBeenCalledTimes(1)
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
