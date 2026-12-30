// Desktop state-root preparation.
//
// The desktop host used to keep its own state under Electron's userData. It
// now shares the web build's `~/.claude-react-web` root so both hosts see the
// same session logs, resume list, config, MCP servers and memory. Electron's
// userData still owns shell-only files (locale cache).
//
// Older desktop installs already have data in `userData/state`. This module
// moves that directory into the shared root when the shared root does not
// exist, or merges it into an existing shared root:
//   - session metadata is unioned through SessionStore (which has a
//     cross-process merge/lock for the shared index);
//   - session logs, attachments, uploads, background images and native memory
//     are copied with existing destination files winning;
//   - top-level artifacts (config.json, MCP config, plugins, …) are copied only
//     when the shared root lacks them; an existing shared artifact wins.
//
// The legacy directory is never deleted. A successful same-volume migration
// renames it to `state.migrated-<stamp>`; a cross-volume migration leaves it in
// place and writes a marker so the next boot does not repeat the merge. A
// failure leaves the legacy directory untouched and falls back to it so the
// desktop remains usable; the next boot retries.

import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { createLogger } from '../server/log.js'
import { defaultStateDir, SessionStore, type SessionMeta } from '../server/persistence.js'
import { NATIVE_SESSION_LOG_FILE, NATIVE_SESSION_LOG_ZSTD_FILE, nativeSessionsDir } from '../server/providers/native/session-log/paths.js'
import { isSafeSessionId } from '../shared/transcript-format.js'

const log = createLogger('desktop-state')

const MIGRATION_MARKER = '.migrated-to-shared'
const SESSION_LOG_FILES = [NATIVE_SESSION_LOG_FILE, NATIVE_SESSION_LOG_ZSTD_FILE] as const

/** Directories merged recursively (destination files win). Per-session
 *  sidecars are keyed by session id, so copying missing files keeps the
 *  migrated sessions' snapshots, task results, anchors and terminal screens
 *  without touching the shared host's copies. `worktrees` is deliberately
 *  absent: those are git-managed directories whose recorded paths cannot be
 *  rewritten by a file copy. */
const MERGED_DIRS = [
  'claude-web-attachments',
  'claude-web-uploads',
  'native-memory',
  'backgrounds',
  'client-operations',
  'fork-seeds',
  'previews',
  'prompt-uuids',
  'reset-journals',
  'result-frames',
  'snapshots',
  'steered',
  'task-outputs',
  'task-results',
  'terminal-screens',
  'transcripts',
  'turn-anchors',
] as const

/** Ephemeral/derived entries that do not make a state dir worth migrating. */
const EPHEMERAL = new Set([
  MIGRATION_MARKER,
  'native-session-locks',
  'logs',
  'daemon',
  'external-cache',
  'marketplace-cache',
  'sessions.json.lock',
])

/** Entries handled by a dedicated merge step or deliberately not migrated. */
const HANDLED = new Set([
  'sessions.json',
  'native-sessions',
  ...MERGED_DIRS,
  ...EPHEMERAL,
])

export type DesktopStateMigration = 'none' | 'moved' | 'merged'

export interface PrepareDesktopStateOptions {
  /** Pre-shared desktop state directory (Electron userData/state). */
  legacyDir: string
  /** Shared root. Defaults to the web default (~/.claude-react-web). */
  sharedDir?: string
  /** Injectable clock for the backup suffix (tests). */
  now?: () => number
}

export interface PrepareDesktopStateResult {
  stateDir: string
  migration: DesktopStateMigration
}

/** Decide and perform the one-time desktop state migration. */
export async function prepareDesktopStateDir(
  opts: PrepareDesktopStateOptions,
): Promise<PrepareDesktopStateResult> {
  const sharedDir = resolve(opts.sharedDir ?? defaultStateDir())
  const legacyDir = resolve(opts.legacyDir)
  if (sharedDir === legacyDir) return { stateDir: sharedDir, migration: 'none' }

  const legacyEntries = await entriesOf(legacyDir)
  if (existsSync(join(legacyDir, MIGRATION_MARKER))) {
    log.info(`desktop state: legacy dir already migrated to ${sharedDir}`)
    return { stateDir: sharedDir, migration: 'none' }
  }
  if (!legacyEntries.some(isMeaningful)) {
    return { stateDir: sharedDir, migration: 'none' }
  }

  if (!existsSync(sharedDir)) {
    try {
      await moveDirectory(legacyDir, sharedDir)
      log.info(`desktop state: moved ${legacyDir} -> ${sharedDir}`)
      return { stateDir: sharedDir, migration: 'moved' }
    } catch (err) {
      log.error(`desktop state: move failed; keeping ${legacyDir}:`, err)
      return { stateDir: legacyDir, migration: 'none' }
    }
  }

  try {
    await mergeIntoShared(legacyDir, sharedDir)
    await retireLegacyDir(legacyDir, sharedDir, opts.now?.() ?? Date.now())
    log.info(`desktop state: merged ${legacyDir} -> ${sharedDir}`)
    return { stateDir: sharedDir, migration: 'merged' }
  } catch (err) {
    // A partial merge is safe: every copy step is no-overwrite and the next
    // boot retries. Keep the desktop usable on the legacy root meanwhile.
    log.error(`desktop state: merge failed; keeping ${legacyDir} for retry:`, err)
    return { stateDir: legacyDir, migration: 'none' }
  }
}

function isMeaningful(name: string): boolean {
  // Store locks and atomic-write temporaries are not user data.
  return !EPHEMERAL.has(name) && !name.endsWith('.lock') && !name.endsWith('.tmp')
}

async function entriesOf(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
}

