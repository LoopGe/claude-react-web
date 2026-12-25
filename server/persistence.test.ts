import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { SessionStore, coercePluginSettings, type SessionMeta } from './persistence.js'
import { tempDir } from './__test-utils__/index.js'

function makeMeta(id: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    createdAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    messageCount: 0,
    terminated: false,
    ...overrides,
  }
}

describe('SessionStore', () => {
  let dir: string

  beforeEach(() => {
    dir = tempDir('store')
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('returns empty list when file does not exist', async () => {
    const store = new SessionStore({ stateDir: dir })
    expect(await store.load()).toEqual([])
    expect(store.list()).toEqual([])
  })

  it('a legacy provider-less meta remaps to native at load (Phase 4)', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('no-provider'))
    await store.flush()
    const reloaded = new SessionStore({ stateDir: dir })
    const metas = await reloaded.load()
    // Provider-less metas predate native; the claude provider is gone, so
    // they resolve to native. adopt-on-resume keys on the disk fact (the CLI
    // transcript), not the meta name — the remap never strands a transcript.
    expect(metas.find((m) => m.id === 'no-provider')?.provider).toBe('native')
  })

  it('a stored claude meta remaps to native at load; other providers pass through', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert({ ...makeMeta('legacy-claude'), provider: 'claude' })
    store.upsert({ ...makeMeta('explicit-native'), provider: 'native' })
    await store.flush()
    const reloaded = new SessionStore({ stateDir: dir })
    const metas = await reloaded.load()
    expect(metas.find((m) => m.id === 'legacy-claude')?.provider).toBe('native')
    expect(metas.find((m) => m.id === 'explicit-native')?.provider).toBe('native')
  })

  it('ignores a legacy persisted sandbox key (the vertical is removed)', async () => {
    // Write the old key straight to disk: coerceMeta no longer reads it, so a
    // pre-removal meta loads without resurrecting a sandbox intent that native
    // could not honor (it used to 501 every resume/fork).
    const path = join(dir, 'sessions.json')
    writeFileSync(path, JSON.stringify([{ ...makeMeta('legacy'), provider: 'claude', sandbox: { enabled: true } }]))
    const store = new SessionStore({ stateDir: dir })
    const metas = await store.load()
    const m = metas.find((x) => x.id === 'legacy')
    expect(m?.provider).toBe('native')
    expect((m as unknown as Record<string, unknown>).sandbox).toBeUndefined()
  })

  it('round-trips the pinned flag', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('pinned', { pinned: true }))
    await store.flush()
    const store2 = new SessionStore({ stateDir: dir })
    const loaded = await store2.load()
    expect(loaded.find((m) => m.id === 'pinned')?.pinned).toBe(true)
  })

  it('is tolerant to a corrupt JSON file', async () => {
    writeFileSync(join(dir, 'sessions.json'), '{not json')
    const store = new SessionStore({ stateDir: dir })
    // Should not throw; treats corruption as empty state.
    expect(await store.load()).toEqual([])
  })

  it('ignores non-array top-level JSON', async () => {
    writeFileSync(join(dir, 'sessions.json'), '{"foo":"bar"}')
    const store = new SessionStore({ stateDir: dir })
    expect(await store.load()).toEqual([])
  })

  it('round-trips additional directories as normalized absolute paths', async () => {
    writeFileSync(join(dir, 'sessions.json'), JSON.stringify([{
      id: 'add-dirs', createdAt: 1, lastActivityAt: 1, cwd: '/work/app',
      additionalDirectories: ['../lib', '/opt/shared', '/opt/shared'],
      messageCount: 0, terminated: false,
    }]))
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded[0]?.additionalDirectories).toEqual([resolve('/work/lib'), resolve('/opt/shared')])
  })

  it('upsert + flush writes atomically and round-trips', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('a', { title: 'first' }))
    store.upsert(makeMeta('b', { title: 'second' }))
    await store.flush()

    const raw = readFileSync(join(dir, 'sessions.json'), 'utf8')
    const parsed = JSON.parse(raw) as SessionMeta[]
    expect(parsed).toHaveLength(2)
    expect(parsed.map((m) => m.id).sort()).toEqual(['a', 'b'])

    // A fresh store sees what we just wrote.
    const store2 = new SessionStore({ stateDir: dir })
    const loaded = await store2.load()
    expect(loaded).toHaveLength(2)
    expect(store2.get('a')?.title).toBe('first')
  })

  it('loads a legacy session carrying modelGroupId, preserving model and dropping the tag', async () => {
    writeFileSync(join(dir, 'sessions.json'), JSON.stringify([{
      id: 'legacy', createdAt: 1_700_000_000_000, lastActivityAt: 1_700_000_000_000,
      model: 'gw/main', modelGroupId: 'g1', messageCount: 0, terminated: false,
    }]))
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    const meta = store.get('legacy')
    expect(meta?.model).toBe('gw/main')
    expect((meta as Record<string, unknown> | undefined)?.modelGroupId).toBeUndefined()
  })

  it('remove() drops the entry from the next flush', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('a'))
    store.upsert(makeMeta('b'))
    await store.flush()
    store.remove('a')
    await store.flush()

    const store2 = new SessionStore({ stateDir: dir })
    const loaded = await store2.load()
    expect(loaded.map((m) => m.id)).toEqual(['b'])
  })

  it('merges entries written by another store sharing the state dir', async () => {
    const a = new SessionStore({ stateDir: dir })
    const b = new SessionStore({ stateDir: dir })
    await a.load()
    await b.load()
    a.upsert(makeMeta('a'))
    await a.flush()
    b.upsert(makeMeta('b'))
    await b.flush()

    const loaded = await new SessionStore({ stateDir: dir }).load()
    expect(loaded.map((m) => m.id).sort()).toEqual(['a', 'b'])
  })

  it('does not resurrect an entry the other store removed', async () => {
    const a = new SessionStore({ stateDir: dir })
    await a.load()
    a.upsert(makeMeta('a'))
    await a.flush()

    const b = new SessionStore({ stateDir: dir })
    await b.load()
    a.remove('a')
    await a.flush()
    b.upsert(makeMeta('b'))
    await b.flush()

    const loaded = await new SessionStore({ stateDir: dir }).load()
    expect(loaded.map((m) => m.id)).toEqual(['b'])
  })

  it('syncFromDisk adopts remote creates, updates and removals without writing', async () => {
    const a = new SessionStore({ stateDir: dir })
    const b = new SessionStore({ stateDir: dir })
    await a.load()
    await b.load()

    a.upsert(makeMeta('remote', { title: 'first', lastActivityAt: 100 }))
    await a.flush()
    expect(await b.syncFromDisk()).toMatchObject({
      created: [expect.objectContaining({ id: 'remote' })],
      updated: [],
      removed: [],
    })
    expect(b.get('remote')?.title).toBe('first')
    expect(await b.syncFromDisk()).toEqual({ created: [], updated: [], removed: [] })

    a.patch('remote', { title: 'renamed', lastActivityAt: 200 })
    await a.flush()
    const renamed = await b.syncFromDisk()
    expect(renamed.updated).toHaveLength(1)
    expect(renamed.updated[0].next.title).toBe('renamed')
    expect(b.get('remote')?.title).toBe('renamed')

    a.remove('remote')
    await a.flush()
    expect(await b.syncFromDisk()).toEqual({
      created: [],
      updated: [],
      removed: ['remote'],
    })
    expect(b.get('remote')).toBeUndefined()
  })

  it('syncFromDisk keeps a local pending upsert over a remote removal', async () => {
    const a = new SessionStore({ stateDir: dir })
    const b = new SessionStore({ stateDir: dir })
    await a.load()
    a.upsert(makeMeta('x', { title: 'shared', lastActivityAt: 100 }))
    await a.flush()
    await b.load()

    b.upsert(makeMeta('x', { title: 'local edit', lastActivityAt: 300 }))
    a.remove('x')
    await a.flush()

    // b is dirty, so the read-only sync deliberately does nothing.
    expect(await b.syncFromDisk()).toEqual({ created: [], updated: [], removed: [] })
    await b.flush()
    expect(b.get('x')?.title).toBe('local edit')
  })

  it('keeps the newer copy of an entry both stores know about', async () => {
    const a = new SessionStore({ stateDir: dir })
    await a.load()
    a.upsert(makeMeta('a', { title: 'old', lastActivityAt: 100 }))
    await a.flush()

    const b = new SessionStore({ stateDir: dir })
    await b.load()
    a.patch('a', { title: 'new', lastActivityAt: 200 })
    await a.flush()
    b.upsert(makeMeta('b'))
    await b.flush()

    const loaded = await new SessionStore({ stateDir: dir }).load()
    const merged = loaded.find((m) => m.id === 'a')
    expect(merged?.title).toBe('new')
    expect(merged?.lastActivityAt).toBe(200)
    expect(loaded.find((m) => m.id === 'b')).toBeDefined()
  })

  it('upsert debounces and coalesces rapid writes', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    // 100 upserts in a tight loop before any await — debounce should collapse
    // these into one disk write that carries the final state.
    for (let i = 0; i < 100; i++) {
      store.upsert(makeMeta(`id-${i % 5}`, { messageCount: i }))
    }
    await store.flush()

    const parsed = JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8')) as SessionMeta[]
    expect(parsed).toHaveLength(5)
    // The last write for id-0 was at i=95, so messageCount=95, etc.
    const byId = Object.fromEntries(parsed.map((m) => [m.id, m.messageCount]))
    expect(byId['id-0']).toBe(95)
    expect(byId['id-4']).toBe(99)
  })

  it('flush() with nothing dirty is a no-op', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    await store.flush()
    // No file should have been created since we never upserted.
    expect(() => readFileSync(join(dir, 'sessions.json'))).toThrow()
  })

  it('coerces missing optional fields on load', async () => {
    // Simulate an older format that lacks messageCount / terminated.
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([{ id: 'legacy', createdAt: 1, lastActivityAt: 2 }]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded).toHaveLength(1)
    expect(loaded[0]).toMatchObject({
      id: 'legacy',
      messageCount: 0,
      terminated: false,
    })
  })

  it('drops items without an id on load', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([{ id: 'ok' }, { title: 'no-id' }, null, 'string']),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded.map((m) => m.id)).toEqual(['ok'])
  })

  // ── gitStartSha persistence ─────────────────────────────────────
  it('preserves gitStartSha across upsert + reload', async () => {
    const sha = 'abcdef1234567890abcdef1234567890abcdef12'
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('a', { gitStartSha: sha }))
    await store.flush()

    const store2 = new SessionStore({ stateDir: dir })
    const loaded = await store2.load()
    expect(loaded).toHaveLength(1)
    expect(loaded[0].gitStartSha).toBe(sha)
  })

  // ── repoRoot persistence ─────────────────────────────────────
  it('preserves repoRoot across upsert + reload', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('a', { repoRoot: 'D:/codes/repo' }))
    await store.flush()

    const store2 = new SessionStore({ stateDir: dir })
    const loaded = await store2.load()
    expect(loaded).toHaveLength(1)
    expect(loaded[0].repoRoot).toBe('D:/codes/repo')
  })

  // ── enabledPlugins persistence ─────────────────────────────────
  it('round-trips enabledPlugins', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('a', { enabledPlugins: ['plugA@mp1', 'plugB@mp1'] }))
    await store.flush()

    const store2 = new SessionStore({ stateDir: dir })
    await store2.load()
    const reloaded = store2.get('a')
    expect(reloaded?.enabledPlugins).toEqual(['plugA@mp1', 'plugB@mp1'])
  })


  it('round-trips appToolsGit across upsert + reload', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('a', { appToolsGit: false }))
    await store.flush()

    const store2 = new SessionStore({ stateDir: dir })
    await store2.load()
    expect(store2.get('a')?.appToolsGit).toBe(false)
  })

  it('round-trips firstPartyTools across upsert + reload', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('a', { firstPartyTools: { 'git-tools': false } }))
    await store.flush()

    const store2 = new SessionStore({ stateDir: dir })
    await store2.load()
    expect(store2.get('a')?.firstPartyTools).toEqual({ 'git-tools': false })
  })

  it('round-trips taskBudget across upsert + reload', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('a', { taskBudget: { total: 64000 } }))
    await store.flush()

    const store2 = new SessionStore({ stateDir: dir })
    await store2.load()
    expect(store2.get('a')?.taskBudget).toEqual({ total: 64000 })
  })

  it('collapses a malformed persisted taskBudget to undefined on load', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('a', { taskBudget: { total: -5 } as unknown as { total: number } }))
    await store.flush()

    const store2 = new SessionStore({ stateDir: dir })
    await store2.load()
    expect(store2.get('a')?.taskBudget).toBeUndefined()
  })

  it('migrates a pre-rename apptools firstPartyTools key to git-tools on load', async () => {
    // Write the old key straight to disk so coerceMeta's migration is what
    // heals it — the rename must not silently re-enable a pin the user set.
    const path = join(dir, 'sessions.json')
    writeFileSync(path, JSON.stringify([makeMeta('a', { firstPartyTools: { apptools: false } })]))
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    expect(store.get('a')?.firstPartyTools).toEqual({ 'git-tools': false })
  })


  it('round-trips enabledPlugins absent as undefined', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('a')) // no enabledPlugins
    await store.flush()

    const store2 = new SessionStore({ stateDir: dir })
    await store2.load()
    const reloaded = store2.get('a')
    expect(reloaded?.enabledPlugins).toBeUndefined()
  })

  it('round-trips enabledPlugins empty array as [] (not undefined)', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('a', { enabledPlugins: [] }))
    await store.flush()

    const store2 = new SessionStore({ stateDir: dir })
    await store2.load()
    const reloaded = store2.get('a')
    // Empty array must survive the round-trip as [] — NOT collapsed to undefined.
    expect(reloaded?.enabledPlugins).toEqual([])
  })

  it('drops non-string entries from enabledPlugins during coerce', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        { id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, enabledPlugins: ['ok', 42, null] },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded).toHaveLength(1)
    // Non-string entries cause the whole array to be dropped (undefined).
    expect(loaded[0].enabledPlugins).toBeUndefined()
  })

  it('drops non-string gitStartSha during coerce', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        // gitStartSha is a number — invalid → silently dropped to undefined.
        { id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, gitStartSha: 42 },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded).toHaveLength(1)
    expect(loaded[0].gitStartSha).toBeUndefined()
  })

  it('drops non-string repoRoot during coerce', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        { id: 'b', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, repoRoot: 42 },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded).toHaveLength(1)
    expect(loaded[0].repoRoot).toBeUndefined()
  })

  it('migrates a legacy memory object into pluginSettings on load', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        {
          id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false,
          memory: { autoMemoryEnabled: true, autoMemoryDirectory: ' ~/mem ', autoDreamEnabled: false },
        },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect((loaded[0] as unknown as { memory?: unknown }).memory).toBeUndefined()
    expect(loaded[0].pluginSettings).toEqual({
      'memory.claude-react-web': { autoMemoryEnabled: true, autoMemoryDirectory: '~/mem', autoDreamEnabled: false },
    })
  })

  it('drops invalid legacy memory keys and empty directories during migration', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        {
          id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false,
          memory: { autoMemoryEnabled: 'yes', autoMemoryDirectory: '   ', autoDreamEnabled: true },
        },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded[0].pluginSettings).toEqual({
      'memory.claude-react-web': { autoDreamEnabled: true },
    })
  })

  it('keeps explicit pluginSettings values over migrated legacy memory keys', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        {
          id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false,
          memory: { autoMemoryEnabled: true, autoDreamEnabled: false },
          pluginSettings: { 'memory.claude-react-web': { autoMemoryEnabled: false } },
        },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded[0].pluginSettings).toEqual({
      'memory.claude-react-web': { autoMemoryEnabled: false, autoDreamEnabled: false },
    })
  })

  it('coerces an all-invalid / empty legacy memory object to no pluginSettings entry', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        { id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, memory: { autoMemoryEnabled: 1 } },
        { id: 'b', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, memory: {} },
        { id: 'c', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, memory: 'nope' },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded[0].pluginSettings).toBeUndefined()
    expect(loaded[1].pluginSettings).toBeUndefined()
    expect(loaded[2].pluginSettings).toBeUndefined()
  })

  // ── thinking (ThinkingSetting) persistence ──────────────────────
  it('round-trips a valid thinking setting', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('a', { thinking: { type: 'enabled', budgetTokens: 8192 } }))
    store.upsert(makeMeta('b', { thinking: { type: 'adaptive' } }))
    await store.flush()

    const store2 = new SessionStore({ stateDir: dir })
    await store2.load()
    expect(store2.get('a')?.thinking).toEqual({ type: 'enabled', budgetTokens: 8192 })
    expect(store2.get('b')?.thinking).toEqual({ type: 'adaptive' })
  })

  it('rounds fractional / non-integer budgets during coerce', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        { id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, thinking: { type: 'enabled', budgetTokens: 8191.6 } },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded[0].thinking).toEqual({ type: 'enabled', budgetTokens: 8192 })
  })

  it('drops malformed thinking values during coerce', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        { id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, thinking: { type: 'wild' } },
        { id: 'b', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, thinking: 'adaptive' },
        { id: 'c', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, thinking: { type: 'enabled', budgetTokens: -5 } },
        { id: 'd', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, thinking: null },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    for (const m of loaded) expect(m.thinking).toBeUndefined()
  })

  // ── profileId persistence ───────────────────────────────────────
  it('round-trips a string profileId', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    store.upsert(makeMeta('a', { profileId: 'profile-1' }))
    await store.flush()

    const store2 = new SessionStore({ stateDir: dir })
    const loaded = await store2.load()
    expect(loaded).toHaveLength(1)
    expect(loaded[0].profileId).toBe('profile-1')
    expect(store2.get('a')?.profileId).toBe('profile-1')
  })

  it('drops a non-string profileId during coerce', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        { id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, profileId: 42 },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded).toHaveLength(1)
    expect(loaded[0].profileId).toBeUndefined()
  })

  it('keeps absent profileId as undefined', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        { id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded).toHaveLength(1)
    expect(loaded[0].profileId).toBeUndefined()
  })

  // ── auto-compact window (spawn intent) persistence ────────
  it('round-trips a positive autoCompactWindow and drops stale autoCompactDefaultPending', async () => {
    // The window is a spawn intent again (folded into Options.settings on
    // every spawn); the old default-pin flag stays removed, so an older
    // sessions.json loads with only the window kept.
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        {
          id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false,
          autoCompactWindow: 180000, autoCompactDefaultPending: true,
        },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded[0].autoCompactWindow).toBe(180000)
    expect((loaded[0] as unknown as Record<string, unknown>).autoCompactDefaultPending).toBeUndefined()
  })

  it('drops malformed autoCompactWindow values during coerce', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        { id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, autoCompactWindow: 0 },
        { id: 'b', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, autoCompactWindow: -5000 },
        { id: 'c', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, autoCompactWindow: '180000' },
        { id: 'd', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, autoCompactWindow: null },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    for (const m of loaded) expect(m.autoCompactWindow).toBeUndefined()
  })

  // ── worktree (WorktreeInfo) persistence ─────────────────────────
  it('round-trips a valid worktree object', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    const wt: NonNullable<SessionMeta['worktree']> = {
      mainRepoPath: '/repo/main', branch: 'crw/abcd1234', baseSha: 'a'.repeat(40),
      path: '/state/worktrees/sess-a',
    }
    store.upsert(makeMeta('a', { worktree: wt }))
    await store.flush()

    const store2 = new SessionStore({ stateDir: dir })
    await store2.load()
    expect(store2.get('a')?.worktree).toEqual(wt)
  })

  it('drops malformed worktree shapes during coerce', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        { id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, worktree: { branch: 'crw/x', baseSha: 'sha' } },
        { id: 'b', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, worktree: { mainRepoPath: '/r', branch: 42, baseSha: 'sha' } },
        { id: 'c', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, worktree: 'crw/x' },
        { id: 'd', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, worktree: null },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    for (const m of loaded) expect(m.worktree).toBeUndefined()
  })

  it('strips unknown extra keys from a worktree object', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        {
          id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false,
          worktree: {
            mainRepoPath: '/repo/main', branch: 'crw/abcd1234', baseSha: 'a'.repeat(40),
            futureField: 'whatever',
          },
        },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    // Exactly the three known fields survive — no extras pass through.
    expect(loaded[0].worktree).toEqual({
      mainRepoPath: '/repo/main', branch: 'crw/abcd1234', baseSha: 'a'.repeat(40),
    })
    expect(Object.keys(loaded[0].worktree!)).toEqual(['mainRepoPath', 'branch', 'baseSha'])
  })

  // ── activeWorktree (provider-owned EnterWorktree state) persistence ──
  it('round-trips a valid activeWorktree object (branch null allowed)', async () => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    const wt: NonNullable<SessionMeta['activeWorktree']> = {
      name: 'cua-windows-helper',
      path: '/repo/.claude/worktrees/cua-windows-helper',
      branch: 'm1-app-auth',
    }
    const detached: NonNullable<SessionMeta['activeWorktree']> = {
      name: 'wt-detached',
      path: '/repo/.claude/worktrees/wt-detached',
      branch: null,
    }
    store.upsert(makeMeta('a', { activeWorktree: wt }))
    store.upsert(makeMeta('b', { activeWorktree: detached }))
    await store.flush()

    const store2 = new SessionStore({ stateDir: dir })
    await store2.load()
    expect(store2.get('a')?.activeWorktree).toEqual(wt)
    expect(store2.get('b')?.activeWorktree).toEqual(detached)
  })

  it('drops malformed activeWorktree shapes during coerce', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        { id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, activeWorktree: { path: '/p', branch: 'b' } },
        { id: 'b', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, activeWorktree: { name: 'n', path: '', branch: 'b' } },
        { id: 'c', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, activeWorktree: { name: 'n', path: '/p', branch: 42 } },
        { id: 'd', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, activeWorktree: 'worktree-x' },
        { id: 'e', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, activeWorktree: null },
        { id: 'f', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, activeWorktree: ['x'] },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    for (const m of loaded) expect(m.activeWorktree).toBeUndefined()
  })

  it('strips unknown extra keys from an activeWorktree object', async () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        {
          id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false,
          activeWorktree: { name: 'n', path: '/p', branch: 'b', enterMsgId: 'stale-client-field' },
        },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded[0].activeWorktree).toEqual({ name: 'n', path: '/p', branch: 'b' })
    expect(Object.keys(loaded[0].activeWorktree!)).toEqual(['name', 'path', 'branch'])
  })

  it('coerces pluginSettings: keeps boolean/string values, drops invalid entries and empty maps', async () => {
    expect(coercePluginSettings(null)).toBeUndefined()
    expect(coercePluginSettings({ 'a.plugin': { ok: true, dir: '~/m', bad: 3, ctrl: 'a\nb' } })).toEqual({
      'a.plugin': { ok: true, dir: '~/m' },
    })
    expect(coercePluginSettings({ 'a.plugin': {}, '': { ok: true }, 'b.plugin': 'nope' })).toBeUndefined()

    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([
        { id: 'a', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, pluginSettings: { 'a.plugin': { ok: true } } },
      ]),
    )
    const store = new SessionStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded[0].pluginSettings).toEqual({ 'a.plugin': { ok: true } })
  })
})
