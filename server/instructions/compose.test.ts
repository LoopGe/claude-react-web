import { describe, expect, it, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { composeInstructions, findProjectBase } from './compose.js'
import { resolveUserInstructionRoots } from './user-roots.js'
import {
  AGENTS_GLOBAL_DIR_KEY,
  USER_GLOBAL_DIR_KEY,
  instructionDigest,
  trimmedInstructionDigest,
} from '../providers/native/vocabulary/instruction-files.js'
import { agentInstructionScopeKey } from '../providers/native/vocabulary/source.js'
import type { NativeMemoryFile } from '../providers/native/ports.js'
import { DEFAULT_WORKSPACE_INSTRUCTION_CONFIG, type WorkspaceInstructionConfig } from '../../shared/workspace-instructions.js'

function withConfig(overrides: Partial<WorkspaceInstructionConfig>): WorkspaceInstructionConfig {
  return { ...DEFAULT_WORKSPACE_INSTRUCTION_CONFIG, ...overrides }
}

const dirs: string[] = []

function tmpRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'instructions-compose-'))
  dirs.push(dir)
  mkdirSync(join(dir, '.git'))
  return dir
}

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function memoryFile(path: string, content: string, scope: NativeMemoryFile['scope'] = 'project'): NativeMemoryFile {
  return { path, content, scope }
}

