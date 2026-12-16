// Behavior pin for the host built-in AGENTS.md chain reader (the always-on
// part of the native memory port). Every test builds real fixture dirs;
// fsRoot bounds the ancestor walks at the fixture root, so no real tmpdir
// ancestor is ever read. The CLAUDE.md chain is the claude-plugins memory
// module's (plugins/claude-plugins/src/memory.test.ts).

import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { createMemoryReader } from './native-host-memory.js'
import { resolveUserInstructionRoots } from '../instructions/user-roots.js'
import { DEFAULT_WORKSPACE_INSTRUCTION_CONFIG, type WorkspaceInstructionConfig } from '../../shared/workspace-instructions.js'

const dirs: string[] = []

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'native-memory-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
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

function fakeStats(kind: 'file' | 'dir' | 'none'): Stats {
  return {
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    size: 0,
    mtimeMs: 0,
  } as unknown as Stats
}

/** A normal repo root: a real `.git` DIRECTORY. */
function repoRoot(base: string, name = 'repo'): string {
  const root = join(base, name)
  mkdirSync(join(root, '.git'), { recursive: true })
  return root
}

/** A linked worktree at `wtDir` whose `.git` is a POINTER FILE naming
 *  `<origin>/.git/worktrees/<name>`. */
function worktree(origin: string, wtDir: string, name = 'wt'): string {
  const gitdir = join(origin, '.git', 'worktrees', name)
  mkdirSync(gitdir, { recursive: true })
  mkdirSync(wtDir, { recursive: true })
  writeFileSync(join(wtDir, '.git'), `gitdir: ${gitdir}\n`)
  return wtDir
}

