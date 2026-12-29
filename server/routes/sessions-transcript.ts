// Transcript read, rebuild/handoff, snapshot-read and tasklist routes.
// Extracted from routes/sessions.ts; composed by buildSessionRouter.

import type { Hono } from 'hono'
import type { SessionManager } from '../session-manager.js'
import { safeJson } from './index.js'
import { HttpError } from '../errors.js'
import type { TranscriptPageResponse } from '../../shared/transcript-page.js'
import { createSessionSearchIndex } from '../session-search-index.js'
import { imagePayloadOfMessage } from '../../shared/user-frames.js'
import { metrics } from '../metrics.js'

/** Cumulative base64 image payload of one history page. */
function recordHistoryPageImages(messages: readonly unknown[]): void {
  let images = 0
  let bytes = 0
  for (const message of messages) {
    const payload = imagePayloadOfMessage(message)
    images += payload.images
    bytes += payload.bytes
  }
  if (images > 0) {
    metrics.count('history_page_images', undefined, images)
    metrics.count('history_page_image_base64_bytes', undefined, bytes)
  }
}

export function registerSessionTranscriptRoutes(app: Hono, sm: SessionManager): void {
  const sessionSearch = createSessionSearchIndex({
    getWindow: (id, before, limit) => sm.getTranscriptWindow(id, before, limit),
    getAfter: (id, afterSeq, limit) => sm.getTranscriptWindowAfter(id, afterSeq, limit),
    isDegraded: (id) => sm.isTranscriptDegraded(id),
    getTombstoneEpoch: (id) => sm.transcriptTombstoneEpoch(id),
  })

  // Legacy history shim — kept one version period for old clients (spec §3:
  // "现有 /history 保留一个版本期，内部转发新端点，随后删除"). The response
  // shape { messages, totalCount, startIndex, hasMore } is unchanged, but the
  // paging space is now the seq store (append-stable seqs, tombstones
  // filtered out) via sm.getTranscriptWindow — the same read path
  // GET /sessions/:id/messages serves. Legacy params translate as follows:
  //   before     — was a disk renderable index, now passed through as a seq
  //                bound (exclusive). Both spaces chain identically for the
  //                only legal old-client pattern: the previous response's
  //                `startIndex` becomes the next request's `before`.
  //   beforeUuid — translated to its seq via the store's uuid index
  //                (sm.transcriptSeqOfUuid); an unknown uuid can only mean a
  //                stale client, so it 400s (the legacy disk reader silently
  //                served the newest page for an unmatched uuid — the plan
  //                rules that the shim rejects instead).
  // A `before` beyond headSeq is NOT an error here (unlike /messages): it is
  // clamped to headSeq and serves the newest page — exactly the legacy
  // reader's clamp (`end = min(before, total)`).
  // `messages` entries are TOP-LEVEL flattened `{ ...msg, seq }`: old clients
  // read m.uuid / m.type / m.message directly, and the store's msg is the
  // same normalize() output the legacy reader produced (Task 6 dual-read
  // parity gate proved the two paths emit identical messages).
  app.get('/sessions/:id/history', async (c) => {
    const id = c.req.param('id')
    sm.get(id) // live-or-persisted existence check; unknown → HttpError 404
    const beforeRaw = c.req.query('before')
    const beforeUuid = c.req.query('beforeUuid') || undefined
    const limitRaw = c.req.query('limit')
    const before = beforeRaw != null && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : undefined
    if (beforeRaw != null && before === undefined) {
      throw new HttpError(400, 'before must be a non-negative integer')
    }
    const limitNum = limitRaw != null && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined
    const limit = Math.min(1000, Math.max(1, limitNum ?? 200))
    let beforeSeq: number | undefined
    if (beforeUuid !== undefined) {
      const seq = await sm.transcriptSeqOfUuid(id, beforeUuid)
      if (seq === undefined) {
        throw new HttpError(400, `beforeUuid ${beforeUuid} is not a known message uuid`)
      }
      beforeSeq = seq
    } else if (before !== undefined) {
      // Legacy clamp: sliceWindow computed end = min(before, total), so a
      // stale or oversized `before` served the newest page. The seq window
      // would land on the same page too, but only after scanning every
      // missing seq down from the bound — clamp to headSeq first (the cheap
      // probe read also forces the cold-session reconcile).
      const head = await sm.getTranscriptWindow(id, undefined, 1)
      beforeSeq = Math.min(before, head.headSeq)
    }
    const page = await sm.getTranscriptWindow(id, beforeSeq, limit)
    const messages = page.messages.map((m) => ({ ...(m.msg as object), seq: m.seq }))
    recordHistoryPageImages(messages)
    return c.json({
      messages,
      totalCount: page.totalCount,
      startIndex: page.startIndex,
      hasMore: page.hasMore,
    })
  })

  // Seq-paginated transcript read — the single transcript read entry of the
  // seq-window protocol. Unlike /history (disk-paged, uuid-anchored), this
  // pages the SessionManager's seq store: append-stable seqs, tombstones
  // filtered out, exclusive `before` bound, cold sessions reconciled on
  // first read. Query params:
  //   before — exclusive upper seq bound; omit for the newest page. Pass the
  //            previous response's `startIndex` to walk further back.
  //   limit  — page size (default 200, clamped to [1, 1000] like /history).
  // Errors: unknown session 404 (sm.get); structurally invalid `before`
  // (non-numeric / negative) 400 — `limit` is clamped, not rejected;
  // `before > headSeq` 400, because a cursor past the head can only mean a
  // stale client (e.g. across a generation reset) that must re-attach, not
  // page an empty tail forever.
  app.get('/sessions/:id/messages', async (c) => {
    const id = c.req.param('id')
    sm.get(id) // live-or-persisted existence check; unknown → HttpError 404
    const beforeRaw = c.req.query('before')
    const aroundRaw = c.req.query('around')
    const aroundUuid = c.req.query('aroundUuid')
    const limitRaw = c.req.query('limit')
    if (aroundRaw != null && aroundUuid != null) {
      throw new HttpError(400, 'around and aroundUuid are mutually exclusive')
    }
    if (beforeRaw != null && (aroundRaw != null || aroundUuid != null)) {
      throw new HttpError(400, 'before cannot be combined with around/aroundUuid')
    }
    const before = beforeRaw != null && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : undefined
    if (beforeRaw != null && before === undefined) {
      throw new HttpError(400, 'before must be a non-negative integer')
    }
    const around = aroundRaw != null && /^\d+$/.test(aroundRaw) ? Number(aroundRaw) : undefined
    if (aroundRaw != null && around === undefined) {
      throw new HttpError(400, 'around must be a non-negative integer')
    }
    const limitNum = limitRaw != null && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined
    const limit = Math.min(1000, Math.max(1, limitNum ?? 200))

    if (aroundRaw != null || aroundUuid != null) {
      // Stale-generation guard (spec §11): a search hit pinned to an old
      // generation must not resolve into a rebuilt seq space.
      const genRaw = c.req.query('generation')
      if (genRaw != null && /^\d+$/.test(genRaw)) {
        const head = sm.transcriptHead(id)
        if (head && Number(genRaw) !== head.generation) {
          throw new HttpError(409, 'stale-generation')
        }
      }
      let seq: number
      if (aroundUuid != null) {
        const resolved = await sm.transcriptSeqOfUuid(id, aroundUuid)
        if (resolved === undefined) throw new HttpError(404, `unknown message uuid: ${aroundUuid}`)
        seq = resolved
      } else {
        if (around === undefined) throw new HttpError(400, 'around must be a non-negative integer')
        seq = around
      }
      const beforeCount = Math.floor((limit - 1) / 2)
      const afterCount = limit - 1 - beforeCount
      const page = await sm.getTranscriptWindowAround(id, seq, beforeCount, afterCount)
      if (!page) throw new HttpError(404, `message at seq ${seq} not found`)
      // Authoritative post-reconcile check: the page's generation is final even
      // when a cold session reconciled mid-request or a concurrent rebuild moved
      // the generation after the pre-check above (spec §11).
      if (genRaw != null && /^\d+$/.test(genRaw) && page.generation !== Number(genRaw)) {
        throw new HttpError(409, 'stale-generation')
      }
      recordHistoryPageImages(page.messages.map((m) => m.msg))
      return c.json({ ...page, aroundSeq: seq })
    }

    const page: TranscriptPageResponse = await sm.getTranscriptWindow(id, before, limit)
    if (before !== undefined && before > page.headSeq) {
      throw new HttpError(400, `before (${before}) is beyond headSeq (${page.headSeq})`)
    }
    recordHistoryPageImages(page.messages.map((m) => m.msg))
    return c.json(page)
  })

  // Whole-session prompt/answer index — the pinned question dropdown's data
  // source. No parameters and no pagination: the server folds the entire seq
  // store and returns one whole-value snapshot (bounded entries + previews),
  // with `asOfSeq` for the client's live-row tail fold. 404 for an unknown
  // session (sm.get); degraded transcripts answer with the empty shape.
  app.get('/sessions/:id/outline', async (c) => {
    const id = c.req.param('id')
    sm.get(id) // live-or-persisted existence check; unknown → HttpError 404
    return c.json(await sm.getSessionOutline(id))
  })

  // Session-scoped full-history search (the search dialog). Hits are grouped
  // by turn and carry seq jump targets; the index is incremental per session.
  app.get('/sessions/:id/search', async (c) => {
    const id = c.req.param('id')
    sm.get(id) // live-or-persisted existence check; unknown → HttpError 404
    const q = c.req.query('q') ?? ''
    const limitRaw = c.req.query('limit')
    const limitNum = limitRaw != null && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined
    const limit = Math.min(100, Math.max(1, limitNum ?? 100))
    return c.json(await sessionSearch.search(id, q, limit))
  })

  // Explicit transcript reconcile retry (spec §10): recovers a degraded /
  // rebuild-failed session from the sidecar's committed prefix without a server
  // restart. 503 when the retry still fails (retryable).
  app.post('/sessions/:id/transcript/reconcile', async (c) => {
    const id = c.req.param('id')
    sm.get(id) // live-or-persisted existence check; unknown → 404 (don't create an empty holder)
    const result = await sm.retryTranscriptReconcile(id)
    if (result.degraded) return c.json({ error: 'transcript reconcile failed', ...result }, 503)
    return c.json({ ok: true, ...result })
  })

  // Defer a pending transcript rebuild (spec §8.1, Task 6): the user chooses to
  // keep working on the old projection instead of waiting for a long-term
  // blocker (background task / plugin invocation) to clear. Restores admission,
  // pauses auto-scheduling, and retains the durable pending payload + a warning.
  // A new anomaly or an explicit Retry (POST /transcript/reconcile) resumes it.
  app.post('/sessions/:id/transcript/defer-rebuild', async (c) => {
    const result = await sm.deferRebuild(c.req.param('id'))
    return c.json({ ok: true, ...result })
  })

  // Handoff `/handoff` — the app-side summarize + clear-with-seed flow: the
  // session's history is summarized by the aux LLM and a FRESH continuation
  // session Y is seeded with the hand-off summary (the client swaps the panel
  // X → Y exactly like /clear). Distinct from `/compact`, which passes
  // through as a plain user message and runs the CLI's native in-place
  // compact (see src/local-commands.ts). Both entry points share the same
  // SessionManager.compact() implementation (this route and the idle-compact
  // plugin's host API). Phase guards (working→409 / unknown→404 /
  // terminated→410 / dormant→412) are thrown by sm.compact and translated by
  // the app's onError handler.
  app.post('/sessions/:id/handoff', async (c) => {
    const session = await sm.compact(c.req.param('id'), { handoff: true })
    return c.json({ ok: true, session })
  })

  // Cancel an in-flight /handoff summarisation. `cancelled: false` is the
  // idempotent no-op once the summarize window has closed (nothing in flight,
  // or already in the non-cancellable clear/spawn tail) — the client keeps
  // waiting for the handoff POST's own outcome in that case.
  app.post('/sessions/:id/handoff/cancel', async (c) => {
    const id = c.req.param('id')
    sm.get(id) // live-or-persisted existence check; unknown → 404
    return c.json({ ok: true, cancelled: sm.cancelHandoff(id) })
  })

  // Restore files to their state at a user message via the shadow-repo
  // snapshot sidecar. `messageId` is the app-level user-message uuid.
  // `dryRun: true` previews the diff without modifying files — used by
  // the client's confirm dialog.
  app.post('/sessions/:id/rewind-files', async (c) => {
    const body = await safeJson<{ messageId?: unknown; dryRun?: unknown }>(c.req)
    if (typeof body.messageId !== 'string' || !body.messageId) {
      return c.json({ error: 'messageId is required' }, 400)
    }
    const rewind = await sm.rewindFiles(c.req.param('id'), body.messageId, {
      dryRun: body.dryRun === true,
    })
    return c.json({ rewind })
  })

  // File-snapshot capability: whether the shadow-repo snapshot sidecar
  // is available for this session, and the list of rewindable anchors.
  // Does NOT require a live Query — reads the sidecar directly.
  app.get('/sessions/:id/file-snapshots', async (c) => {
    const result = await sm.fileSnapshotCapability(c.req.param('id'))
    return c.json(result)
  })

  // Derived TaskCreate/TaskUpdate checklist state from the full transcript.
  // Does NOT require a live Query — reads the (cached) transcript like
  // file-snapshots does. Payload = TasklistSnapshotPayload (shared).
  app.get('/sessions/:id/tasklist', async (c) => {
    return c.json(await sm.tasklistSnapshot(c.req.param('id')))
  })
}
