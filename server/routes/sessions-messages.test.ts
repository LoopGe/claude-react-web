import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildSessionRouter } from './sessions.js'
import type { SessionManager } from '../session-manager.js'
import type { AgentDefinitionStore } from '../agent-definition-store.js'
import { ContributionRegistry } from '../session-contributions/registry.js'
import { __setConfigForTest } from '../config.js'
import { createErrorHandler, HttpError } from '../errors.js'
import { REBUILD_REQUIRED } from '../../shared/ws-protocol.js'
import { formatSessionMention } from '../../shared/session-mention.js'
import { URL_MENTION_PREFIX } from '../../shared/url-mention.js'
import type { PluginMentionHost } from '../plugin-mentions.js'

// Skills are discovered from the filesystem; the action tests only need a
// deterministic catalog. Other exports stay real for anything that imports
// this module transitively.
vi.mock('../skills.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../skills.js')>()
  return {
    ...actual,
    listSkills: vi.fn(async () => ({
      roots: [],
      skills: [{
        scope: 'user', name: 'pdf', description: 'pdf extraction',
        path: '/skills/pdf', relativePath: 'pdf', readOnly: false, valid: true, errors: [],
      }],
    })),
  }
})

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
      // The optional trailing params mirror the real signatures (idempotency key,
    // then the phase 7.4 skill hint) so assertions can read call slots 2 and 3.
    send: vi.fn(async (_id: string, text: string, _opId?: string, _hint?: string) => ({ uuid: 'u1', receivedAt: 1, text })),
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
    expect(autoGenerateTitle).toHaveBeenCalledWith('s1', 'ask about pricing', [], { force: false })
  })
})

