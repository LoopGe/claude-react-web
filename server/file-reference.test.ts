import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { composeMentionContext, payloadFamilies } from './mention-pipeline.js'
import {
  buildFileRangeContextGroup,
  FILE_MENTION_REF_MAX_BYTES,
  type FileRangeRef,
} from './file-reference.js'

const signal = () => new AbortController().signal

function ref(path: string, start: number, end = start, index = 0): FileRangeRef {
  const token = `@${path}#L${start}${end === start ? '' : `-L${end}`}`
  return { index, token, path, dir: false, range: { start, end } }
}

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'file-ref-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function build(refs: FileRangeRef[], roots: readonly string[] | undefined = [root], budget = 32 * 1024) {
  return buildFileRangeContextGroup(refs, roots, { signal: signal(), totalBudgetBytes: budget })
}

describe('buildFileRangeContextGroup', () => {
  it('slices an inclusive 1-based range and labels the token', async () => {
    const file = join(root, 'a.ts')
    await writeFile(file, ['l1', 'l2', 'l3', 'l4', 'l5'].join('\n'))
    const built = await build([ref('a.ts', 2, 4)])

    expect(built.group.heading).toBe('Referenced files')
    const snap = built.group.refs[0]!
    expect(snap.label).toBe('a.ts#L2-L4')
    expect(snap.detail).toBe('lines 2-4')
    expect(snap.lines).toEqual(['l2', 'l3', 'l4'])
    expect(snap.unavailable).toBeNull()
    expect(built.totals).toMatchObject({ refCount: 1, trimmed: false })
  })

  it('supports a single-line range', async () => {
    await writeFile(join(root, 'a.ts'), 'one\ntwo\nthree')
    const built = await build([ref('a.ts', 2)])
    expect(built.group.refs[0]!.detail).toBe('line 2')
    expect(built.group.refs[0]!.lines).toEqual(['two'])
  })

  it('accepts a nested relative path and quotes-irrelevant whitespace', async () => {
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'src', 'a.ts'), 'x\ny')
    const built = await build([ref('src/a.ts', 2)])
    expect(built.group.refs[0]!.lines).toEqual(['y'])
  })

  it('reports a missing file without failing the group', async () => {
    const built = await build([ref('missing.ts', 1, 2)])
    expect(built.group.refs[0]!.unavailable).toBe('file not found')
    expect(built.totals.bytes).toBe(0)
  })

  it('rejects paths that escape the workspace', async () => {
    await writeFile(join(root, '..', 'outside.txt'), 'secret')
    const built = await build([ref('../outside.txt', 1)])
    expect(built.group.refs[0]!.unavailable).toBe('path escapes the session workspace')
  })

  it('rejects an absolute path outside the workspace', async () => {
    const other = await mkdtemp(join(tmpdir(), 'file-ref-outside-'))
    try {
      const file = join(other, 'x.txt')
      await writeFile(file, 'secret')
      const built = await build([ref(file, 1)])
      expect(built.group.refs[0]!.unavailable).toBe('path escapes the session workspace')
    } finally {
      await rm(other, { recursive: true, force: true })
    }
  })

  it('follows the real path, so a symlink cannot leave the workspace', async () => {
    const other = await mkdtemp(join(tmpdir(), 'file-ref-link-'))
    try {
      await writeFile(join(other, 'x.txt'), 'secret')
      try {
        await symlink(other, join(root, 'link'), 'junction')
      } catch {
        return // symlink creation needs privileges on Windows; skip there.
      }
      const built = await build([ref('link/x.txt', 1)])
      expect(built.group.refs[0]!.unavailable).toBe('path escapes the session workspace')
    } finally {
      await rm(other, { recursive: true, force: true })
    }
  })

  it('reads an absolute path inside an added directory', async () => {
    const extra = await mkdtemp(join(tmpdir(), 'file-ref-extra-'))
    try {
      const file = join(extra, 'lib.ts')
      await writeFile(file, 'a\nb')
      const built = await build([ref(file, 2)], [root, extra])
      expect(built.group.refs[0]!.lines).toEqual(['b'])
    } finally {
      await rm(extra, { recursive: true, force: true })
    }
  })

  it('ignores a known root that cannot be resolved', async () => {
    // A deleted / offline add-dir stops granting access; it must not break a
    // read that the cwd already allows.
    await writeFile(join(root, 'a.ts'), 'kept')
    const built = await build([ref('a.ts', 1)], [root, join(root, 'gone-dir')])
    expect(built.group.refs[0]!.lines).toEqual(['kept'])
  })

  it('reaches the main checkout from a worktree cwd', async () => {
    const wt = join(root, '.claude', 'worktrees', 'x')
    await mkdir(wt, { recursive: true })
    await writeFile(join(root, 'pkg.ts'), 'main\ncheckout')
    const built = await build([ref('../../../pkg.ts', 2)], [wt, root])
    expect(built.group.refs[0]!.lines).toEqual(['checkout'])
  })

  it('reports a directory and an empty file', async () => {
    await mkdir(join(root, 'dir'))
    await writeFile(join(root, 'empty.ts'), '')
    const built = await build([ref('dir', 1), ref('empty.ts', 1, 1, 10)])
    expect(built.group.refs[0]!.unavailable).toBe('not a regular file')
    expect(built.group.refs[1]!.unavailable).toBe('file has 0 lines')
  })

  it('reports a start line past EOF', async () => {
    await writeFile(join(root, 'a.ts'), 'only one line')
    const built = await build([ref('a.ts', 9, 12)])
    expect(built.group.refs[0]!.unavailable).toBe('file has 1 line')
  })

  it('keeps the lines that exist when the range overshoots EOF', async () => {
    await writeFile(join(root, 'a.ts'), 'a\nb')
    const built = await build([ref('a.ts', 1, 50)])
    expect(built.group.refs[0]!.lines).toEqual(['a', 'b'])
  })

  it('trims an excerpt that exceeds the per-ref byte cap', async () => {
    const line = 'x'.repeat(120)
    await writeFile(join(root, 'big.ts'), Array.from({ length: 200 }, () => line).join('\n'))
    const built = await build([ref('big.ts', 1, 200)])
    const snap = built.group.refs[0]!
    expect(snap.note).toContain('truncated')
    expect(snap.lines.length).toBeGreaterThan(0)
    expect(Buffer.byteLength(snap.lines.join('\n'), 'utf8')).toBeLessThanOrEqual(FILE_MENTION_REF_MAX_BYTES)
    expect(built.totals.trimmed).toBe(true)
  })

  it('marks later refs unavailable once the message budget is spent', async () => {
    await writeFile(join(root, 'a.ts'), 'aaa')
    await writeFile(join(root, 'b.ts'), 'bbb')
    const built = await build([ref('a.ts', 1), ref('b.ts', 1, 1, 5)], [root], 3)
    expect(built.group.refs[0]!.lines).toEqual(['aaa'])
    expect(built.group.refs[1]!.unavailable).toBe('message budget exhausted by earlier references')
    expect(built.totals.trimmed).toBe(true)
  })

  it('degrades to unavailable without a workspace', async () => {
    const built = await buildFileRangeContextGroup([ref('a.ts', 1)], undefined, {
      signal: signal(),
      totalBudgetBytes: 32 * 1024,
    })
    expect(built.group.refs[0]!.unavailable).toBe('no workspace directory for this session')
  })

  it('marks a ref unavailable when the request is already aborted', async () => {
    await writeFile(join(root, 'a.ts'), 'x')
    const controller = new AbortController()
    controller.abort()
    const built = await buildFileRangeContextGroup([ref('a.ts', 1)], [root], {
      signal: controller.signal,
      totalBudgetBytes: 32 * 1024,
    })
    expect(built.group.refs[0]!.unavailable).toBe('request aborted')
  })
})

