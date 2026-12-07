// Side-panel Files listing: one bounded directory read under the session cwd,
// with realpath containment (no `..`, no absolute paths, no symlink escape).

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listWorkspaceDir } from './workspace-list.js'
import { tempDir, rmRf } from './__test-utils__/index.js'

let root: string
let outside: string

beforeEach(() => {
  root = tempDir('ws-list-root')
  outside = tempDir('ws-list-outside')
  mkdirSync(join(root, 'src', 'deep'), { recursive: true })
  mkdirSync(join(root, '.git'))
  writeFileSync(join(root, 'README.md'), 'hello')
  writeFileSync(join(root, 'src', 'a.ts'), 'export {}')
  writeFileSync(join(outside, 'secret.txt'), 'nope')
})

afterEach(() => {
  rmRf(root)
  rmRf(outside)
})

describe('listWorkspaceDir', () => {
  it('lists the root with directories first and hides .git', async () => {
    const res = await listWorkspaceDir(root, '')
    expect(res.path).toBe('')
    expect(res.entries.map((e) => [e.name, e.type])).toEqual([
      ['src', 'dir'],
      ['README.md', 'file'],
    ])
    expect(res.entries[1].size).toBe(5)
    expect(res.truncated).toBe(false)
  })

  it('lists a nested directory by cwd-relative path (either separator)', async () => {
    const res = await listWorkspaceDir(root, 'src\\')
    expect(res.path).toBe('src')
    expect(res.entries.map((e) => e.name)).toEqual(['deep', 'a.ts'])
  })

  it('refuses traversal and absolute paths', async () => {
    await expect(listWorkspaceDir(root, '../')).rejects.toMatchObject({ status: 400 })
    await expect(listWorkspaceDir(root, 'src/../..')).rejects.toMatchObject({ status: 400 })
    await expect(listWorkspaceDir(root, outside)).rejects.toMatchObject({ status: 400 })
  })

  it('refuses a symlinked directory that points outside the cwd', async () => {
    try {
      symlinkSync(outside, join(root, 'escape'), 'junction')
    } catch {
      return // symlinks unavailable on this host (unprivileged Windows): nothing to assert
    }
    await expect(listWorkspaceDir(root, 'escape')).rejects.toMatchObject({ status: 403 })
  })

  it('404s a missing directory', async () => {
    await expect(listWorkspaceDir(root, 'nope')).rejects.toMatchObject({ status: 404 })
  })
})
