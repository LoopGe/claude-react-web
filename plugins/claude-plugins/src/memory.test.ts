// Behavior pin for the claude-plugins memory module's CLAUDE.md chain reader. Every
// test builds real fixture dirs and injects configDir, so the developer's own
// ~/.claude is never read; fsRoot bounds the ancestor walks
// at the fixture root, so no real tmpdir ancestor is ever read either.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { claudeConfigDir, createClaudeMemoryReader, registerClaudeMemory } from './memory.js'
import type { PluginMemorySourceHandler } from '../../../shared/memory-sources.js'
import { projectSlug } from '../../../shared/project-slug.js'

const dirs: string[] = []

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'claude-memory-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

/** Write a fixture file, creating parent dirs as needed. */
function write(dir: string, rel: string, content: string): string {
  const path = join(dir, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

/** A normal repo root: a real `.git` DIRECTORY. */
function repoRoot(base: string, name = 'repo'): string {
  const root = join(base, name)
  mkdirSync(join(root, '.git'), { recursive: true })
  return root
}

/** A linked worktree at `wtDir` whose `.git` is a POINTER FILE naming
 *  `<origin>/.git/worktrees/<name>` (created as a real dir, like git does). */
function worktree(origin: string, wtDir: string, name = 'wt'): string {
  const gitdir = join(origin, '.git', 'worktrees', name)
  mkdirSync(gitdir, { recursive: true })
  mkdirSync(wtDir, { recursive: true })
  writeFileSync(join(wtDir, '.git'), `gitdir: ${gitdir}\n`)
  return wtDir
}

describe('createClaudeMemoryReader', () => {
  it('loads user file first, then ancestors root-to-cwd', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    write(configDir, 'CLAUDE.md', 'U')
    const root = repoRoot(base)
    write(root, 'CLAUDE.md', 'R')
    const cwd = join(root, 'sub')
    write(cwd, 'CLAUDE.md', 'S')

    const result = await createClaudeMemoryReader({ configDir, fsRoot: base }).read(cwd)

    expect(result.files.map((f) => f.content)).toEqual(['U', 'R', 'S'])
    expect(result.files.map((f) => f.scope)).toEqual(['user', 'project', 'project'])
    expect(result.isGitRepo).toBe(true)
    for (const f of result.files) expect(isAbsolute(f.path)).toBe(true)
  })

  it('loads .claude/CLAUDE.md and CLAUDE.local.md variants', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    mkdirSync(configDir, { recursive: true })
    const root = repoRoot(base)
    write(root, 'CLAUDE.md', 'A')
    write(root, '.claude/CLAUDE.md', 'B')
    write(root, 'CLAUDE.local.md', 'C')

    const result = await createClaudeMemoryReader({ configDir, fsRoot: base }).read(root)

    expect(result.files.map((f) => f.content)).toEqual(['A', 'B', 'C'])
    expect(result.files.map((f) => f.scope)).toEqual(['project', 'project', 'local'])
    expect(result.files.map((f) => f.path)).toEqual([
      join(root, 'CLAUDE.md'),
      join(root, '.claude', 'CLAUDE.md'),
      join(root, 'CLAUDE.local.md'),
    ])
  })

  it('non-git cwd loads only the user file', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    write(configDir, 'CLAUDE.md', 'U')
    const cwd = join(base, 'plain')
    mkdirSync(cwd, { recursive: true })

    const result = await createClaudeMemoryReader({ configDir, fsRoot: base }).read(cwd)

    expect(result.files.map((f) => f.content)).toEqual(['U'])
    expect(result.files.map((f) => f.scope)).toEqual(['user'])
    expect(result.isGitRepo).toBe(false)
  })

  it('missing candidates are skipped silently', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    mkdirSync(configDir, { recursive: true })
    const root = repoRoot(base)

    const result = await createClaudeMemoryReader({ configDir, fsRoot: base }).read(root)

    expect(result.files).toEqual([])
    expect(result.isGitRepo).toBe(true)
  })

  it('filters project candidates by the host list while keeping the user file', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    write(configDir, 'CLAUDE.md', 'U')
    const root = repoRoot(base)
    write(root, 'CLAUDE.md', 'A')
    write(root, '.claude/CLAUDE.md', 'B')
    write(root, 'CLAUDE.local.md', 'C')

    const result = await createClaudeMemoryReader({ configDir, fsRoot: base })
      .read(root, [], { candidates: ['CLAUDE.md'] })

    expect(result.files.map((f) => f.path)).toEqual([
      join(configDir, 'CLAUDE.md'),
      join(root, 'CLAUDE.md'),
    ])

    const reversed = await createClaudeMemoryReader({ configDir, fsRoot: base })
      .read(root, [], { candidates: ['CLAUDE.local.md', 'CLAUDE.md'] })
    expect(reversed.files.map((f) => f.path)).toEqual([
      join(configDir, 'CLAUDE.md'),
      join(root, 'CLAUDE.local.md'),
      join(root, 'CLAUDE.md'),
    ])
  })

  it('honors the host maxSourceBytes and reports over-cap files as unavailable', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    mkdirSync(configDir, { recursive: true })
    const root = repoRoot(base)
    write(root, 'CLAUDE.md', '12345')
    write(root, 'CLAUDE.local.md', 'ok')

    const result = await createClaudeMemoryReader({ configDir, fsRoot: base })
      .read(root, [], { maxSourceBytes: 4 })

    expect(result.files.map((f) => f.content)).toEqual(['ok'])
    expect(result.unavailable).toEqual([{ path: join(root, 'CLAUDE.md'), scope: 'project' }])
  })

  it('over-cap file is skipped, siblings load', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    mkdirSync(configDir, { recursive: true })
    const root = repoRoot(base)
    write(root, 'CLAUDE.md', 'x'.repeat(1_048_577))
    write(root, 'CLAUDE.local.md', 'L')

    const result = await createClaudeMemoryReader({ configDir, fsRoot: base }).read(root)

    expect(result.files.map((f) => f.content)).toEqual(['L'])
    expect(result.files.map((f) => f.scope)).toEqual(['local'])
    expect(result.unavailable).toEqual([{ path: join(root, 'CLAUDE.md'), scope: 'project' }])
  })

  it('an unreadable worktree CLAUDE.md does not fall back to the origin version', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    mkdirSync(configDir, { recursive: true })
    const origin = repoRoot(base, 'origin')
    write(origin, 'CLAUDE.md', 'ORIGIN')
    const wt = worktree(origin, join(base, 'wt'))
    write(wt, 'CLAUDE.md', 'x'.repeat(1_048_577))

    const result = await createClaudeMemoryReader({ configDir, fsRoot: base }).read(wt)

    expect(result.files).toEqual([])
    expect(result.unavailable).toEqual([
      { path: join(wt, 'CLAUDE.md'), scope: 'project' },
      { path: join(origin, 'CLAUDE.md'), scope: 'project' },
    ])
  })

  it('in-repo worktree: worktree version wins, origin local file loads, no double injection', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    mkdirSync(configDir, { recursive: true })
    const origin = repoRoot(base, 'origin')
    write(origin, 'CLAUDE.md', 'ORIGIN')
    write(origin, 'CLAUDE.local.md', 'LOCAL')
    const wt = worktree(origin, join(origin, '.claude', 'worktrees', 'wt'))
    write(wt, 'CLAUDE.md', 'WT')

    const result = await createClaudeMemoryReader({ configDir, fsRoot: base }).read(wt)

    expect(result.files.map((f) => f.content)).toEqual(['WT', 'LOCAL'])
    expect(result.files.filter((f) => basename(f.path) === 'CLAUDE.md')).toHaveLength(1)
    expect(result.isGitRepo).toBe(true)
  })

  it('out-of-repo worktree: full origin chain loads', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    mkdirSync(configDir, { recursive: true })
    const origin = repoRoot(base, 'origin')
    write(origin, 'CLAUDE.md', 'ORIGIN')
    write(origin, 'CLAUDE.local.md', 'LOCAL')
    write(base, 'CLAUDE.md', 'ABOVE')
    const wt = worktree(origin, join(base, 'wt'))
    write(wt, 'CLAUDE.md', 'WT')

    const result = await createClaudeMemoryReader({ configDir, fsRoot: base }).read(wt)

    expect(result.files.map((f) => f.content)).toEqual(['WT', 'LOCAL', 'ABOVE'])
    expect(result.isGitRepo).toBe(true)
  })

  it('nested subdirectory cwd keeps repo-relative dedup', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    mkdirSync(configDir, { recursive: true })
    const origin = repoRoot(base, 'origin')
    write(origin, 'CLAUDE.md', 'ORIGIN')
    write(origin, 'src/CLAUDE.md', 'OSUB')
    const wt = worktree(origin, join(base, 'wt'))
    write(wt, 'CLAUDE.md', 'WT')
    const cwd = join(wt, 'src')
    write(cwd, 'CLAUDE.md', 'SUB')

    const result = await createClaudeMemoryReader({ configDir, fsRoot: base }).read(cwd)

    expect(result.files.map((f) => f.content)).toEqual(['WT', 'SUB'])
  })

  it('mtime change invalidates the cache', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    const userFile = write(configDir, 'CLAUDE.md', 'V1')
    const cwd = join(base, 'plain')
    mkdirSync(cwd, { recursive: true })
    const reader = createClaudeMemoryReader({ configDir, fsRoot: base })

    expect((await reader.read(cwd)).files.map((f) => f.content)).toEqual(['V1'])
    writeFileSync(userFile, 'V2')
    // Same-size rewrite: the mtime bump is what must invalidate the cache.
    const bumped = new Date(Date.now() + 5_000)
    utimesSync(userFile, bumped, bumped)

    expect((await reader.read(cwd)).files.map((f) => f.content)).toEqual(['V2'])
  })

  it('malformed pointer degrades to boundary stop', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    mkdirSync(configDir, { recursive: true })
    // A parent memory file that must NOT load: the broken pointer stops the
    // walk at the worktree instead of continuing upward or jumping anywhere.
    write(base, 'CLAUDE.md', 'PARENT')
    const wt = join(base, 'wt')
    mkdirSync(wt, { recursive: true })
    writeFileSync(join(wt, '.git'), 'garbage, not a gitdir pointer\n')
    write(wt, 'CLAUDE.md', 'WT')

    const result = await createClaudeMemoryReader({ configDir, fsRoot: base }).read(wt)

    expect(result.files.map((f) => f.content)).toEqual(['WT'])
  })

  it('declared fsRoot bounds the walk: files above it are not loaded', async () => {
    const outer = tmp()
    write(outer, 'CLAUDE.md', 'OUTSIDE')
    const configDir = join(outer, 'config')
    mkdirSync(configDir, { recursive: true })
    const root = repoRoot(outer, 'inner')
    write(root, 'CLAUDE.md', 'INSIDE')

    const result = await createClaudeMemoryReader({ configDir, fsRoot: root }).read(root)

    expect(result.files.map((f) => f.content)).toEqual(['INSIDE'])
  })

  it('loads CLAUDE.md candidates from extra nested directories without duplicates', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    write(configDir, 'CLAUDE.md', 'U')
    const root = repoRoot(base)
    write(root, 'CLAUDE.md', 'R')
    const nested = join(root, 'packages/app')
    write(nested, 'CLAUDE.md', 'N')
    write(nested, '.claude/CLAUDE.md', 'ND')
    write(nested, 'CLAUDE.local.md', 'NL')
    const reader = createClaudeMemoryReader({ configDir, fsRoot: base })

    const result = await reader.read(root, [nested, root])

    expect(result.files.map((f) => f.content)).toEqual(['U', 'R', 'N', 'ND', 'NL'])
    expect(result.files.map((f) => f.scope)).toEqual(['user', 'project', 'project', 'project', 'local'])
  })
})

