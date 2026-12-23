// server/providers/native/tools/grep.test.ts
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolInputError } from './types.js'
import { grepTool } from './grep.js'

let dir: string
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }) })
const ctx = (cwd: string, signal = new AbortController().signal) => ({ cwd, signal })

describe('grepTool', () => {
  it('finds matches with line numbers', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-grep-'))
    await writeFile(join(dir, 'a.ts'), 'const one = 1\nconst two = 2\n')
    const res = await grepTool.run({ pattern: 'two' }, ctx(dir))
    expect(res.text).toBe('a.ts:2: const two = 2')
  })

  it('respects include as a basename glob', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-grep-'))
    await writeFile(join(dir, 'a.ts'), 'target\n')
    await writeFile(join(dir, 'b.md'), 'target\n')
    const res = await grepTool.run({ pattern: 'target', include: '*.md' }, ctx(dir))
    expect(res.text).toBe('b.md:1: target')
  })

  it('matches include as a basename glob, not a full-path glob', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-grep-'))
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'alpha.ts'), 'target\n')
    await writeFile(join(dir, 'beta.ts'), 'target\n')
    await writeFile(join(dir, 'src', 'amber.ts'), 'target\n')
    const res = await grepTool.run({ pattern: 'target', include: 'a*' }, ctx(dir))
    expect(
      res.text
        .split('\n')
        .map((l) => l.replace(/\\/g, '/'))
        .sort(),
    ).toEqual(['alpha.ts:1: target', 'src/amber.ts:1: target'])
  })

  it('skips node_modules', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-grep-'))
    await mkdir(join(dir, 'node_modules'), { recursive: true })
    await writeFile(join(dir, 'node_modules', 'x.js'), 'target\n')
    await writeFile(join(dir, 'a.js'), 'target\n')
    const res = await grepTool.run({ pattern: 'target' }, ctx(dir))
    expect(res.text).toBe('a.js:1: target')
  })

  it('reports no matches without error', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-grep-'))
    await writeFile(join(dir, 'a.txt'), 'nothing here\n')
    const res = await grepTool.run({ pattern: 'zzz' }, ctx(dir))
    expect(res.text).toBe('no matches')
  })

  it('throws ToolInputError on an invalid regex', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-grep-'))
    await expect(grepTool.run({ pattern: '(' }, ctx(dir))).rejects.toThrow(ToolInputError)
  })

  it('falls back to JS RegExp semantics for unsupported native patterns', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-grep-'))
    await writeFile(join(dir, 'a.ts'), 'foo123bar\nfoo\n')
    const res = await grepTool.run({ pattern: 'foo(?=\\d+)' }, ctx(dir))
    expect(res.text).toBe('a.ts:1: foo123bar')
  })

  it('handles non-ASCII patterns through the JS regex path', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-grep-'))
    await writeFile(join(dir, 'a.ts'), '目标：完成\n其他\n')
    const res = await grepTool.run({ pattern: '目标' }, ctx(dir))
    expect(res.text).toBe('a.ts:1: 目标：完成')
  })

  it('keeps JavaScript RegExp line-terminator semantics on CRLF lines', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-grep-'))
    await writeFile(join(dir, 'crlf.ts'), 'foo\r\nbar\r\n')
    expect((await grepTool.run({ pattern: 'foo.$' }, ctx(dir))).text).toBe('no matches')
    expect((await grepTool.run({ pattern: '^foo\\r$' }, ctx(dir))).text).toBe('crlf.ts:1: foo\r')
  })

  it('stops the walk when the turn signal aborts', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-grep-'))
    await writeFile(join(dir, 'a.ts'), 'target\n')
    const controller = new AbortController()
    controller.abort()

    await expect(grepTool.run({ pattern: 'target' }, ctx(dir, controller.signal))).rejects.toThrow(/abort/i)
  })
})

describe('search roots beyond cwd', () => {
  it('grepTool searches an additional working directory via extraRoots', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-grep-extra-'))
    const cwd = join(dir, 'cwd')
    const extra = join(dir, 'shared')
    await mkdir(cwd)
    await mkdir(extra)
    await writeFile(join(extra, 'note.txt'), 'target\n')
    const extraCtx = { ...ctx(cwd), extraRoots: { write: [], read: [extra] } }
    const res = await grepTool.run({ pattern: 'target', path: extra }, extraCtx)
    expect(res.text).toContain('note.txt:1: target')
  })
})

describe('grepTool real-path fence', () => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'

  it('rejects a Grep root that is a directory link escaping the cwd', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-grep-fence-'))
    const cwd = join(dir, 'cwd')
    const outside = join(dir, 'outside')
    await mkdir(cwd)
    await mkdir(outside)
    await writeFile(join(outside, 'secret.ts'), 'secret\n')
    await symlink(outside, join(cwd, 'link-out'), linkType)

    await expect(grepTool.run({ pattern: 'secret', path: 'link-out' }, ctx(cwd)))
      .rejects.toThrow(/escapes/i)
  })
})
