import { describe, expect, it, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { composeInstructions } from './compose.js'
import { instructionDigest, trimmedInstructionDigest } from '../providers/native/vocabulary/instruction-files.js'
import { agentInstructionScopeKey } from '../providers/native/vocabulary/source.js'
import type { NativeMemoryFile } from '../providers/native/ports.js'

const dirs: string[] = []

function tmpRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'instructions-compose-'))
  dirs.push(dir)
  mkdirSync(join(dir, '.git'))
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
})