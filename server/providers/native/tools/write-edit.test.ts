// server/providers/native/tools/write-edit.test.ts
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createEditTool } from './edit.js'
import { createReadTool } from './read.js'
import { writeTool } from './write.js'
import { NativeReadState } from '../read-state.js'
import * as fileRead from '../file-read.js'
import { MAX_EDIT_BYTES, readNativeTarget, resolveNativeReadTarget } from '../file-read.js'

vi.mock('../file-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../file-read.js')>()
  return { ...actual, withNativeFile: vi.fn(actual.withNativeFile) }
})

const withNativeFileMock = vi.mocked(fileRead.withNativeFile)
const realWithNativeFile = withNativeFileMock.getMockImplementation()!

let dir: string
let state: NativeReadState
let readTool: ReturnType<typeof createReadTool>
let editTool: ReturnType<typeof createEditTool>

afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }) })
beforeEach(() => {
  // Reset (not just clear): a leaked mockImplementationOnce from an earlier
  // test would otherwise be consumed by this test's unrelated first call.
  withNativeFileMock.mockReset()
  withNativeFileMock.mockImplementation(realWithNativeFile)
  state = new NativeReadState()
  readTool = createReadTool(state)
  editTool = createEditTool(state)
})

const ctx = (cwd: string) => ({ cwd, signal: new AbortController().signal })
const memCtx = (cwd: string, roots: { write?: string[]; read?: string[] }) => ({
  cwd,
  signal: new AbortController().signal,
  extraRoots: { write: roots.write ?? [], read: roots.read ?? [] },
})
const input = (old_string: string, new_string: string, replace_all?: boolean) => ({
  file_path: 'a.txt', old_string, new_string, ...(replace_all === undefined ? {} : { replace_all }),
})

async function modelRead(path = 'a.txt') {
  await readTool.run({ file_path: path }, ctx(dir))
}

async function hostSeed(path: string) {
  const target = await resolveNativeReadTarget(dir, path)
  const { result, observation } = await readNativeTarget(target, {
    maxBytes: (await stat(target.realPath)).size,
    encoding: 'base64',
    signal: new AbortController().signal,
  })
  expect(result.truncated).toBe(false)
  state.observeHost(observation!)
  await state.seedReadState(dir, path, Math.floor((await stat(join(dir, path))).mtimeMs))
}

function controlNextHandle(wrap: (handle: FileHandle) => FileHandle) {
  withNativeFileMock.mockImplementationOnce((async (target, signal, fn, opts) =>
    realWithNativeFile(target, signal, async (handle) => fn(wrap(handle)), opts)
  ) as typeof fileRead.withNativeFile)
}

