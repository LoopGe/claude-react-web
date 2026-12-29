// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import clientModule, { MEMORY_COPY, stripFrontmatter } from './client.js'
import { panelUi } from '../../../src/app-plugins/panel-ui-builders.js'
import { en as enPluginPanels } from '../../../shared/i18n/dictionaries/en/pluginPanels.js'
import { zh as zhPluginPanels } from '../../../shared/i18n/dictionaries/zh/pluginPanels.js'
import type {
  PluginClientHostApi,
  PluginPanelChild,
  PluginPanelNode,
  PluginPanelServices,
  PluginPanelView,
  PluginPanelViewContext,
  PluginPanelViewDefinition,
} from '../../../packages/plugin-api/src/client.js'

const HOUR = 3_600_000
const DAY = 86_400_000

function snapshot(overrides: Partial<MemorySnapshot> = {}): MemorySnapshot {
  const now = Date.now()
  return {
    ownDir: '/mem',
    externalStores: [
      { id: 'claude', title: { en: 'Claude Code · read-only', zh: 'Claude Code · 只读' }, dir: '/claude-mem' },
    ],
    index: { path: '/mem/MEMORY.md', bytes: 15000, lines: 71, truncated: false, mtimeMs: now - 2 * HOUR },
    files: [
      {
        filename: 'deploy.md',
        path: '/mem/deploy.md',
        source: 'own',
        bytes: 3174,
        mtimeMs: now - 2 * HOUR,
        description: 'Deploy notes',
        memoryType: 'project',
      },
      {
        filename: 'beta.md',
        path: '/mem/beta.md',
        source: 'own',
        bytes: 900,
        mtimeMs: now - DAY,
        description: 'Beta feedback',
        memoryType: 'feedback',
      },
      {
        filename: 'ref.md',
        path: '/claude-mem/ref.md',
        source: 'claude',
        bytes: 100,
        mtimeMs: now - 2 * DAY,
        description: null,
        memoryType: 'reference',
      },
      {
        filename: 'who.md',
        path: '/mem/who.md',
        source: 'own',
        bytes: 50,
        mtimeMs: now,
        description: 'User preference',
        memoryType: 'user',
      },
      {
        filename: 'misc.md',
        path: '/claude-mem/misc.md',
        source: 'claude',
        bytes: 10,
        mtimeMs: now - 5 * DAY,
        description: null,
        memoryType: null,
      },
    ],
    ...overrides,
  }
}

