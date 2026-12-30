import { describe, expect, it, vi } from 'vitest'
import { buildPlanReviewRouter } from './plan-reviews.js'
import { PLAN_REVIEW_FEEDBACK_MAX_CHARS } from '../../shared/permission-request.js'
import type { SessionManager } from '../session-manager.js'

function makeApp() {
  const sm = {
    resolvePlanReview: vi.fn(async () => {}),
  }
  return { app: buildPlanReviewRouter(sm as unknown as SessionManager), sm }
}

describe('plan review routes', () => {
  it('forwards reviewer annotations with the decision', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/plan-reviews/p1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'approve',
        annotations: [
          { blockIndex: 2, quote: '  Do the thing  ', comment: ' keep it small ' },
          { blockIndex: 1, quote: '', comment: 'dropped' },
        ],
      }),
    })
    expect(res.status).toBe(200)
    expect(sm.resolvePlanReview).toHaveBeenCalledWith('s1', 'p1', {
      action: 'approve',
      feedback: undefined,
      annotations: [{ blockIndex: 2, quote: 'Do the thing', comment: 'keep it small' }],
    })
  })

  it('forwards plan review feedback (may be empty)', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/plan-reviews/p1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'revise', feedback: '  ' }),
    })
    expect(res.status).toBe(200)
    expect(sm.resolvePlanReview).toHaveBeenCalledWith('s1', 'p1', {
      action: 'revise',
      feedback: '',
    })
  })

  it.each([
    [{}, "action must be 'approve', 'revise' or 'dismiss'"],
    [{ action: 'nope' }, "action must be 'approve', 'revise' or 'dismiss'"],
    [{ action: 'approve', feedback: 42 }, 'feedback must be a string'],
    [{ action: 'approve', annotations: 'nope' }, 'annotations must be an array'],
    [{ action: 'approve', feedback: 'x'.repeat(PLAN_REVIEW_FEEDBACK_MAX_CHARS + 1) }, 'feedback is too long'],
  ])('rejects invalid plan review payload %#', async (body, error) => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/plan-reviews/p1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error })
    expect(sm.resolvePlanReview).not.toHaveBeenCalled()
  })
})
