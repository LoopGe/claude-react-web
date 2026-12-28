import { describe, expect, it, vi } from 'vitest'
import { SessionDeletionRegistry } from './session-deletion-registry.js'

describe('SessionDeletionRegistry', () => {
  it('tracks active delete attempts and only clears the gate when the last fails with resume allowed', () => {
    const registry = new SessionDeletionRegistry()
    expect(registry.isTombstoned('s1')).toBe(false)

    registry.beginDeletion('s1')
    registry.beginDeletion('s1')
    expect(registry.hasActiveDeletion('s1')).toBe(true)
    expect(registry.isTombstoned('s1')).toBe(true)

    registry.failDeletion('s1', true)
    expect(registry.hasActiveDeletion('s1')).toBe(true)
    expect(registry.isTombstoned('s1')).toBe(true)

    registry.failDeletion('s1', true)
    expect(registry.hasActiveDeletion('s1')).toBe(false)
    expect(registry.isTombstoned('s1')).toBe(false)
  })

  it('keeps the active gate on a failed delete when allowResume is false', () => {
    const registry = new SessionDeletionRegistry()
    registry.beginDeletion('s1')
    registry.failDeletion('s1', false)
    expect(registry.hasActiveDeletion('s1')).toBe(false)
    expect(registry.isTombstoned('s1')).toBe(true)
  })

  it('completes ordinary deletes with a persistent tombstone and allows explicit adoption', () => {
    const registry = new SessionDeletionRegistry()
    registry.beginDeletion('s1')
    registry.finishOrdinaryDeletion('s1')
    expect(registry.isTombstoned('s1')).toBe(true)
    expect(registry.isOrdinaryTombstoned('s1')).toBe(true)
    expect(registry.hasActiveDeletion('s1')).toBe(false)

    registry.allowExplicitAdoption('s1')
    expect(registry.isTombstoned('s1')).toBe(false)

    registry.beginDeletion('s1')
    registry.allowExplicitAdoption('s1')
    expect(registry.isTombstoned('s1')).toBe(true)
  })

  it('keeps permanent tombstones across adoption and ordinary-delete cleanup', () => {
    const registry = new SessionDeletionRegistry()
    registry.beginDeletion('s1')
    registry.finishOrdinaryDeletion('s1')
    registry.beginDeletion('s1')
    registry.finishPermanentDeletion('s1')
    expect(registry.isPermanentlyDeleted('s1')).toBe(true)
    expect(registry.isOrdinaryTombstoned('s1')).toBe(false)
    expect(registry.hasActiveDeletion('s1')).toBe(false)
    expect(registry.isTombstoned('s1')).toBe(true)

    registry.allowExplicitAdoption('s1')
    expect(registry.isTombstoned('s1')).toBe(true)

    registry.beginDeletion('s1')
    registry.finishOrdinaryDeletion('s1')
    expect(registry.isPermanentlyDeleted('s1')).toBe(true)
    expect(registry.isOrdinaryTombstoned('s1')).toBe(false)
    expect(registry.hasActiveDeletion('s1')).toBe(false)
  })

  it('clears only an ordinary tombstone and tracks permanent-clear replacements', () => {
    const registry = new SessionDeletionRegistry()
    registry.beginDeletion('s1')
    registry.finishOrdinaryDeletion('s1')
    registry.clearOrdinaryTombstone('s1')
    expect(registry.isTombstoned('s1')).toBe(false)

    expect(registry.replacementForPermanentClear('s1')).toBeUndefined()
    registry.setPermanentClearReplacement('s1', 'y1')
    expect(registry.replacementForPermanentClear('s1')).toBe('y1')
    registry.clearPermanentClearReplacement('s1')
    expect(registry.replacementForPermanentClear('s1')).toBeUndefined()
  })

  it('serializes title writes and skips writes after the id becomes tombstoned', async () => {
    const registry = new SessionDeletionRegistry()
    const order: string[] = []
    let releaseFirst!: () => void
    const first = new Promise<void>((resolve) => { releaseFirst = resolve })

    registry.trackTitleWrite('s1', async () => {
      order.push('first:start')
      await first
      order.push('first:end')
    })
    const queued = vi.fn(async () => { order.push('second') })
    registry.trackTitleWrite('s1', queued)

    let waitDone = false
    const wait = registry.waitForTitleWrites('s1').then(() => { waitDone = true })
    expect(waitDone).toBe(false)
    releaseFirst()
    await wait
    expect(order).toEqual(['first:start', 'first:end', 'second'])
    expect(queued).toHaveBeenCalledTimes(1)

    registry.beginDeletion('s1')
    registry.trackTitleWrite('s1', queued)
    expect(queued).toHaveBeenCalledTimes(1)
    await registry.waitForTitleWrites('s1')
  })

  it('guards a queued write that starts after deletion tombstoned the id', async () => {
    const registry = new SessionDeletionRegistry()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    registry.trackTitleWrite('s1', async () => { await gate })
    const skipped = vi.fn(async () => {})
    registry.trackTitleWrite('s1', skipped)
    registry.beginDeletion('s1')
    release()
    await registry.waitForTitleWrites('s1')
    expect(skipped).not.toHaveBeenCalled()
  })
})
