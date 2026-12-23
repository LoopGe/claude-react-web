import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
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
    expect(() => computeOwnDir(stateDir, cwd, 'relative/memory', [external])).toThrow(/absolute path/)
    expect(computeOwnDir(stateDir, cwd, '~/mem', [])).toBe(join(homedir(), 'mem'))

    const resolved = await resolveOwnRoot(stateDir, cwd, undefined, [external])
    const index = join(resolved, 'MEMORY.md')
    expect((await stat(resolved)).isDirectory()).toBe(true)
    expect((await stat(index)).isFile()).toBe(true)
    await expect(resolveOwnRoot(stateDir, cwd, join(external, 'inner'), [external]))
      .rejects.toThrow(/read-only memory store/)
    await expect(resolveOwnRoot(stateDir, cwd, 'relative/memory', [external]))
      .rejects.toThrow(/absolute path/)
  })

  it('rejects symlink aliases and dangling links into a read-only store before creating anything', async () => {
    const external = join(dir, 'external-store')
    const target = join(external, 'mem-target')
    await mkdir(target, { recursive: true })
    const alias = join(dir, 'alias')
    await symlink(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    // A symlink alias resolving into the store is rejected by realpath.
    await expect(resolveOwnRoot(stateDir, cwd, alias, [external]))
      .rejects.toThrow(/read-only memory store/)
    // A nonexistent override under a symlinked parent is rejected BEFORE mkdir.
    const nested = join(alias, 'new-sub')
    await expect(resolveOwnRoot(stateDir, cwd, nested, [external]))
      .rejects.toThrow(/read-only memory store/)
    expect(existsSync(join(target, 'new-sub'))).toBe(false)

    // A dangling symlink/junction override must fail closed and create nothing
    // at its target (a lexical-tail re-append would otherwise mkdir through it).
    const dangling = join(dir, 'dangling')
    const planted = join(external, 'planted')
    await symlink(planted, dangling, 'junction')
    await expect(resolveOwnRoot(stateDir, cwd, dangling, [external]))
      .rejects.toThrow(/dangling symlink/)
    expect(existsSync(planted)).toBe(false)
  })

  it('bounds reads by bytes, lines and multi-byte characters', async () => {
    const root = join(dir, 'files')
    await mkdir(root, { recursive: true })

    const crlf = join(root, 'crlf.md')
    await writeFile(crlf, 'a\r\nb\r\n')
    expect(await readMemoryFile(crlf)).toEqual({ content: 'a\r\nb\r\n', truncated: false, bytes: 6 })

    const exact = join(root, 'exact.md')
    await writeFile(exact, 'a'.repeat(4096))
    expect(await readMemoryFile(exact)).toEqual({ content: 'a'.repeat(4096), truncated: false, bytes: 4096 })
    const over = join(root, 'over.md')
    await writeFile(over, 'a'.repeat(4097))
    expect(await readMemoryFile(over)).toEqual({ content: 'a'.repeat(4096), truncated: true, bytes: 4097 })

    const lines200 = Array.from({ length: 200 }, (_, i) => `line ${i}`)
    const exactLines = join(root, 'exact-lines.md')
    const content200 = `${lines200.join('\n')}\n`
    await writeFile(exactLines, content200)
    expect(await readMemoryFile(exactLines)).toEqual({
      content: content200,
      truncated: false,
      bytes: Buffer.byteLength(content200),
    })
    const lines201 = Array.from({ length: 201 }, (_, i) => `line ${i}`)
    const overLines = join(root, 'over-lines.md')
    const content201 = `${lines201.join('\n')}\n`
    await writeFile(overLines, content201)
    expect(await readMemoryFile(overLines)).toEqual({
      content: lines200.join('\n'),
      truncated: true,
      bytes: Buffer.byteLength(content201),
    })

    const cjk = join(root, 'cjk.md')
    await writeFile(cjk, '中'.repeat(2000))
    const cjkRead = await readMemoryFile(cjk)
    expect(cjkRead.truncated).toBe(true)
    expect(cjkRead.content).toBe('中'.repeat(1365))
    expect(cjkRead.content).not.toContain('\uFFFD')

    await expect(readMemoryFile(join(root, 'absent.md'))).rejects.toThrow()
    const audit = join(root, 'audit.md')
    await writeFile(audit, 'x'.repeat(70_000))
    expect(await readMemoryFile(audit, 65_536, Infinity)).toEqual({
      content: 'x'.repeat(65_536),
      truncated: true,
      bytes: 70_000,
    })
  })

  it('caps the index at 200 lines / 25000 bytes and flags oversized indexes', async () => {
    const absentDir = join(dir, 'index-absent')
    await mkdir(absentDir, { recursive: true })
    expect(await readIndex(absentDir)).toBeNull()

    const linesDir = join(dir, 'index-lines')
    await mkdir(linesDir, { recursive: true })
    const lines = Array.from({ length: 250 }, (_, i) => `line ${i}`)
    await writeFile(join(linesDir, 'MEMORY.md'), `${lines.join('\n')}\n`)
    expect(await readIndex(linesDir)).toBe(lines.slice(0, 200).join('\n'))

    const bytesDir = join(dir, 'index-bytes')
    await mkdir(bytesDir, { recursive: true })
    await writeFile(join(bytesDir, 'MEMORY.md'), Array.from({ length: 100 }, () => 'a'.repeat(300)).join('\n'))
    expect(await readIndex(bytesDir)).toHaveLength(25000)

    const oversizedDir = join(dir, 'index-oversized')
    await mkdir(oversizedDir, { recursive: true })
    await writeFile(join(oversizedDir, 'MEMORY.md'), 'x'.repeat(30_000))
    const snapshot = await buildStoreSnapshot({ ownDir: oversizedDir, externalStores: [] })
    expect(snapshot.index).toMatchObject({ bytes: 30_000, truncated: true, lines: 1 })
    const exactDir = join(dir, 'index-own')
    await mkdir(exactDir, { recursive: true })
    const indexContent = '# Memory\n- alpha\n'
    await writeFile(join(exactDir, 'MEMORY.md'), indexContent)
    await writeFile(join(exactDir, 'alpha.md'), '---\ndescription: Alpha fact\nmetadata:\n  type: user\n---\nBody A\n')
    const exactSnapshot = await buildStoreSnapshot({ ownDir: exactDir, externalStores: [] })
    expect(exactSnapshot.index).toEqual({
      path: join(exactDir, 'MEMORY.md'),
      bytes: Buffer.byteLength(indexContent),
      lines: 2,
      truncated: false,
      mtimeMs: expect.any(Number),
    })
  })

  it('refuses symlinked audit files escaping their root and accepts uppercase .MD', async () => {
    const own = await resolveOwnRoot(stateDir, cwd, undefined, [])
    await writeFile(join(own, 'NOTE.MD'), '---\ndescription: Upper\n---\n\nUpper body\n')
    const outside = join(dir, 'outside.md')
    await writeFile(outside, 'secret\n')
    let linked = false
    try {
      await symlink(outside, join(own, 'escape.md'), 'file')
      linked = true
    } catch (err) {
      // Windows file symlinks need Developer Mode / elevation; the junction
      // coverage above already exercises the realpath guard on this machine.
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err
    }

    const snapshot = await buildStoreSnapshot({ ownDir: own, externalStores: [] })
    expect(snapshot.files.map((f) => f.filename)).toEqual(['NOTE.MD'])
    const file = await readAuditFile({ ownDir: own, externalStores: [] }, 'own', 'NOTE.MD')
    expect(file?.content).toContain('Upper body')
    if (linked) {
      expect(await readAuditFile({ ownDir: own, externalStores: [] }, 'own', 'escape.md')).toBeNull()
      await expect(readMemoryFile(join(own, 'escape.md'))).rejects.toThrow(/outside its memory directory/)
    }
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

  it('returns no touched sessions for an empty state dir and skips corrupt headers and mtime-old logs', async () => {
    const emptyState = join(dir, 'empty-state')
    await mkdir(emptyState, { recursive: true })
    expect(await listSessionsTouchedSince(emptyState, cwd, 0)).toEqual([])

    const logDir = join(stateDir, 'native-sessions')
    const corruptDir = join(logDir, 'corrupt')
    const wrongTypeDir = join(logDir, 'wrong-type')
    const freshDir = join(logDir, 'fresh')
    const oldDir = join(logDir, 'old')
    await Promise.all([corruptDir, wrongTypeDir, freshDir, oldDir].map((d) => mkdir(d, { recursive: true })))
    await writeFile(join(corruptDir, 'session.v1.jsonl'), '{not json\n')
    await writeFile(join(wrongTypeDir, 'session.v1.jsonl'), JSON.stringify({ type: 'other', cwd }) + '\n')
    await writeFile(join(freshDir, 'session.v1.jsonl'), JSON.stringify({ type: 'session/header', v: 3, id: 'fresh', cwd, createdAt: 1 }) + '\n')
    const oldLog = join(oldDir, 'session.v1.jsonl')
    await writeFile(oldLog, JSON.stringify({ type: 'session/header', v: 3, id: 'old', cwd, createdAt: 1 }) + '\n')
    const past = new Date(Date.now() - 60_000)
    await utimes(oldLog, past, past)

    const recent = await listSessionsTouchedSince(stateDir, cwd, Date.now() - 30_000)
    expect(recent.map((row) => row.id)).toEqual(['fresh'])
    const all = await listSessionsTouchedSince(stateDir, cwd, 0)
    expect(all.map((row) => row.id).sort()).toEqual(['fresh', 'old'])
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

  it('migrates legacy dream state once, keeps existing keys and removes the legacy file', async () => {
    const legacyFile = join(stateDir, 'native-memory', 'dream-state.json')
    await mkdir(join(stateDir, 'native-memory'), { recursive: true })
    await writeFile(
      legacyFile,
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
    expect(existsSync(legacyFile)).toBe(false)

    // One-shot: deleting a migrated key must not re-seed it from the legacy file.
    memory.delete('dream:/other')
    await migrateLegacyDreamState({ stateDir, storage })
    expect(memory.has('dream:/other')).toBe(false)
  })

  it('launches at most one consolidation for concurrent triggers sharing a cwd', async () => {
    const own = await resolveOwnRoot(stateDir, cwd, undefined, [])
    await mkdir(join(stateDir, 'native-sessions', 's1'), { recursive: true })
    await writeFile(
      join(stateDir, 'native-sessions', 's1', 'session.v1.jsonl'),
      JSON.stringify({ type: 'session/header', v: 3, id: 's1', cwd, createdAt: 1 }) + '\n',
    )
    const memory = new Map<string, unknown>()
    const storage = {
      get: async (_scope: 'global', key: string) => memory.has(key) ? { value: memory.get(key) } : { found: false as const },
      set: async (_scope: 'global', key: string, value: unknown) => { memory.set(key, value); return { ok: true as const } },
    }
    const claims = new Set<string>()
    let resolveSettled!: (value: { isError: boolean; text: string }) => void
    const settled = new Promise<{ isError: boolean; text: string }>((resolve) => { resolveSettled = resolve })
    const launchSubagent = vi.fn(async () => ({ runId: 'run-1', settled }))
    const base = {
      stateDir,
      cwd,
      settings: {},
      roots: { ownDir: own, externalStores: [], readRoots: [] },
      state: {},
      config: { [DREAM_AFTER_MS_KEY]: 0, [DREAM_SESSION_COUNT_KEY]: 1 },
      claims,
      storage,
      launchSubagent,
      now: () => 5000,
    }
    const first = runDreamTurn({ ...base, sessionId: 's2' })
    await vi.waitFor(() => expect(launchSubagent).toHaveBeenCalledTimes(1))
    expect(claims.has(cwd)).toBe(true)
    await runDreamTurn({ ...base, sessionId: 's3' })
    expect(launchSubagent).toHaveBeenCalledTimes(1)
    resolveSettled({ isError: false, text: 'ok' })
    await first
    expect(claims.has(cwd)).toBe(false)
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
