// Legacy read-only REST surface for custom agent definitions.
//
// Mounted at /api/agent-definitions by app.ts while clients still use the old
// settings page. Definitions now live in YAML presets (see preset-store.ts) and
// the write routes moved with them, so this router only lists the compiled read
// surface; every write answers 410 Gone. New CRUD lives under /api/presets.

import { Hono } from 'hono'
import type { AgentStoreReadSurface } from '../shared/agent-definitions.js'
import { createErrorHandler } from './errors.js'

const WRITES_MOVED = 'agent definition writes have moved to YAML presets (/api/presets)'

export function buildAgentDefinitionsRouter(store: AgentStoreReadSurface): Hono {
  const app = new Hono()
  app.onError(createErrorHandler('[agent-definitions]'))

  // List the definitions the native core resolves (valid presets only).
  app.get('/', (c) => c.json({ agents: store.list() }))

  app.post('/', (c) => c.json({ error: WRITES_MOVED }, 410))
  app.put('/:name', (c) => c.json({ error: WRITES_MOVED }, 410))
  app.delete('/:name', (c) => c.json({ error: WRITES_MOVED }, 410))
  return app
}
