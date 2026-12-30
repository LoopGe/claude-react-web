// GET /api/storage-stats — read-only conversation storage statistics.
//
// The scan walks the conversation folders under the state dir and can take a
// while on a large snapshots tree (~100k files measured ~14s async), so the
// route keeps an in-process TTL cache plus a single-flight promise: concurrent
// requests share one scan, `?refresh=1` forces a fresh one, and `?top=N`
// slices the cached rows without rescanning.

import { Hono } from 'hono'
import { HttpError } from '../errors.js'
import { collectStorageStats, sliceStorageStats } from '../storage-stats.js'
import type { CollectStorageStatsOptions, StorageStatsSessionMeta } from '../storage-stats.js'
import {
  STORAGE_STATS_DEFAULT_TOP,
  STORAGE_STATS_MAX_TOP,
  parseStorageTop,
  type StorageStatsSnapshot,
} from '../../shared/storage-stats.js'

export interface StorageStatsRouterDeps {
  stateDir: string
  /** Session titles/cwd for labeling rows; absent in standalone tooling. */
  sessions?: () => ReadonlyArray<StorageStatsSessionMeta> | Promise<ReadonlyArray<StorageStatsSessionMeta>>
  /** Test seams. */
  scan?: (opts: CollectStorageStatsOptions) => Promise<StorageStatsSnapshot>
  ttlMs?: number
  now?: () => number
}

const DEFAULT_TTL_MS = 5 * 60_000

export function buildStorageStatsRouter(deps: StorageStatsRouterDeps): Hono {
  const app = new Hono()
  const ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS
  const now = deps.now ?? (() => Date.now())
  const scan = deps.scan ?? collectStorageStats
  let cached: { snapshot: StorageStatsSnapshot; at: number } | null = null
  let inflight: Promise<StorageStatsSnapshot> | null = null

  /** Return a cached-or-fresh snapshot. A `force` request never reuses an
   *  older in-flight scan: it waits for that scan to settle and then runs its
   *  own, so `refresh=1` always observes a fresh walk. */
  function getSnapshot(force: boolean): Promise<StorageStatsSnapshot> {
    if (!force && cached && now() - cached.at < ttlMs) return Promise.resolve(cached.snapshot)
    if (!force && inflight) return inflight
    const run = (async () => {
      if (inflight) await inflight.catch(() => undefined)
      const sessions = deps.sessions ? await deps.sessions() : []
      const snapshot = await scan({ stateDir: deps.stateDir, sessions, now })
      cached = { snapshot, at: now() }
      return snapshot
    })()
    const clear = () => { if (inflight === run) inflight = null }
    void run.then(clear, clear)
    inflight = run
    return run
  }

  app.get('/storage-stats', async (c) => {
    let top = STORAGE_STATS_DEFAULT_TOP
    const rawTop = c.req.query('top')
    if (rawTop !== undefined) {
      const parsed = parseStorageTop(rawTop)
      if (parsed === undefined) {
        throw new HttpError(
          400,
          `top must be an integer between 1 and ${STORAGE_STATS_MAX_TOP}`,
        )
      }
      top = parsed
    }
    const refresh = c.req.query('refresh') === '1'
    const snapshot = await getSnapshot(refresh)
    return c.json(sliceStorageStats(snapshot, top))
  })

  return app
}
