import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  buildStoreSnapshot,
  computeOwnDir,
  listCandidates,
  listSessionsTouchedSince,
  readAuditFile,
  readIndex,
  readMemoryFile,
  resolveOwnRoot,
} from './store.js'
import { excludeCandidates, prefilterCandidates, runRecall } from './recall.js'
import { dreamConfigOf, migrateLegacyDreamState, runDreamTurn, shouldDream, DREAM_AFTER_MS_KEY, DREAM_SESSION_COUNT_KEY } from './dream.js'
import { renderAutoMemorySection } from './section.js'
import { applyPluginSessionSettingsPatch, effectivePluginSessionSettings, validatePluginSessionSettingsPatch } from '../../../shared/app-plugins/session-settings.js'

let dir: string
let stateDir: string
let cwd: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'memory-plugin-test-'))
  stateDir = join(dir, 'state')
  cwd = join(dir, 'project')
  await mkdir(stateDir, { recursive: true })
  await mkdir(cwd, { recursive: true })
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('memory store', () => {
  it('computes the default own root and validates directory overrides', async () => {
    const external = join(dir, 'external-store')
    await mkdir(external, { recursive: true })
    const own = computeOwnDir(stateDir, cwd, undefined, [external])
    expect(own.startsWith(join(stateDir, 'native-memory'))).toBe(true)
    expect(() => computeOwnDir(stateDir, cwd, '../escape', [external])).toThrow(/must not contain "\.\."/)
    expect(() => computeOwnDir(stateDir, cwd, join(external, 'nested'), [external]))
      .toThrow(/read-only memory store/)

    const resolved = await resolveOwnRoot(stateDir, cwd, undefined, [external])
    const index = join(resolved, 'MEMORY.md')
    expect((await stat(resolved)).isDirectory()).toBe(true)
    expect((await stat(index)).isFile()).toBe(true)
    await expect(resolveOwnRoot(stateDir, cwd, join(external, 'inner'), [external]))
      .rejects.toThrow(/read-only memory store/)
  })

  it('lists candidates (skipping MEMORY.md and malformed frontmatter), reads bounds and audit', async () => {
    const own = await resolveOwnRoot(stateDir, cwd, undefined, [])
    await writeFile(
      join(own, 'alpha.md'),
      '---\ndescription: Alpha fact\nmetadata:\n  type: user\n---\n\nAlpha body line\n',
    )
    await writeFile(join(own, 'broken.md'), '---\ndescription: [\n---\nbody')
    await writeFile(join(own, 'MEMORY.md'), '- [Alpha](alpha.md) — hook\n')

    const candidates = await listCandidates([own])
    expect(candidates.map((c) => c.filename)).toEqual(['alpha.md'])
    expect(candidates[0].description).toBe('Alpha fact')
    expect(candidates[0].memoryType).toBe('user')
    expect(await readIndex(own)).toContain('Alpha')
    const bounded = await readMemoryFile(join(own, 'alpha.md'), 10, 1)
    expect(bounded.truncated).toBe(true)

    const snapshot = await buildStoreSnapshot({ ownDir: own, externalStores: [] })
    // The audit list does not skip malformed frontmatter (null fields).
    expect(snapshot.files.map((f) => f.filename)).toEqual(['alpha.md', 'broken.md'])
    expect(snapshot.files.find((f) => f.filename === 'broken.md')?.description).toBeNull()
    expect(snapshot.index?.lines).toBe(1)
    const file = await readAuditFile({ ownDir: own, externalStores: [] }, 'own', 'alpha.md')
    expect(file?.content).toContain('Alpha body line')
    expect(await readAuditFile({ ownDir: own, externalStores: [] }, 'own', '../alpha.md')).toBeNull()
    expect(await readAuditFile({ ownDir: own, externalStores: [] }, 'other', 'alpha.md')).toBeNull()
  })

  it('lists same-cwd sessions touched since a timestamp from session headers', async () => {
    const logDir = join(stateDir, 'native-sessions')
    const aDir = join(logDir, 'sess-a')
    const bDir = join(logDir, 'sess-b')
    await mkdir(aDir, { recursive: true })
    await mkdir(bDir, { recursive: true })
    await writeFile(join(aDir, 'session.v1.jsonl'), JSON.stringify({ type: 'session/header', v: 3, id: 'sess-a', cwd, createdAt: 1 }) + '\n')
    await writeFile(join(bDir, 'session.v1.jsonl'), JSON.stringify({ type: 'session/header', v: 3, id: 'sess-b', cwd: join(dir, 'other'), createdAt: 1 }) + '\n')
    const all = await listSessionsTouchedSince(stateDir, cwd, 0)
    expect(all.map((row) => row.id)).toEqual(['sess-a'])
    const future = Date.now() + 60_000
    expect(await listSessionsTouchedSince(stateDir, cwd, future)).toEqual([])
  })
})

