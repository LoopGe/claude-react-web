import { describe, expect, it, vi } from 'vitest'
import type { SessionManager } from '../session-manager.js'
import { buildSessionRouter } from './sessions.js'
import type { ImportableTranscriptsResponse, TranscriptImportResponse } from '../../shared/transcript-importers.js'

function makeApp(opts: {
  importable?: ImportableTranscriptsResponse
  imported?: TranscriptImportResponse
}) {
  const sm = {
    listImportableTranscripts: vi.fn(async () => opts.importable ?? { sessions: [], diagnostics: [] }),
    importTranscript: vi.fn(async () => opts.imported ?? { ok: false, reason: 'refused' }),
  }
  return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
}

describe('transcript import routes', () => {
  it('lists importable transcripts from the manager', async () => {
    const importable: ImportableTranscriptsResponse = {
      sessions: [{
        importerId: 'claude-cli', importerTitle: 'Claude CLI', format: 'claude-cli',
        ref: 'opaque', sourceId: 's1', cwd: '/repo', updatedAt: 1, bytes: 2, mtimeMs: 3,
      }],
      diagnostics: [],
    }
    const { app, sm } = makeApp({ importable })
    const res = await app.request('/sessions/importable?dir=%2Frepo')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(importable)
    expect(sm.listImportableTranscripts).toHaveBeenCalledWith({ dir: '/repo' })
  })

  it('rejects an import body without importerId/ref', async () => {
    const { app, sm } = makeApp({})
    const res = await app.request('/sessions/import', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ref: 'x' }),
    })
    expect(res.status).toBe(400)
    expect(sm.importTranscript).not.toHaveBeenCalled()
  })

  it('returns a typed refusal with 409', async () => {
    const { app } = makeApp({ imported: { ok: false, reason: 'unknown or stale transcript ref' } })
    const res = await app.request('/sessions/import', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ importerId: 'claude-cli', ref: 'stale' }),
    })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ ok: false, reason: 'unknown or stale transcript ref' })
  })

  it('returns the imported session with 200', async () => {
    const { app } = makeApp({
      imported: { ok: true, status: 'imported', sessionId: 's1', events: 2 },
    })
    const res = await app.request('/sessions/import', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ importerId: 'claude-cli', ref: 'opaque' }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, status: 'imported', sessionId: 's1', events: 2 })
  })
})