function wrappedHandle(handle: FileHandle, overrides: Partial<Record<keyof FileHandle, unknown>>): FileHandle {
  return new Proxy(handle, {
    get(target, property) {
      if (property in overrides) return overrides[property as keyof FileHandle]
      const value = Reflect.get(target, property, target) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

describe('writeTool', () => {
  it('creates a file including parent directories', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-write-'))
    await writeTool.run({ file_path: 'sub/a.txt', content: 'hello' }, ctx(dir))
    expect(await readFile(join(dir, 'sub/a.txt'), 'utf-8')).toBe('hello')
  })

  it('replaces an existing file', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-write-'))
    await writeFile(join(dir, 'a.txt'), 'old')
    await writeTool.run({ file_path: 'a.txt', content: 'new' }, ctx(dir))
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('new')
  })
})

describe('editTool', () => {
  it('replaces a unique match after a read', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), 'foo bar foo')
    await modelRead()
    await editTool.run(input(' bar ', ' baz '), ctx(dir))
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('foo baz foo')
  })

  it('edits after a partial mid-file read of the current version', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), Array.from({ length: 100 }, (_, i) => `line-${i + 1}`).join('\n'))
    await readTool.run({ file_path: 'a.txt', offset: 50, limit: 5 }, ctx(dir))
    await editTool.run(input('line-90', 'edited-90'), ctx(dir))
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toContain('edited-90')
  })

  it('rejects without a current read', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), 'foo')
    await expect(editTool.run(input('foo', 'bar'), ctx(dir))).rejects.toThrow(/read/i)
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('foo')
  })

  it('rejects a stale version until a fresh read', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), 'foo')
    await modelRead()
    await writeFile(join(dir, 'a.txt'), 'external')
    await expect(editTool.run(input('external', 'changed'), ctx(dir))).rejects.toThrow(/changed|read/i)
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('external')

    await modelRead()
    await editTool.run(input('external', 'changed'), ctx(dir))
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('changed')
  })

  it('rejects invalid UTF-8 and NUL file content without changing bytes', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    for (const [name, bytes] of [
      ['invalid.txt', Buffer.from([0x61, 0xff, 0x62])],
      ['nul.txt', Buffer.from([0x61, 0, 0x62])],
    ] as const) {
      await writeFile(join(dir, name), bytes)
      await hostSeed(name)
      await expect(editTool.run({ ...input('a', 'x'), file_path: name }, ctx(dir))).rejects.toThrow(/UTF-8|NUL/i)
      expect(await readFile(join(dir, name))).toEqual(bytes)
    }
  })

  it('rejects NUL in new_string and an empty old_string', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), 'abc')
    await modelRead()
    await expect(editTool.run(input('b', 'x\0y'), ctx(dir))).rejects.toThrow(/NUL/i)
    await expect(editTool.run(input('', 'x'), ctx(dir))).rejects.toThrow(/old_string/i)
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('abc')
  })

  it('throws when old_string appears more than once without replace_all', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), 'foo foo')
    await modelRead()
    await expect(editTool.run(input('foo', 'x'), ctx(dir))).rejects.toThrow('appears 2 times')
  })

  it('replace_all replaces every match', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), 'foo foo')
    await modelRead()
    await editTool.run(input('foo', 'x', true), ctx(dir))
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('x x')
  })

  it('empty new_string deletes the match', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), 'abXcd')
    await modelRead()
    await editTool.run(input('X', ''), ctx(dir))
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('abcd')
  })

  it('throws when old_string is absent', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), 'abc')
    await modelRead()
    await expect(editTool.run(input('zzz', 'x'), ctx(dir))).rejects.toThrow('not found')
  })

  it('inserts replacement-pattern characters literally', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), 'foo')
    await modelRead()
    await editTool.run(input('foo', '$&$&'), ctx(dir))
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('$&$&')
  })

  it('rejects an original over 8 MiB after reading only the edit cap', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    const bytes = Buffer.alloc(MAX_EDIT_BYTES + 1024 * 1024, 0x61)
    await writeFile(join(dir, 'a.txt'), bytes)
    await hostSeed('a.txt')
    let streamed = 0
    controlNextHandle((handle) => wrappedHandle(handle, {
      createReadStream: (options: Parameters<FileHandle['createReadStream']>[0]) => {
        const stream = handle.createReadStream(options)
        stream.on('data', (chunk: string | Buffer) => {
          streamed += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
        })
        return stream
      },
    }))

    await expect(editTool.run(input('aaa', 'b'), ctx(dir))).rejects.toThrow(/8 MiB/i)
    expect(streamed).toBeLessThan(bytes.length)
    expect(streamed).toBeLessThanOrEqual(MAX_EDIT_BYTES + 64 * 1024)
    expect((await stat(join(dir, 'a.txt'))).size).toBe(bytes.length)
  }, 20000)

  it('precomputes replace_all overflow using UTF-8 bytes before writing', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    const original = 'a'.repeat(MAX_EDIT_BYTES)
    const originalBytes = Buffer.from(original, 'utf8')
    expect(originalBytes).toHaveLength(MAX_EDIT_BYTES)
    await writeFile(join(dir, 'a.txt'), originalBytes)
    await hostSeed('a.txt')

    await expect(editTool.run(input('a', 'é', true), ctx(dir))).rejects.toThrow(/8 MiB/i)
    expect((await readFile(join(dir, 'a.txt'))).equals(originalBytes)).toBe(true)
  }, 20000)

  it('rejects replace_all expansion over 8 MiB before allocation', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    const original = 'x'.repeat(1024)
    await writeFile(join(dir, 'a.txt'), original)
    await modelRead()

    await expect(editTool.run(input('x', 'y'.repeat(9000), true), ctx(dir))).rejects.toThrow(/8 MiB/i)
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe(original)
  })

  it.each([
    { name: 'shortening', replacement: '' },
    { name: 'expansion', replacement: 'a much longer replacement' },
  ])('truncates and verifies $name edits from position zero', async ({ replacement }) => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), 'prefix-MIDDLE-suffix')
    await modelRead()
    await editTool.run(input('MIDDLE', replacement), ctx(dir))
    const expected = `prefix-${replacement}-suffix`
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe(expected)

    await editTool.run(input('prefix-', 'PREFIX-'), ctx(dir))
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe(`PREFIX-${replacement}-suffix`)
  })

  it('rejects a same-handle change after its internal read without overwriting it', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), 'before')
    await modelRead()
    let changed = false
    controlNextHandle((handle) => wrappedHandle(handle, {
      stat: async (options?: { bigint?: boolean }) => {
        if (!changed) {
          changed = true
          await writeFile(join(dir, 'a.txt'), 'external')
        }
        return handle.stat(options)
      },
    }))

    await expect(editTool.run(input('before', 'edited'), ctx(dir))).rejects.toThrow(/changed/i)
    expect(changed).toBe(true)
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('external')
    await expect(state.assertEditable(dir, 'a.txt')).rejects.toThrow(/read|changed/i)
  })

  it('does not seed changed readback bytes', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), 'before')
    await modelRead()
    let truncated = false
    controlNextHandle((handle) => wrappedHandle(handle, {
      truncate: async (len?: number) => {
        truncated = true
        return handle.truncate(len)
      },
      read: async (buffer: Buffer, offset: number, length: number, position: number) => {
        const result = await handle.read(buffer, offset, length, position)
        if (truncated && position === 0 && result.bytesRead > 0) buffer[offset] ^= 1
        return result
      },
    }))

    // Different output length guarantees the file identity changes on every
    // filesystem/timestamp granularity, so the stale observation cannot match.
    await expect(editTool.run(input('before', 'edited-longer'), ctx(dir))).rejects.toThrow(/readback|changed|verify/i)
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('edited-longer')
    await expect(state.assertEditable(dir, 'a.txt')).rejects.toThrow(/read|changed/i)
  })

  it('does not seed when the file changes after the last expected readback byte', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), 'before')
    await modelRead()
    let truncated = false
    controlNextHandle((handle) => wrappedHandle(handle, {
      truncate: async (len?: number) => {
        truncated = true
        return handle.truncate(len)
      },
      read: async (buffer: Buffer, offset: number, length: number, position: number) => {
        const result = await handle.read(buffer, offset, length, position)
        if (truncated && position === 0 && result.bytesRead > 0) {
          await writeFile(join(dir, 'a.txt'), 'external')
        }
        return result
      },
    }))

    await expect(editTool.run(input('before', 'edited'), ctx(dir))).rejects.toThrow(/changed|readback|verify/i)
    expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('external')
    await expect(state.assertEditable(dir, 'a.txt')).rejects.toThrow(/read|changed/i)
  })

  it('caps readback of an externally extended file at nextByteLength plus one', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-edit-'))
    await writeFile(join(dir, 'a.txt'), 'before')
    await modelRead()
    let requested = 0
    let truncated = false
    controlNextHandle((handle) => wrappedHandle(handle, {
      truncate: async (len?: number) => {
        await handle.truncate(len)
        await handle.write(Buffer.from('x'), 0, 1, 100)
        truncated = true
      },
      read: async (buffer: Buffer, offset: number, length: number, position: number) => {
        if (truncated) requested += length
        return handle.read(buffer, offset, length, position)
      },
    }))

    await expect(editTool.run(input('before', 'ok'), ctx(dir))).rejects.toThrow(/readback|changed|verify/i)
    expect(requested).toBeLessThanOrEqual(Buffer.byteLength('ok') + 1)
    await expect(state.assertEditable(dir, 'a.txt')).rejects.toThrow(/read|changed/i)
  })
})

