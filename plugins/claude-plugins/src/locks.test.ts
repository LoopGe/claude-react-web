import { describe, expect, it } from 'vitest'
import { rmRf, tempDir } from '../../../server/__test-utils__/index.js'
import { marketplaceOpsLockPath, withMarketplaceOpsLock } from './locks.js'

describe('withMarketplaceOpsLock', () => {
  it('serializes concurrent operations inside one process', async () => {
    const dir = tempDir('mp-lock')
    try {
      const order: string[] = []
      await Promise.all([
        withMarketplaceOpsLock(dir, async () => {
          order.push('a-start')
          await new Promise((resolve) => setTimeout(resolve, 40))
          order.push('a-end')
        }),
        withMarketplaceOpsLock(dir, async () => {
          order.push('b-start')
          order.push('b-end')
        }),
      ])
      expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end'])
    } finally {
      rmRf(dir)
    }
  })

  it('uses one lock path per state dir', () => {
    const dir = tempDir('mp-lock-path')
    try {
      expect(marketplaceOpsLockPath(dir)).toBe(marketplaceOpsLockPath(dir))
      expect(marketplaceOpsLockPath(dir)).not.toBe(marketplaceOpsLockPath(`${dir}-other`))
    } finally {
      rmRf(dir)
    }
  })
})