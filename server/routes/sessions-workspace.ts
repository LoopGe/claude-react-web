// Session workspace/snapshot/file-search REST routes.
// Extracted from routes/sessions.ts; all routes read live or persisted session info through the manager.

import type { Hono } from 'hono'
import { stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { safeJson } from './index.js'
import { HttpError } from '../errors.js'
import { createLogger } from '../log.js'
import { searchFiles } from '../file-search.js'
import { listWorkspaceDir } from '../workspace-list.js'
import type { SessionManager } from '../session-manager.js'

const log = createLogger('http')

export function registerSessionWorkspaceRoutes(app: Hono, sm: SessionManager): void {
// Structured diff from a snapshot anchor to the current capture.
// Query param `from` (required) is the user-message id the anchor was
// recorded for. Returns the same diff shape as dryRun's `diffs` field.
app.get('/sessions/:id/snapshot-diff', async (c) => {
  const from = c.req.query('from')
  if (!from) {
    return c.json({ error: 'from query parameter is required' }, 400)
  }
  const result = await sm.snapshotDiff(c.req.param('id'), from)
  return c.json(result)
})

// Per-turn changed-file summary recorded by the snapshot sidecar.
// `resultUuid` (required) is the result frame that closed the turn — the
// same anchor the client renders the card on. No live Query required.
app.get('/sessions/:id/turn-changes', async (c) => {
  const resultUuid = c.req.query('resultUuid')
  if (!resultUuid) {
    return c.json({ error: 'resultUuid query parameter is required' }, 400)
  }
  return c.json(await sm.turnChanges(c.req.param('id'), resultUuid))
})

// One listed file's turn-start / turn-end comparison. `index` addresses
// the summary's `files` array; `full=1` skips the line clip, while `view`
// independently selects three-line context or the complete file.
app.get('/sessions/:id/turn-diff', async (c) => {
  const resultUuid = c.req.query('resultUuid')
  if (!resultUuid) {
    return c.json({ error: 'resultUuid query parameter is required' }, 400)
  }
  const index = Number(c.req.query('index'))
  if (!Number.isInteger(index) || index < 0) {
    return c.json({ error: 'index must be a non-negative integer' }, 400)
  }
  const requestedView = c.req.query('view')
  if (requestedView !== undefined && requestedView !== 'changes' && requestedView !== 'full-file') {
    return c.json({ error: 'view must be changes or full-file' }, 400)
  }
  const full = c.req.query('full') === '1'
  const view = requestedView ?? 'changes'
  return c.json(await sm.turnDiff(c.req.param('id'), resultUuid, index, { full, view }))
})

// Read a file's current content via the session (SDK readFile): gated by
// the session's Read-permission rules inside the SDK. `path` is absolute
// (resolved against cwd by the SDK); absent/non-absolute → 400. Response is
// the shared FileReadResult ({ available:false } when denied/missing).
app.get('/sessions/:id/read-file', async (c) => {
  const id = c.req.param('id')
  const path = c.req.query('path') ?? ''
  if (!path || !isAbsolute(path)) {
    return c.json({ error: 'path is required and must be absolute' }, 400)
  }
  const opts: { maxBytes?: number; encoding?: 'utf-8' | 'base64' } = {}
  const maxBytes = Number(c.req.query('maxBytes') ?? '')
  if (c.req.query('maxBytes') !== undefined) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || !Number.isSafeInteger(maxBytes + 1)) {
      return c.json({ error: 'maxBytes must be a positive safe integer whose successor is also safe' }, 400)
    }
    opts.maxBytes = maxBytes
  }
  const encoding = c.req.query('encoding')
  if (encoding !== undefined && encoding !== 'utf-8' && encoding !== 'base64') {
    return c.json({ error: "encoding must be 'utf-8' or 'base64'" }, 400)
  }
  if (encoding === 'base64') opts.encoding = 'base64'
  const result = await sm.readFile(id, path, opts)
  return c.json(result)
})

// Composer @file/@folder mention search. cwd comes from session meta —
// live OR dormant (sm.get is the live-or-meta resolver; search needs no
// Query). Git-first with a bounded fs-walk fallback; never reads file
// contents. Empty/missing q → empty results; limit is capped at 20.
app.get('/sessions/:id/file-search', async (c) => {
  const info = sm.get(c.req.param('id')) // 404 for unknown sessions
  const q = c.req.query('q') ?? ''
  if (!q.trim()) return c.json({ results: [] })
  if (!info.cwd) return c.json({ error: 'session has no cwd — cannot search files' }, 400)
  const limitParam = c.req.query('limit')
  const limit = limitParam === undefined ? undefined : Number(limitParam)
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    return c.json({ error: 'limit must be a positive integer' }, 400)
  }
  const results = await searchFiles(info.cwd, q, limit)
  return c.json({ results })
})

// Side-panel Files page: one directory of the session cwd. Live OR dormant
// (cwd from meta, same as file-search); names/types/sizes only, never file
// contents. `path` is cwd-relative; realpath containment refuses escapes
// (`..`, absolute, symlinks out of the cwd) — see server/workspace-list.ts.
app.get('/sessions/:id/fs/list', async (c) => {
  const info = sm.get(c.req.param('id')) // 404 for unknown sessions
  if (!info.cwd) throw new HttpError(400, 'session has no cwd — cannot list files')
  return c.json(await listWorkspaceDir(info.cwd, c.req.query('path') ?? ''))
})

// Existence probe for @mention file cards. Resolves each (grammar-normalized
// relative) path against the session cwd from meta — pure fs, NO live Query,
// dormant sessions answer (same resolver shape as file-search). The mention
// grammar forbids absolute / .. paths client-side; this is the server-side
// re-check (defense in depth). ENOENT/ENOTDIR — and any other stat error —
// report missing; a local EACCES is an operator condition, not a UI state
// (debug-logged, never surfaced).
app.post('/sessions/:id/mention-stat', async (c) => {
  const info = sm.get(c.req.param('id')) // 404 for unknown sessions
  if (!info?.cwd) throw new HttpError(400, 'session has no cwd — cannot stat mentions')
  const body = await safeJson<{ paths?: unknown }>(c.req)
  const paths = body.paths
  if (!Array.isArray(paths) || paths.length > 200 || !paths.every((p) => typeof p === 'string')) {
    throw new HttpError(400, 'paths must be an array of ≤200 strings')
  }
  for (const p of paths as string[]) {
    if (!p || p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.split(/[\\/]/).includes('..')) {
      throw new HttpError(400, `mention paths must be relative, got ${JSON.stringify(p)}`)
    }
  }
  const stats = await Promise.all((paths as string[]).map(async (path) => {
    try {
      // join+resolve: the validator above already blocks absolute / ..
      // paths, so the result can never escape cwd — the resolve keeps that
      // true (normalizing `.` segments) even if the validator is edited.
      const s = await stat(resolve(info.cwd!, join(info.cwd!, path)))
      return { path, exists: true, isDir: s.isDirectory() }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') log.debug(`mention-stat ${JSON.stringify(path)}: ${code ?? err}`)
      return { path, exists: false, isDir: false }
    }
  }))
  return c.json({ stats })
})
}
