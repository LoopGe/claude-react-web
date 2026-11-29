// server/providers/native/task-output-ring.test.ts
import { describe, expect, it } from 'vitest'
import { TaskOutputRing } from './task-output-ring.js'

const enc = (text: string) => Buffer.from(text, 'utf8')

describe('TaskOutputRing', () => {
  it('keeps one run-level byte axis across both channels', () => {
    const ring = new TaskOutputRing()
    ring.push('stdout', enc('out'))
    ring.push('stderr', enc('err'))
    const snap = ring.readFrom()
    expect(snap.total).toBe(6)
    expect(snap.chunks.map((c) => [c.at, c.bytes, c.channel, c.text])).toEqual([
      [0, 3, 'stdout', 'out'],
      [3, 3, 'stderr', 'err'],
    ])
  })

  it('merges adjacent same-channel bytes but never across a channel switch', () => {
    const ring = new TaskOutputRing()
    ring.push('stdout', enc('a'))
    ring.push('stdout', enc('b'))
    ring.push('stderr', enc('c'))
    ring.push('stdout', enc('d'))
    const snap = ring.readFrom()
    expect(snap.chunks).toHaveLength(3)
    // The merged chunk keeps the FIRST span's offset and grows its bytes.
    expect(snap.chunks[0]).toMatchObject({ at: 0, bytes: 2, channel: 'stdout', text: 'ab' })
    expect(snap.chunks[2]).toMatchObject({ at: 3, bytes: 1, channel: 'stdout', text: 'd' })
  })

  it('does not merge beyond the per-chunk span', () => {
    const ring = new TaskOutputRing()
    ring.push('stdout', Buffer.alloc(4 * 1024, 0x61))
    ring.push('stdout', Buffer.alloc(4 * 1024, 0x62))
    expect(ring.readFrom().chunks).toHaveLength(2)
  })

  it('drops the head on overflow, advancing earliest without re-basing total', () => {
    const ring = new TaskOutputRing(8)
    // Interleaved channels: same-channel neighbours would merge into one
    // 12-byte chunk and overflow would drop it whole.
    ring.push('stdout', enc('abcd'))
    ring.push('stderr', enc('efgh'))
    ring.push('stdout', enc('ijkl'))
    const snap = ring.readFrom()
    expect(snap.total).toBe(12)
    expect(snap.earliest).toBe(4)
    expect(snap.chunks.map((c) => c.at)).toEqual([4, 8])

    const stale = ring.readFrom(0)
    expect(stale.lossy).toBe(true)
    expect(stale.chunks[0].at).toBe(4)
  })

  it('reports a cursor ahead of the stream instead of waiting from a future offset', () => {
    const ring = new TaskOutputRing()
    ring.push('stdout', enc('ab'))
    const snap = ring.readFrom(5)
    expect(snap).toMatchObject({ total: 2, earliest: 0, cursorAhead: true, chunks: [] })
  })

  it('decodes a code point split across pushes once, on the later chunk', () => {
    const ring = new TaskOutputRing()
    const bytes = enc('你')
    expect(bytes.byteLength).toBe(3)
    ring.push('stdout', bytes.subarray(0, 2))
    ring.push('stdout', bytes.subarray(2))
    const snap = ring.readFrom()
    expect(snap.chunks.map((c) => c.text).join('')).toBe('你')
    expect(snap.total).toBe(3)
  })

  it('does not mutate a snapshot that was already handed out', () => {
    const ring = new TaskOutputRing()
    ring.push('stdout', enc('a'))
    const before = ring.readFrom()
    ring.push('stdout', enc('b'))
    expect(before.chunks[0].text).toBe('a')
    expect(before.chunks[0].bytes).toBe(1)
    expect(ring.readFrom().chunks[0].text).toBe('ab')
  })

  it('bounds the chunk count when both channels interleave in tiny pieces', () => {
    const ring = new TaskOutputRing(1024 * 1024)
    for (let i = 0; i < 5000; i++) {
      ring.push(i % 2 === 0 ? 'stdout' : 'stderr', enc('x'))
    }
    const snap = ring.readFrom()
    expect(snap.chunks.length).toBeLessThanOrEqual(4096)
    // Dropping the head is the loss mechanism; the axis itself never moves.
    expect(snap.earliest).toBeGreaterThan(0)
    expect(snap.total).toBe(5000)
  })

  it('flushes the trailing decoder state at close and refuses later pushes', () => {
    const ring = new TaskOutputRing()
    const bytes = enc('你')
    // Two of the three bytes: the flush can only report the incomplete tail as
    // a replacement character, never the whole code point.
    ring.push('stdout', bytes.subarray(0, 2))
    ring.close()
    ring.push('stdout', enc('ignored'))
    const snap = ring.readFrom()
    expect(snap.chunks.map((c) => c.text).join('')).toBe('\ufffd')
    expect(snap.total).toBe(2)
    expect(snap.chunks.at(-1)).toMatchObject({ at: 2, bytes: 0 })
  })
})
