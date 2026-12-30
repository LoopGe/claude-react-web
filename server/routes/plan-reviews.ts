// Plan review routes: settle a SubmitPlan proposal with one of three
// outcomes. Deliberately separate from /permissions: a plan review is not a
// permission decision and carries no permission-mode change.

import { Hono } from 'hono'
import { SessionManager } from '../session-manager.js'
import { createLogger } from '../log.js'
import { safeJson } from './index.js'
import {
  PLAN_REVIEW_FEEDBACK_MAX_CHARS,
  coercePlanReviewAnnotations,
} from '../../shared/permission-request.js'

const log = createLogger('plan-reviews')

export function buildPlanReviewRouter(sm: SessionManager): Hono {
  const app = new Hono()

  // body: { action: 'approve' | 'revise' | 'dismiss'; feedback?: string;
  //         annotations?: Array<{ blockIndex, quote, comment }> }
  // `feedback` may be empty (the broker substitutes a generic revise message).
  // `annotations` are the reviewer's inline comments (already composed into
  // `feedback` by the client for revise); the server records them on the
  // session meta and, for approve, hands them to the model as notes.
  app.post('/sessions/:id/plan-reviews/:pid', async (c) => {
    const id = c.req.param('id')
    const pid = c.req.param('pid')
    const raw = await safeJson<{ action: unknown; feedback: unknown; annotations: unknown }>(c.req)
    if (raw.action !== 'approve' && raw.action !== 'revise' && raw.action !== 'dismiss') {
      return c.json({ error: "action must be 'approve', 'revise' or 'dismiss'" }, 400)
    }
    if (raw.feedback != null && typeof raw.feedback !== 'string') {
      return c.json({ error: 'feedback must be a string' }, 400)
    }
    if (raw.annotations != null && !Array.isArray(raw.annotations)) {
      return c.json({ error: 'annotations must be an array' }, 400)
    }
    const feedback = typeof raw.feedback === 'string' ? raw.feedback.trim() : undefined
    if (feedback && feedback.length > PLAN_REVIEW_FEEDBACK_MAX_CHARS) return c.json({ error: 'feedback is too long' }, 400)
    const annotations = coercePlanReviewAnnotations(raw.annotations)
    log.info(`plan-review session=${id} pid=${pid} action=${raw.action}`)
    await sm.resolvePlanReview(id, pid, {
      action: raw.action,
      feedback,
      ...(annotations ? { annotations } : {}),
    })
    return c.json({ ok: true })
  })

  return app
}
