// Plan review routes: settle a SubmitPlan proposal with one of three
// outcomes. Deliberately separate from /permissions: a plan review is not a
// permission decision and carries no permission-mode change.

import { Hono } from 'hono'
import { SessionManager } from '../session-manager.js'
import { createLogger } from '../log.js'
import { safeJson } from './index.js'
import { PLAN_REVIEW_FEEDBACK_MAX_CHARS } from '../../shared/permission-request.js'

const log = createLogger('plan-reviews')

export function buildPlanReviewRouter(sm: SessionManager): Hono {
  const app = new Hono()

  // body: { action: 'approve' | 'revise' | 'dismiss'; feedback?: string }
  // `feedback` may be empty (the broker substitutes a generic revise message).
  app.post('/sessions/:id/plan-reviews/:pid', async (c) => {
    const id = c.req.param('id')
    const pid = c.req.param('pid')
    const raw = await safeJson<{ action: unknown; feedback: unknown }>(c.req)
    if (raw.action !== 'approve' && raw.action !== 'revise' && raw.action !== 'dismiss') {
      return c.json({ error: "action must be 'approve', 'revise' or 'dismiss'" }, 400)
    }
    if (raw.feedback != null && typeof raw.feedback !== 'string') {
      return c.json({ error: 'feedback must be a string' }, 400)
    }
    const feedback = typeof raw.feedback === 'string' ? raw.feedback.trim() : undefined
    if (feedback && feedback.length > PLAN_REVIEW_FEEDBACK_MAX_CHARS) return c.json({ error: 'feedback is too long' }, 400)
    log.info(`plan-review session=${id} pid=${pid} action=${raw.action}`)
    await sm.resolvePlanReview(id, pid, { action: raw.action, feedback })
    return c.json({ ok: true })
  })

  return app
}
