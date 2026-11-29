import { describe, expect, it } from 'vitest'
import { applyTaskOutputFrame, type TaskOutputState } from './useTaskOutputStore'

const EMPTY: TaskOutputState = { text: '', live: true, lossy: false, error: null }

const chunk = (at: number, text: string, channel: 'stdout' | 'stderr' = 'stdout') => ({
  at, bytes: text.length, channel, text,
})

describe('applyTaskOutputFrame', () => {
  it('appends increments in order and keeps the stream live', () => {
    const a = applyTaskOutputFrame(EMPTY, { reset: false, chunks: [chunk(0, 'one\n')] })
    const b = applyTaskOutputFrame(a, { reset: false, chunks: [chunk(4, 'two\n', 'stderr')] })
    expect(b.text).toBe('one\ntwo\n')
    expect(b.live).toBe(true)
  })

  it('replaces the tail on a reset snapshot', () => {
    const seeded = applyTaskOutputFrame(EMPTY, { reset: false, chunks: [chunk(0, 'stale')] })
    const snap = applyTaskOutputFrame(seeded, { reset: true, chunks: [chunk(0, 'fresh')] })
    expect(snap.text).toBe('fresh')
  })

  it('marks a gap the server reported, and latches it', () => {
    const a = applyTaskOutputFrame(EMPTY, { reset: true, chunks: [chunk(0, 'a')] })
    const b = applyTaskOutputFrame(a, { reset: false, lossy: true, chunks: [chunk(99, 'b')] })
    expect(b.text).toContain('[earlier output dropped]')
    expect(b.text.endsWith('b')).toBe(true)
    expect(b.lossy).toBe(true)
    const c = applyTaskOutputFrame(b, { reset: false, chunks: [chunk(100, 'c')] })
    expect(c.lossy).toBe(true)
  })

  it('ends the live indicator on closed without dropping the text', () => {
    const a = applyTaskOutputFrame(EMPTY, { reset: false, chunks: [chunk(0, 'done')] })
    const b = applyTaskOutputFrame(a, { reset: false, closed: true, chunks: [] })
    expect(b.text).toBe('done')
    expect(b.live).toBe(false)
  })

  it('bounds the retained text', () => {
    let state = EMPTY
    const big = 'x'.repeat(64 * 1024)
    for (let i = 0; i < 6; i++) state = applyTaskOutputFrame(state, { reset: false, chunks: [chunk(i * big.length, big)] })
    expect(state.text.length).toBeLessThan(140 * 1024)
    expect(state.text.includes('…[earlier output dropped]')).toBe(true)
  })
})
