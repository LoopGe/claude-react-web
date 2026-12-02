// Phase 5.4: the shared outgoing-message preparation used by BOTH the POST /messages
// route and the scheduled-send delegate. The interesting cases are the ones the
// scheduler could not do before: an action token becomes an instruction, a payload
// reference becomes an envelope, and every failure mode still sends something.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Deterministic skill catalog for the `$skill` leg; other exports stay real.
vi.mock('./skills.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./skills.js')>()
  return {
    ...actual,
    listSkills: vi.fn(async () => ({
      roots: [],
      skills: [{ scope: 'user', name: 'pdf', description: 'pdf extraction', valid: true }],
    })),
  }
})

// Spy, not stub: the plugin-skill scan keeps its real behaviour (7.7 builds a
// real plugin dir), while the subset tests can read what the session asked for.
vi.mock('./session-contributions/claude/skills.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./session-contributions/claude/skills.js')>()
  return { ...actual, listClaudePluginSkills: vi.fn(actual.listClaudePluginSkills) }
})

import { __setConfigForTest } from './config.js'
import { createOutgoingMentions, createScheduledSendPlan, resetOutgoingMentionCaches } from './outgoing-message.js'
import type { PluginMentionHost, PluginMentionSourceRef } from './plugin-mentions.js'
import type { SessionManager } from './session-manager.js'
import { formatSessionMention } from '../shared/session-mention.js'
import type { ScheduledSendBody } from '../shared/scheduled-send.js'
import { listSkills } from './skills.js'
import { listClaudePluginSkills } from './session-contributions/claude/skills.js'

function makeSm(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    get: vi.fn(() => ({ cwd: 'C:\\work' })),
    getCachedContextUsage: vi.fn(() => null),
    getTranscriptWindow: vi.fn(async () => ({ messages: [], totalCount: 0, degraded: false })),
    getTranscriptWindowAfter: vi.fn(async () => ({ messages: [], totalCount: 0, degraded: false })),
    send: vi.fn(async (_id: string, text: string) => ({ uuid: 'u-text', receivedAt: 1, text })),
    sendContent: vi.fn(async (_id: string, content: unknown) => ({ uuid: 'u-content', receivedAt: 2, content })),
    ...overrides,
  } as unknown as SessionManager
}

const agentStore = {
  getEnabledDefinitions: () => ({ reviewer: { name: 'reviewer' }, a1: { name: 'a1' } }),
}

const source: PluginMentionSourceRef = {
  id: 'com.example.jira', pluginId: 'com.example.jira', prefix: 'jira:', title: 'Jira',
}

function makeHost(): PluginMentionHost {
  return {
    sources: () => [source],
    candidates: vi.fn(async () => ({ items: [] })),
    resolve: vi.fn(async () => ({ title: 'PROJ-1 · fix', text: 'The login test is flaky.' })),
  }
}

beforeEach(() => {
  __setConfigForTest({ mentionsPayloadEnabled: true })
  resetOutgoingMentionCaches()
  // Scan counts are per-test facts (the cache is reset above; the spy is not).
  vi.mocked(listSkills).mockClear()
  vi.mocked(listClaudePluginSkills).mockClear()
})

afterEach(() => {
  __setConfigForTest({ mentionsPayloadEnabled: true })
})

