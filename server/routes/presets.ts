// REST routes for the YAML preset catalog.
//
// Mounted at /api/presets by app.ts. The YAML store is the writable truth;
// these routes are the editor's CRUD surface plus the resolver preview used by
// the session-create dialog. Every write calls `onChange` so the host can
// publish the existing `settings-changed('agents')` frame.

import { Hono } from 'hono'
import type { AgentPresetDiagnostic, PresetSummary } from '../../shared/agent-preset.js'
import { parseAgentPresetYaml } from '../../shared/agent-preset.js'
import { HttpError, createErrorHandler } from '../errors.js'
import type { PresetResolver } from '../preset-resolver.js'
import type { PresetStore, StoredAgentPreset } from '../preset-store.js'
import { safeJson } from './index.js'

function summarize(record: StoredAgentPreset): PresetSummary {
  return {
    name: record.doc.name,
    description: record.doc.description,
    enabled: record.doc.enabled,
    source: record.source,
    diagnostics: record.diagnostics,
  }
}

function hasErrors(diagnostics: readonly AgentPresetDiagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === 'error')
}

/** Merge diagnostic lists, keeping one entry per `severity|path|message`.
 *  Different paths stay distinct even when the message text matches. */
function mergeDiagnostics(
  lists: readonly (readonly AgentPresetDiagnostic[])[],
): AgentPresetDiagnostic[] {
  const seen = new Set<string>()
  const merged: AgentPresetDiagnostic[] = []
  for (const list of lists) {
    for (const diagnostic of list) {
      const key = `${diagnostic.severity}|${diagnostic.path}|${diagnostic.message}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(diagnostic)
    }
  }
  return merged
}

/** The resolver owns composition references (`extends`, tool servers,
 *  contribution sources, MCP servers); the store only parses YAML. Catalog
 *  rows must carry both so a YAML-valid preset whose references do not resolve
 *  does not look healthy. */
function resolverDiagnostics(resolver: PresetResolver, name: string): AgentPresetDiagnostic[] {
  const result = resolver.resolve(name)
  if (result.ok) return result.preset.diagnostics
  if (result.reason === 'invalid') return result.diagnostics
  return []
}

function pickWinner(group: readonly StoredAgentPreset[]): StoredAgentPreset {
  return (
    group.find((candidate) => candidate.source === 'custom' && !hasErrors(candidate.diagnostics)) ??
    group.find((candidate) => candidate.source === 'builtin') ??
    group[0]
  )
}

/** Whether `getPreset()` returned the active winner rather than an inactive
 *  broken/duplicate record. Broken records carry store errors; for the rest,
 *  the winner is the same record the catalog picks. */
function isActiveWinner(store: PresetStore, record: StoredAgentPreset): boolean {
  if (hasErrors(record.diagnostics)) return false
  const group = store.listPresets().filter((candidate) => candidate.doc.name === record.doc.name)
  return pickWinner(group) === record
}

/** `listPresets()` keeps shadowed built-ins and duplicate-name losers listable,
 *  so one name can carry several records. Collapse each name onto its active
 *  winner (first parseable custom, else the built-in) and fold every record's
 *  diagnostics plus the resolver's composition diagnostics into the summary so
 *  the shadow/duplicate warnings and unresolvable references survive. */
function summarizeCatalog(
  records: readonly StoredAgentPreset[],
  resolver: PresetResolver,
): PresetSummary[] {
  const byName = new Map<string, StoredAgentPreset[]>()
  for (const record of records) {
    const group = byName.get(record.doc.name)
    if (group) group.push(record)
    else byName.set(record.doc.name, [record])
  }

  return [...byName.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, group]) => {
      const record = pickWinner(group)
      const diagnostics = mergeDiagnostics([
        group.flatMap((candidate) => candidate.diagnostics),
        resolverDiagnostics(resolver, name),
      ])

      return {
        name,
        description: record.doc.description,
        enabled: record.doc.enabled,
        source: record.source,
        diagnostics,
      }
    })
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** Map store failures onto HTTP. Target collisions and cross-process locks are
 *  conflicts; everything else a store write can reject is a bad request (the
 *  route has already parsed and validated the YAML). */
function storeWriteError(cause: unknown): HttpError {
  if (cause instanceof HttpError) return cause
  const message = errorMessage(cause)
  if (cause instanceof Error && cause.name === 'PresetTargetOccupiedError') {
    return new HttpError(409, message)
  }
  if (message.includes('locked by another process')) return new HttpError(409, message)
  return new HttpError(400, message)
}

export function buildPresetsRouter(
  store: PresetStore,
  resolver: PresetResolver,
  onChange: () => void,
): Hono {
  const app = new Hono()
  app.onError(createErrorHandler('[presets]'))

  app.get('/', (c) =>
    c.json({
      presets: summarizeCatalog(store.listPresets(), resolver),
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
    const record = store.getPreset(name)
    if (!record) throw new HttpError(404, `preset "${name}" not found`)
    // Broken/inactive records are returned too: the editor repairs them. Only
    // the active winner gains the resolver's composition diagnostics.
    const diagnostics = isActiveWinner(store, record)
      ? mergeDiagnostics([record.diagnostics, resolverDiagnostics(resolver, name)])
      : record.diagnostics
    return c.json({ preset: summarize(record), yaml: record.yaml, diagnostics })
  })

  app.post('/', async (c) => {
    const body = await safeJson<Record<string, unknown>>(c.req)

    if (body.yaml !== undefined) {
      if (typeof body.yaml !== 'string') throw new HttpError(400, 'yaml must be a string')
      const { doc, diagnostics } = parseAgentPresetYaml(body.yaml)
      if (!doc) {
        throw new HttpError(400, 'invalid preset YAML', { error: 'invalid preset YAML', diagnostics })
      }
      // POST is create-only; updates go through PUT /:name.
      if (store.getPreset(doc.name)) {
        throw new HttpError(409, `preset "${doc.name}" already exists`)
      }
      const record = await store.write(doc.name, body.yaml).catch((err) => {
        throw storeWriteError(err)
      })
      onChange()
      return c.json({ preset: summarize(record) }, 201)
    }

    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name) throw new HttpError(400, 'name is required')
    if (body.description !== undefined && typeof body.description !== 'string') {
      throw new HttpError(400, 'description must be a string')
    }
    if (body.prompt !== undefined && typeof body.prompt !== 'string') {
      throw new HttpError(400, 'prompt must be a string')
    }
    if (store.getPreset(name)) throw new HttpError(409, `preset "${name}" already exists`)

    const record = await store
      .createFromMinimal({
        name,
        description: body.description ?? '',
        prompt: body.prompt,
      })
      .catch((err) => {
        throw storeWriteError(err)
      })
    onChange()
    return c.json({ preset: summarize(record) }, 201)
  })

  app.put('/:name', async (c) => {
    const name = c.req.param('name')
    const existing = store.getPreset(name)
    if (!existing) throw new HttpError(404, `preset "${name}" not found`)
    if (existing.source === 'builtin') throw new HttpError(403, `preset "${name}" is built-in and read-only`)

    const body = await safeJson<{ yaml?: unknown }>(c.req)
    if (typeof body.yaml !== 'string') throw new HttpError(400, 'yaml is required')
    const { doc, diagnostics } = parseAgentPresetYaml(body.yaml)
    if (!doc) {
      throw new HttpError(400, 'invalid preset YAML', { error: 'invalid preset YAML', diagnostics })
    }
    if (doc.name !== name) {
      throw new HttpError(400, `preset YAML declares name "${doc.name}", expected "${name}"`)
    }

    const record = await store.write(name, body.yaml).catch((err) => {
      throw storeWriteError(err)
    })
    onChange()
    return c.json({ preset: summarize(record) })
  })

  app.patch('/:name', async (c) => {
    const name = c.req.param('name')
    const existing = store.getPreset(name)
    if (!existing) throw new HttpError(404, `preset "${name}" not found`)
    if (existing.source === 'builtin') throw new HttpError(403, `preset "${name}" is built-in and read-only`)

    const body = await safeJson<{ enabled?: unknown }>(c.req)
    if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be a boolean')

    await store.setEnabled(name, body.enabled).catch((err) => {
      throw storeWriteError(err)
    })
    const record = store.getPreset(name)
    if (!record) throw new HttpError(404, `preset "${name}" not found`)
    onChange()
    return c.json({ preset: summarize(record) })
  })

  app.delete('/:name', async (c) => {
    const name = c.req.param('name')
    const existing = store.getPreset(name)
    if (!existing) throw new HttpError(404, `preset "${name}" not found`)
    if (existing.source === 'builtin') throw new HttpError(403, `preset "${name}" is built-in and read-only`)

    await store.remove(name).catch((err) => {
      throw storeWriteError(err)
    })
    onChange()
    return c.body(null, 204)
  })

  return app
}