describe('composeInstructions', () => {
  it('orders user-global first, then per-directory candidates broad→specific', async () => {
    const root = tmpRepo()
    const sub = join(root, 'sub')
    const userFile = join(homedir(), '.claude', 'CLAUDE.md')
    const files: NativeMemoryFile[] = [
      memoryFile(join(root, 'AGENTS.md'), 'ROOT-A'),
      memoryFile(join(root, 'CLAUDE.md'), 'ROOT-C'),
      memoryFile(join(root, '.claude/CLAUDE.md'), 'ROOT-DOT-C'),
      memoryFile(join(root, 'AGENTS.local.md'), 'ROOT-LOCAL-A', 'local'),
      memoryFile(join(root, 'CLAUDE.local.md'), 'ROOT-LOCAL-C', 'local'),
      memoryFile(join(sub, 'AGENTS.md'), 'SUB-A'),
      memoryFile(userFile, 'USER', 'user'),
    ]

    const result = await composeInstructions({ cwd: sub, files, isGitRepo: true, baseDir: root })

    expect(result.files.map((f) => f.displayPath)).toEqual([
      '~/.claude/CLAUDE.md',
      'AGENTS.md',
      'CLAUDE.md',
      '.claude/CLAUDE.md',
      'AGENTS.local.md',
      'CLAUDE.local.md',
      'sub/AGENTS.md',
    ])
    expect(result.files.map((f) => f.dirKey)).toEqual([
      'user-global', '.', '.', '.', '.', '.', 'sub',
    ])
    expect(result.files.map((f) => f.candidate)).toEqual([
      'CLAUDE.md', 'AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md', 'AGENTS.md',
    ])
    expect(result.files[0]!.scope).toBe('user')
    expect(result.files[1]!.digest).toBe(instructionDigest('ROOT-A'))
    expect(result.files[1]!.trimmedDigest).toBe(trimmedInstructionDigest('ROOT-A'))
  })

  it('collapses trimmed-identical candidates within one directory group (AGENTS.md beats CLAUDE.md)', async () => {
    const root = tmpRepo()
    const files: NativeMemoryFile[] = [
      memoryFile(join(root, 'AGENTS.md'), 'SAME\n'),
      memoryFile(join(root, 'CLAUDE.md'), 'SAME'),
      memoryFile(join(root, 'sub/AGENTS.md'), 'SAME'),
    ]

    const result = await composeInstructions({ cwd: root, files, isGitRepo: true, baseDir: root })

    expect(result.files.map((f) => f.displayPath)).toEqual(['AGENTS.md', 'sub/AGENTS.md'])
  })

  it('orders already-active nested directories after the baseline chain', async () => {
    const root = tmpRepo()
    const files: NativeMemoryFile[] = [
      memoryFile(join(root, 'AGENTS.md'), 'ROOT'),
      memoryFile(join(root, 'packages/app/AGENTS.md'), 'NESTED'),
      memoryFile(join(root, 'extra/CLAUDE.md'), 'ACTIVE'),
    ]

    const result = await composeInstructions({
      cwd: root,
      files,
      isGitRepo: true,
      baseDir: root,
      options: {
        activeDirs: [join(root, 'packages/app'), join(root, 'extra')],
      },
    })

    // Ancestors first (root), then descendant scopes by depth and name:
    // depth-1 dirs (extra, packages) before the depth-2 packages/app.
    expect(result.files.map((f) => f.displayPath)).toEqual([
      'AGENTS.md', 'extra/CLAUDE.md', 'packages/app/AGENTS.md',
    ])
    expect(result.files[2]!.dirKey).toBe('packages/app')
  })

  it('orders directories broad→specific even when sources contribute different dirs', async () => {
    const root = tmpRepo()
    const sub = join(root, 'sub')
    // Built-in style: the cwd file comes first. Plugin style: the root file
    // comes from another source — the root must still render before its
    // descendant.
    const files: NativeMemoryFile[] = [
      memoryFile(join(sub, 'AGENTS.md'), 'SUB'),
      memoryFile(join(root, 'CLAUDE.md'), 'ROOT-C'),
    ]

    const result = await composeInstructions({ cwd: sub, files, isGitRepo: true, baseDir: root })

    expect(result.files.map((f) => f.displayPath)).toEqual(['CLAUDE.md', 'sub/AGENTS.md'])
  })

  it('identity is stable across content changes but changes with cwd', async () => {
    const root = tmpRepo()
    const files = [memoryFile(join(root, 'AGENTS.md'), 'V1')]
    const first = await composeInstructions({ cwd: root, files, isGitRepo: true, baseDir: root })
    const edited = await composeInstructions({
      cwd: root,
      files: [memoryFile(join(root, 'AGENTS.md'), 'V2')],
      isGitRepo: true,
      baseDir: root,
    })
    const moved = await composeInstructions({ cwd: join(root, 'sub'), files, isGitRepo: true, baseDir: root })

    expect(edited.identity).toBe(first.identity)
    expect(moved.identity).not.toBe(first.identity)
  })

  it('keeps custom plugin file names as candidates', async () => {
    const root = tmpRepo()
    const files = [memoryFile(join(root, 'rules.md'), 'CUSTOM')]

    const result = await composeInstructions({ cwd: root, files, isGitRepo: false, baseDir: root })

    expect(result.files.map((f) => [f.candidate, f.displayPath])).toEqual([['rules.md', 'rules.md']])
  })

  it('maps unavailable candidates to unavailableScopes with the same dirKey rules', async () => {
    const root = tmpRepo()
    const sub = join(root, 'sub')

    const result = await composeInstructions({
      cwd: sub,
      files: [],
      isGitRepo: true,
      baseDir: root,
      unavailable: [
        { path: join(root, 'AGENTS.md'), scope: 'project' },
        { path: join(sub, 'CLAUDE.md'), scope: 'project' },
        { path: join(root, '.claude/CLAUDE.md'), scope: 'project' },
        { path: join(homedir(), '.claude/CLAUDE.md'), scope: 'user' },
        { path: join(sub, 'CLAUDE.local.md'), scope: 'local' },
        { path: join(sub, 'CLAUDE.md'), scope: 'project' },
      ],
    })

    expect(result.files).toEqual([])
    expect(result.unavailableScopes).toEqual([
      agentInstructionScopeKey('.', 'AGENTS.md'),
      agentInstructionScopeKey('sub', 'CLAUDE.md'),
      agentInstructionScopeKey('.', '.claude/CLAUDE.md'),
      agentInstructionScopeKey('user-global', 'CLAUDE.md'),
      agentInstructionScopeKey('sub', 'CLAUDE.local.md'),
    ])
  })

  it('filters conventional candidates removed from config while keeping custom plugin names', async () => {
    const root = tmpRepo()
    const files: NativeMemoryFile[] = [
      memoryFile(join(root, 'AGENTS.md'), 'A'),
      memoryFile(join(root, 'CLAUDE.md'), 'C'),
      memoryFile(join(root, 'AGENTS.local.md'), 'AL', 'local'),
      memoryFile(join(root, 'CLAUDE.local.md'), 'CL', 'local'),
      memoryFile(join(root, 'rules.md'), 'CUSTOM'),
    ]
    const config = withConfig({
      instructionFileCandidates: ['CLAUDE.md'],
      localInstructionFileCandidates: ['CLAUDE.local.md'],
    })

    const result = await composeInstructions({ cwd: root, files, isGitRepo: true, baseDir: root, config })

    // Unlisted conventional names are dropped; a plugin's custom name stays
    // and sorts after the configured ones unless the config lists it.
    expect(result.files.map((f) => f.displayPath)).toEqual(['CLAUDE.md', 'CLAUDE.local.md', 'rules.md'])
  })

  it('orders candidates by the configured base→local precedence and keeps user files exempt', async () => {
    const root = tmpRepo()
    const userFile = join(homedir(), '.claude', 'CLAUDE.md')
    const files: NativeMemoryFile[] = [
      memoryFile(userFile, 'USER', 'user'),
      memoryFile(join(root, 'AGENTS.md'), 'A'),
      memoryFile(join(root, 'CLAUDE.md'), 'C'),
      memoryFile(join(root, 'RULES.md'), 'R'),
    ]
    const config = withConfig({
      instructionFileCandidates: ['RULES.md', 'CLAUDE.md'],
      localInstructionFileCandidates: [],
    })

    const result = await composeInstructions({ cwd: root, files, isGitRepo: true, baseDir: root, config })

    // Listing RULES.md gives it a configured rank; AGENTS.md is a removed
    // conventional candidate; the user-global file is unaffected by the list.
    expect(result.files.map((f) => f.displayPath)).toEqual(['~/.claude/CLAUDE.md', 'RULES.md', 'CLAUDE.md'])
  })

  it('filters unavailable entries by the same candidate rule', async () => {
    const root = tmpRepo()
    const result = await composeInstructions({
      cwd: root,
      files: [],
      isGitRepo: true,
      baseDir: root,
      config: withConfig({ instructionFileCandidates: ['AGENTS.md'], localInstructionFileCandidates: [] }),
      unavailable: [
        { path: join(root, 'AGENTS.md'), scope: 'project' },
        { path: join(root, 'CLAUDE.md'), scope: 'project' },
        { path: join(root, 'rules.md'), scope: 'project' },
      ],
    })

    expect(result.unavailableScopes).toEqual([
      agentInstructionScopeKey('.', 'AGENTS.md'),
      agentInstructionScopeKey('.', 'rules.md'),
    ])
  })

  it('uses configured projectRootMarkers to pick the display base', async () => {
    const base = tmpdir()
    const root = mkdtempSync(join(base, 'instructions-marker-'))
    dirs.push(root)
    mkdirSync(join(root, '.hg'))
    const sub = join(root, 'pkg')
    mkdirSync(sub)
    const files = [memoryFile(join(root, 'AGENTS.md'), 'ROOT'), memoryFile(join(sub, 'AGENTS.md'), 'SUB')]

    const byDefault = await composeInstructions({
      cwd: sub,
      files,
      isGitRepo: true,
      config: withConfig({ projectRootMarkers: ['.crw-test-marker-none'] }),
    })
    const byMercurial = await composeInstructions({
      cwd: sub,
      files,
      isGitRepo: true,
      config: withConfig({ projectRootMarkers: ['.hg'] }),
    })

    // No matching marker: the base falls back to cwd, so the root file keys
    // as `..`. With `.hg` configured, the base is the repo root.
    expect(byDefault.files.map((f) => f.displayPath)).toEqual(['../AGENTS.md', 'AGENTS.md'])
    expect(byMercurial.files.map((f) => f.displayPath)).toEqual(['AGENTS.md', 'pkg/AGENTS.md'])
    expect(byMercurial.identity).not.toBe(byDefault.identity)
  })

  it('identity changes when any resolved config field changes', async () => {
    const root = tmpRepo()
    const files = [memoryFile(join(root, 'AGENTS.md'), 'V1')]
    const base = await composeInstructions({ cwd: root, files, isGitRepo: true, baseDir: root })
    const variants: Partial<WorkspaceInstructionConfig>[] = [
      { maxBytes: 4096 },
      { maxSourceBytes: 512 },
      { projectRootMarkers: ['.hg'] },
      { instructionFileCandidates: ['AGENTS.md'] },
      { localInstructionFileCandidates: [] },
    ]
    for (const overrides of variants) {
      const changed = await composeInstructions({
        cwd: root,
        files,
        isGitRepo: true,
        baseDir: root,
        config: withConfig(overrides),
      })
      expect(changed.identity).not.toBe(base.identity)
    }
  })

  it('assigns the two user-global roots distinct scope dir keys and shares one candidate group', async () => {
    const root = tmpRepo()
    const home = tmpDir('instructions-home-')
    const stateDir = tmpDir('instructions-state-')
    const userRoots = resolveUserInstructionRoots({ stateDir, home })
    const files: NativeMemoryFile[] = [
      memoryFile(join(stateDir, 'AGENTS.md'), 'STATE', 'user'),
      memoryFile(join(home, '.agents', 'AGENTS.md'), 'SHARED', 'user'),
      memoryFile(join(home, '.claude', 'CLAUDE.md'), 'CLAUDE', 'user'),
      memoryFile(join(root, 'AGENTS.md'), 'ROOT'),
    ]

    const result = await composeInstructions({ cwd: root, files, isGitRepo: true, baseDir: root, userRoots })

    expect(result.files.map((f) => f.dirKey)).toEqual([
      USER_GLOBAL_DIR_KEY, AGENTS_GLOBAL_DIR_KEY, USER_GLOBAL_DIR_KEY, '.',
    ])
    expect(result.files.map((f) => f.candidate)).toEqual(['AGENTS.md', 'AGENTS.md', 'CLAUDE.md', 'AGENTS.md'])
    expect(result.files.map((f) => f.scope)).toEqual(['user', 'user', 'user', 'project'])
  })

  it('dedupes identical user-root content (state dir wins) and promotes the shared root when it disappears', async () => {
    const root = tmpRepo()
    const home = tmpDir('instructions-home-')
    const stateDir = tmpDir('instructions-state-')
    const userRoots = resolveUserInstructionRoots({ stateDir, home })
    const stateFile = memoryFile(join(stateDir, 'AGENTS.md'), 'SAME', 'user')
    const sharedFile = memoryFile(join(home, '.agents', 'AGENTS.md'), 'SAME\n', 'user')

    const both = await composeInstructions({
      cwd: root,
      files: [stateFile, sharedFile],
      isGitRepo: true,
      baseDir: root,
      userRoots,
    })
    expect(both.files.map((f) => [f.dirKey, f.content])).toEqual([[USER_GLOBAL_DIR_KEY, 'SAME']])

    const promoted = await composeInstructions({
      cwd: root,
      files: [sharedFile],
      isGitRepo: true,
      baseDir: root,
      userRoots,
    })
    expect(promoted.files.map((f) => [f.dirKey, f.content])).toEqual([[AGENTS_GLOBAL_DIR_KEY, 'SAME\n']])
  })

  it('maps unavailable user-root candidates to their own dir keys and keeps project dirs from colliding', async () => {
    const root = tmpRepo()
    const home = tmpDir('instructions-home-')
    const stateDir = tmpDir('instructions-state-')
    const userRoots = resolveUserInstructionRoots({ stateDir, home })

    const result = await composeInstructions({
      cwd: root,
      files: [],
      isGitRepo: true,
      baseDir: root,
      userRoots,
      unavailable: [
        { path: join(stateDir, 'AGENTS.md'), scope: 'user' },
        { path: join(home, '.agents', 'AGENTS.md'), scope: 'user' },
        { path: join(home, '.claude', 'CLAUDE.md'), scope: 'user' },
        { path: join(root, 'agents-global', 'AGENTS.md'), scope: 'project' },
        { path: join(root, 'user-global', 'AGENTS.md'), scope: 'project' },
      ],
    })

    expect(result.unavailableScopes).toEqual([
      agentInstructionScopeKey(USER_GLOBAL_DIR_KEY, 'AGENTS.md'),
      agentInstructionScopeKey(AGENTS_GLOBAL_DIR_KEY, 'AGENTS.md'),
      agentInstructionScopeKey(USER_GLOBAL_DIR_KEY, 'CLAUDE.md'),
      agentInstructionScopeKey('./agents-global', 'AGENTS.md'),
      agentInstructionScopeKey('./user-global', 'AGENTS.md'),
    ])
  })

  it('keeps user-root AGENTS.md files exempt from project candidate lists', async () => {
    const root = tmpRepo()
    const home = tmpDir('instructions-home-')
    const stateDir = tmpDir('instructions-state-')
    const userRoots = resolveUserInstructionRoots({ stateDir, home })
    const files = [
      memoryFile(join(stateDir, 'AGENTS.md'), 'STATE', 'user'),
      memoryFile(join(home, '.agents', 'AGENTS.md'), 'SHARED', 'user'),
      memoryFile(join(root, 'AGENTS.md'), 'ROOT'),
    ]

    const result = await composeInstructions({
      cwd: root,
      files,
      isGitRepo: true,
      baseDir: root,
      userRoots,
      config: withConfig({ instructionFileCandidates: ['CLAUDE.md'], localInstructionFileCandidates: [] }),
    })

    expect(result.files.map((f) => f.content)).toEqual(['STATE', 'SHARED'])
  })
})