describe('createMemoryReader (AGENTS.md)', () => {
  it('loads ancestors root-to-cwd as project scope', async () => {
    const base = tmp()
    const root = repoRoot(base)
    write(root, 'AGENTS.md', 'R')
    const cwd = join(root, 'sub')
    write(cwd, 'AGENTS.md', 'S')

    const result = await createMemoryReader({ fsRoot: base }).read(cwd)

    expect(result.files.map((f) => f.content)).toEqual(['R', 'S'])
    expect(result.files.map((f) => f.scope)).toEqual(['project', 'project'])
    expect(result.isGitRepo).toBe(true)
    for (const f of result.files) expect(isAbsolute(f.path)).toBe(true)
  })

  it('ignores every CLAUDE.md name (the plugin owns them)', async () => {
    const base = tmp()
    const root = repoRoot(base)
    write(root, 'CLAUDE.md', 'C')
    write(root, '.claude/CLAUDE.md', 'C2')
    write(root, 'CLAUDE.local.md', 'L')
    write(root, 'AGENTS.md', 'A')

    const result = await createMemoryReader({ fsRoot: base }).read(root)

    expect(result.files.map((f) => f.path)).toEqual([join(root, 'AGENTS.md')])
  })

  it('loads AGENTS.local.md as a local overlay after AGENTS.md', async () => {
    const base = tmp()
    const root = repoRoot(base)
    write(root, 'AGENTS.md', 'A')
    write(root, 'AGENTS.local.md', 'L')

    const result = await createMemoryReader({ fsRoot: base }).read(root)

    expect(result.files.map((f) => f.content)).toEqual(['A', 'L'])
    expect(result.files.map((f) => f.scope)).toEqual(['project', 'local'])
  })

  it('non-git cwd still loads its AGENTS.md and reports isGitRepo false', async () => {
    const base = tmp()
    const cwd = join(base, 'plain')
    write(cwd, 'AGENTS.md', 'P')

    const result = await createMemoryReader({ fsRoot: base }).read(cwd)

    expect(result.files.map((f) => f.content)).toEqual(['P'])
    expect(result.isGitRepo).toBe(false)
  })

  it('over-cap file is skipped but reported as unavailable (not absent)', async () => {
    const base = tmp()
    const root = repoRoot(base)
    write(root, 'AGENTS.md', 'x'.repeat(1_048_577))

    const result = await createMemoryReader({ fsRoot: base }).read(root)

    expect(result.files).toEqual([])
    expect(result.unavailable).toEqual([{ path: join(root, 'AGENTS.md'), scope: 'project' }])
  })

  it('readDirs reports over-cap nested candidates as unavailable', async () => {
    const base = tmp()
    const nested = join(base, 'pkg')
    write(nested, 'AGENTS.md', 'x'.repeat(1_048_577))
    write(nested, 'AGENTS.local.md', 'LOCAL')

    const reader = createMemoryReader({ fsRoot: base })
    const result = await reader.readDirs!([nested])

    expect(result.files.map((f) => f.content)).toEqual(['LOCAL'])
    expect(result.unavailable).toEqual([{ path: join(nested, 'AGENTS.md'), scope: 'project' }])
  })

  it('an unreadable worktree file does not fall back to the origin version', async () => {
    const base = tmp()
    const origin = repoRoot(base, 'origin')
    write(origin, 'AGENTS.md', 'ORIGIN')
    const wt = worktree(origin, join(base, 'wt'))
    write(wt, 'AGENTS.md', 'x'.repeat(1_048_577))

    const result = await createMemoryReader({ fsRoot: base }).read(wt)

    expect(result.files).toEqual([])
    expect(result.unavailable).toEqual([
      { path: join(wt, 'AGENTS.md'), scope: 'project' },
      { path: join(origin, 'AGENTS.md'), scope: 'project' },
    ])
  })

  it('worktree: its own version wins over the origin, origin ancestors load', async () => {
    const base = tmp()
    const origin = repoRoot(base, 'origin')
    write(origin, 'AGENTS.md', 'ORIGIN')
    write(base, 'AGENTS.md', 'ABOVE')
    const wt = worktree(origin, join(base, 'wt'))
    write(wt, 'AGENTS.md', 'WT')

    const result = await createMemoryReader({ fsRoot: base }).read(wt)

    expect(result.files.map((f) => f.content)).toEqual(['WT', 'ABOVE'])
    expect(result.isGitRepo).toBe(true)
  })

  it('mtime change invalidates the cache', async () => {
    const base = tmp()
    const cwd = join(base, 'plain')
    const file = write(cwd, 'AGENTS.md', 'V1')
    const reader = createMemoryReader({ fsRoot: base })

    expect((await reader.read(cwd)).files.map((f) => f.content)).toEqual(['V1'])
    writeFileSync(file, 'V2')
    const bumped = new Date(Date.now() + 5_000)
    utimesSync(file, bumped, bumped)

    expect((await reader.read(cwd)).files.map((f) => f.content)).toEqual(['V2'])
  })

  it('declared fsRoot bounds the walk', async () => {
    const outer = tmp()
    write(outer, 'AGENTS.md', 'OUTSIDE')
    const root = repoRoot(outer, 'inner')
    write(root, 'AGENTS.md', 'INSIDE')

    const result = await createMemoryReader({ fsRoot: root }).read(root)

    expect(result.files.map((f) => f.content)).toEqual(['INSIDE'])
  })

  it('filters candidates by the live config list and honors changes between reads', async () => {
    const base = tmp()
    const root = repoRoot(base)
    write(root, 'AGENTS.md', 'A')
    write(root, 'AGENTS.local.md', 'L')
    let current: WorkspaceInstructionConfig = {
      ...DEFAULT_WORKSPACE_INSTRUCTION_CONFIG,
      instructionFileCandidates: ['CLAUDE.md'],
      localInstructionFileCandidates: ['CLAUDE.local.md'],
    }
    const reader = createMemoryReader({ fsRoot: base, config: () => current })

    expect((await reader.read(root)).files).toEqual([])
    expect((await reader.readDirs!([root])).files).toEqual([])

    current = DEFAULT_WORKSPACE_INSTRUCTION_CONFIG
    expect((await reader.read(root)).files.map((f) => f.content)).toEqual(['A', 'L'])
    expect((await reader.readDirs!([root])).files.map((f) => f.content)).toEqual(['A', 'L'])
  })

  it('uses the configured maxSourceBytes for over-cap classification', async () => {
    const base = tmp()
    const root = repoRoot(base)
    write(root, 'AGENTS.md', '12345')
    write(root, 'AGENTS.local.md', 'ok')
    const reader = createMemoryReader({
      fsRoot: base,
      config: () => ({ ...DEFAULT_WORKSPACE_INSTRUCTION_CONFIG, maxSourceBytes: 4 }),
    })

    const result = await reader.read(root)

    expect(result.files.map((f) => f.content)).toEqual(['ok'])
    expect(result.unavailable).toEqual([{ path: join(root, 'AGENTS.md'), scope: 'project' }])
  })

  it('returns candidates in the configured order', async () => {
    const base = tmp()
    const root = repoRoot(base)
    write(root, 'AGENTS.md', 'A')
    write(root, 'AGENTS.local.md', 'L')
    const reader = createMemoryReader({
      fsRoot: base,
      config: () => ({
        ...DEFAULT_WORKSPACE_INSTRUCTION_CONFIG,
        instructionFileCandidates: ['AGENTS.local.md', 'AGENTS.md'],
        localInstructionFileCandidates: [],
      }),
    })

    const result = await reader.read(root)

    expect(result.files.map((f) => f.content)).toEqual(['L', 'A'])
  })

  it('loads the fixed user-global AGENTS.md roots before the project chain', async () => {
    const base = tmp()
    const home = join(base, 'home')
    const stateDir = join(base, 'state')
    mkdirSync(home, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    write(home, '.agents/AGENTS.md', 'SHARED')
    write(home, '.agents/AGENTS.local.md', 'NO-LOCAL')
    write(stateDir, 'AGENTS.md', 'STATE')
    write(stateDir, 'AGENTS.local.md', 'NO-USER-LOCAL')
    const root = repoRoot(base)
    write(root, 'AGENTS.md', 'ROOT')
    write(root, 'AGENTS.local.md', 'LOCAL')
    const reader = createMemoryReader({
      fsRoot: base,
      userRoots: resolveUserInstructionRoots({ stateDir, home }),
    })

    const result = await reader.read(root)

    expect(result.files.map((f) => [f.scope, f.content])).toEqual([
      ['user', 'STATE'],
      ['user', 'SHARED'],
      ['project', 'ROOT'],
      ['local', 'LOCAL'],
    ])
  })

  it('applies maxSourceBytes to user-root files and reports over-cap as unavailable', async () => {
    const base = tmp()
    const home = join(base, 'home')
    const stateDir = join(base, 'state')
    mkdirSync(home, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    write(stateDir, 'AGENTS.md', '12345')
    write(home, '.agents/AGENTS.md', 'ok')
    const cwd = join(base, 'plain')
    mkdirSync(cwd, { recursive: true })
    const reader = createMemoryReader({
      fsRoot: base,
      userRoots: resolveUserInstructionRoots({ stateDir, home }),
      config: () => ({ ...DEFAULT_WORKSPACE_INSTRUCTION_CONFIG, maxSourceBytes: 4 }),
    })

    const result = await reader.read(cwd)

    expect(result.files.map((f) => f.content)).toEqual(['ok'])
    expect(result.unavailable).toEqual([{ path: join(stateDir, 'AGENTS.md'), scope: 'user' }])
  })

  it('rejects with the original error when a .git marker cannot be statted', async () => {
    const base = tmp()
    const cwd = join(base, 'repo', 'sub')
    mkdirSync(cwd, { recursive: true })
    const eacces = Object.assign(new Error('denied'), { code: 'EACCES' })
    const markerPath = join(base, 'repo', '.git')
    const reader = createMemoryReader({
      fsRoot: base,
      statFile: async (path) => {
        if (path === markerPath) throw eacces
        return fakeStats('none')
      },
    })

    await expect(reader.read(cwd)).rejects.toBe(eacces)
  })

  it('rejects with the original error when a .git pointer file cannot be read', async () => {
    const base = tmp()
    const cwd = join(base, 'wt')
    mkdirSync(cwd, { recursive: true })
    const eio = Object.assign(new Error('io'), { code: 'EIO' })
    const pointerPath = join(cwd, '.git')
    const reader = createMemoryReader({
      fsRoot: base,
      statFile: async (path) => fakeStats(path === pointerPath ? 'file' : 'none'),
      readFile: async (path) => {
        if (path === pointerPath) throw eio
        return ''
      },
    })

    await expect(reader.read(cwd)).rejects.toBe(eio)
  })

  it('keeps candidate-file metadata failures as unavailable instead of rejecting', async () => {
    const base = tmp()
    const root = repoRoot(base)
    const candidatePath = join(root, 'AGENTS.md')
    const eacces = Object.assign(new Error('denied'), { code: 'EACCES' })
    const markerPath = join(root, '.git')
    const reader = createMemoryReader({
      fsRoot: base,
      statFile: async (path) => {
        if (path === candidatePath) throw eacces
        if (path === markerPath) return fakeStats('dir')
        return fakeStats('none')
      },
    })

    const result = await reader.read(root)

    expect(result.files).toEqual([])
    expect(result.unavailable).toEqual([{ path: candidatePath, scope: 'project' }])
    expect(result.isGitRepo).toBe(true)
  })

  it('rejects with the original error when an origin worktree marker cannot be statted', async () => {
    const base = tmp()
    const origin = join(base, 'origin')
    const wt = join(base, 'wt')
    const gitdir = join(origin, '.git', 'worktrees', 'wt')
    mkdirSync(gitdir, { recursive: true })
    mkdirSync(wt, { recursive: true })
    const eio = Object.assign(new Error('io'), { code: 'EIO' })
    const wtPointer = join(wt, '.git')
    const originMarker = join(origin, '.git')
    const reader = createMemoryReader({
      fsRoot: base,
      statFile: async (path) => {
        if (path === originMarker) throw eio
        return fakeStats(path === wtPointer ? 'file' : 'none')
      },
      readFile: async (path) => (path === wtPointer ? `gitdir: ${gitdir}\n` : ''),
    })

    await expect(reader.read(wt)).rejects.toBe(eio)
  })
})
