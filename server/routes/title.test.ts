import { describe, expect, it, vi } from 'vitest'
import { buildSessionRouter } from './sessions.js'
import type { SessionManager } from '../session-manager.js'

function makeApp() {
  const sm = {
    list: vi.fn(() => []),
    create: vi.fn(() => ({ id: 's1' })),
    mergeMcpServersAsync: vi.fn(async () => undefined),
    autoGenerateTitle: vi.fn(async (): Promise<{ id: string; title: string }> => ({
      id: 's1',
      title: 'Generated Title',
    })),
  }
  return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
}

function post(body: unknown) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

describe('session auto-title route', () => {
  it('forwards the description to sm.autoGenerateTitle and wraps the result', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/title', post({ description: 'Always on' }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { session: { title?: string } }
    expect(body.session.title).toBe('Generated Title')
    expect(sm.autoGenerateTitle).toHaveBeenCalledWith('s1', 'Always on', [], { force: false })
  })

  it('treats a missing description as empty (image-only first turn)', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/title', post({}))
    expect(res.status).toBe(200)
    expect(sm.autoGenerateTitle).toHaveBeenCalledWith('s1', '', [], { force: false })
  })

  it('forwards one validated image ref and drops malformed / excess refs', async () => {
    const { app, sm } = makeApp()
    const ref = {
      type: 'image',
      attachment: { id: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
    }
    const second = {
      type: 'image',
      attachment: { id: `sha256:${'b'.repeat(64)}`, mediaType: 'image/jpeg', bytes: 4, width: 2, height: 2 },
    }
    const malformed = { type: 'image', attachment: { id: 'not-a-digest', mediaType: 'image/png' } }
    const res = await app.request('/sessions/s1/title', post({
      description: '这个图是什么意思',
      images: [ref, malformed, second, 'junk'],
    }))
    expect(res.status).toBe(200)
    // One image names the topic; extra images are needless vision tokens.
    expect(sm.autoGenerateTitle).toHaveBeenCalledWith('s1', '这个图是什么意思', [ref.attachment], { force: false })
  })

  it('forwards force so the header can regenerate an already-titled session', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/title', post({ description: 'recent turns', force: true }))
    expect(res.status).toBe(200)
    expect(sm.autoGenerateTitle).toHaveBeenCalledWith('s1', 'recent turns', [], { force: true })
  })
})
