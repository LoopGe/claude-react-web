// Automation REST routes — thin over AutomationService. All JSON-body writes
// go through safeJson (Content-Type CSRF gate) and the app's auth middleware
// covers the whole /api mount.

import { Hono } from 'hono'
import type { AutomationService } from '../automation-service.js'
import {
  AUTOMATION_HISTORY_MAX,
  type AutomationCreateInput,
  type AutomationRunsResponse,
  type AutomationUpdateInput,
} from '../../shared/automation.js'
import { HttpError } from '../errors.js'
import { safeJson } from './index.js'

function parsePositiveIntQuery(raw: string | undefined, name: string, max?: number): number | undefined {
  if (raw === undefined) return undefined
  if (!/^\d+$/.test(raw)) throw new HttpError(400, `${name} must be a positive integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1 || (max !== undefined && value > max)) {
    throw new HttpError(
      400,
      max !== undefined ? `${name} must be between 1 and ${max}` : `${name} must be a positive integer`,
    )
  }
  return value
}

export function buildAutomationRouter(service: AutomationService): Hono {
  const app = new Hono()

  app.get('/automations', async (c) => {
    const sessionId = c.req.query('sessionId') || undefined
    const cwd = c.req.query('cwd') || undefined
    const automations = await service.list({
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
    })
    return c.json({ automations })
  })

  app.post('/automations', async (c) => {
    const body = await safeJson<AutomationCreateInput>(c.req)
    const automation = await service.create(body)
    return c.json({ automation }, 201)
  })

  app.get('/automations/:id', (c) => {
    return c.json({ automation: service.get(c.req.param('id')) })
  })

  app.get('/automations/:id/runs', (c) => {
    const limit = parsePositiveIntQuery(c.req.query('limit'), 'limit', AUTOMATION_HISTORY_MAX)
    const before = c.req.query('before')
    const runs = service.listRuns(c.req.param('id'), {
      ...(limit !== undefined ? { limit } : {}),
      ...(before !== undefined ? { before } : {}),
    })
    const body: AutomationRunsResponse = { runs }
    return c.json(body)
  })

  app.get('/automations/:id/runs/:run', (c) => {
    const run = parsePositiveIntQuery(c.req.param('run'), 'run')
    const startedAt = parsePositiveIntQuery(c.req.query('startedAt'), 'startedAt')
    const entry = service.getRun(c.req.param('id'), run!, startedAt)
    if (!entry) throw new HttpError(404, `run ${run} not found`)
    return c.json({ run: entry })
  })

  app.patch('/automations/:id', async (c) => {
    const body = await safeJson<AutomationUpdateInput>(c.req)
    const automation = await service.update(c.req.param('id'), body)
    return c.json({ automation })
  })

  app.delete('/automations/:id', async (c) => {
    await service.remove(c.req.param('id'))
    return c.body(null, 204)
  })

  app.post('/automations/:id/pause', async (c) => {
    const automation = await service.pause(c.req.param('id'))
    return c.json({ automation })
  })

  app.post('/automations/:id/resume', async (c) => {
    const automation = await service.resume(c.req.param('id'))
    return c.json({ automation })
  })

  app.post('/automations/:id/run', async (c) => {
    const automation = await service.runNow(c.req.param('id'))
    return c.json({ automation })
  })

  return app
}