async function moveDirectory(src: string, dst: string): Promise<void> {
  await mkdir(dirname(dst), { recursive: true })
  try {
    await rename(src, dst)
    return
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
  }
  // Cross-volume: copy into the target, then remove the source only after the
  // copy is complete. The shared root never exists here (caller checked), so
  // cp creates it.
  await cp(src, dst, { recursive: true, preserveTimestamps: true, force: false })
  await rm(src, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

async function mergeIntoShared(legacyDir: string, sharedDir: string): Promise<void> {
  await mkdir(sharedDir, { recursive: true })
  await mergeSessionIndex(legacyDir, sharedDir)
  await copyMissingSessionLogs(legacyDir, sharedDir)
  for (const name of MERGED_DIRS) {
    await mergeDir(join(legacyDir, name), join(sharedDir, name))
  }

  const sharedEntries = new Set(await entriesOf(sharedDir))
  for (const name of await entriesOf(legacyDir)) {
    if (HANDLED.has(name) || sharedEntries.has(name)) continue
    if (name.endsWith('.lock') || name.endsWith('.tmp')) continue
    await copyMissing(join(legacyDir, name), join(sharedDir, name))
  }
}

function sessionActivity(meta: SessionMeta): number {
  return Math.max(meta.lastActivityAt ?? 0, meta.lastTurnAt ?? 0)
}

async function mergeSessionIndex(legacyDir: string, sharedDir: string): Promise<void> {
  const legacyStore = new SessionStore({ stateDir: legacyDir })
  const legacyMetas = await legacyStore.load()
  if (legacyMetas.length === 0) return

  const sharedStore = new SessionStore({ stateDir: sharedDir })
  await sharedStore.load()
  let changed = 0
  for (const meta of legacyMetas) {
    const existing = sharedStore.get(meta.id)
    if (existing === undefined || sessionActivity(meta) > sessionActivity(existing)) {
      sharedStore.upsert(meta)
      changed += 1
    }
  }
  if (changed > 0) {
    // SessionStore.flush is intentionally non-throwing (a persistence hiccup
    // must not crash the running server). The migration cannot retire the
    // legacy root on a swallowed write, so verify the rows actually landed.
    await sharedStore.flush()
    const persisted = new SessionStore({ stateDir: sharedDir })
    const ids = new Set((await persisted.load()).map((meta) => meta.id))
    const missing = legacyMetas.filter((meta) => !ids.has(meta.id))
    if (missing.length > 0) {
      throw new Error(`session metadata did not persist for: ${missing.map((meta) => meta.id).join(', ')}`)
    }
  }
  log.info(`desktop state: merged ${changed} legacy session metadata row(s)`)
}

async function copyMissingSessionLogs(legacyDir: string, sharedDir: string): Promise<void> {
  const legacyRoot = nativeSessionsDir(legacyDir)
  const sharedRoot = nativeSessionsDir(sharedDir)
  let entries
  try {
    entries = await readdir(legacyRoot, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  let copied = 0
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeSessionId(entry.name)) continue
    const source = join(legacyRoot, entry.name)
    if (!SESSION_LOG_FILES.some((file) => existsSync(join(source, file)))) continue
    const target = join(sharedRoot, entry.name)
    if (existsSync(target)) continue
    await mkdir(sharedRoot, { recursive: true })
    if (await copyMissing(source, target)) copied += 1
  }
  if (copied > 0) log.info(`desktop state: copied ${copied} legacy session log(s)`)
}

/** Recursively copy entries absent from `dst`; existing destination entries
 *  always win (content-addressed stores may already contain the same bytes). */
async function mergeDir(src: string, dst: string): Promise<void> {
  let entries
  try {
    entries = await readdir(src, { withFileTypes: true })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    if (code === 'ENOTDIR') {
      // A sidecar that used to be a directory (or vice versa). Copy it only
      // into a missing destination; an existing shared artifact wins.
      if (!existsSync(dst)) await copyMissing(src, dst)
      return
    }
    throw err
  }
  await mkdir(dst, { recursive: true })
  for (const entry of entries) {
    const from = join(src, entry.name)
    const to = join(dst, entry.name)
    if (!existsSync(to)) {
      await copyMissing(from, to)
      continue
    }
    if (entry.isDirectory() && await isDirectory(to)) await mergeDir(from, to)
  }
}

async function copyMissing(src: string, dst: string): Promise<boolean> {
  try {
    await cp(src, dst, { recursive: true, preserveTimestamps: true, force: false })
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EEXIST' || code === 'ENOTEMPTY') return false
    throw err
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
}

/** Retire the legacy root after a successful merge. A same-volume rename keeps
 *  the data as a backup; a cross-volume rename cannot succeed, so leave the
 *  data in place and mark it migrated. */
async function retireLegacyDir(legacyDir: string, sharedDir: string, now: number): Promise<void> {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
  const backup = `${legacyDir}.migrated-${stamp}`
  try {
    await rename(legacyDir, backup)
    log.info(`desktop state: legacy dir kept at ${backup}`)
    return
  } catch (err) {
    // Cross-volume (EXDEV), AV/EBUSY, or a locked file: the merge already
    // completed, so keep the data and mark it. Never let retirement undo a
    // successful merge.
    log.warn(`desktop state: could not rename ${legacyDir} to ${backup}:`, err)
  }
  try {
    await writeFile(join(legacyDir, MIGRATION_MARKER), `${sharedDir}\n`, 'utf8')
    log.info(`desktop state: legacy dir marked migrated (backup retained at ${legacyDir})`)
  } catch (err) {
    log.warn(`desktop state: could not mark ${legacyDir} migrated:`, err)
  }
}