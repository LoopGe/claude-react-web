// Pure geometry/model for the turn minimap: which markers exist, which full-
// session turn each marker represents, and how a pointer position maps to one.
//
// The rail is INDEX-proportional, not scroll-proportional: markers sit at an
// even spacing derived from the COMPLETE outline order (`PinnedMessageRow[]`),
// so the rail keeps the session's shape while only a window of rows is
// loaded. Above MAX_TICKS the old turns are evenly bucketed; the newest turn
// always keeps its own dedicated final bucket so it stays individually
// selectable.

import type { PinnedMessageRow } from '../../utils/outline-merge'

export const MAX_TICKS = 45

export interface TurnBucket {
  /** Index into the rows array of the bucket's first turn. */
  first: number
  /** Number of turns this marker covers (1 when under the cap). */
  size: number
}

export interface TurnMarker {
  /** Index into `rows` of the representative turn (the first LOADED turn in
   *  the bucket when one exists, else the bucket's first turn). */
  rowIndex: number
  row: PinnedMessageRow
  /** 1-based full-session ordinals of the bucket's span. */
  firstOrdinal: number
  lastOrdinal: number
  /** How many turns in this bucket are loaded. */
  loadedCount: number
  /** Size of the bucket in turns (1 when under the cap). */
  size: number
}

/** A marker's stable identity across load: the loaded row id changes when an
 *  outline-only entry pages in, but uuid/seq do not. */
export function turnSelectionKey(row: PinnedMessageRow): string {
  return row.uuid ?? `seq:${row.seq}`
}

export function bucketTurns(count: number): TurnBucket[] {
  if (count <= MAX_TICKS) {
    return Array.from({ length: count }, (_, index) => ({ first: index, size: 1 }))
  }
  const bodyTicks = MAX_TICKS - 1
  const per = (count - 1) / bodyTicks
  const body = Array.from({ length: bodyTicks }, (_, b) => {
    const first = Math.floor(b * per)
    const end = b === bodyTicks - 1 ? count - 1 : Math.floor((b + 1) * per)
    return { first, size: Math.max(1, end - first) }
  })
  return [...body, { first: count - 1, size: 1 }]
}

/** Resolve every bucket to its representative: the first loaded turn when the
 *  bucket contains one (click jumps), else the bucket's first turn (click
 *  pages that turn in). */
export function buildMarkers(rows: readonly PinnedMessageRow[]): TurnMarker[] {
  return bucketTurns(rows.length).map((bucket) => {
    const end = Math.min(rows.length, bucket.first + bucket.size)
    let firstLoaded = -1
    let loadedCount = 0
    for (let i = bucket.first; i < end; i++) {
      if (rows[i].loaded) {
        loadedCount++
        if (firstLoaded < 0) firstLoaded = i
      }
    }
    const rowIndex = firstLoaded >= 0 ? firstLoaded : bucket.first
    return {
      rowIndex,
      row: rows[rowIndex],
      firstOrdinal: bucket.first + 1,
      lastOrdinal: bucket.first + bucket.size,
      loadedCount,
      size: bucket.size,
    }
  })
}

/** The bucket whose span contains `ordinal` (0-based). Linear scan: capped at
 *  MAX_TICKS entries. */
export function bucketOfOrdinal(buckets: readonly TurnBucket[], ordinal: number): number {
  let found = 0
  for (let i = 0; i < buckets.length; i++) {
    if (buckets[i].first <= ordinal) found = i
    else break
  }
  return found
}

/** Vertical position of marker `index` inside the rail, as a 0..1 fraction. */
export function markerPosition(index: number, count: number): number {
  if (count <= 1) return 0
  return index / (count - 1)
}

/** Nearest marker for a pointer Y inside the rail's button rect. */
export function pointerToTurnIndex(pointerY: number, top: number, height: number, count: number): number {
  if (count <= 1 || height <= 0) return 0
  const fraction = Math.min(1, Math.max(0, (pointerY - top) / height))
  return Math.min(count - 1, Math.max(0, Math.round(fraction * (count - 1))))
}