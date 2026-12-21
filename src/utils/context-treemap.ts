// Proportional map (squarified treemap) model for the Context tab: pure
// item folding + rectangle layout, independent of React.

import type { ContextBucketId } from '../../shared/context-usage'
import type { ContextView } from './context-view'

export const SMALL_BUCKET_SHARE = 0.018
export const SMALL_TILE_MIN_SHARE = 0.008
export const UNATTRIBUTED_TILE_MIN_SHARE = 0.015

export interface ContextMapItem {
  key: string
  kind: 'bucket' | 'small' | 'other'
  id: ContextBucketId | '__small' | 'unattributed'
  /** Bucket ids this tile stands for (for hover/selection focus matching). */
  bucketIds: ContextBucketId[]
  /** Small-set tile whose members are all Setup buckets. */
  allSetup: boolean
  value: number
  share: number
}

export interface TreemapRect {
  key: string
  /** Fractions of the container (0..1). */
  x: number
  y: number
  w: number
  h: number
}

/** Fold small buckets into one Small/Other tile and optionally add the
 *  Unattributed tile, mirroring opencode's proportional map thresholds. */
export function buildContextMapItems(view: ContextView): ContextMapItem[] {
  const items: ContextMapItem[] = []
  let smallSum = 0
  let smallAllSetup = true
  const smallIds: ContextBucketId[] = []
  for (const bucket of view.buckets) {
    if (bucket.share < SMALL_BUCKET_SHARE) {
      smallSum += bucket.tokens
      smallIds.push(bucket.id)
      if (bucket.group !== 'setup') smallAllSetup = false
      continue
    }
    items.push({
      key: `bucket:${bucket.id}`,
      kind: 'bucket',
      id: bucket.id,
      bucketIds: [bucket.id],
      allSetup: bucket.group === 'setup',
      value: bucket.tokens,
      share: bucket.share,
    })
  }
  if (smallSum > 0) {
    const share = smallSum / Math.max(1, view.shareDenom)
    if (share >= SMALL_TILE_MIN_SHARE) {
      items.push({
        key: 'small',
        kind: 'small',
        id: '__small',
        bucketIds: smallIds,
        allSetup: smallAllSetup,
        value: smallSum,
        share,
      })
    }
  }
  if (view.unattributed && view.unattributed.share >= UNATTRIBUTED_TILE_MIN_SHARE) {
    items.push({
      key: 'unattributed',
      kind: 'other',
      id: 'unattributed',
      bucketIds: [],
      allSetup: false,
      value: view.unattributed.tokens,
      share: view.unattributed.share,
    })
  }
  return items.sort((a, b) => b.value - a.value)
}

function worstAspect(
  row: ReadonlyArray<{ value: number }>,
  rowSum: number,
  side: number,
  remSum: number,
  remArea: number,
): number {
  if (rowSum <= 0 || side <= 0 || remSum <= 0 || remArea <= 0) return Infinity
  const thickness = ((rowSum / remSum) * remArea) / side
  if (thickness <= 0) return Infinity
  let worst = 0
  for (const item of row) {
    const len = ((item.value / remSum) * remArea) / thickness
    const ratio = len > thickness ? len / thickness : thickness / Math.max(0.0001, len)
    if (ratio > worst) worst = ratio
  }
  return worst
}

/** Squarified treemap (Bruls-Huizing-van Wijk) returning fractional rects. */
export function layoutTreemap(
  items: ReadonlyArray<{ key: string; value: number }>,
  width = 480,
  height = 96,
): TreemapRect[] {
  const list = items.filter((item) => item.value > 0).sort((a, b) => b.value - a.value)
  const total = list.reduce((sum, item) => sum + item.value, 0)
  if (list.length === 0 || total <= 0 || width <= 0 || height <= 0) return []
  const out: TreemapRect[] = []
  let x = 0
  let y = 0
  let w = width
  let h = height
  let remSum = total
  let idx = 0
  while (idx < list.length) {
    const horiz = w >= h
    const side = horiz ? h : w
    const remArea = w * h
    const row: Array<{ key: string; value: number }> = [list[idx]!]
    let rowSum = list[idx]!.value
    idx += 1
    while (idx < list.length) {
      const candidate = list[idx]!
      const current = worstAspect(row, rowSum, side, remSum, remArea)
      row.push(candidate)
      if (worstAspect(row, rowSum + candidate.value, side, remSum, remArea) <= current) {
        rowSum += candidate.value
        idx += 1
      } else {
        row.pop()
        break
      }
    }
    if (remSum < rowSum) remSum = rowSum
    const frac = remSum > 0 ? Math.max(0, Math.min(1, rowSum / remSum)) : 0
    if (horiz) {
      const stripW = w * frac
      let cy = y
      for (const item of row) {
        const ih = h * (item.value / rowSum)
        out.push({ key: item.key, x: x / width, y: cy / height, w: stripW / width, h: ih / height })
        cy += ih
      }
      x += stripW
      w = Math.max(0, w - stripW)
    } else {
      const stripH = h * frac
      let cx = x
      for (const item of row) {
        const iw = w * (item.value / rowSum)
        out.push({ key: item.key, x: cx / width, y: y / height, w: iw / width, h: stripH / height })
        cx += iw
      }
      y += stripH
      h = Math.max(0, h - stripH)
    }
    remSum -= rowSum
  }
  return out
}
