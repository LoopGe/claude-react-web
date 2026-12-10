// Per-session git write routes — thin HTTP adapters over GitGateway.
//
// The gateway owns the invariants that used to be duplicated here: session →
// cwd resolution, confirm policy from the operation registry, per-repo write
// serialization, post-write refresh and one broadcast. Routes only validate
// request shape and map the new `{ data, snapshot }` result back to the legacy
// response bodies the current client expects.

import { Hono } from 'hono'
import { SessionManager } from '../session-manager.js'
import { HttpError } from '../errors.js'
import { createLogger } from '../log.js'
import { safeJson } from './index.js'
import { GitGateway } from '../git/gateway.js'
import { toHttpError } from '../git/errors.js'
import { generateCommitMessage } from '../commit-message.js'
import { getStagedDiff } from '../git.js'

const log = createLogger('git-write')

export function buildGitWriteRouter(sm: SessionManager): Hono {
  const app = new Hono()
  const gateway = new GitGateway({
    sessions: sm,
    changeSink: {
      publish: (event) => sm.broadcastGitStatusChanged(event.sessionId, { snapshot: event.snapshot }),
    },
  })

  app.onError((err, c) => {
    const http = toHttpError(err)
    return c.json({ error: http.message }, http.status as 400 | 403 | 404 | 409 | 500)
  })

  // ── Session-scoped reads (canonical GitPanel API) ──────────────────

  app.get('/sessions/:id/git/status', async (c) => {
    const id = c.req.param('id')
    return c.json(await gateway.forHttp(id).status())
  })

  app.get('/sessions/:id/git/snapshot', async (c) => {
    const id = c.req.param('id')
    return c.json(await gateway.forHttp(id).snapshot())
  })

  app.get('/sessions/:id/git/diff', async (c) => {
    const id = c.req.param('id')
    const path = c.req.query('path')
    if (!path) throw new HttpError(400, 'path query param is required')
    return c.json(
      await gateway.forHttp(id).diff({
        path,
        staged: c.req.query('staged') === '1',
        full: c.req.query('full') === '1',
      }),
    )
  })

  app.get('/sessions/:id/git/staged-diff', async (c) => {
    const id = c.req.param('id')
    return c.json(await gateway.forHttp(id).stagedDiff())
  })

  app.get('/sessions/:id/git/diff-range', async (c) => {
    const id = c.req.param('id')
    const from = c.req.query('from')
    const to = c.req.query('to')
    if (!from || !to) throw new HttpError(400, 'from and to query params are required')
    return c.json({
      from,
      to,
      files: await gateway.forHttp(id).diffRange({
        from,
        to,
        mergeBase: c.req.query('mode') === 'mergeBase',
      }),
    })
  })

  app.get('/sessions/:id/git/diff-range-file', async (c) => {
    const id = c.req.param('id')
    const from = c.req.query('from')
    const to = c.req.query('to')
    const path = c.req.query('path')
    if (!from || !to) throw new HttpError(400, 'from and to query params are required')
    if (!path) throw new HttpError(400, 'path query param is required')
    return c.json(
      await gateway.forHttp(id).diffRangeFile({
        from,
        to,
        path,
        mergeBase: c.req.query('mode') === 'mergeBase',
        full: c.req.query('full') === '1',
      }),
    )
  })

  app.get('/sessions/:id/git/log', async (c) => {
    const id = c.req.param('id')
    const limitRaw = c.req.query('limit')
    const limit = limitRaw ? Number(limitRaw) : 30
    if (!Number.isFinite(limit) || limit <= 0) throw new HttpError(400, 'limit must be a positive number')
    return c.json({ commits: await gateway.forHttp(id).log({ limit }) })
  })

  app.get('/sessions/:id/git/commit', async (c) => {
    const id = c.req.param('id')
    const hash = c.req.query('hash')
    if (!hash) throw new HttpError(400, 'hash query param is required')
    return c.json(await gateway.forHttp(id).commitFiles({ hash }))
  })

  app.get('/sessions/:id/git/commit-file', async (c) => {
    const id = c.req.param('id')
    const hash = c.req.query('hash')
    const path = c.req.query('path')
    if (!hash) throw new HttpError(400, 'hash query param is required')
    if (!path) throw new HttpError(400, 'path query param is required')
    return c.json(
      await gateway.forHttp(id).commitDiffFile({
        hash,
        path,
        full: c.req.query('full') === '1',
      }),
    )
  })

  app.get('/sessions/:id/git/branches', async (c) => {
    const id = c.req.param('id')
    return c.json({ branches: await gateway.forHttp(id).branches() })
  })

  app.get('/sessions/:id/git/branch-exists', async (c) => {
    const id = c.req.param('id')
    const name = c.req.query('name')
    if (!name) throw new HttpError(400, 'name query param is required')
    return c.json({ exists: await gateway.forHttp(id).branchExists({ name }) })
  })

  app.get('/sessions/:id/git/stashes', async (c) => {
    const id = c.req.param('id')
    return c.json({ stashes: await gateway.forHttp(id).stashes() })
  })

  app.get('/sessions/:id/git/worktrees', async (c) => {
    const id = c.req.param('id')
    return c.json({ worktrees: await gateway.forHttp(id).worktrees() })
  })

  // ── File operations ────────────────────────────────────────────────

  app.post('/sessions/:id/git/stage', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ paths?: unknown }>(c.req)
    const paths = parsePathsArray(body.paths)
    log.info(`stage session=${id} paths=${paths.length}`)
    const result = await gateway.forHttp(id).stage({ paths })
    return c.json({ status: result.snapshot.status })
  })

  app.post('/sessions/:id/git/unstage', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ paths?: unknown }>(c.req)
    const paths = parsePathsArray(body.paths)
    log.info(`unstage session=${id} paths=${paths.length}`)
    const result = await gateway.forHttp(id).unstage({ paths })
    return c.json({ status: result.snapshot.status })
  })

  app.post('/sessions/:id/git/discard', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ paths?: unknown; untracked?: unknown; confirm?: unknown }>(c.req)
    const paths = parsePathsArray(body.paths)
    const untracked = body.untracked === true
    log.warn(`discard session=${id} mode=${untracked ? 'untracked' : 'tracked'} paths=${paths.length}`)
    const result = await gateway.forHttp(id).discard({
      paths,
      untracked,
      confirm: body.confirm === true ? true : undefined,
    })
    return c.json({ status: result.snapshot.status })
  })

  // ── Commits ────────────────────────────────────────────────────────

  app.post('/sessions/:id/git/commit', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ message?: unknown; amend?: unknown; confirm?: unknown }>(c.req)
    if (typeof body.message !== 'string') throw new HttpError(400, 'message must be a string')
    const amend = body.amend === true
    log.info(`commit session=${id} amend=${amend} msgLen=${body.message.length}`)
    const result = await gateway.forHttp(id).commit({
      message: body.message,
      amend,
      confirm: body.confirm === true ? true : undefined,
    })
    return c.json({ status: result.snapshot.status })
  })

  // ── Conflict abort ────────────────────────────────────────────────

  app.post('/sessions/:id/git/abort-merge', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ confirm?: unknown }>(c.req)
    log.warn(`abort-merge session=${id}`)
    const result = await gateway.forHttp(id).abortMerge({ confirm: body.confirm === true ? true : undefined })
    return c.json({ status: result.snapshot.status })
  })

  app.post('/sessions/:id/git/abort-rebase', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ confirm?: unknown }>(c.req)
    log.warn(`abort-rebase session=${id}`)
    const result = await gateway.forHttp(id).abortRebase({ confirm: body.confirm === true ? true : undefined })
    return c.json({ status: result.snapshot.status })
  })

  // ── Stash ─────────────────────────────────────────────────────────

  app.post('/sessions/:id/git/stash', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ message?: unknown; includeUntracked?: unknown }>(c.req)
    const message = typeof body.message === 'string' ? body.message : undefined
    const includeUntracked = body.includeUntracked === true
    log.info(`stash session=${id} includeUntracked=${includeUntracked}`)
    const result = await gateway.forHttp(id).stashCreate({ message, includeUntracked })
    return c.json({ status: result.snapshot.status, stashes: result.snapshot.stashes })
  })

  app.post('/sessions/:id/git/stash-pop', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ index?: unknown }>(c.req)
    if (typeof body.index !== 'number' || !Number.isInteger(body.index) || body.index < 0) {
      throw new HttpError(400, 'index must be a non-negative integer')
    }
    log.info(`stash-pop session=${id} index=${body.index}`)
    const result = await gateway.forHttp(id).stashPop({ index: body.index })
    return c.json({ status: result.snapshot.status, stashes: result.snapshot.stashes })
  })

  app.post('/sessions/:id/git/stash-drop', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ index?: unknown; confirm?: unknown }>(c.req)
    if (typeof body.index !== 'number' || !Number.isInteger(body.index) || body.index < 0) {
      throw new HttpError(400, 'index must be a non-negative integer')
    }
    log.warn(`stash-drop session=${id} index=${body.index}`)
    const result = await gateway.forHttp(id).stashDrop({
      index: body.index,
      confirm: body.confirm === true ? true : undefined,
    })
    return c.json({ stashes: result.snapshot.stashes })
  })

  // ── Branches ──────────────────────────────────────────────────────

  app.post('/sessions/:id/git/branch', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ name?: unknown; checkout?: unknown; autoStash?: unknown }>(c.req)
    if (typeof body.name !== 'string') throw new HttpError(400, 'name must be a string')
    const checkout = body.checkout === true
    const autoStash = body.autoStash === true
    log.info(`branch session=${id} name=${body.name} checkout=${checkout}`)
    const result = await gateway.forHttp(id).branchCreate({ name: body.name, checkout, autoStash })
    return c.json({
      status: result.snapshot.status,
      branches: result.snapshot.branches,
      stashed: result.data.stashed,
    })
  })

  app.post('/sessions/:id/git/checkout', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ branch?: unknown; autoStash?: unknown }>(c.req)
    if (typeof body.branch !== 'string') throw new HttpError(400, 'branch must be a string')
    const autoStash = body.autoStash === true
    log.info(`checkout session=${id} branch=${body.branch}`)
    const result = await gateway.forHttp(id).checkoutBranch({ name: body.branch, autoStash })
    return c.json({
      status: result.snapshot.status,
      branches: result.snapshot.branches,
      stashed: result.data.stashed,
    })
  })

  app.post('/sessions/:id/git/commit-message', async (c) => {
    // Generates a Conventional Commit message from the *staged* diff —
    // i.e. exactly what would land in the next `git commit`.
    const id = c.req.param('id')
    const cwd = requireCwd(sm, id)
    const { text } = await getStagedDiff(cwd)
    if (!text.trim()) throw new HttpError(400, 'nothing staged — stage some changes first')
    const result = await generateCommitMessage(text, {
      target: sm.auxTargetFor(id, 'commitMessage'),
      onUsage: (usage, model) => sm.recordAuxUsage(id, 'commitMessage', usage, model),
    })
    if (result.fallback) log.warn(`commit-message session=${id} usedFallback=true`)
    else log.info(`commit-message session=${id} len=${result.message.length}`)
    return c.json(result)
  })

  app.post('/sessions/:id/git/pull', async (c) => {
    const id = c.req.param('id')
    log.info(`pull session=${id}`)
    const result = await gateway.forHttp(id).pull()
    return c.json({
      status: result.snapshot.status,
      branches: result.snapshot.branches,
      updated: result.data.updated,
    })
  })

  app.post('/sessions/:id/git/push', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ force?: unknown; confirm?: unknown }>(c.req)
    const force = body.force === true
    log.info(`push session=${id} force=${force}`)
    const result = await gateway.forHttp(id).push({
      force,
      confirm: body.confirm === true ? true : undefined,
    })
    return c.json({ status: result.snapshot.status, branches: result.snapshot.branches })
  })

  app.post('/sessions/:id/git/worktree', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{
      path?: unknown
      branch?: unknown
      baseRef?: unknown
      newBranch?: unknown
    }>(c.req)
    if (typeof body.path !== 'string' || typeof body.branch !== 'string') {
      throw new HttpError(400, 'path and branch must be strings')
    }
    if (typeof body.baseRef !== 'string') throw new HttpError(400, 'baseRef must be a string')
    if (typeof body.newBranch !== 'boolean') throw new HttpError(400, 'newBranch must be a boolean')
    const result = await gateway.forHttp(id).worktreeCreate({
      path: body.path,
      branch: body.branch,
      baseRef: body.baseRef,
      newBranch: body.newBranch,
    })
    return c.json({ worktrees: result.snapshot.worktrees, status: result.snapshot.status })
  })

  app.post('/sessions/:id/git/worktree-remove', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ path?: unknown; confirm?: unknown }>(c.req)
    if (typeof body.path !== 'string') throw new HttpError(400, 'path must be a string')
    const result = await gateway.forHttp(id).worktreeRemove({
      path: body.path,
      confirm: body.confirm === true ? true : undefined,
    })
    return c.json({ worktrees: result.snapshot.worktrees })
  })

  app.post('/sessions/:id/git/worktree-prune', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ confirm?: unknown }>(c.req)
    const result = await gateway.forHttp(id).worktreePrune({ confirm: body.confirm === true ? true : undefined })
    return c.json({ worktrees: result.snapshot.worktrees })
  })

  return app
}

function requireCwd(sm: SessionManager, id: string): string {
  const info = sm.get(id)
  if (!info.cwd) throw new HttpError(400, 'session has no cwd configured')
  return info.cwd
}

/** Validate the `paths` field of a write-op body. Refuses non-arrays,
 *  non-string elements, and empty arrays. The git-layer functions
 *  apply the per-path security rules; this is just shape validation. */
function parsePathsArray(value: unknown): string[] {
  if (!Array.isArray(value)) throw new HttpError(400, 'paths must be an array of strings')
  if (value.length === 0) throw new HttpError(400, 'paths must not be empty')
  if (value.length > 1000) throw new HttpError(400, 'too many paths in one request')
  for (const p of value) {
    if (typeof p !== 'string') throw new HttpError(400, 'each path must be a string')
  }
  return value as string[]
}