describe('prepare — actions and envelope', () => {
  it('rewrites an action token into an instruction and prepends the envelope', async () => {
    const outgoing = createOutgoingMentions({ sm: makeSm(), agentDefinitionStore: agentStore as never })
    const prepared = await outgoing.prepare('s1', { text: '@agent:reviewer fix it' }, new AbortController().signal)
    expect('text' in prepared).toBe(true)
    const text = (prepared as { text: string }).text
    expect(text.startsWith('[mention-context v1')).toBe(true)
    expect(text).toContain('Use the Agent tool with name "reviewer"')
    expect(text.endsWith('\n\nfix it')).toBe(true)
  })

  it('keeps an unknown action name literal (no instruction, no envelope)', async () => {
    const outgoing = createOutgoingMentions({ sm: makeSm(), agentDefinitionStore: agentStore as never })
    const prepared = await outgoing.prepare('s1', { text: '@agent:nope hi' }, new AbortController().signal)
    expect(prepared).toEqual({ text: '@agent:nope hi' })
  })

  it('leaves tokens inside a quoted passage literal (phase 7.3)', async () => {
    // A quote is spliced back from the side map at send time, so this is the
    // exact shape the pipeline sees when the user quoted an earlier answer.
    const outgoing = createOutgoingMentions({ sm: makeSm(), agentDefinitionStore: agentStore as never })
    const body: ScheduledSendBody = { text: '> earlier: run $pdf and @agent:reviewer\n\nok, keep going' }
    await expect(outgoing.prepare('s1', body, new AbortController().signal)).resolves.toEqual(body)
    // The quote-only body never paid for a skills scan.
    expect(vi.mocked(listSkills)).not.toHaveBeenCalled()
  })

  it('surfaces the named skills for provider injection (phase 7.4 + 7.6)', async () => {
    const outgoing = createOutgoingMentions({ sm: makeSm() })
    const prepared = await outgoing.prepare('s1', { text: '$pdf summarize this' }, new AbortController().signal)
    // The directive line stays (it is what the transcript shows the user asked
    // for); the annotation is what the provider turns into bodies. The ceiling
    // is the window-derived envelope budget (unknown window → 200k → 5%).
    expect(prepared.skillMentions).toEqual({ names: ['pdf'], maxBytes: 40_000 })
    expect((prepared as { text: string }).text).toContain('Use the "pdf" skill for this request.')
    expect((prepared as { text: string }).text.endsWith('\n\nsummarize this')).toBe(true)
  })

  it('carries every named skill in document order (phase 7.6)', async () => {
    vi.mocked(listSkills).mockResolvedValueOnce({
      roots: [],
      skills: [
        { scope: 'user', name: 'pdf', description: 'pdf extraction', valid: true },
        { scope: 'user', name: 'demo', description: 'demo skill', valid: true },
      ],
    } as never)
    const outgoing = createOutgoingMentions({ sm: makeSm() })
    const prepared = await outgoing.prepare('s1', { text: '$pdf then $demo' }, new AbortController().signal)
    expect(prepared.skillMentions?.names).toEqual(['pdf', 'demo'])
  })

  it('annotates the skill even when an agent directive comes first', async () => {
    const outgoing = createOutgoingMentions({ sm: makeSm(), agentDefinitionStore: agentStore as never })
    const prepared = await outgoing.prepare('s1', { text: '@agent:reviewer then use $pdf' }, new AbortController().signal)
    expect(prepared.skillMentions?.names).toEqual(['pdf'])
  })

  it('leaves a quoted $skill without an injection hint (phase 7.3 + 7.4)', async () => {
    const outgoing = createOutgoingMentions({ sm: makeSm() })
    const prepared = await outgoing.prepare('s1', { text: '> quoted $pdf\n\nno injection please' }, new AbortController().signal)
    expect(prepared.skillMentions).toBeUndefined()
    expect(vi.mocked(listSkills)).not.toHaveBeenCalled()
  })

  it('leaves tokens inside a fenced code block literal (phase 7.5)', async () => {
    // A pasted snippet is material to talk about: no skill scan, no hint, and a
    // byte-identical body (the fence is not rewritten either).
    const outgoing = createOutgoingMentions({ sm: makeSm(), agentDefinitionStore: agentStore as never })
    const body: ScheduledSendBody = { text: 'this fails:\n```\nclaude $pdf && @agent:reviewer\n> out\n```\nwhy?' }
    await expect(outgoing.prepare('s1', body, new AbortController().signal)).resolves.toEqual(body)
    expect(vi.mocked(listSkills)).not.toHaveBeenCalled()
  })

  it('resolves a plugin token through the mention host', async () => {
    const outgoing = createOutgoingMentions({ sm: makeSm(), mentionHost: makeHost() })
    const prepared = await outgoing.prepare('s1', { text: '@jira:PROJ-1 ship it' }, new AbortController().signal)
    const text = (prepared as { text: string }).text
    expect(text).toContain('## Jira')
    expect(text).toContain('The login test is flaky.')
    expect(text.endsWith('\n\n@jira:PROJ-1 ship it')).toBe(true)
  })

  it('rewrites only the first text block of a content array, image untouched', async () => {
    const outgoing = createOutgoingMentions({ sm: makeSm(), agentDefinitionStore: agentStore as never })
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const prepared = await outgoing.prepare('s1', {
      content: [
        { type: 'text', text: '@agent:reviewer look' },
        { type: 'image', source: { type: 'base64', data: png, media_type: 'image/png' } },
      ],
    } as ScheduledSendBody, new AbortController().signal)
    const content = (prepared as { content: Array<{ type: string; text?: string }> }).content
    expect(content).toHaveLength(2)
    expect(content[1]!.type).toBe('image')
    expect(content[0]!.text!.startsWith('[mention-context v1')).toBe(true)
  })

  it('is byte-identical and does no work when the kill switch is off', async () => {
    __setConfigForTest({ mentionsPayloadEnabled: false })
    const outgoing = createOutgoingMentions({ sm: makeSm(), agentDefinitionStore: agentStore as never })
    const body: ScheduledSendBody = { text: '@agent:reviewer fix it' }
    await expect(outgoing.prepare('s1', body, new AbortController().signal)).resolves.toBe(body)
  })

  it('leaves a mention-free body alone', async () => {
    const outgoing = createOutgoingMentions({ sm: makeSm(), agentDefinitionStore: agentStore as never })
    await expect(outgoing.prepare('s1', { text: 'plain message' }, new AbortController().signal))
      .resolves.toEqual({ text: 'plain message' })
  })

  it('resolves a session reference at call time (fire-time freshness)', async () => {
    const sm = makeSm({
      getTranscriptWindow: vi.fn(async () => ({
        messages: [{ seq: 1, uuid: null, msg: { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'source fact' }] } } }],
        totalCount: 1,
        degraded: false,
      })),
    })
    const outgoing = createOutgoingMentions({ sm })
    const prepared = await outgoing.prepare('s1', {
      text: `@[Source](claude-session:s-source) ${formatSessionMention({ id: 's-source', label: 'Source' })}`,
    }, new AbortController().signal)
    const text = (prepared as { text: string }).text
    expect(text).toContain('refs=1')
    expect(text).toContain('source fact')
  })
})