describe('POST /sessions/:id/messages — cross-session references', () => {
  const token = (id: string, label: string) => formatSessionMention({ id, label })

  function makeRefApp(byId: Record<string, unknown[]>, opts: { failWith?: string } = {}) {
    const sm = {
      // The optional trailing params mirror the real signatures (idempotency key,
    // then the phase 7.4 skill hint) so assertions can read call slots 2 and 3.
    send: vi.fn(async (_id: string, text: string, _opId?: string, _hint?: string) => ({ uuid: 'u1', receivedAt: 1, text })),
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

/** Enabled agents 1..N, one enabled plugin, the PDF skill (mocked above).
 *  `mentionHost` is the optional phase 5.3 plugin mention surface. */

function pluginRegistry(plugins: Array<{ name: string; description?: string; mcpServers?: string[] }>) {
  const registry = new ContributionRegistry()
  for (const p of plugins) {
    registry.register({
      id: 'test:plugin:' + p.name,
      trust: 'third-party',
      priority: 1000,
      kinds: ['command'],
      selectionKey: p.name + '@market',
      list: async () => ({ namespace: p.name }),
      describe: () => ({
        name: p.name,
        ...(p.description !== undefined ? { description: p.description } : {}),
        ...(p.mcpServers !== undefined ? { mcpServers: p.mcpServers } : {}),
      }),
    })
  }
  return registry
}

function makeActionApp(agents = ['reviewer', 'a1', 'a2', 'a3'], mentionHost?: PluginMentionHost) {
  const sm = {
    // The optional trailing params mirror the real signatures (idempotency key,
    // then the phase 7.4 skill hint) so assertions can read call slots 2 and 3.
    send: vi.fn(async (_id: string, text: string, _opId?: string, _hint?: string) => ({ uuid: 'u1', receivedAt: 1, text })),
    sendContent: vi.fn(async (_id: string, content: unknown) => ({ uuid: 'u2', receivedAt: 2, content })),
    get: vi.fn(() => ({ cwd: 'C:\\work' })),
  }
  const agentStore = {
    getEnabledDefinitions: () =>
      Object.fromEntries(agents.map((name) => [name, { name, enabled: true }])),
  } as unknown as AgentDefinitionStore
  const registry = pluginRegistry([{ name: 'quota-monitor' }])
  return {
    app: buildSessionRouter(
      { ...sm, getContributionRegistry: () => registry } as unknown as SessionManager,
      agentStore,
      undefined,
      mentionHost,
    ),
    sm,
  }
}

async function send(app: ReturnType<typeof buildSessionRouter>, body: unknown) {
  return app.request('/sessions/s1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /sessions/:id/messages — action mentions', () => {
  afterEach(() => {
    __setConfigForTest({ mentionsPayloadEnabled: true })
  })


  it('rewrites an agent token into ONE envelope section and removes it from the body', async () => {
    const { app, sm } = makeActionApp()
    const res = await send(app, { text: '@agent:reviewer fix the failing test' })
    expect(res.status).toBe(200)
    const sent = sm.send.mock.calls[0]![1] as string
    expect(sent.match(/\[mention-context /gu)).toHaveLength(1)
    expect(sent).toContain('actions=1')
    expect(sent).toContain('## Requested actions')
    expect(sent).toContain('Use the Agent tool with name "reviewer" to complete the following task.')
    expect(sent.split('\n\n').at(-1)).toBe('fix the failing test')
  })

  it('serves the catalog the rewriter validates against, sorted and capped', async () => {
    const { app } = makeActionApp()
    const res = await app.request('/sessions/s1/mention-catalog')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { agents: string[]; skills: string[]; plugins: string[] }
    expect(body.agents).toEqual(['a1', 'a2', 'a3', 'reviewer'])
    expect(body.plugins).toEqual(['quota-monitor'])
    expect(body.skills).toEqual(['pdf'])
  })

  it('omits catalog names that cannot be written as a token', async () => {
    const { app } = makeActionApp(['reviewer', 'code reviewer', 'say "hi"', '"quoted', 'new\nline'])
    const res = await app.request('/sessions/s1/mention-catalog')
    const body = (await res.json()) as { agents: string[] }
    // Spaces are fine (quoted form); an inner `"` is fine unquoted (the
    // scanner matches by prefix). A name STARTING with `"` and a newline are
    // not representable, so the menu must not offer them.
    expect(body.agents).toEqual(['code reviewer', 'reviewer', 'say "hi"'])
  })

  it('ships one-line plugin descriptions for the names it offers (7.8)', async () => {
    const registry = pluginRegistry([
      { name: 'quota-monitor', description: 'Watches API\nquotas' },
      { name: 'gone', description: 'never offered' },
    ])
    const agentStore = { getEnabledDefinitions: () => ({}) } as unknown as AgentDefinitionStore
    const app = buildSessionRouter(
      { get: vi.fn(() => ({ cwd: 'C:\\work' })), getContributionRegistry: () => registry } as unknown as SessionManager,
      agentStore,
    )
    const body = (await (await app.request('/sessions/s1/mention-catalog')).json()) as {
      plugins: string[]
      pluginDescriptions?: Record<string, string>
    }
    // Both names are offered, so both get a one-line description; the
    // drop-the-description-with-the-name case lives in outgoing-message.test.ts.
    expect(body.plugins).toEqual(['gone', 'quota-monitor'])
    expect(body.pluginDescriptions).toEqual({ gone: 'never offered', 'quota-monitor': 'Watches API quotas' })
  })

  it('ships the MCP server names a plugin declares (7.9)', async () => {
    const registry = pluginRegistry([{ name: 'quota-monitor', description: 'Watches quotas', mcpServers: ['quotas'] }])
    const agentStore = { getEnabledDefinitions: () => ({}) } as unknown as AgentDefinitionStore
    const app = buildSessionRouter(
      { get: vi.fn(() => ({ cwd: 'C:\\work' })), getContributionRegistry: () => registry } as unknown as SessionManager,
      agentStore,
    )
    const body = (await (await app.request('/sessions/s1/mention-catalog')).json()) as {
      pluginMcpServers?: Record<string, string[]>
    }
    expect(body.pluginMcpServers).toEqual({ 'quota-monitor': ['quotas'] })
  })

  it('serves an empty catalog under the kill switch', async () => {
    __setConfigForTest({ mentionsPayloadEnabled: false })
    const { app, sm } = makeActionApp()
    const res = await app.request('/sessions/s1/mention-catalog')
    expect(await res.json()).toEqual({ agents: [], skills: [], plugins: [] })
    expect(sm.get).not.toHaveBeenCalled()
  })

  it('leaves an unknown agent name literal and sends no envelope', async () => {
    const { app, sm } = makeActionApp()
    await send(app, { text: '@agent:nobody fix it' })
    expect(sm.send).toHaveBeenCalledWith('s1', '@agent:nobody fix it', undefined)
  })

  it('off: an action token is byte-identical (no catalog, no rewrite)', async () => {
    __setConfigForTest({ mentionsPayloadEnabled: false })
    const { app, sm } = makeActionApp()
    await send(app, { text: '@agent:reviewer fix it' })
    expect(sm.send).toHaveBeenCalledWith('s1', '@agent:reviewer fix it', undefined)
    expect(sm.get).not.toHaveBeenCalled()
  })

  it('rewrites a $skill token against the discovered catalog', async () => {
    const { app, sm } = makeActionApp()
    await send(app, { text: 'use $pdf to extract the table' })
    const sent = sm.send.mock.calls[0]![1] as string
    expect(sent).toContain('### $pdf (skill)')
    expect(sent).toContain('Use the "pdf" skill for this request.')
    expect(sent.endsWith('\n\nuse to extract the table')).toBe(true)
    // §7.4/7.6: the route forwards the resolved skills as the provider hint,
    // after the (absent) idempotency key, with the window-derived ceiling.
    expect(sm.send.mock.calls[0]![2]).toBeUndefined()
    expect(sm.send.mock.calls[0]![3]).toMatchObject({ names: ['pdf'], maxBytes: expect.any(Number) })
  })

  it('rewrites a plugin token by its manifest name', async () => {
    const { app, sm } = makeActionApp()
    await send(app, { text: '@plugin:quota-monitor show usage' })
    const sent = sm.send.mock.calls[0]![1] as string
    expect(sent).toContain('### @plugin:quota-monitor (plugin)')
    expect(sent).toContain('The user asked to use the plugin "quota-monitor"')
    expect(sent.endsWith('\n\nshow usage')).toBe(true)
  })

  it('applies at most three actions; the extra token stays literal', async () => {
    const { app, sm } = makeActionApp()
    await send(app, { text: '@agent:a1 @agent:a2 @agent:a3 @agent:reviewer rest' })
    const sent = sm.send.mock.calls[0]![1] as string
    expect(sent).toContain('actions=3')
    expect(sent).toContain('"a1"')
    expect(sent).toContain('"a2"')
    expect(sent).toContain('"a3"')
    expect(sent).not.toContain('"reviewer"')
    expect(sent).toContain('@agent:reviewer rest')
  })

  it('orders the action section before the payload sections in one envelope', async () => {
    const windowSm = {
      // The optional trailing params mirror the real signatures (idempotency key,
    // then the phase 7.4 skill hint) so assertions can read call slots 2 and 3.
    send: vi.fn(async (_id: string, text: string, _opId?: string, _hint?: string) => ({ uuid: 'u1', receivedAt: 1, text })),
      sendContent: vi.fn(),
      get: vi.fn(() => ({ cwd: 'C:\\work' })),
      getTranscriptWindow: vi.fn(async () => ({
        messages: [{ seq: 1, uuid: null, msg: { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'source fact' }] } } }],
        totalCount: 1,
        degraded: false,
      })),
    }
    const app2 = buildSessionRouter(
      windowSm as unknown as SessionManager,
      { getEnabledDefinitions: () => ({ reviewer: { name: 'reviewer' } }) } as unknown as AgentDefinitionStore,
    )
    await send(app2, { text: `@agent:reviewer ${formatSessionMention({ id: 's-source', label: 'Source' })}` })
    const sent = windowSm.send.mock.calls[0]![1] as string
    expect(sent).toContain('refs=1')
    expect(sent).toContain('actions=1')
    expect(sent.indexOf('## Requested actions')).toBeLessThan(sent.indexOf('## Referenced sessions'))
  })

  it('content array: the first text block is rewritten in place, image untouched', async () => {
    const { app, sm } = makeActionApp()
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    await send(app, {
      content: [
        { type: 'text', text: '@agent:reviewer look at this' },
        { type: 'image', source: { type: 'base64', data: png, media_type: 'image/png' } },
      ],
    })
    const sent = sm.sendContent.mock.calls[0]![1] as Array<{ type: string; text?: string }>
    expect(sent).toHaveLength(2)
    expect(sent[1]!.type).toBe('image')
    expect(sent[0]!.text!.startsWith('[mention-context v1 refs=0')).toBe(true)
    expect(sent[0]!.text).toContain('Use the Agent tool with name "reviewer"')
    expect(sent[0]!.text!.endsWith('\n\nlook at this')).toBe(true)
  })

  it('a token-only message sends the envelope alone (no trailing blank line)', async () => {
    const { app, sm } = makeActionApp()
    await send(app, { text: '@agent:reviewer' })
    const sent = sm.send.mock.calls[0]![1] as string
    expect(sent.startsWith('[mention-context v1')).toBe(true)
    expect(sent.endsWith('[/mention-context]')).toBe(true)
  })
})

describe('plugin mention sources (phase 5.3)', () => {
  const source = { id: 'com.example.jira', pluginId: 'com.example.jira', prefix: 'jira:', title: 'Jira' }

  afterEach(() => {
    __setConfigForTest({ mentionsPayloadEnabled: true })
  })

  function makeHost(overrides: Partial<PluginMentionHost> = {}): PluginMentionHost {
    return {
      sources: () => [source],
      candidates: vi.fn(async () => ({ items: [{ id: 'PROJ-1', label: 'Fix login' }] })),
      resolve: vi.fn(async () => ({ text: 'Login test is flaky.' })),
      ...overrides,
    } as PluginMentionHost
  }

  it('lists declared sources for the menu', async () => {
    const { app } = makeActionApp(undefined, makeHost())
    const res = await app.request('/sessions/s1/mention-sources')
    expect(await res.json()).toEqual({ sources: [{ id: source.id, prefix: 'jira:', title: 'Jira' }] })
  })

  it('serves an empty source list without a plugin host or under the kill switch', async () => {
    const plain = makeActionApp()
    expect(await (await plain.app.request('/sessions/s1/mention-sources')).json()).toEqual({ sources: [] })
    __setConfigForTest({ mentionsPayloadEnabled: false })
    const off = makeActionApp(undefined, makeHost())
    expect(await (await off.app.request('/sessions/s1/mention-sources')).json()).toEqual({ sources: [] })
  })

  it('returns candidates for a known source and 404s an unknown one', async () => {
    const host = makeHost()
    const { app } = makeActionApp(undefined, host)
    const res = await app.request('/sessions/s1/mention-sources/com.example.jira?q=PROJ')
    expect(await res.json()).toEqual({ items: [{ id: 'PROJ-1', label: 'Fix login' }] })
    expect(host.candidates).toHaveBeenCalledWith(
      'com.example.jira',
      expect.objectContaining({ sourceId: source.id, query: 'PROJ' }),
      expect.anything(),
    )
    const unknown = await app.request('/sessions/s1/mention-sources/nope')
    expect(unknown.status).toBe(404)
  })

  it('turns a broken candidate call into an empty menu', async () => {
    const host = makeHost({ candidates: vi.fn(async () => { throw new Error('command-timeout') }) })
    const { app } = makeActionApp(undefined, host)
    const res = await app.request('/sessions/s1/mention-sources/com.example.jira')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ items: [] })
  })

  it('resolves a plugin mention into the envelope at send time', async () => {
    const host = makeHost()
    const { app, sm } = makeActionApp(undefined, host)
    await send(app, { text: '@jira:PROJ-1 fix it' })
    const sent = sm.send.mock.calls[0]![1] as string
    expect(sent).toContain('refs=1')
    expect(sent).toContain('## Jira')
    expect(sent).toContain('Login test is flaky.')
    expect(host.resolve).toHaveBeenCalledWith(
      'com.example.jira',
      { sourceId: source.id, id: 'PROJ-1', token: '@jira:PROJ-1', sessionId: 's1' },
      expect.anything(),
    )
  })

  it('leaves the token literal when the plugin throws (fail-open)', async () => {
    const host = makeHost({ resolve: vi.fn(async () => { throw new Error('plugin-crashed') }) })
    const { app, sm } = makeActionApp(undefined, host)
    await send(app, { text: '@jira:PROJ-1 fix it' })
    const sent = sm.send.mock.calls[0]![1] as string
    expect(sent.startsWith('[mention-context v1')).toBe(true)
    expect(sent).toContain('_unavailable: plugin-crashed_')
    expect(sent.endsWith('\n\n@jira:PROJ-1 fix it')).toBe(true)
  })

  it('does not call the plugin when the prefix is absent', async () => {
    const host = makeHost()
    const { app, sm } = makeActionApp(undefined, host)
    await send(app, { text: 'plain message' })
    expect(sm.send).toHaveBeenCalledWith('s1', 'plain message', undefined)
    expect(host.resolve).not.toHaveBeenCalled()
  })

  it('off: a plugin token is byte-identical and nothing is resolved', async () => {
    __setConfigForTest({ mentionsPayloadEnabled: false })
    const host = makeHost()
    const { app, sm } = makeActionApp(undefined, host)
    await send(app, { text: '@jira:PROJ-1 fix it' })
    expect(sm.send).toHaveBeenCalledWith('s1', '@jira:PROJ-1 fix it', undefined)
    expect(host.resolve).not.toHaveBeenCalled()
  })
})

describe('POST /sessions/:id/messages/:messageUuid/withdraw', () => {
  function makeWithdrawApp() {
    const sm = {
      withdrawQueuedMessage: vi.fn(async () => 1),
      send: vi.fn(),
      sendContent: vi.fn(),
    }
    return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
  }

  it('forwards the uuid and returns the withdrawn count', async () => {
    const { app, sm } = makeWithdrawApp()
    const res = await app.request('/sessions/s1/messages/u-1/withdraw', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ withdrawn: 1 })
    expect(sm.withdrawQueuedMessage).toHaveBeenCalledWith('s1', 'u-1')
  })

  it('an idempotent retry (uuid already in the withdrawal window) returns 0', async () => {
    const { app, sm } = makeWithdrawApp()
    sm.withdrawQueuedMessage.mockResolvedValueOnce(0)
    const res = await app.request('/sessions/s1/messages/u-1/withdraw', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ withdrawn: 0 })
  })

  it('a consumed/unknown message maps the manager 409 through the error handler', async () => {
    const sm = { withdrawQueuedMessage: vi.fn(async () => { throw new HttpError(409, 'message is not queued') }) }
    const app = buildSessionRouter(sm as unknown as SessionManager)
    app.onError(createErrorHandler('[test]'))
    const res = await app.request('/sessions/s1/messages/u-1/withdraw', { method: 'POST' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'message is not queued' })
  })
})

