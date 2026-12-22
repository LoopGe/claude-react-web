// Automation REST routes — thin over AutomationService. All JSON-body writes
// go through safeJson (Content-Type CSRF gate) and the app's auth middleware
// covers the whole /api mount.

import { Hono } from 'hono'
import type { AutomationService } from '../automation-service.js'
import type { AutomationCreateInput, AutomationUpdateInput } from '../../shared/automation.js'
import { safeJson } from './index.js'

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
