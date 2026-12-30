// Read-only conversation storage statistics.
//
// Scans the conversation-related folders directly under `<stateDir>` and
// attributes bytes to sessions where the on-disk layout names one. Nothing is
// written, deleted, or cached to disk.
//
// Defensive walking is deliberate:
//   - symlinks and Windows junctions are never followed (a worktree junction
//     can loop and would double-count another tree); lstat supplies both the
//     kind and the size, so the target is never stat'ed;
//   - missing directories count as empty;
//   - per-entry read failures become capped warnings instead of aborting.
//
// The snapshot directory can hold tens of thousands of files, so the walker
// is async with bounded concurrency. The REST route caches the result; the
// CLI always scans fresh.

import { promises as fs } from 'node:fs'
import type { Dirent, Stats } from 'node:fs'
import { join } from 'node:path'
import {
  STORAGE_CATEGORY_KEYS,
  clampStorageTop,
  type SessionStorageStat,
  type StorageCategoryKey,
  type StorageCategoryStat,
  type StorageStatsSnapshot,
} from '../shared/storage-stats.js'
import { NATIVE_SESSION_LOG_FILE, NATIVE_SESSION_LOG_ZSTD_FILE } from './providers/native/session-log/paths.js'

const WALK_CONCURRENCY = 16
const SESSION_CONCURRENCY = 8
const MAX_WARNINGS = 10

/** Flat `<id>.json` stores that belong to one session. */
const FLAT_SIDECAR_DIRS = [
  'result-frames',
  'turn-anchors',
  'prompt-uuids',
  'client-operations',
  'steered',
  'fork-seeds',
  'reset-journals',
] as const

/** Content-addressed stores shared by every session; totals only. */
const SHARED_DIRS = ['claude-web-attachments', 'claude-web-uploads'] as const

export interface StorageStatsSessionMeta {
  id: string
  title?: string
  cwd?: string
}

export interface CollectStorageStatsOptions {
  stateDir: string
  /** Session titles/cwd used to label rows; ids absent here still appear. */
  sessions?: ReadonlyArray<StorageStatsSessionMeta>
  /** Maximum session rows returned (clamped to 1..{@link STORAGE_STATS_MAX_TOP}). */
  top?: number
  /** Test seam for deterministic timestamps. */
  now?: () => number
}

type Breakdown = Partial<Record<StorageCategoryKey, number>>

interface ScanState {
  categoryBytes: Record<StorageCategoryKey, number>
  categoryFiles: Record<StorageCategoryKey, number>
  sessionBytes: Map<string, Breakdown>
  warningSet: Set<string>
  warnings: string[]
}

function emptyState(): ScanState {
  const categoryBytes = {} as Record<StorageCategoryKey, number>
  const categoryFiles = {} as Record<StorageCategoryKey, number>
  for (const key of STORAGE_CATEGORY_KEYS) {
    categoryBytes[key] = 0
    categoryFiles[key] = 0
  }
  return {
    categoryBytes,
    categoryFiles,
    sessionBytes: new Map(),
    warningSet: new Set(),
    warnings: [],
  }
}

function addBytes(
  state: ScanState,
  key: StorageCategoryKey,
  bytes: number,
  files: number,
  sessionId?: string,
): void {
  state.categoryBytes[key] += bytes
  state.categoryFiles[key] += files
  if (sessionId === undefined || bytes <= 0) return
  let breakdown = state.sessionBytes.get(sessionId)
  if (!breakdown) {
    breakdown = {}
    state.sessionBytes.set(sessionId, breakdown)
  }
  breakdown[key] = (breakdown[key] ?? 0) + bytes
}

function warn(state: ScanState, label: string, err: unknown): void {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  const message = code ? `${label} (${code})` : label
  if (state.warningSet.has(message) || state.warnings.length >= MAX_WARNINGS) return
  state.warningSet.add(message)
  state.warnings.push(message)
}

async function lstatSafe(path: string, state: ScanState, label: string): Promise<Stats | null> {
  try {
    return await fs.lstat(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') warn(state, label, err)
    return null
  }
}

async function readDirSafe(dir: string, state: ScanState, label: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(dir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') warn(state, label, err)
    return []
  }
}

/** True when `path` is a real directory, not a symlink/junction or a file.
 *  Every scanned root passes through this guard so a linked root is never
 *  traversed. */
async function isRealDirectory(state: ScanState, path: string, label: string): Promise<boolean> {
  const st = await lstatSafe(path, state, label)
  return Boolean(st && !st.isSymbolicLink() && st.isDirectory())
}

async function mapLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      await fn(items[index]!)
    }
  })
  await Promise.all(workers)
}

