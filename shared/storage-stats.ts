// Shared wire/CLI shape for the read-only conversation storage statistics.
// The scanner lives in server/storage-stats.ts; the Settings tab and the REST
// route consume this same snapshot.

/** Fixed category roster and display order. The server scanner emits one row
 *  per key in this order; the client maps each key to a dictionary label. */
export const STORAGE_CATEGORY_KEYS = [
  'sessionLog',
  'hookTranscript',
  'transcriptSidecar',
  'snapshots',
  'taskResults',
  'taskOutputs',
  'sessionSidecars',
  'attachments',
] as const

export type StorageCategoryKey = (typeof STORAGE_CATEGORY_KEYS)[number]

export interface StorageCategoryStat {
  key: StorageCategoryKey
  bytes: number
  files: number
}

/** Per-session attributable storage. `attachments` is shared across sessions
 *  and never appears in `breakdown`. */
export interface SessionStorageStat {
  id: string
  title?: string
  cwd?: string
  bytes: number
  breakdown: Partial<Record<StorageCategoryKey, number>>
}

export interface StorageStatsSnapshot {
  /** Epoch ms when the scan finished. */
  scannedAt: number
  /** Wall-clock duration of the scan itself. */
  scanMs: number
  /** Sum of every category (including shared attachments). */
  totals: { bytes: number; files: number; sessions: number }
  categories: StorageCategoryStat[]
  /** Largest sessions, descending by `bytes`; capped to the requested `top`
   *  (max {@link STORAGE_STATS_MAX_TOP}). */
  sessions: SessionStorageStat[]
  /** All sessions with attributable bytes, before the `top` slice. */
  sessionCount: number
  sessionsTruncated: boolean
  /** Capped list of unreadable paths (relative labels, never full paths). */
  warnings: string[]
}

export const STORAGE_STATS_DEFAULT_TOP = 20
export const STORAGE_STATS_MAX_TOP = 200

/** Clamp a requested top value into the accepted range. Non-finite values fall
 *  back to the maximum so an internal caller without `top` still gets a full
 *  (bounded) list. */
export function clampStorageTop(top: number | undefined): number {
  if (top === undefined || !Number.isFinite(top)) return STORAGE_STATS_MAX_TOP
  return Math.max(1, Math.min(STORAGE_STATS_MAX_TOP, Math.floor(top)))
}

/** Parse a user-supplied top value (`--top N` / `?top=N`). Returns undefined
 *  when the value is not an integer within 1..{@link STORAGE_STATS_MAX_TOP}. */
export function parseStorageTop(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > STORAGE_STATS_MAX_TOP) return undefined
  return value
}
