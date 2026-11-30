// Client half of the session outline: adopt the server's whole-value snapshot,
// buffer live rows that arrive while that fetch is in flight, and then apply
// each durable `message` frame through the SAME `applyOutlineRow` fold the
// server used. Keeping one fold is what makes
// `fold(all) === snapshot(cut) + apply(tail)` hold on both sides.
//
// Immutability: `applyOutlineRow` mutates in place (the server needs that to
// stay O(n)); here every call gets a fresh `entries` array and a copy of the
// entry it may write, so the previous snapshot stays valid for React.

import { applyOutlineRow, type SessionOutlineSnapshot, type SessionOutlineState } from '../../shared/session-outline'
import { withMirror, type ServerMirror, type SessionState } from './types'

export interface OutlineLiveRow {
  generation: number
  seq: number
  uuid: string | null
  msg: unknown
}

/** Bound on the in-flight buffer. A snapshot fetch is one small request; a
 *  run that parks more rows than this has a failed fetch, not a race. */
export const OUTLINE_PENDING_CAP = 200

function cloneForAppend(outline: SessionOutlineSnapshot): SessionOutlineState {
  return { entries: outline.entries.slice(), ownerSeq: outline.ownerSeq }
}

function finish(
  mirror: ServerMirror,
  base: SessionOutlineSnapshot,
  state: SessionOutlineState,
  asOfSeq: number,
): ServerMirror {
  return {
    ...mirror,
    outline: {
      ...base,
      entries: state.entries,
      ownerSeq: state.ownerSeq,
      asOfSeq,
    },
    outlinePending: [],
  }
}

export function applyOutlineSnapshot(state: SessionState, snapshot: SessionOutlineSnapshot): SessionState {
  const { mirror } = state
  // An outline pinned to a generation the window has already left is dead
  // content (pre-clear questions must not survive the wipe).
  if (mirror.window.generation >= 0 && mirror.window.generation !== snapshot.generation) return state

  let outline: SessionOutlineSnapshot = { ...snapshot, entries: snapshot.entries.slice() }
  const buffered = mirror.outlinePending
  if (buffered.length > 0) {
    const fold = cloneForAppend(outline)
    let advanced = outline.asOfSeq
    for (const row of buffered) {
      if (row.generation !== snapshot.generation) continue
      if (row.seq <= outline.asOfSeq) continue
      applyOutlineRow(fold, { seq: row.seq, uuid: row.uuid, msg: row.msg })
      advanced = Math.max(advanced, row.seq)
    }
    outline = { ...outline, entries: fold.entries, ownerSeq: fold.ownerSeq, asOfSeq: advanced }
  }
  return withMirror(state, { ...mirror, outline, outlinePending: [] })
}

export function applyOutlineLiveRow(state: SessionState, row: OutlineLiveRow): SessionState {
  const { mirror } = state
  const outline = mirror.outline

  if (outline == null) {
    // Snapshot in flight (or never requested): keep the row so the question is
    // not lost. Dedupe by seq; a full buffer means the fetch failed, and the
    // dropdown simply stays on the loaded-window fallback.
    if (mirror.outlinePending.some((r) => r.seq === row.seq && r.generation === row.generation)) return state
    const pending = mirror.outlinePending.concat([row])
    if (pending.length > OUTLINE_PENDING_CAP) pending.splice(0, pending.length - OUTLINE_PENDING_CAP)
    return withMirror(state, { ...mirror, outlinePending: pending })
  }

  if (row.generation !== outline.generation) return state
  if (row.seq <= outline.asOfSeq) return state

  const fold = cloneForAppend(outline)
  // The only entry a response row can write is the LAST one (the owner); copy
  // it before the fold mutates it so the previous snapshot stays immutable.
  const last = fold.entries.length > 0 ? { ...fold.entries[fold.entries.length - 1] } : null
  if (last) fold.entries[fold.entries.length - 1] = last
  const changed = applyOutlineRow(fold, { seq: row.seq, uuid: row.uuid, msg: row.msg })

  const grew = fold.entries.length !== outline.entries.length
  if (!changed && !grew) {
    // Still advance the watermark: the row was a durable no-op (sidechain or a
    // repeated response text) and re-applying it on a future snapshot replay
    // must be skipped by the seq guard, not re-folded.
    return withMirror(state, { ...mirror, outline: { ...outline, asOfSeq: row.seq } })
  }
  return withMirror(state, finish(mirror, outline, fold, row.seq))
}

/** Drop entries the server tombstoned. `ownerSeq` is deliberately PRESERVED:
 *  a refused prompt's span stays owner-less, so later assistant text can never
 *  back-fill the previous question. */
export function applyOutlineEvict(outline: SessionOutlineSnapshot, seqs: readonly number[]): SessionOutlineSnapshot | null {
  if (seqs.length === 0) return outline
  const drop = new Set(seqs)
  const kept = outline.entries.filter((e) => !drop.has(e.seq))
  if (kept.length === outline.entries.length) return outline
  return { ...outline, entries: kept }
}
