import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildSessionRouter } from './sessions.js'
import type { SessionManager } from '../session-manager.js'
import { __setConfigForTest } from '../config.js'
import { createErrorHandler, HttpError } from '../errors.js'
import { REBUILD_REQUIRED } from '../../shared/ws-protocol.js'
import { formatSessionMention } from '../../shared/session-mention.js'
import { URL_MENTION_PREFIX } from '../../shared/url-mention.js'

// The URL resolver reaches the network by default; the route tests only care
// about composition (one envelope, mention order), so swap the fetcher step for
// a deterministic snapshot.
vi.mock('../url-reference.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../url-reference.js')>()
  return {
    ...actual,
    buildUrlContextGroup: vi.fn(async (refs: Array<{ url: string; label: string }>) => {
      if (refs.length === 0) return null
      return {
        group: {
          heading: 'Referenced links',
          refs: refs.map((ref) => ({
            label: ref.label,
            detail: `url ${ref.url}`,
            lines: [`fetched body of ${ref.url}`],
            note: null,
            unavailable: null,
          })),
        },
        totals: { refCount: refs.length, bytes: refs.length * 10, trimmed: false },
      }
    }),
  }
})

function makeApp() {
  const sm = {
    send: vi.fn(async () => ({ uuid: 'u1', receivedAt: 1 })),
    sendContent: vi.fn(async () => ({ uuid: 'u2', receivedAt: 2 })),
  }
  return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
}

describe('POST /sessions/:id/messages', () => {
  it('text body awaits sm.send and returns its acknowledgement', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    })
    expect(res.status).toBe(200)
    expect(sm.send).toHaveBeenCalledWith('s1', 'hello', undefined)
    expect(await res.json()).toEqual({ ok: true, message: { uuid: 'u1', receivedAt: 1 } })
  })

  it('content body awaits sm.sendContent and returns its acknowledgement', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: [{ type: 'text', text: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    expect(sm.sendContent).toHaveBeenCalledWith('s1', [{ type: 'text', text: 'hi' }], undefined)
    expect(await res.json()).toEqual({ ok: true, message: { uuid: 'u2', receivedAt: 2 } })
  })

  it('rejects an unsupported image type with 400', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: [{ type: 'image', source: { type: 'base64', data: 'A', media_type: 'image/tiff' } }] }),
    })
    expect(res.status).toBe(400)
    expect(sm.sendContent).not.toHaveBeenCalled()
  })

  it('passes file blocks to the manager for provider-neutral resolution', async () => {
    const { app, sm } = makeApp()
    const content = [{
      type: 'file',
      attachment: { id: 'u1', name: 'client-name.txt', size: 999 },
    }]
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content }),
    })

    expect(res.status).toBe(200)
    expect(sm.sendContent).toHaveBeenCalledWith('s1', content, undefined)
    expect(await res.json()).toEqual({ ok: true, message: { uuid: 'u2', receivedAt: 2 } })
  })
})

describe('POST /sessions/:id/messages — rebuild admission refusal', () => {
  // The production app mounts createErrorHandler (server/app.ts); the bare
  // router does not, so mirror it here to pin the HttpError → JSON contract.
  function makeRefusingApp() {
    const sm = {
      send: vi.fn(async () => { throw new HttpError(409, REBUILD_REQUIRED) }),
      sendContent: vi.fn(async () => { throw new HttpError(409, REBUILD_REQUIRED) }),
    }
    const app = buildSessionRouter(sm as unknown as SessionManager)
    app.onError(createErrorHandler('[test]'))
    return { app, sm }
  }

  it('a REBUILD_REQUIRED refusal maps to 409 with the reason body (text send)', async () => {
    const { app } = makeRefusingApp()
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: REBUILD_REQUIRED })
  })

  it('a REBUILD_REQUIRED refusal maps to 409 with the reason body (content send)', async () => {
    const { app } = makeRefusingApp()
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: [{ type: 'text', text: 'hi' }] }),
    })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: REBUILD_REQUIRED })
  })
})

describe('POST /sessions/:id/messages — mentions payload kill switch', () => {
  afterEach(() => {
    __setConfigForTest({ mentionsPayloadEnabled: true })
  })

  const token = (id: string, label: string) => formatSessionMention({ id, label })

  function makeApp() {
    const sm = {
      send: vi.fn(async (_id: string, text: string) => ({ uuid: 'u1', receivedAt: 1, text })),
      sendContent: vi.fn(async (_id: string, content: unknown) => ({ uuid: 'u2', receivedAt: 2, content })),
      getTranscriptWindow: vi.fn(),
    }
    return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
  }

  it('off: a token sends byte-identical, with no parse, no read, no prefix', async () => {
    __setConfigForTest({ mentionsPayloadEnabled: false })
    const { app, sm } = makeApp()
    const body = `see ${token('s-source', 'Source')}`
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: body }),
    })
    expect(res.status).toBe(200)
    expect(sm.getTranscriptWindow).not.toHaveBeenCalled()
    expect(sm.send).toHaveBeenCalledWith('s1', body, undefined)
  })

  it('off: a content array is forwarded untouched (no injected text block)', async () => {
    __setConfigForTest({ mentionsPayloadEnabled: false })
    const { app, sm } = makeApp()
    const content = [{ type: 'text', text: `read ${token('s-source', 'Source')}` }]
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content }),
    })
    expect(res.status).toBe(200)
    expect(sm.getTranscriptWindow).not.toHaveBeenCalled()
    expect(sm.sendContent).toHaveBeenCalledWith('s1', content, undefined)
  })
})