describe('memory roots / additional working directories (extraRoots)', () => {
  async function layout() {
    dir = await mkdtemp(join(tmpdir(), 'native-mem-'))
    const cwd = join(dir, 'cwd')
    const memory = join(dir, 'memory')
    const outside = join(dir, 'outside')
    await mkdir(cwd)
    await mkdir(memory)
    await mkdir(outside)
    return { cwd, memory, outside }
  }

  it('Write rejects an absolute path outside the cwd without roots', async () => {
    const { cwd, outside } = await layout()
    const file = join(outside, 'x.txt')
    await expect(writeTool.run({ file_path: file, content: 'x' }, ctx(cwd))).rejects.toThrow(/escapes/i)
  })

  it('Write creates a file inside a write root outside the cwd', async () => {
    const { cwd, memory } = await layout()
    const file = join(memory, 'm.txt')
    await writeTool.run({ file_path: file, content: 'hello' }, memCtx(cwd, { write: [memory] }))
    expect(await readFile(file, 'utf-8')).toBe('hello')
  })

  it('Write still rejects a target outside the cwd and every write root', async () => {
    const { cwd, memory, outside } = await layout()
    const file = join(outside, 'x.txt')
    await expect(writeTool.run({ file_path: file, content: 'x' }, memCtx(cwd, { write: [memory] })))
      .rejects.toThrow(/escapes/i)
  })

  it('Write is not authorized by a read-only root', async () => {
    const { cwd, memory } = await layout()
    const file = join(memory, 'm.txt')
    await expect(writeTool.run({ file_path: file, content: 'x' }, memCtx(cwd, { read: [memory] })))
      .rejects.toThrow(/escapes/i)
  })

  it('Read reads a file inside a read root outside the cwd', async () => {
    const { cwd, memory } = await layout()
    const file = join(memory, 'm.txt')
    await writeFile(file, 'memory line\n')
    const res = await readTool.run({ file_path: file }, memCtx(cwd, { read: [memory] }))
    expect(res.text).toContain('     1\tmemory line')
  })

  it('Read is not authorized by a write-only root', async () => {
    const { cwd, memory } = await layout()
    const file = join(memory, 'm.txt')
    await writeFile(file, 'memory')
    await expect(readTool.run({ file_path: file }, memCtx(cwd, { write: [memory] }))).rejects.toThrow(/escapes/i)
  })

  it('Edit edits a memory file after a read', async () => {
    const { cwd, memory } = await layout()
    const file = join(memory, 'm.txt')
    await writeFile(file, 'foo bar')
    const c = memCtx(cwd, { write: [memory], read: [memory] })
    await readTool.run({ file_path: file }, c)
    await editTool.run({ file_path: file, old_string: 'bar', new_string: 'baz' }, c)
    expect(await readFile(file, 'utf-8')).toBe('foo baz')
  })

  it('Edit still requires read evidence for a memory file', async () => {
    const { cwd, memory } = await layout()
    const file = join(memory, 'm.txt')
    await writeFile(file, 'foo')
    const c = memCtx(cwd, { write: [memory], read: [memory] })
    await expect(editTool.run({ file_path: file, old_string: 'foo', new_string: 'bar' }, c)).rejects.toThrow(/read/i)
    expect(await readFile(file, 'utf-8')).toBe('foo')
  })

  it('Edit is not authorized by a read-only root', async () => {
    const { cwd, memory } = await layout()
    const file = join(memory, 'm.txt')
    await writeFile(file, 'foo')
    await readTool.run({ file_path: file }, memCtx(cwd, { read: [memory] }))
    await expect(editTool.run({ file_path: file, old_string: 'foo', new_string: 'bar' }, memCtx(cwd, { read: [memory] })))
      .rejects.toThrow(/escapes/i)
    expect(await readFile(file, 'utf-8')).toBe('foo')
  })
})

