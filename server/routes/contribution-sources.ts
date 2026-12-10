// Generic contribution-source catalog + per-session selection.
//
// This is the provider-neutral replacement for the Claude marketplace's
// `/mp/enabled-plugins` and `/sessions/:id/plugins/*` surfaces: the client
// pickers see sources, never a marketplace format, and the toggle moves an
// opaque token through `SessionManager.setContributionSelection`.
//
// Phase 1 mounts this beside the legacy marketplace routes; the clients switch
// over only when the Claude sources are registered by the plugin.

import { Hono } from 'hono'
import { safeJson } from './index.js'
import { HttpError } from '../errors.js'
import type { ContributionRegistry } from '../session-contributions/registry.js'
import type { SessionManager } from '../session-manager.js'

export function buildContributionSourceRouter(
  sm: SessionManager,
  registry: ContributionRegistry,
): Hono {
  const app = new Hono()

  // Global catalog: what the new-session picker and the chat empty-state chips
  // show. Only globally active sources are listed.
  app.get('/contribution-sources', async (c) => {
    return c.json({ sources: await registry.descriptors() })
  })

  // One session's effective catalog. `sm.get` 404s for an unknown id; a
  // dormant session is fine (its selection is persisted).
  app.get('/sessions/:id/contribution-sources', async (c) => {
    const id = c.req.param('id')
    sm.get(id)
    return c.json({ sources: await registry.descriptors(id) })
  })

  // Toggle one opaque token for a session. No marketplace knowledge here: the
  // client got the token from the catalog.
  app.post('/sessions/:id/contribution-sources/:token/toggle', async (c) => {
    const body = await safeJson<{ enabled?: unknown }>(c.req)
    if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled boolean required')
    const id = c.req.param('id')
    const token = c.req.param('token')
    const info = sm.get(id)
    const all = registry.selectionTokens()
    const base = info.enabledPlugins !== undefined ? [...info.enabledPlugins] : [...all]
    const next = body.enabled
      ? [...new Set([...base, token])]
      : base.filter((key) => key !== token)
    const session = await sm.setContributionSelection(id, next)
    return c.json({ session })
  })

  // Re-pull the provider's contribution snapshot (same meaning as the old
  // `/sessions/:id/plugins/reload`).
  app.post('/sessions/:id/contribution-sources/reload', async (c) => {
    const result = await sm.reloadPlugins(c.req.param('id'))
    return c.json({ result })
  })

  return app
}