/** Sum regular files under `dir`. Accounting is the caller's job so recursive
 *  levels never double-count. Never follows a symlink/junction and never
 *  throws. */
async function measureTree(
  state: ScanState,
  dir: string,
  label: string,
): Promise<{ bytes: number; files: number }> {
  const entries = await readDirSafe(dir, state, label)
  let bytes = 0
  let files = 0
  await mapLimit(entries, WALK_CONCURRENCY, async (entry) => {
    const childLabel = `${label}/${entry.name}`
    const full = join(dir, entry.name)
    const st = await lstatSafe(full, state, childLabel)
    if (!st || st.isSymbolicLink()) return
    if (st.isDirectory()) {
      const sub = await measureTree(state, full, childLabel)
      bytes += sub.bytes
      files += sub.files
    } else if (st.isFile()) {
      bytes += st.size
      files += 1
    }
  })
  return { bytes, files }
}

/** Authoritative native session log filenames (compressed and legacy
 *  plaintext) and temp suffixes that must not be counted while a migration or
 *  compression is in flight. */
const SESSION_LOG_FILES = new Set([NATIVE_SESSION_LOG_FILE, NATIVE_SESSION_LOG_ZSTD_FILE])
const SESSION_LOG_TEMP_SUFFIXES = ['.migrating', '.importing', '.compressing'] as const

/** `native-sessions/<id>/`: `session.v1.jsonl` / `session.v1.jsonl.zstd` is
 *  the authoritative log, any other file in the directory (the hook
 *  `transcript.jsonl` projection) is the hook-transcript bucket. */
async function scanNativeSessions(state: ScanState, stateDir: string): Promise<void> {
  const rootLabel = 'native-sessions'
  const root = join(stateDir, rootLabel)
  if (!(await isRealDirectory(state, root, rootLabel))) return
  const entries = await readDirSafe(root, state, rootLabel)
  await mapLimit(entries, SESSION_CONCURRENCY, async (entry) => {
    const id = entry.name
    const label = `${rootLabel}/${id}`
    const full = join(root, id)
    const st = await lstatSafe(full, state, label)
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return
    const inner = await readDirSafe(full, state, label)
    await mapLimit(inner, WALK_CONCURRENCY, async (file) => {
      if (SESSION_LOG_TEMP_SUFFIXES.some((suffix) => file.name.endsWith(suffix))) return
      const fileLabel = `${label}/${file.name}`
      const fileFull = join(full, file.name)
      const fst = await lstatSafe(fileFull, state, fileLabel)
      if (!fst || fst.isSymbolicLink() || !fst.isFile()) return
      const key: StorageCategoryKey = SESSION_LOG_FILES.has(file.name) ? 'sessionLog' : 'hookTranscript'
      addBytes(state, key, fst.size, 1, id)
    })
  })
}

/** A directory of flat `<id><suffix>` files (e.g. `transcripts/<id>.ndjson`). */
async function scanFlatDir(
  state: ScanState,
  dir: string,
  label: string,
  suffix: string,
  key: StorageCategoryKey,
): Promise<void> {
  if (!(await isRealDirectory(state, dir, label))) return
  const entries = await readDirSafe(dir, state, label)
  await mapLimit(entries, WALK_CONCURRENCY, async (entry) => {
    if (!entry.name.endsWith(suffix)) return
    const id = entry.name.slice(0, -suffix.length)
    if (!id) return
    const childLabel = `${label}/${entry.name}`
    const st = await lstatSafe(join(dir, entry.name), state, childLabel)
    if (!st || st.isSymbolicLink() || !st.isFile()) return
    addBytes(state, key, st.size, 1, id)
  })
}