describe('additional working directories', () => {
  async function layout() {
    dir = await mkdtemp(join(tmpdir(), 'native-add-dir-'))
    const cwd = join(dir, 'cwd')
    const extra = join(dir, 'shared')
    const outside = join(dir, 'outside')
    await mkdir(cwd)
    await mkdir(extra)
    await mkdir(outside)
    return { cwd, extra, outside }
  }

  it('Write creates a file inside an additional directory (write+read roots)', async () => {
    const { cwd, extra } = await layout()
    const file = join(extra, 'note.txt')
    await writeTool.run({ file_path: file, content: 'hello' }, memCtx(cwd, { write: [extra], read: [extra] }))
    expect(await readFile(file, 'utf-8')).toBe('hello')
  })

  it('Read reads a file inside an additional directory', async () => {
    const { cwd, extra } = await layout()
    const file = join(extra, 'note.txt')
    await writeFile(file, 'shared line\n')
    const res = await readTool.run({ file_path: file }, memCtx(cwd, { write: [extra], read: [extra] }))
    expect(res.text).toContain('     1\tshared line')
  })

  it('still rejects a target that escapes the additional directory through ..', async () => {
    const { cwd, extra } = await layout()
    const file = join(extra, '..', 'outside', 'x.txt')
    await expect(
      writeTool.run({ file_path: file, content: 'x' }, memCtx(cwd, { write: [extra], read: [extra] })),
    ).rejects.toThrow(/escapes/i)
  })

  it('Edit edits an additional-directory file only after a read', async () => {
    const { cwd, extra } = await layout()
    const file = join(extra, 'note.txt')
    await writeFile(file, 'foo bar')
    const c = memCtx(cwd, { write: [extra], read: [extra] })
    await readTool.run({ file_path: file }, c)
    await editTool.run({ file_path: file, old_string: 'bar', new_string: 'baz' }, c)
    expect(await readFile(file, 'utf-8')).toBe('foo baz')
  })
})