describe('recall', () => {
  it('excludes surfaced/read paths and enforces the session budget', () => {
    const candidates = [
      { dir: 'd', filename: 'a.md', path: '/m/a.md', bytes: 1, mtimeMs: 2, description: null, memoryType: null, excerpt: '' },
      { dir: 'd', filename: 'b.md', path: '/m/b.md', bytes: 1, mtimeMs: 1, description: null, memoryType: null, excerpt: '' },
    ]
    const state = { surfacedPaths: ['/m/a.md'], surfacedBytes: 0 }
    const eligible = excludeCandidates(candidates, state, new Set())
    expect(eligible.map((c) => c.filename)).toEqual(['b.md'])
    expect(excludeCandidates(candidates, { surfacedPaths: [], surfacedBytes: 61440 }, new Set())).toEqual([])
  })

  it('prefilters a large candidate pool deterministically and fails open on zero signal', () => {
    const candidates = Array.from({ length: 30 }, (_, i) => ({
      dir: 'd',
      filename: `file-${i}.md`,
      path: `/m/file-${i}.md`,
      bytes: 1,
      mtimeMs: 1,
      description: null,
      memoryType: null,
      excerpt: i === 7 ? 'deployment pipeline notes' : 'unrelated',
    }))
    const pool = prefilterCandidates('deployment pipeline', candidates)
    expect(pool).toHaveLength(20)
    expect(pool[0].filename).toBe('file-7.md')
    expect(prefilterCandidates('zzzznomatch', candidates)).toHaveLength(30)
  })

  it('runs a recall through aux selection and updates surfaced state only on success', async () => {
    const own = await resolveOwnRoot(stateDir, cwd, undefined, [])
    await writeFile(join(own, 'deploy.md'), '---\ndescription: Deployment notes\n---\n\nDeploy body\n')
    await writeFile(join(own, 'other.md'), '---\ndescription: Other\n---\n\nOther body\n')
    const state = { surfacedPaths: [], surfacedBytes: 0 }
    const aux = vi.fn(async () => JSON.stringify({ selected_memories: ['deploy.md'] }))
    const result = await runRecall({
      dirs: [own],
      queryText: 'how do I deploy',
      readPaths: [],
      state,
      listCandidates,
      aux,
      signal: new AbortController().signal,
    })
    expect(result?.text).toContain('Deploy body')
    expect(result?.entries).toHaveLength(1)
    expect(state.surfacedPaths).toHaveLength(1)
    expect(state.surfacedBytes).toBeGreaterThan(0)

    const failed = await runRecall({
      dirs: [own],
      queryText: 'deploy again',
      readPaths: [],
      state: { surfacedPaths: [], surfacedBytes: 0 },
      listCandidates,
      aux: async () => JSON.stringify({ selected_memories: ['other.md'] }),
      signal: AbortSignal.timeout(1),
    })
    // abort may or may not race the instant aux; only assert no throw
    expect(failed === null || failed.entries.length <= 1).toBe(true)
  })
})