describe('composeMentionContext with the file family', () => {
  it('resolves a ranged token from the rewritten text into one envelope', async () => {
    await writeFile(join(root, 'src.ts'), 'alpha\nbeta\ngamma')
    const text = 'look at @src.ts#L2-L3 please'
    const context = await composeMentionContext({
      families: payloadFamilies({ rootsOf: () => [root] }),
      text,
      context: { source: { readTranscript: async () => [] } as never, targetId: 's1', signal: signal() },
    })
    expect(context).not.toBeNull()
    expect(context).toContain('## Referenced files')
    expect(context).toContain('### @src.ts#L2-L3 (lines 2-3)')
    expect(context).toContain('beta\ngamma')
  })

  it('ignores @agent: tokens and plain @file pointers', async () => {
    await writeFile(join(root, 'src.ts'), 'alpha')
    const text = '@agent:reviewer @src.ts'
    const context = await composeMentionContext({
      families: payloadFamilies({ rootsOf: () => [root] }),
      text,
      context: { source: { readTranscript: async () => [] } as never, targetId: 's1', signal: signal() },
    })
    expect(context).toBeNull()
  })

  it('does not claim a @url: token that ends in a range suffix', async () => {
    // The URL family owns that token; a file-only registry must ignore it
    // rather than read `url:https…` as a path.
    const fileOnly = payloadFamilies({ rootsOf: () => [root] }).filter((family) => family.id === 'file')
    const context = await composeMentionContext({
      families: fileOnly,
      text: '@url:https://example.com/a#L1-L2',
      context: { source: { readTranscript: async () => [] } as never, targetId: 's1', signal: signal() },
    })
    expect(context).toBeNull()
  })

  it('dedupes an identical range before it can spend a quota slot', async () => {
    await writeFile(join(root, 'a.ts'), 'alpha\nbeta')
    await writeFile(join(root, 'b.ts'), 'gamma')
    const context = await composeMentionContext({
      families: payloadFamilies({ rootsOf: () => [root] }),
      text: '@a.ts#L1-L2 @a.ts#L1-L2 @b.ts#L1',
      context: { source: { readTranscript: async () => [] } as never, targetId: 's1', signal: signal() },
    })
    expect(context).toContain('refs=2') // the repeat did not starve b.ts
    expect(context!.match(/### @a\.ts#L1-L2/gu)).toHaveLength(1)
    expect(context).toContain('### @b.ts#L1')
    expect(context).toContain('gamma')
  })

  it('keeps two different ranges of one file as two refs', async () => {
    await writeFile(join(root, 'a.ts'), 'l1\nl2\nl3')
    const context = await composeMentionContext({
      families: payloadFamilies({ rootsOf: () => [root] }),
      text: '@a.ts#L1-L2 @a.ts#L2-L3',
      context: { source: { readTranscript: async () => [] } as never, targetId: 's1', signal: signal() },
    })
    expect(context).toContain('refs=2')
    expect(context).toContain('### @a.ts#L1-L2')
    expect(context).toContain('### @a.ts#L2-L3')
  })

  it('treats a leading ./ as the same workspace file', async () => {
    await writeFile(join(root, 'a.ts'), 'alpha\nbeta')
    const context = await composeMentionContext({
      families: payloadFamilies({ rootsOf: () => [root] }),
      text: '@./a.ts#L1-L2 @a.ts#L1-L2',
      context: { source: { readTranscript: async () => [] } as never, targetId: 's1', signal: signal() },
    })
    expect(context).toContain('refs=1')
    expect(context!.match(/### @/gu)).toHaveLength(1)
  })
})
