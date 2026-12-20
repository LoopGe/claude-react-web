import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { buildSessionRouter } from './sessions.js'
import { HttpError, createErrorHandler } from '../errors.js'
import type { SessionManager } from '../session-manager.js'

// File symlinks need developer mode on Windows; skip only where forbidden.
const canFileSymlink = (() => {
  const base = mkdtempSync(join(tmpdir(), 'mention-stat-sym-'))
  try {
    writeFileSync(join(base, 'target.md'), 'x')
    symlinkSync(join(base, 'target.md'), join(base, 'link.md'), 'file')
    return true
  } catch {
    return false
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})()

async function makeRepo() {
  const cwd = await mkdtemp(join(tmpdir(), 'mention-stat-'))
  await writeFile(join(cwd, 'a.md'), 'x')
  await mkdir(join(cwd, 'docs'))
  return cwd
}

// House harness (sessions-handoff/tasklist tests): the router relies on the
// app-level onError to translate thrown HttpErrors into statuses, so mount it
// under a parent Hono carrying createErrorHandler. `get` throws HttpError(404)
// for unknown ids exactly like the real SessionManager.get.
function appFor(cwd: string | undefined) {
  const sm = {
    get: vi.fn((id: string) => {
      if (id !== 's1') throw new HttpError(404, 'unknown session')
      return { cwd }
    }),
  }
  const app = new Hono()
  app.onError(createErrorHandler('[sessions-mention-stat-test]'))
  app.route('/', buildSessionRouter(sm as unknown as SessionManager))
  return { app, sm }
}

type StatsBody = { stats: Array<{ path: string; exists: boolean; isDir: boolean }> }

async function post(app: Hono, body: unknown) {
  return app.request('/sessions/s1/mention-stat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /sessions/:id/mention-stat', () => {
  it('stats relative paths against meta.cwd', async () => {
    const cwd = await makeRepo()
    const { app } = appFor(cwd)
    const res = await post(app, { paths: ['a.md', 'docs', 'missing.txt'] })
    expect(res.status).toBe(200)
    expect(((await res.json()) as StatsBody).stats).toEqual([
      { path: 'a.md', exists: true, isDir: false },
      { path: 'docs', exists: true, isDir: true },
      { path: 'missing.txt', exists: false, isDir: false },
    ])
    await rm(cwd, { recursive: true, force: true })
  })

  it('answers a dormant session (no live Query) — sm.get is enough', async () => {
    const cwd = await makeRepo()
    const { app, sm } = appFor(cwd)
    await post(app, { paths: ['a.md'] })
    expect(sm.get).toHaveBeenCalledWith('s1')
    await rm(cwd, { recursive: true, force: true })
  })

  it('404s an unknown session', async () => {
    const { app } = appFor('/tmp')
    const res = await app.request('/sessions/s2/mention-stat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paths: ['a.md'] }),
    })
    expect(res.status).toBe(404)
  })

  it('400s absolute paths, .. segments, empty strings, non-string entries, and >200 paths', async () => {
    const { app } = appFor('/tmp')
    for (const bad of [['/etc/passwd'], ['../x'], [''], [123], Array.from({ length: 201 }, (_, i) => `f${i}.ts`)]) {
      const res = await post(app, { paths: bad })
      expect(res.status).toBe(400)
    }
  })

  it('400s a malformed body', async () => {
    const { app } = appFor('/tmp')
    expect((await post(app, { nope: 1 })).status).toBe(400)
    expect((await post(app, 'strings')).status).toBe(400)
  })

  it('400s when the session has no cwd', async () => {
    const { app } = appFor(undefined)
    const res = await post(app, { paths: ['a.md'] })
    expect(res.status).toBe(400)
  })

  it('empty paths returns empty stats', async () => {
    const { app } = appFor('/tmp')
    const res = await post(app, { paths: [] })
    expect(res.status).toBe(200)
    expect(((await res.json()) as StatsBody).stats).toEqual([])
  })

  it.skipIf(!canFileSymlink)('reports a dangling symlink as missing', async () => {
    const cwd = await makeRepo()
    await symlink(join(cwd, 'nowhere'), join(cwd, 'link'))
    const { app } = appFor(cwd)
    const res = await post(app, { paths: ['link'] })
    expect(((await res.json()) as StatsBody).stats[0]).toEqual({ path: 'link', exists: false, isDir: false })
    await rm(cwd, { recursive: true, force: true })
  })
})