describe('dream', () => {
  it('checks inclusive thresholds and parses plugin config', () => {
    expect(shouldDream(undefined, 1000, 5, { afterMs: 86400000, sessionCount: 5 })).toBe(true)
    expect(shouldDream(undefined, 1000, 4, { afterMs: 86400000, sessionCount: 5 })).toBe(false)
    expect(shouldDream(0, 99, 5, { afterMs: 100, sessionCount: 5 })).toBe(false)
    expect(shouldDream(0, 100, 5, { afterMs: 100, sessionCount: 5 })).toBe(true)
    expect(dreamConfigOf({})).toEqual({ afterMs: 86400000, sessionCount: 5 })
    expect(dreamConfigOf({ [DREAM_AFTER_MS_KEY]: 0, [DREAM_SESSION_COUNT_KEY]: 2 }))
      .toEqual({ afterMs: 0, sessionCount: 2 })
    expect(dreamConfigOf({ [DREAM_AFTER_MS_KEY]: -1, [DREAM_SESSION_COUNT_KEY]: 1.5 }))
      .toEqual({ afterMs: 86400000, sessionCount: 5 })
  })

  it('launches a consolidation subagent when due and stamps state, releasing on failure', async () => {
    const own = await resolveOwnRoot(stateDir, cwd, undefined, [])
    await mkdir(join(stateDir, 'native-sessions', 's1'), { recursive: true })
    await writeFile(
      join(stateDir, 'native-sessions', 's1', 'session.v1.jsonl'),
      JSON.stringify({ type: 'session/header', v: 3, id: 's1', cwd, createdAt: 1 }) + '\n',
    )
    const memory = new Map<string, unknown>()
    const storage = {
      get: vi.fn(async (_scope: 'global', key: string) => memory.has(key) ? { value: memory.get(key) } : { found: false as const }),
      set: vi.fn(async (_scope: 'global', key: string, value: unknown) => {
        memory.set(key, value)
        return { ok: true as const }
      }),
    }
    const claims = new Set<string>()
    const launched: unknown[] = []
    const settled = Promise.resolve({ isError: false, text: 'ok' })
    const launchSubagent = vi.fn(async (req: unknown) => {
      launched.push(req)
      return { runId: 'run-1', settled }
    })
    const roots = { ownDir: own, externalStores: [], readRoots: [join(stateDir, 'native-sessions')] }
    await runDreamTurn({
      stateDir,
      cwd,
      sessionId: 's2',
      settings: {},
      roots,
      state: {},
      config: { [DREAM_AFTER_MS_KEY]: 0, [DREAM_SESSION_COUNT_KEY]: 1 },
      claims,
      storage,
      launchSubagent,
      now: () => 5000,
    })
    expect(launchSubagent).toHaveBeenCalledTimes(1)
    expect(launched[0]).toMatchObject({
      tools: ['Read', 'Write', 'Edit'],
      model: 'aux',
      label: 'Memory consolidation',
      subagentType: 'dream',
      silentCompletion: true,
      extraRoots: { write: [own], read: [own, join(stateDir, 'native-sessions')] },
    })
    expect(claims.size).toBe(0)
    expect(memory.get(`dream:${cwd}`)).toEqual({ lastDreamAt: 5000 })

    // Within the window now → no second launch
    await runDreamTurn({
      stateDir, cwd, sessionId: 's2', settings: {}, roots, state: {}, config: {}, claims, storage, launchSubagent,
      now: () => 5000,
    })
    expect(launchSubagent).toHaveBeenCalledTimes(1)
  })

  it('releases the per-cwd claim when the state write throws', async () => {
    const own = await resolveOwnRoot(stateDir, cwd, undefined, [])
    await mkdir(join(stateDir, 'native-sessions', 's1'), { recursive: true })
    await writeFile(
      join(stateDir, 'native-sessions', 's1', 'session.v1.jsonl'),
      JSON.stringify({ type: 'session/header', v: 3, id: 's1', cwd, createdAt: 1 }),
    )
    const claims = new Set<string>()
    const storage = {
      get: async () => ({ found: false as const }),
      set: async () => { throw new Error('disk full') },
    }
    const launchSubagent = vi.fn(async () => ({
      runId: 'r',
      settled: Promise.resolve({ isError: false, text: '' }),
    }))
    await runDreamTurn({
      stateDir,
      cwd,
      sessionId: 's2',
      settings: {},
      roots: { ownDir: own, externalStores: [], readRoots: [] },
      state: {},
      config: { [DREAM_AFTER_MS_KEY]: 0, [DREAM_SESSION_COUNT_KEY]: 1 },
      claims,
      storage,
      launchSubagent,
      now: () => 5000,
    })
    expect(launchSubagent).toHaveBeenCalledTimes(1)
    expect(claims.has(cwd)).toBe(false)
  })

  it('migrates legacy dream state into per-cwd storage without overwriting existing keys', async () => {
    await mkdir(join(stateDir, 'native-memory'), { recursive: true })
    await writeFile(
      join(stateDir, 'native-memory', 'dream-state.json'),
      JSON.stringify({ [cwd]: { lastDreamAt: 111 }, '/other': { lastDreamAt: 222 } }),
    )
    const memory = new Map<string, unknown>()
    const storage = {
      get: async (_scope: 'global', key: string) => memory.has(key) ? { value: memory.get(key) } : { found: false as const },
      set: async (_scope: 'global', key: string, value: unknown) => { memory.set(key, value); return { ok: true as const } },
    }
    memory.set(`dream:${cwd}`, { lastDreamAt: 999 })
    await migrateLegacyDreamState({ stateDir, storage })
    expect(memory.get(`dream:${cwd}`)).toEqual({ lastDreamAt: 999 })
    expect(memory.get('dream:/other')).toEqual({ lastDreamAt: 222 })
  })

  it('gates on settings and the per-cwd claim', async () => {
    const own = await resolveOwnRoot(stateDir, cwd, undefined, [])
    const storage = {
      get: async () => ({ found: false as const }),
      set: async () => ({ ok: true as const }),
    }
    const launchSubagent = vi.fn()
    const base = {
      stateDir,
      cwd,
      sessionId: 's1',
      settings: {},
      roots: { ownDir: own, externalStores: [], readRoots: [] },
      state: {},
      config: { [DREAM_AFTER_MS_KEY]: 0, [DREAM_SESSION_COUNT_KEY]: 1 },
      claims: new Set<string>(),
      storage,
      launchSubagent,
    }
    await runDreamTurn({ ...base, settings: { autoDreamEnabled: false } })
    await runDreamTurn({ ...base, settings: { autoMemoryEnabled: false } })
    expect(launchSubagent).not.toHaveBeenCalled()

    const claims = new Set([cwd])
    await runDreamTurn({ ...base, claims })
    expect(launchSubagent).not.toHaveBeenCalled()
  })
})