describe('writeTool real-path fence', () => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  async function layout() {
    dir = await mkdtemp(join(tmpdir(), 'native-write-fence-'))
    const cwd = join(dir, 'cwd')
    const outside = join(dir, 'outside')
    const inside = join(cwd, 'inside')
    await mkdir(cwd)
    await mkdir(outside)
    await mkdir(inside)
    return { cwd, outside, inside }
  }

  it('rejects a directory link whose real target escapes the cwd', async () => {
    const { cwd, outside } = await layout()
    await symlink(outside, join(cwd, 'link-out'), linkType)
    await expect(writeTool.run({ file_path: 'link-out/escape.txt', content: 'x' }, ctx(cwd)))
      .rejects.toThrow(/escapes/i)
    expect(existsSync(join(outside, 'escape.txt'))).toBe(false)
  })

  it('writes through a directory link that stays inside the cwd', async () => {
    const { cwd, inside } = await layout()
    await symlink(inside, join(cwd, 'link-in'), linkType)
    await writeTool.run({ file_path: 'link-in/ok.txt', content: 'inside' }, ctx(cwd))
    expect(await readFile(join(inside, 'ok.txt'), 'utf-8')).toBe('inside')
  })
})

describe('file tool one-shot escalation grant', () => {
  async function outsideLayout() {
    dir = await mkdtemp(join(tmpdir(), 'native-file-escalation-'))
    const cwd = join(dir, 'cwd')
    const outside = join(dir, 'outside')
    await mkdir(cwd)
    await mkdir(outside)
    return { cwd, outside }
  }
  const grant = { mode: 'danger-full-access' as const }

  it('Write outside cwd fails without a grant and succeeds with ctx.sandboxEscalation', async () => {
    const { cwd, outside } = await outsideLayout()
    const target = join(outside, 'new.txt')
    await expect(writeTool.run({ file_path: target, content: 'blocked' }, ctx(cwd)))
      .rejects.toThrow(/escapes/i)
    expect(existsSync(target)).toBe(false)

    await writeTool.run({ file_path: target, content: 'granted' }, { ...ctx(cwd), sandboxEscalation: grant })
    expect(await readFile(target, 'utf-8')).toBe('granted')
  })

  it('Edit outside cwd fails without a grant after a read observation and succeeds with ctx.sandboxEscalation', async () => {
    const { cwd, outside } = await outsideLayout()
    const file = join(outside, 'note.txt')
    await writeFile(file, 'foo bar')
    // Edit still requires a prior read observation; seed one for the outside
    // target through the escalated resolver directly.
    const target = await resolveNativeReadTarget(cwd, file, undefined, { allowOutsideRoots: true })
    state.observeModelRead(target)

    await expect(editTool.run({ file_path: file, old_string: 'bar', new_string: 'baz' }, ctx(cwd)))
      .rejects.toThrow(/escapes/i)
    expect(await readFile(file, 'utf-8')).toBe('foo bar')

    await editTool.run(
      { file_path: file, old_string: 'bar', new_string: 'baz' },
      { ...ctx(cwd), sandboxEscalation: grant },
    )
    expect(await readFile(file, 'utf-8')).toBe('foo baz')
  })

  it('Write and Edit schemas advertise operation-scoped escalation fields', () => {
    for (const [tool, required] of [
      [writeTool, ['file_path', 'content']],
      [editTool, ['file_path', 'old_string', 'new_string']],
    ] as const) {
      expect(tool.sandboxEscalation, tool.name).toBe('operation')
      const schema = tool.schema as {
        type?: string
        required?: string[]
        properties: Record<string, Record<string, unknown>>
      }
      expect(schema.type, tool.name).toBe('object')
      expect(schema.required, tool.name).toEqual(required)
      expect(schema.properties.sandbox_permissions, tool.name).toMatchObject({
        type: 'string',
        enum: ['danger-full-access'],
      })
      expect(schema.properties.justification, tool.name).toMatchObject({ type: 'string' })
      expect(String(schema.properties.sandbox_permissions.description), tool.name).toContain('Always ask mode')
      expect(String(schema.properties.justification.description), tool.name).toContain('sandbox_permissions')
    }
  })
})
