// REST routes for the YAML preset catalog.
//
// Mounted at /api/presets by app.ts. The YAML store is the writable truth;
// these routes are the editor's CRUD surface plus the resolver preview used by
// the session-create dialog. Every write calls `onChange` so the host can
// publish the existing `settings-changed('agents')` frame.
//
// The read/write semantics live in `server/preset-ops.ts` so the first-party
// `agent-tools` server reaches the same code without an HTTP round-trip.

import { Hono } from 'hono'
import type { AgentPresetDiagnostic } from '../../shared/agent-preset.js'
import { parseAgentPresetYaml } from '../../shared/agent-preset.js'
import { HttpError, createErrorHandler } from '../errors.js'
import {
  createPreset,
  deletePreset,
  readPresetDetail,
  summarizePreset,
  summarizePresetCatalog,
  updatePreset,
} from '../preset-ops.js'
import type { PresetResolver } from '../preset-resolver.js'
import type { PresetStore } from '../preset-store.js'
import { safeJson } from './index.js'

export function buildPresetsRouter(store: PresetStore, resolver: PresetResolver, onChange: () => void): Hono {
  const app = new Hono()
  app.onError(createErrorHandler('[presets]'))

  app.get('/', (c) =>
    c.json({
      presets: summarizePresetCatalog(store, resolver),
      diagnostics: [] as AgentPresetDiagnostic[],
    }),
  )

  // Parse-only: never touches disk, so the editor can show diagnostics before
  // the user saves.
  app.post('/validate', async (c) => {
    const body = await safeJson<{ yaml?: unknown }>(c.req)
    if (typeof body.yaml !== 'string') throw new HttpError(400, 'yaml must be a string')
    return c.json({ diagnostics: parseAgentPresetYaml(body.yaml).diagnostics })
  })

  // Registered before GET /:name so `resolved` is always read as a sub-path.
  app.get('/:name/resolved', (c) => {
    const name = c.req.param('name')
    const result = resolver.resolve(name)
    if (result.ok) return c.json({ preset: result.preset })
    if (result.reason === 'not-found') {
      throw new HttpError(404, `preset "${name}" not found`, {
        error: `preset "${name}" not found`,
        diagnostics: result.diagnostics,
      })
    }
    throw new HttpError(400, `preset "${name}" is invalid`, {
      error: `preset "${name}" is invalid`,
      diagnostics: result.diagnostics,
    })
  })

  app.get('/:name', (c) => {
    const name = c.req.param('name')
    const detail = readPresetDetail(store, resolver, name)
    if (!detail) throw new HttpError(404, `preset "${name}" not found`)
    return c.json(detail)
  })

  app.post('/', async (c) => {
    const body = await safeJson<Record<string, unknown>>(c.req)
    const record = await createPreset(store, {
      yaml: body.yaml,
      name: body.name,
      description: body.description,
      prompt: body.prompt,
    })
    onChange()
    return c.json({ preset: summarizePreset(record) }, 201)
  })

  app.put('/:name', async (c) => {
    const name = c.req.param('name')
    // Existence is checked before body parsing so an unknown/built-in name
    // answers 404/403 even when the body is malformed.
    const existing = store.getPreset(name)
    if (!existing) throw new HttpError(404, `preset "${name}" not found`)
    if (existing.source === 'builtin') throw new HttpError(403, `preset "${name}" is built-in and read-only`)

    const body = await safeJson<{ yaml?: unknown }>(c.req)
    const record = await updatePreset(store, name, body.yaml)
    onChange()
    return c.json({ preset: summarizePreset(record) })
  })

  app.delete('/:name', async (c) => {
    await deletePreset(store, c.req.param('name'))
    onChange()
    return c.body(null, 204)
  })

  return app
}