describe('findProjectBase', () => {
  const root = resolve('/repo-root-marker-fixture')
  const sub = join(root, 'packages', 'app')

  it('continues upward only on confirmed absence (ENOENT/ENOTDIR)', async () => {
    const seen: string[] = []
    const statPath = async (path: string) => {
      seen.push(path)
      if (path === join(root, '.git')) return {}
      throw Object.assign(new Error('absent'), {
        code: path === join(root, 'packages', '.git') ? 'ENOTDIR' : 'ENOENT',
      })
    }

    await expect(findProjectBase(sub, ['.git'], statPath)).resolves.toBe(root)
    expect(seen).toEqual([
      join(sub, '.git'),
      join(root, 'packages', '.git'),
      join(root, '.git'),
    ])
  })

  it('rethrows a non-absent marker stat error without consulting ancestors', async () => {
    const eacces = Object.assign(new Error('denied'), { code: 'EACCES' })
    const seen: string[] = []
    const statPath = async (path: string) => {
      seen.push(path)
      if (path === join(sub, '.git')) throw eacces
      return {}
    }

    await expect(findProjectBase(sub, ['.git'], statPath)).rejects.toBe(eacces)
    expect(seen).toEqual([join(sub, '.git')])
  })

  it('throws immediately on the first unavailable marker without trying later markers', async () => {
    const eio = Object.assign(new Error('io'), { code: 'EIO' })
    const seen: string[] = []
    const statPath = async (path: string) => {
      seen.push(path)
      throw eio
    }

    await expect(findProjectBase(sub, ['.git', '.hg'], statPath)).rejects.toBe(eio)
    expect(seen).toEqual([join(sub, '.git')])
  })

  it('returns cwd when no markers are configured', async () => {
    let calls = 0
    const result = await findProjectBase(sub, [], async () => {
      calls += 1
      return {}
    })
    expect(result).toBe(sub)
    expect(calls).toBe(0)
  })

  it('finds a later configured marker when an earlier one is confirmed absent', async () => {
    const statPath = async (path: string) => {
      if (path === join(sub, '.git')) {
        throw Object.assign(new Error('absent'), { code: 'ENOENT' })
      }
      if (path === join(sub, '.hg')) return {}
      throw new Error(`unexpected probe: ${path}`)
    }

    await expect(findProjectBase(sub, ['.git', '.hg'], statPath)).resolves.toBe(sub)
  })
})