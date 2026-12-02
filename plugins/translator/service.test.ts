import { describe, expect, it, vi } from 'vitest'
// The runtime-v2 service entry is plain ESM plugin code (no types); vitest
// imports it directly, same as translate.test.ts does for translate.mjs.
import service, { createTranslateHandler, hostCaller } from './dist/service.mjs'

type Ctx = Parameters<typeof createTranslateHandler>[0]

/** Minimal runtime-v2 ctx with just the surfaces this plugin touches. */
function makeCtx(overrides: {
  config?: Record<string, unknown>
  storage?: Record<string, unknown>
  ai?: (params: Record<string, unknown>) => Promise<unknown>
} = {}) {
  const registered = new Map<string, (context: unknown) => unknown>()
  const storageGet = vi.fn(async (_scope: string, _key: string) => ({ found: false } as unknown))
  const storageSet = vi.fn(async () => ({ ok: true }))
  const ai = vi.fn(overrides.ai ?? (async () => ({ content: '{"translation":"你好","source":"English"}' })))
  const ctx = {
    pluginId: 'translator.claude-react-web',
    dataDir: '/tmp/t',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ai: { request: ai },
    storage: { get: storageGet, set: storageSet, delete: vi.fn() },
    secrets: { get: vi.fn(), set: vi.fn() },
    config: { get: async () => ({ 'translator.claude-react-web.target': 'zh-CN', 'translator.claude-react-web.cache': true, ...overrides.config }) },
    session: {},
    workspace: {},
    git: {},
    network: {},
    commands: { register: (id: string, handler: (context: unknown) => unknown) => registered.set(id, handler) },
  } as unknown as Ctx
  return { ctx, registered, storageGet, storageSet, ai }
}

const selectionContext = (text = 'hello', extra: Record<string, unknown> = {}) => ({
  source: 'message-selection',
  invocationId: 'inv-1',
  commandId: 'translator.claude-react-web.translate',
  invokedAt: 1,
  sessionId: 's-1',
  messageId: 'm-1',
  message: { role: 'user', contentBlockType: 'text' },
  selection: { text, length: text.length, truncated: false },
  ...extra,
})

describe('translator v2 — registration', () => {
  it('registers the command under its LOCAL slug, not the manifest-qualified id', () => {
    const { ctx, registered } = makeCtx()
    service.activate(ctx)
    // The manager strips `<pluginId>.` before dispatch, so a qualified
    // registration would never be found.
    expect([...registered.keys()]).toEqual(['translate'])
  })

  it('deactivate is a no-op and safe to call without activate', () => {
    expect(() => service.deactivate?.()).not.toThrow()
  })
})

describe('translator v2 — execute', () => {
  it('translates selection text into a Popover and caches the result', async () => {
    const { ctx, storageSet, ai } = makeCtx()
    service.activate(ctx)
    const result = (await createTranslateHandler(ctx)(selectionContext('hello')) as {
      type: string
      invocationId: string
      content: { kind: string; markdown: string }
    })

    expect(result.type).toBe('popover')
    expect(result.invocationId).toBe('inv-1')
    expect(result.content.kind).toBe('markdown')
    expect(result.content.markdown).toContain('你好')
    expect(result.content.markdown).toContain('Source: English')
    // The prompt rides the session, so the host bills that session's profile.
    expect(ai).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'translation', sessionId: 's-1' }))
    expect(storageSet).toHaveBeenCalledWith('global', expect.stringMatching(/^t:/), { translation: '你好', source: 'English' })
  })

  it('serves a cache hit without calling the model', async () => {
    const { ctx, ai } = makeCtx()
    const handler = createTranslateHandler({
      ...ctx,
      storage: {
        get: async () => ({ value: { translation: 'cached!', source: 'French' } }),
        set: async () => ({ ok: true }),
      },
    } as unknown as Ctx)
    const result = (await handler(selectionContext('bonjour')) as { content: { markdown: string } })
    expect(result.content.markdown).toContain('cached!')
    expect(ai).not.toHaveBeenCalled()
  })

  it('Retry (`_skipCache`) bypasses the cache read but still refreshes it', async () => {
    const { ctx, ai, storageSet } = makeCtx()
    const handler = createTranslateHandler(ctx)
    await handler(selectionContext('hello', { _skipCache: true }))
    expect(ai).toHaveBeenCalledTimes(1)
    expect(storageSet).toHaveBeenCalledTimes(1)
  })

  it('honours the config target + model overrides', async () => {
    const { ctx, ai } = makeCtx({
      config: { 'translator.claude-react-web.target': 'ja', 'translator.claude-react-web.model': 'haiku-x' },
    })
    await createTranslateHandler(ctx)(selectionContext('hello'))
    expect(ai).toHaveBeenCalledWith(expect.objectContaining({ model: 'haiku-x', system: expect.stringContaining('Japanese') }))
  })

  it('turns an ai failure into an error notification (never throws)', async () => {
    const { ctx } = makeCtx({ ai: async () => { throw new Error('no credentials') } })
    const result = (await createTranslateHandler(ctx)(selectionContext('hello')) as {
      type: string
      level: string
      content: { kind: string; text: string }
    })
    expect(result.type).toBe('notification')
    expect(result.level).toBe('error')
    expect(result.content.text).toContain('no credentials')
  })

  it('missing selection degrades to an empty-text cache lookup instead of crashing', async () => {
    const { ctx } = makeCtx()
    const result = (await createTranslateHandler(ctx)({ source: 'global', invocationId: 'inv-2', commandId: 'x', invokedAt: 1 }) as { type: string })
    expect(result.type).toBe('popover')
  })
})

describe('translator v2 — hostCaller', () => {
  it('maps storage/ai onto ctx and rejects any other method', async () => {
    const { ctx } = makeCtx()
    const call = hostCaller(ctx)
    await expect(call('workspace.read', {})).rejects.toThrow(/unsupported host method/)
  })
})
