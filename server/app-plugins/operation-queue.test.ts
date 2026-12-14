import { describe, expect, it } from 'vitest'
import { OperationQueue } from './operation-queue.js'

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('OperationQueue', () => {
  it('runs one operation at a time in submission order', async () => {
    const queue = new OperationQueue()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const order: string[] = []

    const first = queue.run(async () => {
      order.push('first:start')
      await gate
      order.push('first:end')
    })
    const second = queue.run(async () => {
      order.push('second')
    })

    await tick()
    expect(order).toEqual(['first:start'])
    release()
    await Promise.all([first, second])
    expect(order).toEqual(['first:start', 'first:end', 'second'])
  })

  it('continues after a rejected operation', async () => {
    const queue = new OperationQueue()
    const failed = queue.run(async () => { throw new Error('boom') })
    const next = queue.run(async () => 'ok')
    await expect(failed).rejects.toThrow('boom')
    await expect(next).resolves.toBe('ok')
  })
})