/** A directory of per-session subdirectories (e.g. `task-outputs/<id>/…`). */
async function scanSessionDirs(
  state: ScanState,
  dir: string,
  label: string,
  key: StorageCategoryKey,
): Promise<void> {
  if (!(await isRealDirectory(state, dir, label))) return
  const entries = await readDirSafe(dir, state, label)
  await mapLimit(entries, SESSION_CONCURRENCY, async (entry) => {
    const childLabel = `${label}/${entry.name}`
    const full = join(dir, entry.name)
    const st = await lstatSafe(full, state, childLabel)
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return
    const sub = await measureTree(state, full, childLabel)
    addBytes(state, key, sub.bytes, sub.files, entry.name)
  })
}

async function scanSnapshots(state: ScanState, stateDir: string): Promise<void> {
  const rootLabel = 'snapshots'
  const root = join(stateDir, rootLabel)
  if (!(await isRealDirectory(state, root, rootLabel))) return
  const entries = await readDirSafe(root, state, rootLabel)
  await mapLimit(entries, SESSION_CONCURRENCY, async (entry) => {
    const label = `${rootLabel}/${entry.name}`
    const full = join(root, entry.name)
    if (entry.name === 'meta') await scanFlatDir(state, full, label, '.json', 'snapshots')
    else if (entry.name === 'captures' || entry.name === 'odb') {
      await scanSessionDirs(state, full, label, 'snapshots')
    }
  })
}

/** Build a snapshot with at most `top` session rows and all totals computed. */
export async function collectStorageStats(opts: CollectStorageStatsOptions): Promise<StorageStatsSnapshot> {
  const now = opts.now ?? Date.now
  const started = now()
  const state = emptyState()
  const { stateDir } = opts

  await scanNativeSessions(state, stateDir)
  await scanFlatDir(state, join(stateDir, 'transcripts'), 'transcripts', '.ndjson', 'transcriptSidecar')
  await scanSnapshots(state, stateDir)
  await scanFlatDir(state, join(stateDir, 'task-results'), 'task-results', '.json', 'taskResults')
  await scanSessionDirs(state, join(stateDir, 'task-outputs'), 'task-outputs', 'taskOutputs')
  for (const dir of FLAT_SIDECAR_DIRS) {
    await scanFlatDir(state, join(stateDir, dir), dir, '.json', 'sessionSidecars')
  }
  for (const dir of SHARED_DIRS) {
    const full = join(stateDir, dir)
    if (!(await isRealDirectory(state, full, dir))) continue
    const sub = await measureTree(state, full, dir)
    addBytes(state, 'attachments', sub.bytes, sub.files)
  }

  const metaById = new Map<string, StorageStatsSessionMeta>()
  for (const meta of opts.sessions ?? []) metaById.set(meta.id, meta)

  const allSessions: SessionStorageStat[] = []
  for (const [id, breakdown] of state.sessionBytes) {
    let bytes = 0
    for (const value of Object.values(breakdown)) bytes += value ?? 0
    if (bytes <= 0) continue
    const meta = metaById.get(id)
    allSessions.push({
      id,
      ...(meta?.title ? { title: meta.title } : {}),
      ...(meta?.cwd ? { cwd: meta.cwd } : {}),
      bytes,
      breakdown,
    })
  }
  allSessions.sort((a, b) => b.bytes - a.bytes || a.id.localeCompare(b.id))

  const categories: StorageCategoryStat[] = STORAGE_CATEGORY_KEYS.map((key) => ({
    key,
    bytes: state.categoryBytes[key],
    files: state.categoryFiles[key],
  }))
  const totals = {
    bytes: categories.reduce((sum, c) => sum + c.bytes, 0),
    files: categories.reduce((sum, c) => sum + c.files, 0),
    sessions: allSessions.length,
  }
  const limit = clampStorageTop(opts.top)
  const sessions = allSessions.slice(0, limit)
  const finished = now()
  return {
    scannedAt: finished,
    scanMs: Math.max(0, finished - started),
    totals,
    categories,
    sessions,
    sessionCount: allSessions.length,
    sessionsTruncated: allSessions.length > sessions.length,
    warnings: [...state.warnings],
  }
}

/** Re-slice an already-collected snapshot to a smaller `top` without rescanning. */
export function sliceStorageStats(snapshot: StorageStatsSnapshot, top: number): StorageStatsSnapshot {
  const limit = clampStorageTop(top)
  const sessions = snapshot.sessions.slice(0, limit)
  return {
    ...snapshot,
    sessions,
    sessionsTruncated: snapshot.sessionCount > sessions.length,
  }
}
