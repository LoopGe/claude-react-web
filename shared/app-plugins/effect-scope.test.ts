import { describe, expect, it, vi } from 'vitest'
import { EffectScope } from './effect-scope.js'

describe('EffectScope', () => {
  it('runs cleanups in LIFO order and dispose is idempotent', async () => {
    const order: string[] = []
    const scope = new EffectScope()
    scope.effect(() => () => {
      order.push('first')
    })
    scope.effect(() => () => {
      order.push('second')
    })
    await scope.dispose()
    await scope.dispose()
    expect(order).toEqual(['second', 'first'])
  })

  it('reverts an effect early and skips it at teardown', async () => {
    const order: string[] = []
    const scope = new EffectScope()
    const revert = scope.effect(() => () => {
      order.push('effect')
    })
    revert()
    revert()
    expect(order).toEqual(['effect'])
    await scope.dispose()
    expect(order).toEqual(['effect'])
  })

  it('awaits an async setup before running its cleanup', async () => {
    const order: string[] = []
    const scope = new EffectScope()
    scope.effect(async () => {
      await Promise.resolve()
      order.push('setup')
      return () => {
        order.push('cleanup')
      }
    })
    await scope.dispose()
    expect(order).toEqual(['setup', 'cleanup'])
  })

  it('reports a rejected async setup and still runs other cleanups', async () => {
    const warnings: string[] = []
    const order: string[] = []
    const scope = new EffectScope({ onWarn: (m) => warnings.push(m) })
    scope.effect(async () => {
      throw new Error('setup boom')
    }, 'bad-setup')
    scope.effect(() => () => {
      order.push('cleanup')
    })
    await scope.dispose()
    expect(warnings.some((m) => m.includes('bad-setup') && m.includes('setup failed'))).toBe(true)
    expect(order).toEqual(['cleanup'])
  })

  it('runs every cleanup and aggregates failures', async () => {
    const order: string[] = []
    const scope = new EffectScope({ onWarn: () => {} })
    scope.effect(() => () => {
      order.push('first')
      throw new Error('first')
    })
    scope.effect(() => () => {
      order.push('second')
    })
    await expect(scope.dispose()).rejects.toBeInstanceOf(AggregateError)
    expect(order).toEqual(['second', 'first'])
  })

  it('aborts the signal before cleanups and closes the scope', async () => {
    const warnings: string[] = []
    const order: string[] = []
    const scope = new EffectScope({ onWarn: (m) => warnings.push(m) })
    scope.signal.addEventListener('abort', () => order.push('abort'))
    scope.effect(() => () => {
      order.push('cleanup')
    })
    scope.abort()
    const late = vi.fn(() => () => {})
    scope.effect(late, 'late')
    await scope.dispose()
    expect(order).toEqual(['abort', 'cleanup'])
    expect(late).not.toHaveBeenCalled()
    expect(warnings.some((m) => m.includes('late'))).toBe(true)
  })

  it('refuses an effect registered from a cleanup', async () => {
    const run = vi.fn(() => () => {})
    const scope = new EffectScope({ onWarn: () => {} })
    scope.effect(() => () => {
      scope.effect(run, 'nested')
    })
    await scope.dispose()
    expect(run).not.toHaveBeenCalled()
  })

  it('shares one teardown when an abort listener re-enters dispose()', async () => {
    const order: string[] = []
    const scope = new EffectScope()
    scope.effect(() => () => {
      order.push('first')
    })
    scope.effect(() => () => {
      order.push('second')
    })
    scope.effect(() => () => {
      order.push('third')
    })
    let reentrant: Promise<void> | undefined
    scope.signal.addEventListener('abort', () => {
      reentrant = scope.dispose()
    })
    await scope.dispose()
    await reentrant
    expect(order).toEqual(['third', 'second', 'first'])
  })

  it('propagates a synchronous execute throw and registers nothing', async () => {
    const scope = new EffectScope()
    expect(() =>
      scope.effect(() => {
        throw new Error('execute boom')
      }),
    ).toThrow('execute boom')
    await expect(scope.dispose()).resolves.toBeUndefined()
  })
})
