import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hasGitDirMarker } from './git.js'

let dir: string
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
  delete process.env.GIT_DIR
  delete process.env.GIT_WORK_TREE
})

describe('hasGitDirMarker', () => {
  it('is false without any .git marker in the ancestor chain', async () => {
    dir = await mkdtemp(join(tmpdir(), 'git-marker-none-'))
    const nested = join(dir, 'a', 'b')
    await mkdir(nested, { recursive: true })
    expect(await hasGitDirMarker(nested)).toBe(false)
  })

  it('finds a .git directory in an ancestor', async () => {
    dir = await mkdtemp(join(tmpdir(), 'git-marker-dir-'))
    await mkdir(join(dir, '.git'), { recursive: true })
    const nested = join(dir, 'src', 'deep')
    await mkdir(nested, { recursive: true })
    expect(await hasGitDirMarker(nested)).toBe(true)
  })

  it('finds a .git pointer file (worktree / submodule)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'git-marker-file-'))
    await writeFile(join(dir, '.git'), 'gitdir: /somewhere/else\n')
    expect(await hasGitDirMarker(dir)).toBe(true)
  })

  it('fails open when git env overrides discovery', async () => {
    dir = await mkdtemp(join(tmpdir(), 'git-marker-env-'))
    process.env.GIT_DIR = join(dir, 'elsewhere')
    expect(await hasGitDirMarker(dir)).toBe(true)
  })
})