describe('POST /sessions/:id/messages/:messageUuid/steer', () => {
  function makeSteerApp() {
    const sm = {
      steerQueuedMessage: vi.fn(async () => true),
      send: vi.fn(),
      sendContent: vi.fn(),
    }
    return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
  }

  it('forwards the uuid and returns the steered outcome', async () => {
    const { app, sm } = makeSteerApp()
    const res = await app.request('/sessions/s1/messages/u-1/steer', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ steered: true })
    expect(sm.steerQueuedMessage).toHaveBeenCalledWith('s1', 'u-1')
  })

  it('a refusal is a successful response with steered:false (the prompt keeps queueing)', async () => {
    const { app, sm } = makeSteerApp()
    sm.steerQueuedMessage.mockResolvedValueOnce(false)
    const res = await app.request('/sessions/s1/messages/u-1/steer', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ steered: false })
  })
})

describe('POST /sessions/:id/messages — prompt comment metadata', () => {
  const metadata = {
    body: 'hello',
    comments: [{ type: 'quote', text: 'quoted', comment: 'why' }],
  }

  it('forwards validated metadata to sm.send for a text body', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '> quoted\n\nwhy\n\nhello', metadata }),
    })
    expect(res.status).toBe(200)
    expect(sm.send).toHaveBeenCalledWith('s1', '> quoted\n\nwhy\n\nhello', undefined, undefined, undefined, metadata)
  })

  it('forwards validated metadata to sm.sendContent for a content body', async () => {
    const { app, sm } = makeApp()
    const content = [{ type: 'text', text: 'hello' }]
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content, metadata }),
    })
    expect(res.status).toBe(200)
    expect(sm.sendContent).toHaveBeenCalledWith('s1', content, undefined, undefined, metadata)
  })

  it('keeps the old call shape when metadata normalizes to nothing', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello', metadata: { comments: [{ type: 'quote', text: '' }] } }),
    })
    expect(res.status).toBe(200)
    expect(sm.send).toHaveBeenCalledWith('s1', 'hello', undefined)
  })
})

describe('PUT /sessions/:id/messages/:messageUuid/comments', () => {
  function makeCommentsApp() {
    const sm = {
      setMessageComments: vi.fn(async () => ({ body: 'hello', comments: [] })),
      send: vi.fn(),
      sendContent: vi.fn(),
    }
    return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
  }

  it('forwards the message uuid and replacement comments', async () => {
    const { app, sm } = makeCommentsApp()
    const res = await app.request('/sessions/s1/messages/u-1/comments', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ comments: [{ type: 'quote', text: 'quoted' }] }),
    })
    expect(res.status).toBe(200)
    expect(sm.setMessageComments).toHaveBeenCalledWith('s1', 'u-1', [{ type: 'quote', text: 'quoted' }])
    expect(await res.json()).toEqual({ ok: true, metadata: { body: 'hello', comments: [] } })
  })

  it('defaults a missing comments field to an empty list', async () => {
    const { app, sm } = makeCommentsApp()
    const res = await app.request('/sessions/s1/messages/u-1/comments', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(200)
    expect(sm.setMessageComments).toHaveBeenCalledWith('s1', 'u-1', [])
  })
})
