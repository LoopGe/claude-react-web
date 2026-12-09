// Merge the server outline (whole-session, the ONLY ordering authority AND the
// only source of a span's response) with the rows currently loaded in the
// transcript (the only source of a navigable item id + Virtuoso index).
// Exactly one row per prompt:
//   · outline entry + loaded row with the same uuid → the loaded id/index;
//   · outline entry alone → listed but not navigable (preview overlay path);
//   · a loaded row the outline does not know contributes NOTHING: it has no
//     seq, so it cannot place itself. Appending it would put prompts older
//     than the outline's tail cap (visible after `loadOlder`) AFTER the newest
//     question. A just-sent prompt is not this case — it reaches the list
//     through the live fold before/独立 of the snapshot;
//   · no outline at all (fetch failed / not requested) → degraded mode:
//     loaded rows only, in page order.

import { buildPreview, OUTLINE_PREVIEW_LIMIT, type SessionOutlineSnapshot } from '../../shared/session-outline'

/** A rendered user row lifted out of MessageList. */
export interface LoadedUserRow {
  /** TranscriptItem id — the ScrollNavigator target. */
  id: string
  uuid: string | null
  /** Seq of this message in the rendered window (`seqForUuid`), null when the
   *  row is a local placeholder that never entered the seq space. Only used as
   *  a cross-check against the outline entry's seq: the outline stays the
   *  ordering authority. */
  seq?: number | null
  text: string
  /** Epoch ms of the row when the transcript recorded one. */
  ts?: number
  /** Renderable-item index, passable to ScrollNavigator.to. */
  index: number
}

export interface PinnedMessageRow {
  /** Stable list key + navigator id. */
  id: string
  uuid: string | null
  seq: number | null
  /** Bounded prompt preview (80 chars). */
  text: string
  /** Bounded response preview (120 chars); '' when the span has no answer. */
  response: string
  /** Epoch ms of the human prompt; the outline is authoritative, a loaded
   *  row's stamp is the degraded-mode fallback. Undefined when neither has
   *  a parseable time. */
  ts?: number
  /** Null when the row is not on screen (outline-only). */
  index: number | null
  /** True when the transcript holds the row (click → scroll, not preview). */
  loaded: boolean
}

function previewOf(text: string): string {
  return buildPreview([text], OUTLINE_PREVIEW_LIMIT).text
}

export function mergeOutlineRows(
  outline: SessionOutlineSnapshot | null,
  loaded: readonly LoadedUserRow[],
): PinnedMessageRow[] {
  const entries = outline?.entries ?? []
  if (entries.length === 0) {
    return loaded.map((row) => ({
      id: row.id,
      uuid: row.uuid,
      seq: null,
      text: previewOf(row.text),
      response: '',
      ts: row.ts,
      index: row.index,
      loaded: true,
    }))
  }

  const byUuid = new Map<string, LoadedUserRow>()
  for (const row of loaded) if (row.uuid) byUuid.set(row.uuid, row)
  const used = new Set<LoadedUserRow>()

  const rows: PinnedMessageRow[] = entries.map((entry) => {
    const matched = entry.uuid ? byUuid.get(entry.uuid) : undefined
    if (matched) used.add(matched)
    return {
      id: matched?.id ?? entry.uuid ?? `seq:${entry.seq}`,
      uuid: entry.uuid,
      // The outline owns the seq; a loaded row's window seq is the same value
      // (same transcript), so it only serves as a defensive fallback.
      seq: matched?.seq ?? entry.seq,
      text: entry.preview,
      response: entry.response,
      ts: entry.ts ?? matched?.ts,
      index: matched?.index ?? null,
      loaded: matched !== undefined,
    }
  })

  // Uuid-less rows cannot be joined by identity; match a loaded row to the
  // first unused outline entry carrying the same preview, so a prompt without
  // an SDK uuid does not render twice.
  for (const row of loaded) {
    if (row.uuid || used.has(row)) continue
    const idx = rows.findIndex((r, i) => !r.loaded && r.uuid === null && r.text === previewOf(row.text) && entries[i]?.uuid == null)
    if (idx >= 0) {
      rows[idx] = { ...rows[idx], id: row.id, index: row.index, loaded: true, ts: rows[idx].ts ?? row.ts }
      used.add(row)
    }
  }

  // Loaded rows the outline does not know (older than the tail cap, or a
  // uuid the fold skipped) are deliberately NOT appended — see the header
  // comment. They only serve as anchors for entries they match.
  return rows
}
