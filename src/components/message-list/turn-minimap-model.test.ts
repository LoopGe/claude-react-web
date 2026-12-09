import { describe, expect, it } from 'vitest'
import type { PinnedMessageRow } from '../../utils/outline-merge'
import {
  MAX_TICKS,
  bucketOfOrdinal,
  bucketTurns,
  buildMarkers,
  markerPosition,
  pointerToTurnIndex,
  turnSelectionKey,
} from './turn-minimap-model'

function row(id: string, loaded: boolean, index: number | null = loaded ? 0 : null): PinnedMessageRow {
  return {
    id,
    uuid: id,
    seq: Number(id.replace(/\D/g, '')) || 0,
    text: id,
    response: '',
    index,
    loaded,
  }
}

describe('bucketTurns', () => {
  it('is one bucket per turn under the cap', () => {
    expect(bucketTurns(3)).toEqual([
      { first: 0, size: 1 },
      { first: 1, size: 1 },
      { first: 2, size: 1 },
    ])
  })

  it('caps at MAX_TICKS and keeps the newest turn its own final marker', () => {
    const buckets = bucketTurns(MAX_TICKS + 55)
    expect(buckets).toHaveLength(MAX_TICKS)
    expect(buckets[buckets.length - 1]).toEqual({ first: MAX_TICKS + 54, size: 1 })
    expect(buckets.reduce((sum, bucket) => sum + bucket.size, 0)).toBe(MAX_TICKS + 55)
    // Contiguous, non-empty spans covering the whole session.
    let next = 0
    for (const bucket of buckets) {
      expect(bucket.first).toBe(next)
      expect(bucket.size).toBeGreaterThan(0)
      next += bucket.size
    }
  })
})

describe('buildMarkers', () => {
  it('represents a bucket by its first LOADED turn, falling back to its first turn', () => {
    const rows = [row('u0', false), row('u1', true, 2), row('u2', true, 4)]
    expect(buildMarkers(rows).map((marker) => [marker.rowIndex, marker.loadedCount, marker.firstOrdinal, marker.lastOrdinal])).toEqual([
      [0, 0, 1, 1],
      [1, 1, 2, 2],
      [2, 1, 3, 3],
    ])
  })

  it('keeps the first loaded turn as the target inside a bucketed span', () => {
    const rows = Array.from({ length: MAX_TICKS + 55 }, (_, index) => row(`u${index}`, index >= 1 && index < 4, index))
    const markers = buildMarkers(rows)
    // The first body bucket spans u0–u1; u1 is its first loaded turn.
    expect(markers[0].rowIndex).toBe(1)
    expect(markers[0].loadedCount).toBe(1)
    expect(markers[markers.length - 1].rowIndex).toBe(MAX_TICKS + 54)
  })
})

describe('bucketOfOrdinal', () => {
  it('finds the bucket whose span contains the ordinal', () => {
    const buckets = [
      { first: 0, size: 3 },
      { first: 3, size: 2 },
      { first: 5, size: 1 },
    ]
    expect(bucketOfOrdinal(buckets, 0)).toBe(0)
    expect(bucketOfOrdinal(buckets, 2)).toBe(0)
    expect(bucketOfOrdinal(buckets, 3)).toBe(1)
    expect(bucketOfOrdinal(buckets, 4)).toBe(1)
    expect(bucketOfOrdinal(buckets, 5)).toBe(2)
  })
})

describe('marker geometry', () => {
  it('spaces markers evenly by index', () => {
    expect(markerPosition(0, 5)).toBe(0)
    expect(markerPosition(2, 5)).toBe(0.5)
    expect(markerPosition(4, 5)).toBe(1)
    expect(markerPosition(0, 1)).toBe(0)
  })

  it('snaps a pointer to the nearest marker and clamps to the ends', () => {
    expect(pointerToTurnIndex(100, 100, 400, 5)).toBe(0)
    expect(pointerToTurnIndex(300, 100, 400, 5)).toBe(2)
    expect(pointerToTurnIndex(500, 100, 400, 5)).toBe(4)
    expect(pointerToTurnIndex(0, 100, 400, 5)).toBe(0)
    expect(pointerToTurnIndex(1, 100, 0, 5)).toBe(0)
  })
})

describe('turnSelectionKey', () => {
  it('survives the loaded id swap because it keys on uuid, then seq', () => {
    expect(turnSelectionKey({ ...row('a', true), uuid: 'u1', seq: 7 })).toBe('u1')
    expect(turnSelectionKey({ ...row('b', true), uuid: null, seq: 9 })).toBe('seq:9')
  })
})