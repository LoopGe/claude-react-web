// server/providers/native/path-fence.test.ts
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isPathInside, resolveReadRoot, resolveWritableTarget } from './path-fence.js'
import { ToolInputError } from './tools/types.js'

const linkType = process.platform === 'win32' ? 'junction' : 'dir'
let dir: string
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })

async function layout(): Promise<{ cwd: string; outside: string; shared: string }> {
  dir = await mkdtemp(join(tmpdir(), 'native-path-fence-'))
  const cwd = join(dir, 'cwd')
  const outside = join(dir, 'outside')
  const shared = join(dir, 'shared')
  await mkdir(cwd)
  await mkdir(outside)
  await mkdir(shared)
  return { cwd, outside, shared }
}

describe('isPathInside', () => {
  it('accepts the root itself and descendants, rejects siblings', () => {
    const root = join('work', 'app')
    expect(isPathInside(root, root)).toBe(true)
    expect(isPathInside(root, join(root, 'src', 'x.ts'))).toBe(true)
    expect(isPathInside(root, join('work', 'application', 'x.ts'))).toBe(false)
    expect(isPathInside(root, join(root, '..', 'other'))).toBe(false)
  })

  it.runIf(process.platform === 'win32')('folds case and strips the \\\\?\\ namespace on Windows', () => {
    expect(isPathInside('C:\\Work\\App', 'c:\\work\\app\\src\\x.ts')).toBe(true)
    expect(isPathInside('\\\\?\\C:\\Work\\App', 'C:\\Work\\App\\x.ts')).toBe(true)
    expect(isPathInside('C:\\Work\\App', 'D:\\Work\\App\\x.ts')).toBe(false)
  })
})

describe('resolveWritableTarget', () => {
  it('resolves a new path under the cwd without creating it', async () => {
    const { cwd } = await layout()
    const target = await resolveWritableTarget(cwd, 'new/deep/file.txt')
    expect(isPathInside(await realpath(cwd), target)).toBe(true)
    expect(target.endsWith(join('new', 'deep', 'file.txt'))).toBe(true)
    expect(existsSync(target)).toBe(false)
  })

  it('resolves an existing file under the cwd', async () => {
    const { cwd } = await layout()
    await writeFile(join(cwd, 'a.txt'), 'a')
    const target = await resolveWritableTarget(cwd, 'a.txt')
    expect(isPathInside(await realpath(cwd), target)).toBe(true)
  })

  it('rejects a lexical escape before touching the filesystem', async () => {
    const { cwd, outside } = await layout()
    await expect(resolveWritableTarget(cwd, join('..', 'outside', 'x.txt'))).rejects.toThrow(ToolInputError)
    await expect(resolveWritableTarget(cwd, join(outside, 'x.txt'))).rejects.toThrow(/escapes/i)
  })

  it('rejects a directory link whose real target escapes the cwd', async () => {
    const { cwd, outside } = await layout()
    await symlink(outside, join(cwd, 'link-out'), linkType)
    await expect(resolveWritableTarget(cwd, 'link-out/escape.txt')).rejects.toThrow(/escapes/i)
    expect(existsSync(join(outside, 'escape.txt'))).toBe(false)
  })

  it('allows a directory link that stays inside the cwd', async () => {
    const { cwd } = await layout()
    const inside = join(cwd, 'inside')
    await mkdir(inside)
    await symlink(inside, join(cwd, 'link-in'), linkType)
    const target = await resolveWritableTarget(cwd, 'link-in/ok.txt')
    expect(isPathInside(await realpath(inside), target)).toBe(true)
  })

  it('fails closed on a broken directory link', async () => {
    const { cwd, outside } = await layout()
    const link = join(cwd, 'broken')
    try {
      await symlink(join(outside, 'missing'), link, linkType)
    } catch {
      return // the platform refuses to create a link to a missing target
    }
    await expect(resolveWritableTarget(cwd, 'broken/x.txt')).rejects.toThrow(/escapes/i)
  })

  it('allowOutsideRoots resolves an outside target without root containment', async () => {
    const { cwd, outside } = await layout()
    const target = await resolveWritableTarget(cwd, join(outside, 'x.txt'), [], { allowOutsideRoots: true })
    expect(isPathInside(await realpath(outside), target)).toBe(true)
    expect(target.endsWith(join('outside', 'x.txt'))).toBe(true)
    expect(existsSync(target)).toBe(false)
  })

  it('allowOutsideRoots still fails closed on a broken directory link', async () => {
    const { cwd, outside } = await layout()
    const link = join(outside, 'broken')
    try {
      await symlink(join(cwd, 'missing'), link, linkType)
    } catch {
      return // the platform refuses to create a link to a missing target
    }
    await expect(resolveWritableTarget(cwd, join(link, 'x.txt'), [], { allowOutsideRoots: true }))
      .rejects.toThrow(/escapes/i)
  })

  it('honors an extra writable root and still rejects a link escaping it', async () => {
    const { cwd, shared, outside } = await layout()
    const target = await resolveWritableTarget(cwd, join(shared, 'ok.txt'), [shared])
    expect(isPathInside(await realpath(shared), target)).toBe(true)
    await symlink(outside, join(shared, 'link-out'), linkType)
    await expect(resolveWritableTarget(cwd, join(shared, 'link-out', 'x.txt'), [shared])).rejects.toThrow(/escapes/i)
  })
})

describe('resolveReadRoot', () => {
  it('returns the real path of an existing directory or file', async () => {
    const { cwd } = await layout()
    await mkdir(join(cwd, 'src'))
    await writeFile(join(cwd, 'a.txt'), 'a')
    expect(await resolveReadRoot(cwd, 'src')).toBe(await realpath(join(cwd, 'src')))
    expect(await resolveReadRoot(cwd, 'a.txt')).toBe(await realpath(join(cwd, 'a.txt')))
  })

  it('reports the caller missing message for a missing root', async () => {
    const { cwd } = await layout()
    await expect(resolveReadRoot(cwd, 'missing', [], 'path not found: missing'))
      .rejects.toThrow('path not found: missing')
  })

  it('rejects a read root that is a link escaping the cwd', async () => {
    const { cwd, outside } = await layout()
    await symlink(outside, join(cwd, 'link-out'), linkType)
    await expect(resolveReadRoot(cwd, 'link-out')).rejects.toThrow(/escapes/i)
  })
})