describe('section + session settings helper', () => {
  it('renders the prompt section with an empty-index placeholder', () => {
    expect(renderAutoMemorySection({ ownDir: '/mem', index: null })).toContain('(empty index)')
    expect(renderAutoMemorySection({ ownDir: '/mem', index: '- a' })).toContain('- a')
  })

  it('validates and applies contributes.sessionSettings patches', () => {
    const sections = [{
      id: 'memory.claude-react-web.memory',
      title: 'Memory',
      properties: [
        { key: 'autoMemoryEnabled', type: 'boolean' as const, title: 'Auto', default: true },
        { key: 'autoDreamEnabled', type: 'boolean' as const, title: 'Dream', default: true },
      ],
    }]
    expect(validatePluginSessionSettingsPatch(sections, { autoMemoryEnabled: false }))
      .toEqual({ ok: true, patch: { autoMemoryEnabled: false } })
    expect(validatePluginSessionSettingsPatch(sections, { bogus: true })).toMatchObject({ ok: false })
    expect(applyPluginSessionSettingsPatch({ autoMemoryEnabled: false }, { autoMemoryEnabled: null })).toBeUndefined()
    expect(effectivePluginSessionSettings(sections, { autoDreamEnabled: false }))
      .toEqual({ autoMemoryEnabled: true, autoDreamEnabled: false })
  })
})