describe('prepare — window-derived budget', () => {
  /** 60 retained transcript rows × ~2 KiB: larger than every derived ceiling
   *  below, so the session family always has to trim and the header reports the
   *  budget it was actually given. */
  function bigTranscript() {
    return {
      messages: Array.from({ length: 60 }, (_, i) => ({
        seq: i + 1,
        uuid: null,
        msg: { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'x'.repeat(2048) }] } },
      })),
      totalCount: 60,
      degraded: false,
    }
  }

  function usage(window: number) {
    return { rawMaxTokens: window, maxTokens: window, totalTokens: 0, percentage: 0, model: 'm' }
  }

  async function bytesFor(sm: SessionManager): Promise<number> {
    const outgoing = createOutgoingMentions({ sm })
    const prepared = await outgoing.prepare('s1', {
      text: `@[S](claude-session:s-source) ${formatSessionMention({ id: 's-source', label: 'S' })}`,
    }, new AbortController().signal)
    return Number(/bytes=(\d+)/u.exec((prepared as { text: string }).text)![1])
  }

  it('keeps the old 192 KiB ceiling for a 1M window and shrinks a 200k one', async () => {
    const wide = makeSm({ getCachedContextUsage: vi.fn(() => usage(1_000_000)), getTranscriptWindow: vi.fn(async () => bigTranscript()) })
    const narrow = makeSm({ getCachedContextUsage: vi.fn(() => usage(200_000)), getTranscriptWindow: vi.fn(async () => bigTranscript()) })
    expect(await bytesFor(wide)).toBeGreaterThan(60_000) // saturates the 64 KiB per-session ref cap
    expect(await bytesFor(narrow)).toBeLessThanOrEqual(40_000) // 5% × 4 × 200k
    expect(await bytesFor(narrow)).toBeGreaterThan(0)
  })

  it('caps the window at the session auto-compact pin', async () => {
    // The cached snapshot's maxTokens is the CLI-effective window, so a pinned
    // session already reports 100k even though the model advertises 1M.
    const pinned = makeSm({
      getCachedContextUsage: vi.fn(() => usage(100_000)),
      getTranscriptWindow: vi.fn(async () => bigTranscript()),
    })
    expect(await bytesFor(pinned)).toBeLessThanOrEqual(32 * 1024) // 100k → 20 KB, floor 32 KiB
  })

  it('falls back to a conservative window while the spawn probe is in flight', async () => {
    const probing = makeSm({
      getCachedContextUsage: vi.fn(() => null),
      getTranscriptWindow: vi.fn(async () => bigTranscript()),
    })
    expect(await bytesFor(probing)).toBeLessThanOrEqual(40_000)
  })
})