interface MemorySnapshot {
  ownDir: string
  externalStores: Array<{ id: string; title: unknown; dir: string }>
  index: { path: string; bytes: number; lines: number; truncated: boolean; mtimeMs: number } | null
  files: Array<{
    filename: string
    path: string
    source: string
    bytes: number
    mtimeMs: number
    description: string | null
    memoryType: string | null
  }>
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface Harness {
  host: PluginClientHostApi
  view: PluginPanelView
  rpcCalls: Array<{ sessionId: string; op: string; params?: unknown }>
  invalidate: ReturnType<typeof vi.fn>
  unregister: ReturnType<typeof vi.fn>
  deactivate: () => void
  definition: PluginPanelViewDefinition
}

const active: Array<() => void> = []

afterEach(() => {
  for (const cleanup of active.splice(0)) cleanup()
  vi.restoreAllMocks()
})

function mount(opts: {
  rpc: (op: string, params?: unknown) => Promise<unknown>
  services?: () => PluginPanelServices | undefined
  sessionSettings?: Record<string, boolean | string>
  explicitSessionSettings?: Record<string, boolean | string>
  settingsEditable?: boolean
  updateSessionSettings?: (
    sessionId: string,
    patch: Record<string, boolean | string | null>,
  ) => Promise<void>
}): Harness {
  let definition: PluginPanelViewDefinition | undefined
  const rpcCalls: Array<{ sessionId: string; op: string; params?: unknown }> = []
  const rpc = (contract: { methods: Record<string, unknown> }, rpcOptions?: { sessionId?: string }) => {
    const sessionId = rpcOptions?.sessionId ?? ''
    const client: Record<string, unknown> = {}
    for (const op of Object.keys(contract.methods)) {
      client[op] = async (params?: unknown) => {
        rpcCalls.push({ sessionId, op, ...(params !== undefined ? { params } : {}) })
        return opts.rpc(op, params)
      }
    }
    client.events = { on: () => () => {} }
    return client
  }
  const updateSessionSettings = vi.fn(
    (sessionId: string, patch: Record<string, boolean | string | null>) =>
      opts.updateSessionSettings ? opts.updateSessionSettings(sessionId, patch) : Promise.resolve(),
  )
  const unregister = vi.fn()
  const host = {
    pluginId: 'memory.claude-react-web',
    version: '1.1.0',
    rpc,
    updateSessionSettings,
    registerPanelView: vi.fn((panelId: string, def: PluginPanelViewDefinition) => {
      if (panelId !== 'memory') throw new Error(`unexpected panel ${panelId}`)
      definition = def
      return unregister
    }),
    ui: panelUi,
    log: vi.fn(),
  } as unknown as PluginClientHostApi
  const deactivate = clientModule.activate(host)
  if (!definition) throw new Error('memory view was not registered')
  const invalidate = vi.fn()
  const close = vi.fn()
  const context = {
    pluginId: 'memory.claude-react-web',
    panelId: 'memory',
    sessionId: 's1',
    cwd: '/repo',
    get services() {
      return opts.services?.()
    },
    get sessionSettings() {
      return opts.sessionSettings
    },
    get explicitSessionSettings() {
      return opts.explicitSessionSettings
    },
    get sessionSettingsEditable() {
      return opts.settingsEditable
    },
    invalidate,
    close,
  } as PluginPanelViewContext
  const view = definition.create(context)
  active.push(() => {
    view.dispose?.()
    deactivate()
  })
  return { host, view, rpcCalls, invalidate, unregister, deactivate, definition }
}

function isPanelNode(value: unknown): value is PluginPanelNode {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { type?: unknown; props?: unknown }
  return typeof candidate.type === 'string' && typeof candidate.props === 'object' && candidate.props !== null
}

function childrenOf(node: PluginPanelNode): PluginPanelNode[] {
  const out: PluginPanelNode[] = []
  const pushChild = (child: PluginPanelChild | undefined): void => {
    if (!child) return
    if (Array.isArray(child)) {
      for (const item of child) pushChild(item)
    } else if (typeof child === 'object') {
      out.push(child as PluginPanelNode)
    }
  }
  const pushValue = (value: unknown): void => {
    if (isPanelNode(value)) out.push(value)
    else if (Array.isArray(value)) {
      for (const item of value) pushValue(item)
    }
  }
  pushChild(node.children)
  for (const value of Object.values(node.props)) pushValue(value)
  return out
}

function walk(node: PluginPanelNode, visit: (node: PluginPanelNode) => void): void {
  visit(node)
  for (const child of childrenOf(node)) walk(child, visit)
}

function findAll(root: PluginPanelNode, type: string): PluginPanelNode[] {
  const out: PluginPanelNode[] = []
  walk(root, (node) => {
    if (node.type === type) out.push(node)
  })
  return out
}

function findOne(root: PluginPanelNode, type: string): PluginPanelNode {
  const found = findAll(root, type)
  if (found.length !== 1) throw new Error(`expected one ${type} node, found ${found.length}`)
  return found[0]
}

function textOfNode(node: PluginPanelNode, key = 'text'): string {
  return String(node.props[key] ?? '')
}

function rowByTitle(root: PluginPanelNode, title: string): PluginPanelNode {
  const row = findAll(root, 'row').find((candidate) => candidate.props.title === title)
  if (!row) throw new Error(`row ${title} not found`)
  return row
}

async function settle(invalidate: ReturnType<typeof vi.fn>, previousCalls: number): Promise<void> {
  await vi.waitFor(() => expect(invalidate.mock.calls.length).toBeGreaterThan(previousCalls))
}

function auditReady(snapshotValue: MemorySnapshot = snapshot()) {
  const audit = deferred<unknown>()
  const fileCalls: Array<{ params: unknown; deferred: ReturnType<typeof deferred<unknown>> }> = []
  const rpc = vi.fn((op: string, params?: unknown) => {
    if (op === 'audit') return audit.promise
    if (op === 'file') {
      const next = deferred<unknown>()
      fileCalls.push({ params, deferred: next })
      return next.promise
    }
    return Promise.reject(new Error(`unexpected op ${op}`))
  })
  const harness = mount({ rpc })
  audit.resolve(snapshotValue)
  return { harness, audit, fileCalls, rpc }
}

async function readyView(snapshotValue: MemorySnapshot = snapshot()): Promise<Harness> {
  const ready = auditReady(snapshotValue)
  await settle(ready.harness.invalidate, 1)
  return ready.harness
}

describe('memory panel tree view', () => {
  it('registers a view and renders the loading skeleton before the audit resolves', async () => {
    const audit = deferred<unknown>()
    const rpc = vi.fn((op: string) => (op === 'audit' ? audit.promise : Promise.reject(new Error('unexpected'))))
    const harness = mount({ rpc })

    expect(harness.host.registerPanelView).toHaveBeenCalledWith(
      'memory',
      expect.objectContaining({ create: expect.any(Function) }),
    )
    expect(harness.rpcCalls).toEqual([{ sessionId: 's1', op: 'audit' }])

    const loading = harness.view.render()
    expect(loading.type).toBe('page')
    expect(loading.props.viewKey).toBe('list')
    const header = findOne(loading, 'header')
    expect(header.props.title).toBe('Memory')
    expect(header.props.count).toBeUndefined()
    expect(header.props.subtitle).toBe('Reading the memory store…')
    expect(findOne(loading, 'iconButton').props).toMatchObject({ icon: 'refresh', label: 'Refresh', disabled: true })
    expect(findOne(loading, 'skeleton')).toMatchObject({ type: 'skeleton', props: { variant: 'list' } })
    expect(findAll(loading, 'list')).toHaveLength(0)

    audit.resolve(snapshot())
    await settle(harness.invalidate, 1)
    const ready = harness.view.render()
    expect(findOne(ready, 'header').props.count).toBe(5)
    expect(findAll(ready, 'skeleton')).toHaveLength(0)

    harness.deactivate()
    expect(harness.unregister).toHaveBeenCalledTimes(1)
  })

  it('renders the approved list layout from the snapshot', async () => {
    const harness = await readyView()
    const tree = harness.view.render()

    const header = findOne(tree, 'header')
    expect(header.props.title).toBe('Memory')
    expect(header.props.count).toBe(5)
    expect(header.props.subtitle).toBe('Learned long-term memory · Updated 2 hours ago')
    expect(findOne(tree, 'iconButton').props).toMatchObject({ icon: 'refresh', disabled: false })

    const cards = findAll(tree, 'card')
    expect(cards).toHaveLength(1)
    expect(cards[0].props.label).toBe('Memory index')
    const head = findOne(tree, 'cardHead')
    expect(head.props).toMatchObject({
      icon: 'book',
      tone: 'accent',
      title: 'MEMORY.md',
      titleVariant: 'mono',
      meta: '71 lines · 14.6 KB · Updated 2 hours ago',
    })
    const badges = findAll(head, 'badge')
    expect(badges).toHaveLength(1)
    expect(badges[0].props).toMatchObject({ text: 'Index', tone: 'ok' })

    const distribution = findOne(tree, 'distribution')
    expect(distribution.props.ariaLabel).toBe('Memory types')
    const segments = distribution.props.segments as Array<{ label: string; count: number; tone: string }>
    expect(segments.map((segment) => segment.label)).toEqual(['Project', 'Feedback', 'Reference', 'User', 'Other'])
    expect(segments.map((segment) => segment.count)).toEqual([1, 1, 1, 1, 1])

    expect(findAll(tree, 'divider')).toHaveLength(1)
    const copyFields = findAll(tree, 'copyField')
    expect(copyFields.map((field) => field.props.label)).toEqual(['This project', 'Claude Code · read-only'])
    expect(copyFields.map((field) => field.props.value)).toEqual(['/mem', '/claude-mem'])
    expect(copyFields.every((field) => field.props.copyable === true)).toBe(true)
    // The external store title already carries the read-only wording; no second tag.
    expect((copyFields[1].props.label as string).match(/read-only/g)).toHaveLength(1)

    const search = findOne(tree, 'searchField')
    expect(search.props).toMatchObject({
      value: '',
      placeholder: 'Search file names or descriptions…',
      ariaLabel: 'Search memory',
      focusId: 'memory-search',
    })
    const chips = findOne(tree, 'chips')
    expect(chips.props.ariaLabel).toBe('Filter by type')
    const chipItems = chips.props.items as Array<{
      id: string
      label: string
      count: number
      tone?: string
      pressed?: boolean
      onClick: () => void
    }>
    expect(chipItems.map((item) => [item.id, item.label, item.count, item.tone, item.pressed])).toEqual([
      ['all', 'All', 5, undefined, true],
      ['project', 'Project', 1, 'accent', false],
      ['feedback', 'Feedback', 1, 'warn', false],
      ['reference', 'Reference', 1, 'alt', false],
      ['user', 'User', 1, 'ok', false],
      ['other', 'Other', 1, 'neutral', false],
    ])

    const list = findOne(tree, 'list')
    expect(list.props).toMatchObject({ title: 'Memory files', count: 5, label: 'Memory files' })
    const groups = findAll(tree, 'group')
    expect(groups.map((group) => [group.props.title, group.props.count, group.props.tone])).toEqual([
      ['Project', 1, 'accent'],
      ['Feedback', 1, 'warn'],
      ['Reference', 1, 'alt'],
      ['User', 1, 'ok'],
      ['Other', 1, 'neutral'],
    ])

    const deploy = rowByTitle(tree, 'deploy.md')
    expect(deploy.props).toMatchObject({
      titleVariant: 'mono',
      icon: 'folder',
      tone: 'accent',
      description: 'Deploy notes',
      meta: ['3.1 KB', '2 hours ago'],
      chevron: true,
      focusId: 'memory-file:own:deploy.md',
    })
    expect(findAll(deploy, 'badge')).toHaveLength(0)
    expect(typeof deploy.props.onClick).toBe('function')

    const ref = rowByTitle(tree, 'ref.md')
    expect(ref.props).toMatchObject({ icon: 'book', titleVariant: 'mono', meta: ['100 B', '2 days ago'] })
    expect(ref.props.description).toBeUndefined()
    expect(findAll(ref, 'badge').map((badge) => [badge.props.text, badge.props.icon, badge.props.tone])).toEqual([
      ['Claude Code · read-only', 'lock', 'neutral'],
    ])

    const who = rowByTitle(tree, 'who.md')
    expect(who.props.meta).toEqual(['50 B', 'just now'])

    const misc = rowByTitle(tree, 'misc.md')
    expect(misc.props).toMatchObject({ icon: 'file', tone: 'neutral' })
    expect(findAll(misc, 'badge').map((badge) => badge.props.text)).toEqual(['Claude Code · read-only'])

    expect(findOne(tree, 'caption')).toMatchObject({
      type: 'caption',
      props: { icon: 'lock', text: 'Read-only view · Memories are written by the assistant in conversation' },
    })
  })

  it('filters by search and type chips, shows no-match state, and keeps list state across detail', async () => {
    const ready = auditReady()
    await settle(ready.harness.invalidate, 1)
    const { harness } = ready
    const before = harness.invalidate.mock.calls.length

    const initial = harness.view.render()
    const search = findOne(initial, 'searchField')
    ;(search.props.onInput as (value: string) => void)('deploy')
    expect(harness.invalidate.mock.calls.length).toBeGreaterThan(before)
    const filtered = harness.view.render()
    expect(findAll(filtered, 'row').map((row) => row.props.title)).toEqual(['deploy.md'])
    expect(findOne(filtered, 'list').props.count).toBe(1)

    const feedbackChip = (findOne(filtered, 'chips').props.items as Array<{ id: string; onClick: () => void }>).find(
      (item) => item.id === 'feedback',
    )!
    feedbackChip.onClick()
    const noMatch = harness.view.render()
    expect(findAll(noMatch, 'row')).toHaveLength(0)
    expect(findOne(noMatch, 'list').props.count).toBe(0)
    const empty = findOne(noMatch, 'emptyState')
    expect(empty.props).toMatchObject({ title: 'No matching memories', description: 'Try another keyword, or clear the type filter.' })
    expect(
      (findOne(noMatch, 'chips').props.items as Array<{ id: string; pressed?: boolean }>).find(
        (item) => item.id === 'feedback',
      )?.pressed,
    ).toBe(true)

    // Clear the search: the feedback row returns.
    ;(findOne(noMatch, 'searchField').props.onInput as (value: string) => void)('')
    const feedbackOnly = harness.view.render()
    expect(findAll(feedbackOnly, 'row').map((row) => row.props.title)).toEqual(['beta.md'])
    expect(findOne(feedbackOnly, 'list').props.count).toBe(1)

    // Open detail, then go back: filter state survives.
    const file = deferred<unknown>()
    ;(rowByTitle(feedbackOnly, 'beta.md').props.onClick as () => void)()
    expect(ready.fileCalls).toHaveLength(1)
    expect(ready.fileCalls[0].params).toEqual({ source: 'own', name: 'beta.md' })
    file.resolve({ source: 'own', name: 'beta.md', content: 'Beta body', truncated: false, bytes: 20 })
    ready.fileCalls[0].deferred.resolve(file)
    await vi.waitFor(() => expect(findAll(harness.view.render(), 'markdown')).toHaveLength(1))

    const detail = harness.view.render()
    expect(detail.props.viewKey).toBe('detail:own:beta.md')
    ;(findOne(detail, 'detailHeader').props.onBack as () => void)()
    const back = harness.view.render()
    expect(back.props.viewKey).toBe('list')
    expect(findAll(back, 'row').map((row) => row.props.title)).toEqual(['beta.md'])
    expect(findOne(back, 'searchField').props.value).toBe('')
    expect(
      (findOne(back, 'chips').props.items as Array<{ id: string; pressed?: boolean }>).find(
        (item) => item.id === 'feedback',
      )?.pressed,
    ).toBe(true)
  })

  it('resets a stale type filter when a refresh removes that type', async () => {
    const audits: Array<ReturnType<typeof deferred<unknown>>> = []
    const rpc = vi.fn((op: string) => {
      if (op !== 'audit') return Promise.reject(new Error('unexpected'))
      const next = deferred<unknown>()
      audits.push(next)
      return next.promise
    })
    const harness = mount({ rpc })
    audits[0].resolve(snapshot())
    await settle(harness.invalidate, 1)

    let tree = harness.view.render()
    const feedbackChip = (findOne(tree, 'chips').props.items as Array<{ id: string; onClick: () => void }>).find(
      (item) => item.id === 'feedback',
    )!
    feedbackChip.onClick()
    tree = harness.view.render()
    expect(findAll(tree, 'row').map((row) => row.props.title)).toEqual(['beta.md'])

    ;(findOne(tree, 'iconButton').props.onClick as () => void)()
    const withoutFeedback = snapshot()
    withoutFeedback.files = withoutFeedback.files.filter((file) => file.memoryType !== 'feedback')
    audits[1].resolve(withoutFeedback)
    await vi.waitFor(() => expect(findAll(harness.view.render(), 'row')).toHaveLength(4))
    tree = harness.view.render()
    const items = findOne(tree, 'chips').props.items as Array<{ id: string; pressed?: boolean }>
    expect(items.find((item) => item.id === 'all')?.pressed).toBe(true)
    expect(items.some((item) => item.id === 'feedback')).toBe(false)
  })

  it('renders the detail view, strips frontmatter, exposes copy, and shows the truncated/token states', async () => {
    const ready = auditReady()
    await settle(ready.harness.invalidate, 1)
    const { harness } = ready
    let tree = harness.view.render()
    ;(rowByTitle(tree, 'deploy.md').props.onClick as () => void)()
    expect(ready.fileCalls).toHaveLength(1)
    expect(ready.fileCalls[0].params).toEqual({ source: 'own', name: 'deploy.md' })

    const loading = harness.view.render()
    expect(loading.props.viewKey).toBe('detail:own:deploy.md')
    expect(findOne(loading, 'detailHeader').props.backLabel).toBe('All memories')
    expect(findOne(loading, 'skeleton').props.variant).toBe('detail')
    expect(findAll(loading, 'copyButton')).toHaveLength(0)
    expect(findOne(loading, 'cardHead').props).toMatchObject({
      title: 'deploy.md',
      titleVariant: 'mono',
      titleAs: 'h2',
      icon: 'folder',
      tone: 'accent',
      meta: '3.1 KB · 2 hours ago',
    })
    const loadingBadges = findAll(loading, 'badge').map((badge) => badge.props.text)
    expect(loadingBadges).toEqual(['Project', 'This project'])
    const descNote = findAll(loading, 'note').find((note) => note.props.text === 'Deploy notes')
    expect(descNote?.props.tone).toBe('accent')

    const raw = '---\nname: deploy\nkind: project\n---\n# Heading\n\nBody text'
    ready.fileCalls[0].deferred.resolve({ source: 'own', name: 'deploy.md', content: raw, truncated: true, bytes: 5000 })
    await vi.waitFor(() => expect(findAll(harness.view.render(), 'markdown')).toHaveLength(1))
    tree = harness.view.render()
    const markdown = findOne(tree, 'markdown')
    expect(markdown.props.text).toBe('# Heading\n\nBody text')
    const copy = findOne(tree, 'copyButton')
    expect(copy.props).toMatchObject({ label: 'Copy content', icon: 'copy', focusId: 'memory-copy-content' })
    expect((copy.props.value as () => string)()).toBe(raw)
    const truncatedNote = findAll(tree, 'note').find((note) => String(note.props.text).includes('Preview truncated'))
    expect(truncatedNote?.props).toMatchObject({ tone: 'warn', text: 'Preview truncated (4.9 KB total).' })

    // Back returns to the list with the same query/filter.
    ;(findOne(tree, 'detailHeader').props.onBack as () => void)()
    tree = harness.view.render()
    expect(tree.props.viewKey).toBe('list')
    expect(findAll(tree, 'row')).toHaveLength(5)
  })

  it('handles missing files, errors, retry, and ignores stale/abandoned file responses', async () => {
    const ready = auditReady()
    await settle(ready.harness.invalidate, 1)
    const { harness, fileCalls } = ready

    // Missing file.
    let tree = harness.view.render()
    ;(rowByTitle(tree, 'deploy.md').props.onClick as () => void)()
    fileCalls[0].deferred.resolve(null)
    await vi.waitFor(() => expect(findAll(harness.view.render(), 'note').some((n) => n.props.text === 'File not found.')).toBe(true))
    tree = harness.view.render()
    expect(findAll(tree, 'markdown')).toHaveLength(0)
    expect(findAll(tree, 'copyButton')).toHaveLength(0)

    // Error + retry.
    ;(findOne(tree, 'detailHeader').props.onBack as () => void)()
    tree = harness.view.render()
    ;(rowByTitle(tree, 'beta.md').props.onClick as () => void)()
    fileCalls[1].deferred.reject(new Error('disk fail'))
    await vi.waitFor(() => expect(findAll(harness.view.render(), 'note').some((n) => String(n.props.text).includes('disk fail'))).toBe(true))
    tree = harness.view.render()
    expect(findAll(tree, 'note').map((n) => n.props.tone)).toContain('danger')
    const retry = findOne(tree, 'button')
    expect(retry.props.label).toBe('Retry')
    ;(retry.props.onClick as () => void)()
    expect(fileCalls).toHaveLength(3)
    expect(fileCalls[2].params).toEqual({ source: 'own', name: 'beta.md' })
    fileCalls[2].deferred.resolve({ source: 'own', name: 'beta.md', content: 'Recovered', truncated: false, bytes: 9 })
    await vi.waitFor(() => expect(findAll(harness.view.render(), 'markdown')).toHaveLength(1))
    expect(findOne(harness.view.render(), 'markdown').props.text).toBe('Recovered')

    // Stale response: open A, back, open B, resolve A late → ignored.
    ;(findOne(harness.view.render(), 'detailHeader').props.onBack as () => void)()
    tree = harness.view.render()
    ;(rowByTitle(tree, 'ref.md').props.onClick as () => void)()
    const stale = fileCalls[3]
    ;(findOne(harness.view.render(), 'detailHeader').props.onBack as () => void)()
    ;(rowByTitle(harness.view.render(), 'who.md').props.onClick as () => void)()
    const fresh = fileCalls[4]
    stale.deferred.resolve({ source: 'claude', name: 'ref.md', content: 'STALE', truncated: false, bytes: 5 })
    await Promise.resolve()
    await Promise.resolve()
    tree = harness.view.render()
    expect(findAll(tree, 'markdown')).toHaveLength(0)
    expect(findOne(tree, 'skeleton').props.variant).toBe('detail')
    fresh.deferred.resolve({ source: 'own', name: 'who.md', content: 'FRESH', truncated: false, bytes: 5 })
    await vi.waitFor(() => expect(findAll(harness.view.render(), 'markdown')).toHaveLength(1))
    expect(findOne(harness.view.render(), 'markdown').props.text).toBe('FRESH')

    // Back while a file load is pending: its late response is ignored.
    ;(findOne(harness.view.render(), 'detailHeader').props.onBack as () => void)()
    tree = harness.view.render()
    ;(rowByTitle(tree, 'misc.md').props.onClick as () => void)()
    const abandoned = fileCalls[5]
    ;(findOne(harness.view.render(), 'detailHeader').props.onBack as () => void)()
    abandoned.deferred.resolve({ source: 'claude', name: 'misc.md', content: 'LATE', truncated: false, bytes: 4 })
    await Promise.resolve()
    await Promise.resolve()
    tree = harness.view.render()
    expect(tree.props.viewKey).toBe('list')
    expect(findAll(tree, 'detailHeader')).toHaveLength(0)
  })

  it('shows an error note with retry on an initial audit failure, and keeps stale data on refresh failure', async () => {
    const calls: Array<ReturnType<typeof deferred<unknown>>> = []
    const rpc = vi.fn((op: string) => {
      if (op !== 'audit') return Promise.reject(new Error('unexpected'))
      const next = deferred<unknown>()
      calls.push(next)
      return next.promise
    })
    const harness = mount({ rpc })
    calls[0].reject(new Error('boom'))
    await settle(harness.invalidate, 1)

    let tree = harness.view.render()
    expect(findOne(tree, 'header').props.count).toBeUndefined()
    expect(findAll(tree, 'skeleton')).toHaveLength(0)
    expect(findAll(tree, 'list')).toHaveLength(0)
    const errorNote = findOne(tree, 'note')
    expect(errorNote.props).toMatchObject({ tone: 'danger', icon: 'alert', text: 'Could not load the memory store. boom' })
    const retry = findOne(tree, 'button')
    expect(retry.props.label).toBe('Retry')
    ;(retry.props.onClick as () => void)()
    expect(calls).toHaveLength(2)
    calls[1].resolve(snapshot())
    await vi.waitFor(() => expect(findAll(harness.view.render(), 'list')).toHaveLength(1))
    tree = harness.view.render()
    expect(findAll(tree, 'note')).toHaveLength(0)
    expect(findOne(tree, 'header').props.count).toBe(5)

    // Refresh failure with an existing snapshot keeps the content and shows a retry note.
    ;(findOne(tree, 'iconButton').props.onClick as () => void)()
    expect(calls).toHaveLength(3)
    expect(findOne(harness.view.render(), 'iconButton').props.disabled).toBe(true)
    // While refreshing, the existing list stays visible.
    expect(findAll(harness.view.render(), 'list')).toHaveLength(1)
    calls[2].reject(new Error('network'))
    await vi.waitFor(() =>
      expect(
        findAll(harness.view.render(), 'note').some((note) =>
          String(note.props.text).includes('Could not load the memory store. network'),
        ),
      ).toBe(true),
    )
    tree = harness.view.render()
    expect(findAll(tree, 'list')).toHaveLength(1)
    expect(findOne(tree, 'note').props).toMatchObject({ tone: 'danger', text: 'Could not load the memory store. network' })
    ;(findOne(tree, 'button').props.onClick as () => void)()
    calls[3].resolve(snapshot({ files: [] }))
    await vi.waitFor(() => expect(findAll(harness.view.render(), 'emptyState')).toHaveLength(1))
    tree = harness.view.render()
    expect(findAll(tree, 'note')).toHaveLength(0)
    expect(findOne(tree, 'header').props.count).toBe(0)
  })

  it('renders the empty store view with the own path card', async () => {
    const harness = await readyView(snapshot({ index: null, files: [] }))
    const tree = harness.view.render()
    expect(findOne(tree, 'header').props).toMatchObject({ count: 0, subtitle: 'Learned long-term memory' })
    const empty = findOne(tree, 'emptyState')
    expect(empty.props).toMatchObject({
      icon: 'brain',
      title: 'No memories yet',
      description:
        'The assistant saves durable preferences, project conventions and references here during conversation, and recalls them in later sessions.',
    })
    expect(findAll(tree, 'list')).toHaveLength(0)
    expect(findAll(tree, 'searchField')).toHaveLength(0)
    expect(findAll(tree, 'chips')).toHaveLength(0)
    expect(findAll(tree, 'caption')).toHaveLength(0)
    const copyFields = findAll(tree, 'copyField')
    expect(copyFields).toHaveLength(1)
    expect(copyFields[0].props).toMatchObject({ label: 'This project', value: '/mem', copyable: true })
  })

  it('shows the missing-index meta when files exist but MEMORY.md is absent', async () => {
    const harness = await readyView(snapshot({ index: null }))
    const tree = harness.view.render()
    const head = findOne(tree, 'cardHead')
    expect(head.props.meta).toBe('MEMORY.md — missing')
    expect(findAll(head, 'badge')).toHaveLength(0)
  })

  it('localizes the tree through the live locale and translator services', async () => {
    const interpolate = (template: string, params?: Record<string, string | number>): string =>
      params
        ? template.replace(/\{([a-zA-Z0-9_.]+)\}/g, (match, name: string) =>
            params[name] === undefined ? match : String(params[name]),
          )
        : template
    let services: PluginPanelServices | undefined = {
      locale: 'zh',
      translate: (key, params) => {
        const template = (zhPluginPanels as Record<string, string>)[key]
        return template === undefined ? key : interpolate(template, params)
      },
    }
    const rpc = vi.fn((op: string) =>
      op === 'audit' ? Promise.resolve(snapshot()) : Promise.reject(new Error('unexpected')),
    )
    const harness = mount({ rpc, services: () => services })
    await settle(harness.invalidate, 1)

    let tree = harness.view.render()
    expect(findOne(tree, 'header').props.title).toBe('记忆')
    const expectedAgo = new Intl.RelativeTimeFormat('zh', { numeric: 'auto' }).format(-2, 'hour')
    expect(findOne(tree, 'header').props.subtitle).toBe(`学到的长期记忆 · 更新于 ${expectedAgo}`)
    expect(findAll(tree, 'copyField').map((field) => field.props.label)).toEqual(['本项目', 'Claude Code · 只读'])
    expect(findAll(tree, 'group').map((group) => group.props.title)).toEqual(['项目', '反馈', '参考', '用户', '其他'])
    expect(findOne(tree, 'searchField').props.placeholder).toBe('搜索文件名或描述…')
    expect(findOne(tree, 'caption').props.text).toBe('只读视图 · 记忆由助手在对话中写入')

    // Live locale switch: switching services updates rendered copy without recreating the view.
    services = { locale: 'en', translate: () => undefined }
    tree = harness.view.render()
    expect(findOne(tree, 'header').props.title).toBe('Memory')
    expect(findOne(tree, 'caption').props.text).toBe(
      'Read-only view · Memories are written by the assistant in conversation',
    )
  })

  it('keeps every fallback key parity-tested against the pluginPanels dictionaries', () => {
    const en = enPluginPanels as Record<string, string>
    const zh = zhPluginPanels as Record<string, string>
    for (const [key, fallback] of Object.entries(MEMORY_COPY)) {
      expect(key).toMatch(/^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)+$/)
      expect(en[key], `en fallback for ${key}`).toBe(fallback)
      expect(typeof zh[key], `zh translation for ${key}`).toBe('string')
      expect(zh[key]).not.toBe('')
    }
  })

  it('strips YAML frontmatter only when a complete fence exists', () => {
    expect(stripFrontmatter('---\nname: x\n---\n# Title\n\nBody')).toBe('# Title\n\nBody')
    expect(stripFrontmatter('---\r\nname: x\r\n---\r\nBody')).toBe('Body')
    expect(stripFrontmatter('---\nname: x\n---\n\nBody')).toBe('Body')
    expect(stripFrontmatter('no frontmatter\nbody')).toBe('no frontmatter\nbody')
    expect(stripFrontmatter('---\nunterminated')).toBe('---\nunterminated')
    expect(stripFrontmatter('\uFEFF---\nname: x\n---\nBody')).toBe('Body')
  })

  it('renders the manifest-declared settings group and writes patches through the host', async () => {
    const audit = deferred<unknown>()
    const update = vi.fn(async () => {})
    const notify = vi.fn()
    const opts = {
      sessionSettings: {
        autoMemoryEnabled: true,
        autoMemoryDirectory: '/mem',
        autoDreamEnabled: true,
      },
      explicitSessionSettings: {},
      settingsEditable: true,
      updateSessionSettings: update,
    }
    const harness = mount({
      rpc: (op) => (op === 'audit' ? audit.promise : Promise.reject(new Error('unexpected'))),
      services: () => ({ notify }),
      ...opts,
    })
    audit.resolve(snapshot())
    await settle(harness.invalidate, 1)

    const tree = harness.view.render()
    const group = findOne(tree, 'settingsGroup')
    expect(group.props.title).toBe('Memory')
    expect(group.props.description).toContain('Per-session')
    const rows = findAll(tree, 'settingsRow')
    expect(rows.map((row) => row.props.title)).toEqual([
      'Auto-memory',
      'Memory directory',
      'Background memory consolidation',
    ])
    const switches = findAll(tree, 'switch')
    expect(switches).toHaveLength(2)
    expect(switches[0]!.props).toMatchObject({ checked: true, label: 'Auto-memory' })
    expect(findAll(tree, 'linkButton')).toHaveLength(0)

    ;(switches[0]!.props.onChange as (next: boolean) => void)(false)
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith('s1', { autoMemoryEnabled: false }),
    )

    const field = findOne(tree, 'textField')
    expect(field.props).toMatchObject({ value: '/mem', label: 'Memory directory' })
    ;(field.props.onCommit as (next: string) => void)('  /next/mem  ')
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith('s1', { autoMemoryDirectory: '/next/mem' }),
    )
    update.mockClear()
    ;(field.props.onCommit as (next: string) => void)('/mem')
    expect(update).not.toHaveBeenCalled()
    ;(field.props.onCommit as (next: string) => void)('   ')
    await vi.waitFor(() => expect(update).toHaveBeenCalledWith('s1', { autoMemoryDirectory: null }))
    expect(notify).not.toHaveBeenCalled()
  })

  it('shows reset links for explicit values and disables controls when not editable', async () => {
    const update = vi.fn(async () => {})
    const harness = await (async () => {
      const h = mount({
        rpc: (op) => (op === 'audit' ? Promise.resolve(snapshot()) : Promise.reject(new Error('unexpected'))),
        sessionSettings: { autoMemoryEnabled: false, autoMemoryDirectory: '/custom', autoDreamEnabled: true },
        explicitSessionSettings: { autoMemoryDirectory: '/custom', autoMemoryEnabled: false },
        settingsEditable: false,
        updateSessionSettings: update,
      })
      await settle(h.invalidate, 1)
      return h
    })()
    const tree = harness.view.render()
    const reset = findAll(tree, 'linkButton')
    expect(reset).toHaveLength(2)
    expect(reset[0]!.props).toMatchObject({ label: 'Reset (use default)', disabled: true })
    expect(findAll(tree, 'switch').every((node) => node.props.disabled === true)).toBe(true)
    expect(findOne(tree, 'textField').props.disabled).toBe(true)
    const hints = findAll(tree, 'settingsRow').map((row) => JSON.stringify(row.props.hint))
    expect(hints.join(' ')).toContain('Resume the session to change these settings.')

    ;(reset[1]!.props.onClick as () => void)()
    expect(update).not.toHaveBeenCalled()
  })

  it('hides the settings group without host sessionSettings and toasts a failed write', async () => {
    const audit = deferred<unknown>()
    const notify = vi.fn()
    const harness = mount({
      rpc: (op) => (op === 'audit' ? audit.promise : Promise.reject(new Error('unexpected'))),
      services: () => ({ notify }),
    })
    audit.resolve(snapshot())
    await settle(harness.invalidate, 1)
    const tree = harness.view.render()
    expect(findAll(tree, 'settingsGroup')).toHaveLength(0)

    const failing = mount({
      rpc: (op) => (op === 'audit' ? Promise.resolve(snapshot()) : Promise.reject(new Error('unexpected'))),
      services: () => ({ notify }),
      sessionSettings: { autoMemoryEnabled: true, autoDreamEnabled: true },
      explicitSessionSettings: {},
      settingsEditable: true,
      updateSessionSettings: async () => {
        throw new Error('bad path')
      },
    })
    await settle(failing.invalidate, 1)
    const failingTree = failing.view.render()
    const toggle = findAll(failingTree, 'switch')[0]!
    ;(toggle.props.onChange as (next: boolean) => void)(false)
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith('error', 'Could not update memory settings. bad path'),
    )
  })

  it('does not call invalidate after teardown', async () => {
    const audit = deferred<unknown>()
    const rpc = vi.fn((op: string) => (op === 'audit' ? audit.promise : Promise.reject(new Error('unexpected'))))
    const harness = mount({ rpc })
    const callsBefore = harness.invalidate.mock.calls.length
    harness.view.dispose?.()
    audit.resolve(snapshot())
    await Promise.resolve()
    await Promise.resolve()
    expect(harness.invalidate.mock.calls.length).toBe(callsBefore)
  })

  it('contains no DOM construction, inline style, or SVG in the client source', () => {
    const source = readFileSync(resolve(process.cwd(), 'plugins/memory/src/client.ts'), 'utf8')
    expect(source).not.toMatch(/document\.|createElement|replaceChildren|innerHTML|outerHTML|insertAdjacentHTML|createElementNS/)
    expect(source).not.toMatch(/\bclassName\s*=|\bclassList\b|\bstyle\s*=/)
    expect(source).not.toMatch(/<svg|<style\b/)
  })
})