describe('POST /sessions/:id/title — context prefix never becomes the subject', () => {
  it('strips the injected snapshot before handing the description to the title call', async () => {
    const autoGenerateTitle = vi.fn(async () => ({ id: 's1' }))
    const app = buildSessionRouter({ autoGenerateTitle } as unknown as SessionManager)
    const description = `[mention-context v1 refs=1 kept=1 bytes=9]\nwarning\n\n## Referenced sessions\n\n### @S (session s1)\nUser: leak\n[/mention-context]\n\nask about pricing`
    const res = await app.request('/sessions/s1/title', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ description }),
    })
    expect(res.status).toBe(200)
    expect(autoGenerateTitle).toHaveBeenCalledWith('s1', 'ask about pricing')
  })
})

describe('POST /sessions/:id/messages — cross-session references', () => {
  const token = (id: string, label: string) => formatSessionMention({ id, label })

  function makeRefApp(byId: Record<string, unknown[]>, opts: { failWith?: string } = {}) {
    const sm = {
      send: vi.fn(async (_id: string, text: string) => ({ uuid: 'u1', receivedAt: 1, text })),
      sendContent: vi.fn(async (_id: string, content: unknown) => ({ uuid: 'u2', receivedAt: 2, content })),
      getTranscriptWindow: vi.fn(async (id: string) => {
        if (opts.failWith) throw Object.assign(new Error('nope'), { code: opts.failWith })
        const messages = (byId[id] ?? []).map((msg, i) => ({ seq: i + 1, uuid: null, msg }))
        return { messages, totalCount: messages.length, degraded: false }
      }),
    }
    return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
  }

  const userRow = (text: string) => ({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
  })

  it('resolves the source session and sends ONE text message with the prefix', async () => {
    const { app, sm } = makeRefApp({ 's-source': [userRow('source fact')] })
    const body = `see ${token('s-source', 'Source')} and answer`
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: body }),
    })
    expect(res.status).toBe(200)
    expect(sm.send).toHaveBeenCalledTimes(1)
    const sent = sm.send.mock.calls[0]![1] as string
    expect(sent.startsWith('[mention-context v1 refs=1 kept=1')).toBe(true)
    expect(sent).toContain('User: source fact')
    expect(sent).toContain(token('s-source', 'Source'))
    expect(sent).toContain('\n\nsee ')
    expect(sm.sendContent).not.toHaveBeenCalled()
  })

  it('fail-open: an unreadable source still sends, as an unavailable note', async () => {
    const { app, sm } = makeRefApp({}, { failWith: 'SESSION_NOT_FOUND' })
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `see ${token('gone', 'Gone')}` }),
    })
    expect(res.status).toBe(200)
    expect(sm.send).toHaveBeenCalledTimes(1)
    expect(sm.send.mock.calls[0]![1]).toContain('_unavailable: SESSION_NOT_FOUND_')
  })

  it('does not resolve a self-reference (no prefix, no transcript read)', async () => {
    const { app, sm } = makeRefApp({})
    await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `see ${token('s1', 'Me')}` }),
    })
    expect(sm.getTranscriptWindow).not.toHaveBeenCalled()
    expect(sm.send).toHaveBeenCalledWith('s1', `see ${token('s1', 'Me')}`, undefined)
  })

  it('folds a typed URL and a session into ONE envelope, grouped by family', async () => {
    const { app, sm } = makeRefApp({ 's-source': [userRow('source fact')] })
    const body = `read ${URL_MENTION_PREFIX}https://example.com/x then ${token('s-source', 'Source')}`
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: body }),
    })
    expect(res.status).toBe(200)
    const sent = sm.send.mock.calls[0]![1] as string
    expect(sent.match(/\[mention-context /gu)).toHaveLength(1)
    expect(sent).toContain('refs=2 kept=2')
    expect(sent).toContain('## Referenced links')
    expect(sent).toContain('## Referenced sessions')
    expect(sent).toContain('fetched body of https://example.com/x')
    expect(sent).toContain('User: source fact')
    expect(sent).toContain(`\n\n${body}`)
  })

  it('keeps the first three refs by mention order, whichever family they are', async () => {
    const { app, sm } = makeRefApp({
      's-a': [userRow('a fact')],
      's-b': [userRow('b fact')],
    })
    const body = [
      `${URL_MENTION_PREFIX}https://one.example/x`,
      `${URL_MENTION_PREFIX}https://two.example/y`,
      token('s-a', 'A'),
      token('s-b', 'B'),
    ].join(' ')
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: body }),
    })
    expect(res.status).toBe(200)
    const sent = sm.send.mock.calls[0]![1] as string
    expect(sent).toContain('refs=3')
    expect(sent).toContain('two.example/y')
    expect(sent).toContain('a fact')
    // The fourth mention lost the cap; its transcript must not be read.
    expect(sent).not.toContain('b fact')
    expect(sm.getTranscriptWindow).toHaveBeenCalledTimes(1)
    expect(sm.getTranscriptWindow).toHaveBeenCalledWith('s-a', undefined, 60)
  })

  it('content array with an image: one sendContent call, prefixed first text block', async () => {    const { app, sm } = makeRefApp({ 's-source': [userRow('fact')] })
    // Minimal valid 1x1 PNG.
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const content = [
      { type: 'text', text: `read ${token('s-source', 'Source')}` },
      { type: 'image', source: { type: 'base64', data: png, media_type: 'image/png' } },
    ]
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content }),
    })
    expect(res.status).toBe(200)
    expect(sm.sendContent).toHaveBeenCalledTimes(1)
    const sent = sm.sendContent.mock.calls[0]![1] as Array<{ type: string; text?: string }>
    expect(sent).toHaveLength(2)
    expect(sent[1]!.type).toBe('image')
    expect(sent[0]!.text!.startsWith('[mention-context v1 refs=1')).toBe(true)
    expect(sent[0]!.text).toContain('\n\nread ')
  })
})