describe('catalogsFor — shared skill scan cache', () => {
  it('scans skills once per cwd across calls', async () => {
    const outgoing = createOutgoingMentions({ sm: makeSm(), agentDefinitionStore: agentStore as never })
    await outgoing.catalogsFor('s1', true)
    await outgoing.catalogsFor('s2', true)
    expect(vi.mocked(listSkills)).toHaveBeenCalledTimes(1)
    const catalogs = await outgoing.catalogsFor('s1', false)
    expect(catalogs.agents).toEqual(['reviewer', 'a1'])
    expect(catalogs.skills).toEqual([])
  })
})

describe('catalogsFor — session-level capability filtering (6.4)', () => {
  const entries = [
    { key: 'demo@mp', name: 'demo', dir: 'C:\\p\\demo', cloneDir: 'C:\\p' },
    { key: 'other@mp', name: 'other', dir: 'C:\\p\\other', cloneDir: 'C:\\p' },
  ]
  function makeStore() {
    return {
      getEnabledPluginEntries: vi.fn((keys?: string[]) =>
        entries.filter((entry) => keys === undefined || keys.includes(entry.key))),
    }
  }
  /** One sm whose `get` answers per id, so a test can flip capabilities. */
  function smWith(map: Record<string, Record<string, unknown>>) {
    return makeSm({
      get: vi.fn((id: string) => {
        const info = map[id]
        if (info === undefined) throw new Error('unknown session')
        return { cwd: 'C:\\work', ...info }
      }),
    })
  }

  it('drops the whole @plugin: catalog for a provider without plugin extensions', async () => {
    const store = makeStore()
    const outgoing = createOutgoingMentions({
      sm: smWith({ native: { pluginsSupported: false } }),
      agentDefinitionStore: agentStore as never,
      mpStore: store as never,
    })
    const catalogs = await outgoing.catalogsFor('native', false)
    expect(catalogs.plugins).toEqual([])
    expect(store.getEnabledPluginEntries).not.toHaveBeenCalled()
  })

  it('narrows plugins and plugin-skills to the session subset', async () => {
    const store = makeStore()
    const outgoing = createOutgoingMentions({
      sm: smWith({ subset: { enabledPlugins: ['demo@mp'] } }),
      agentDefinitionStore: agentStore as never,
      mpStore: store as never,
    })
    const catalogs = await outgoing.catalogsFor('subset', true)
    expect(catalogs.plugins).toEqual(['demo'])
    expect(store.getEnabledPluginEntries).toHaveBeenCalledWith(['demo@mp'])
    const pluginCall = vi.mocked(listClaudePluginSkills).mock.calls.at(-1)
    expect(pluginCall?.[1]).toEqual(['demo@mp'])
  })

  it('keeps everything when the session pins no subset', async () => {
    const store = makeStore()
    const outgoing = createOutgoingMentions({
      sm: smWith({ plain: {} }),
      agentDefinitionStore: agentStore as never,
      mpStore: store as never,
    })
    const catalogs = await outgoing.catalogsFor('plain', true)
    expect(catalogs.plugins).toEqual(['demo', 'other'])
    const pluginCall = vi.mocked(listClaudePluginSkills).mock.calls.at(-1)
    expect(pluginCall?.[1]).toBeUndefined()
  })

  it('does not share the skill cache across subsets in one workspace', async () => {
    // Order matters: a cache keyed on cwd alone would answer the second call
    // with the first session's list and never scan again.
    const store = makeStore()
    const outgoing = createOutgoingMentions({
      sm: smWith({ a: { enabledPlugins: ['demo@mp'] }, b: { enabledPlugins: ['other@mp'] } }),
      agentDefinitionStore: agentStore as never,
      mpStore: store as never,
    })
    const base = vi.mocked(listSkills).mock.calls.length
    await outgoing.catalogsFor('a', true)
    await outgoing.catalogsFor('b', true)
    expect(vi.mocked(listSkills).mock.calls.length - base).toBe(2)
    const subsets = vi.mocked(listClaudePluginSkills).mock.calls.slice(-2).map((call) => call[1])
    expect(subsets).toEqual([['demo@mp'], ['other@mp']])
    // Same session again: served from its own cache slot.
    await outgoing.catalogsFor('a', true)
    expect(vi.mocked(listSkills).mock.calls.length - base).toBe(2)
  })

  it('filters nothing for an unknown session id', async () => {
    const store = makeStore()
    const outgoing = createOutgoingMentions({
      sm: smWith({}),
      agentDefinitionStore: agentStore as never,
      mpStore: store as never,
    })
    const catalogs = await outgoing.catalogsFor('gone', true)
    expect(catalogs.plugins).toEqual(['demo', 'other'])
  })

  it('skips plugin-skill discovery for a provider without it', async () => {
    const store = makeStore()
    const outgoing = createOutgoingMentions({
      sm: smWith({ bare: { pluginSkillsSupported: false, enabledPlugins: ['demo@mp'] } }),
      agentDefinitionStore: agentStore as never,
      mpStore: store as never,
    })
    await outgoing.catalogsFor('bare', true)
    const [, contributed] = vi.mocked(listSkills).mock.calls.at(-1) as unknown as [string, unknown]
    expect(contributed).toEqual([])
    expect(vi.mocked(listClaudePluginSkills)).not.toHaveBeenCalled()
  })
})

