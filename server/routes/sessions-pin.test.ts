import { describe, expect, it, vi } from 'vitest'
import { buildSessionRouter } from './sessions.js'
import type { SessionManager } from '../session-manager.js'

function makeApp() {
  const sm = {
    list: vi.fn(() => []),
    create: vi.fn((opts: { pinned?: boolean }) => ({ id: 's1', pinned: opts.pinned })),
    mergeMcpServersAsync: vi.fn(async () => undefined),
    rename: vi.fn(async (_id: string, title: string) => ({ id: 's1', title })),
    setCwd: vi.fn(async (_id: string, cwd: string) => ({ id: 's1', cwd })),
    setPinned: vi.fn(async (_id: string, pinned: boolean) => ({ id: 's1', pinned: pinned ? true : undefined })),
  }
  return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
}

function patch(body: unknown) {
  return {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

function create(body: unknown) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

describe('PATCH /sessions/:id pinned', () => {
  it('accepts pinned alone and forwards it to sm.setPinned', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1', patch({ pinned: true }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { session: { pinned?: boolean } }
    expect(body.session.pinned).toBe(true)
    expect(sm.setPinned).toHaveBeenCalledWith('s1', true)
  })

  it('unpins with pinned: false', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1', patch({ pinned: false }))
    expect(res.status).toBe(200)
    expect(sm.setPinned).toHaveBeenCalledWith('s1', false)
  })

  it('400s on a non-boolean pinned', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1', patch({ pinned: 'yes' }))
    expect(res.status).toBe(400)
    expect(sm.setPinned).not.toHaveBeenCalled()
  })
})

describe('POST /sessions pinned', () => {
  it('forwards a create-time pinned boolean to sm.create', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions', create({ pinned: true }))
    expect(res.status).toBe(201)
    expect(sm.create).toHaveBeenCalledWith(
      expect.objectContaining({ pinned: true }),
      undefined,
      undefined,
      false,
    )
  })

  it('400s on a non-boolean pinned', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions', create({ pinned: 1 }))
    expect(res.status).toBe(400)
    expect(sm.create).not.toHaveBeenCalled()
  })
})