describe('claudeConfigDir', () => {
  it('uses a non-blank CLAUDE_CONFIG_DIR, else <home>/.claude', () => {
    const home = join(tmpdir(), 'home')
    expect(claudeConfigDir({}, home)).toBe(join(home, '.claude'))
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: '  ' }, home)).toBe(join(home, '.claude'))
    const custom = join(tmpdir(), 'custom-claude')
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: custom }, home)).toBe(custom)
  })
})

describe('registerClaudeMemory', () => {
  it('registers the declared claude-md source and reads through it', async () => {
    const base = tmp()
    const root = repoRoot(base)
    write(root, 'CLAUDE.md', 'R')
    const configDir = join(base, 'config')
    write(configDir, 'CLAUDE.md', 'U')
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir)
    const registered: Array<{ id: string; read: PluginMemorySourceHandler['read'] }> = []
    const stores: Array<{ id: string; resolve: (cwd: string) => string | null }> = []
    registerClaudeMemory({
      log: { warn: () => {} },
      memory: {
        register: (id, handler) => {
          registered.push({ id, read: handler.read })
          return { dispose() {} }
        },
      },
      memoryStores: {
        register: (id, handler) => {
          stores.push({ id, resolve: handler.resolve })
          return { dispose() {} }
        },
      },
    })
    expect(registered.map((r) => r.id)).toEqual(['claude-md'])
    expect(stores.map((s) => s.id)).toEqual(['claude'])
    expect(stores[0].resolve(root)).toBe(join(configDir, 'projects', projectSlug(root), 'memory'))
    // No fsRoot here (the real registration), so only the fixture files are pinned.
    const result = await registered[0].read({ cwd: root }, { signal: new AbortController().signal })
    expect(result.files.map((f) => f.content).slice(0, 2)).toEqual(['U', 'R'])
  })

  it('rejects with the original error when a .git marker cannot be statted', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    mkdirSync(configDir, { recursive: true })
    const cwd = join(base, 'repo', 'sub')
    mkdirSync(cwd, { recursive: true })
    const eacces = Object.assign(new Error('denied'), { code: 'EACCES' })
    const markerPath = join(base, 'repo', '.git')
    const reader = createClaudeMemoryReader({
      configDir,
      fsRoot: base,
      statFile: async (path) => {
        if (path === markerPath) throw eacces
        return { isFile: () => false, isDirectory: () => false, size: 0, mtimeMs: 0 }
      },
    })

    await expect(reader.read(cwd)).rejects.toBe(eacces)
  })

  it('rejects with the original error when a .git pointer file cannot be read', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    mkdirSync(configDir, { recursive: true })
    const cwd = join(base, 'wt')
    mkdirSync(cwd, { recursive: true })
    const eio = Object.assign(new Error('io'), { code: 'EIO' })
    const pointerPath = join(cwd, '.git')
    const reader = createClaudeMemoryReader({
      configDir,
      fsRoot: base,
      statFile: async (path) => ({
        isFile: () => path === pointerPath,
        isDirectory: () => false,
        size: 0,
        mtimeMs: 0,
      }),
      readFile: async (path) => {
        if (path === pointerPath) throw eio
        return ''
      },
    })

    await expect(reader.read(cwd)).rejects.toBe(eio)
  })

  it('rejects with the original error when an origin worktree marker cannot be statted', async () => {
    const base = tmp()
    const configDir = join(base, 'config')
    mkdirSync(configDir, { recursive: true })
    const origin = join(base, 'origin')
    const wt = join(base, 'wt')
    const gitdir = join(origin, '.git', 'worktrees', 'wt')
    mkdirSync(gitdir, { recursive: true })
    mkdirSync(wt, { recursive: true })
    const eio = Object.assign(new Error('io'), { code: 'EIO' })
    const wtPointer = join(wt, '.git')
    const originMarker = join(origin, '.git')
    const reader = createClaudeMemoryReader({
      configDir,
      fsRoot: base,
      statFile: async (path) => {
        if (path === originMarker) throw eio
        return {
          isFile: () => path === wtPointer,
          isDirectory: () => false,
          size: 0,
          mtimeMs: 0,
        }
      },
      readFile: async (path) => (path === wtPointer ? `gitdir: ${gitdir}\n` : ''),
    })

    await expect(reader.read(wt)).rejects.toBe(eio)
  })
})