describe('catalogsFor — plugin descriptions for the @ menu (7.8)', () => {
  const entries = [
    { key: 'demo@mp', name: 'demo', dir: 'C:\\p\\demo', cloneDir: 'C:\\p' },
    { key: 'other@mp', name: 'other', dir: 'C:\\p\\other', cloneDir: 'C:\\p' },
  ]
  function makeStore(descriptions: Record<string, string>) {
    return {
      getEnabledPluginEntries: vi.fn((keys?: string[]) =>
        entries.filter((entry) => keys === undefined || keys.includes(entry.key))),
      enabledPluginEntries: () =>
        Object.entries(descriptions).map(([name, description]) => ({
          key: `${name}@mp`, name, marketplace: 'mp', description,
        })),
    }
  }

  it('describes only the offered names, as one clamped line', async () => {
    const store = makeStore({
      demo: 'Demo\n  plugin   tooling',
      other: 'x'.repeat(400),
      // Enabled globally but not in the catalog this session sees: the menu
      // never shows it, so it must not carry a description either.
      gone: 'hidden',
    })
    const outgoing = createOutgoingMentions({
      sm: makeSm({ get: vi.fn(() => ({ cwd: 'C:\\work' })) }),
      mpStore: store as never,
    })
    const catalogs = await outgoing.catalogsFor('s1', false, { descriptions: true })
    expect(catalogs.plugins).toEqual(['demo', 'other'])
    expect(catalogs.pluginDescriptions?.demo).toBe('Demo plugin tooling')
    expect(catalogs.pluginDescriptions?.other).toHaveLength(160)
    expect(catalogs.pluginDescriptions?.other.endsWith('…')).toBe(true)
    expect(catalogs.pluginDescriptions).not.toHaveProperty('gone')
  })

  it('narrows descriptions to the session subset and omits an empty map', async () => {
    const store = makeStore({ demo: 'Demo tool', other: 'Other tool' })
    const outgoing = createOutgoingMentions({
      sm: makeSm({ get: vi.fn(() => ({ cwd: 'C:\\work', enabledPlugins: ['demo@mp'] })) }),
      mpStore: store as never,
    })
    const catalogs = await outgoing.catalogsFor('s1', false, { descriptions: true })
    expect(catalogs.plugins).toEqual(['demo'])
    expect(catalogs.pluginDescriptions).toEqual({ demo: 'Demo tool' })

    // No plugins at all -> no key, so the response shape stays as it was.
    const bare = await createOutgoingMentions({
      sm: makeSm({ get: vi.fn(() => ({ cwd: 'C:\\work', pluginsSupported: false })) }),
      mpStore: store as never,
    }).catalogsFor('s1', false, { descriptions: true })
    expect(bare.pluginDescriptions).toBeUndefined()
  })

  it('survives a store that cannot answer', async () => {
    const outgoing = createOutgoingMentions({
      sm: makeSm({ get: vi.fn(() => ({ cwd: 'C:\\work' })) }),
      // Catalog works, description read throws: the menu keeps its names.
      mpStore: {
        getEnabledPluginEntries: () => entries,
        enabledPluginEntries: () => {
          throw new Error('manifest cache offline')
        },
      } as never,
    })
    const catalogs = await outgoing.catalogsFor('s1', false, { descriptions: true })
    expect(catalogs.plugins).toEqual(['demo', 'other'])
    expect(catalogs.pluginDescriptions).toBeUndefined()
  })
})

describe('catalogsFor — skill descriptions and plugin MCP names (7.9)', () => {
  it('describes a skill from the same scan that lists it, and only for the menu', async () => {
    const outgoing = createOutgoingMentions({ sm: makeSm() })
    const menu = await outgoing.catalogsFor('s1', true, { descriptions: true })
    expect(menu.skills).toEqual(['pdf'])
    expect(menu.skillDescriptions).toEqual({ pdf: 'pdf extraction' })
    expect(vi.mocked(listSkills)).toHaveBeenCalledTimes(1)

    // Send path: same names, no description payload, and no second scan.
    const sent = await outgoing.catalogsFor('s1', true)
    expect(sent.skills).toEqual(['pdf'])
    expect(sent).not.toHaveProperty('skillDescriptions')
    expect(sent).not.toHaveProperty('pluginDescriptions')
    expect(vi.mocked(listSkills)).toHaveBeenCalledTimes(1)
  })

  it('reports the MCP server names a plugin declares, never its command line', async () => {
    const root = await mkdtemp(join(tmpdir(), 'om-mcp-'))
    try {
      const dir = join(root, 'demo')
      await mkdir(dir, { recursive: true })
      await writeFile(
        join(dir, '.mcp.json'),
        JSON.stringify({ mcpServers: { jira: { command: 'node', args: ['--token', 'secret'] } } }),
      )
      const store = {
        getEnabledPluginEntries: (keys?: string[]) =>
          [{ key: 'demo@mp', name: 'demo', dir, cloneDir: root }].filter(
            (entry) => keys === undefined || keys.includes(entry.key),
          ),
        enabledPluginEntries: () => [{ key: 'demo@mp', name: 'demo', marketplace: 'mp', description: 'Demo tool' }],
      }
      const catalogs = await createOutgoingMentions({ sm: makeSm(), mpStore: store as never })
        .catalogsFor('s1', false, { descriptions: true })
      expect(catalogs.pluginDescriptions).toEqual({ demo: 'Demo tool' })
      expect(catalogs.pluginMcpServers).toEqual({ demo: ['jira'] })
      expect(JSON.stringify(catalogs)).not.toContain('secret')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps the description when the plugin dir is not on disk, and adds no MCP names', async () => {
    const store = {
      getEnabledPluginEntries: () => [
        { key: 'demo@mp', name: 'demo', dir: join(tmpdir(), 'om-no-such-plugin-dir'), cloneDir: tmpdir() },
      ],
      enabledPluginEntries: () => [{ key: 'demo@mp', name: 'demo', marketplace: 'mp', description: 'Demo tool' }],
    }
    const catalogs = await createOutgoingMentions({ sm: makeSm(), mpStore: store as never })
      .catalogsFor('s1', false, { descriptions: true })
    expect(catalogs.plugins).toEqual(['demo'])
    expect(catalogs.pluginDescriptions).toEqual({ demo: 'Demo tool' })
    expect(catalogs.pluginMcpServers).toBeUndefined()
  })
})

describe('prepare — file roots come from the session (7.1)', () => {
  it('reads ranged files from an add-dir and from the worktree main checkout', async () => {
    const base = await mkdtemp(join(tmpdir(), 'om-roots-'))
    try {
      const wt = join(base, 'repo', '.claude', 'worktrees', 'x')
      const extra = join(base, 'shared')
      await mkdir(wt, { recursive: true })
      await mkdir(extra, { recursive: true })
      await writeFile(join(extra, 'lib.ts'), 'shared\nlib')
      await writeFile(join(base, 'repo', 'main.ts'), 'main\ncheckout')
      const sm = makeSm({
        get: vi.fn(() => ({
          cwd: wt,
          additionalDirectories: [extra],
          worktree: { mainRepoPath: join(base, 'repo') },
        })),
      })
      const outgoing = createOutgoingMentions({ sm })
      const body = await outgoing.prepare(
        's1',
        { text: '@../../../../shared/lib.ts#L2 @../../../main.ts#L2' },
        new AbortController().signal,
      )
      const text = (body as { text: string }).text
      expect(text).toContain('Referenced files')
      expect(text).toContain('lib')
      expect(text).toContain('checkout')
      expect(text).not.toContain('unavailable')
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})

describe('prepare — @plugin: capability block (7.7)', () => {
  /** A marketplace plugin whose dir really exists, with one skill in it. */
  async function makePlugin(name: string, skills: string[]) {
    const root = await mkdtemp(join(tmpdir(), 'om-plugin-'))
    const dir = join(root, name)
    for (const skill of skills) {
      const skillDir = join(dir, 'skills', skill)
      await mkdir(skillDir, { recursive: true })
      await writeFile(
        join(skillDir, 'SKILL.md'),
        `---\nname: ${skill}\ndescription: ${skill} skill\n---\n\nbody\n`,
      )
    }
    return { root, dir }
  }

  function storeFor(name: string, dir: string, marketplace = 'mp') {
    return {
      enabledPluginEntries: () => [
        { key: `${name}@${marketplace}`, name, marketplace, version: '1.0.0', description: `${name} plugin` },
      ],
      getEnabledPluginEntries: () => [{ key: `${name}@${marketplace}`, name, dir, cloneDir: dir }],
    }
  }

  it('adds the capability block next to the directive that asked for the plugin', async () => {
    const plugin = await makePlugin('demo', ['alpha', 'beta'])
    try {
      const outgoing = createOutgoingMentions({ sm: makeSm(), mpStore: storeFor('demo', plugin.dir) as never })
      const prepared = await outgoing.prepare('s1', { text: '@plugin:demo lint the repo' }, new AbortController().signal)
      const text = (prepared as { text: string }).text
      // Both halves ship: the user's request and what the plugin offers.
      expect(text).toContain('use its commands, agents and MCP tools')
      expect(text).toContain('## Referenced plugins')
      expect(text).toContain('skills (2): demo:alpha — alpha skill; demo:beta — beta skill')
      expect(text.indexOf('## Requested actions')).toBeLessThan(text.indexOf('## Referenced plugins'))
      expect(text.endsWith('\n\nlint the repo')).toBe(true)
    } finally {
      await rm(plugin.root, { recursive: true, force: true })
    }
  })

  it('leaves a quoted token alone: no directive, no block, no scan', async () => {
    const outgoing = createOutgoingMentions({ sm: makeSm() })
    const prepared = await outgoing.prepare('s1', { text: '> @plugin:demo stays quoted' }, new AbortController().signal)
    const text = (prepared as { text: string }).text
    expect(text).toBe('> @plugin:demo stays quoted')
  })

  it('keeps the directive when the store cannot describe the plugin', async () => {
    const outgoing = createOutgoingMentions({
      sm: makeSm(),
      // The catalog still knows the name (the token rewrites), but the
      // descriptor read fails: the block is dropped, the directive is not.
      mpStore: {
        getEnabledPluginEntries: () => [{ key: 'demo@mp', name: 'demo', dir: 'C:\\nope', cloneDir: 'C:\\' }],
        enabledPluginEntries: () => {
          throw new Error('store offline')
        },
      } as never,
      agentDefinitionStore: agentStore as never,
    })
    const prepared = await outgoing.prepare('s1', { text: '@plugin:demo lint' }, new AbortController().signal)
    const text = (prepared as { text: string }).text
    expect(text).toContain('use its commands, agents and MCP tools')
    expect(text).not.toContain('## Referenced plugins')
  })
})

describe('createScheduledSendPlan — fire-time transport', () => {
  it('sends the prepared body and passes a deadline signal', async () => {
    const sm = makeSm()
    const prepare = vi.fn(async () => ({ text: '[mention-context v1 …]\n\nhi' }))
    const send = createScheduledSendPlan({ sm, prepare })
    await expect(send('s1', { text: 'hi' })).resolves.toEqual({ uuid: 'u-text' })
    expect(sm.send).toHaveBeenCalledWith('s1', '[mention-context v1 …]\n\nhi')
    const [, , signal] = prepare.mock.calls[0] as unknown as [string, ScheduledSendBody, AbortSignal]
    expect(signal).toBeInstanceOf(AbortSignal)
  })

  it('falls back to the raw body when preparation throws', async () => {
    const sm = makeSm()
    const prepare = vi.fn(async () => { throw new Error('boom') })
    const send = createScheduledSendPlan({ sm, prepare })
    await expect(send('s1', { text: 'hi' })).resolves.toEqual({ uuid: 'u-text' })
    expect(sm.send).toHaveBeenCalledWith('s1', 'hi')
  })

  it('passes content arrays through sendContent', async () => {
    const sm = makeSm()
    const prepare = vi.fn(async (_id: string, body: ScheduledSendBody) => body)
    const send = createScheduledSendPlan({ sm, prepare })
    const content = [{ type: 'text' as const, text: 'hi' }]
    await expect(send('s1', { content })).resolves.toEqual({ uuid: 'u-content' })
    expect(sm.sendContent).toHaveBeenCalledWith('s1', content)
  })

  it('forwards a $skill hint to the manager (phase 7.4/7.6)', async () => {
    const sm = makeSm()
    const prepare = vi.fn(async () => ({ text: '$pdf hi', skillMentions: { names: ['pdf'], maxBytes: 40_000 } }))
    const send = createScheduledSendPlan({ sm, prepare })
    await send('s1', { text: '$pdf hi' })
    expect(sm.send).toHaveBeenCalledWith('s1', '$pdf hi', undefined, { names: ['pdf'], maxBytes: 40_000 })
  })

  it('still surfaces a real send failure to the manager (terminal semantics unchanged)', async () => {
    const sm = makeSm({ send: vi.fn(async () => { throw new Error('session-gone') }) })
    const send = createScheduledSendPlan({ sm, prepare: async (_id, body) => body })
    await expect(send('s1', { text: 'hi' })).rejects.toThrow('session-gone')
  })
})
