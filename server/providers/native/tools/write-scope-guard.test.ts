import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeReadState } from '../read-state.js'
import { createEditTool } from './edit.js'
import { createReadTool } from './read.js'
import { writeTool } from './write.js'
import { notebookEditTool } from './notebook-edit.js'
import { ToolInputError, type ToolContext } from './types.js'

let dir: string | undefined

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = undefined
})

function deniedGuard() {
  return vi.fn<(targetPath: string) => Promise<void>>(async () => {
    throw new ToolInputError('write blocked by test guard')
  })
}

function context(cwd: string, overrides: Partial<ToolContext> = {}): ToolContext {
  return { cwd, signal: new AbortController().signal, ...overrides }
}

describe('write-scope guard wiring', () => {
  it('Write calls the guard with the final target and does not create the file when denied', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-guard-write-'))
    const guard = deniedGuard()
    await expect(writeTool.run(
      { file_path: 'sub/a.txt', content: 'x' },
      context(dir, { assertWriteAllowed: guard }),
    )).rejects.toThrow('write blocked by test guard')
    expect(guard).toHaveBeenCalledTimes(1)
    expect(guard.mock.calls[0][0]).toMatch(/sub[\\/]a\.txt$/)
    expect(existsSync(join(dir, 'sub/a.txt'))).toBe(false)
  })

  it('Write still runs the guard when sandboxEscalation skips root containment', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-guard-write-escalate-'))
    const outside = await mkdtemp(join(tmpdir(), 'native-guard-outside-'))
    try {
      const guard = deniedGuard()
      const target = join(outside, 'escaped.txt')
      await expect(writeTool.run(
        { file_path: target, content: 'x' },
        context(dir, { sandboxEscalation: { mode: 'danger-full-access' }, assertWriteAllowed: guard }),
      )).rejects.toThrow('write blocked by test guard')
      expect(guard).toHaveBeenCalledTimes(1)
      expect(guard.mock.calls[0][0]).toContain('escaped.txt')
      expect(existsSync(target)).toBe(false)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('Edit calls the guard with the resolved real target and leaves the file untouched when denied', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-guard-edit-'))
    await writeFile(join(dir, 'a.txt'), 'foo bar foo')
    const state = new NativeReadState()
    const readTool = createReadTool(state)
    const editTool = createEditTool(state)
    await readTool.run({ file_path: 'a.txt' }, context(dir))
    const guard = deniedGuard()
    await expect(editTool.run(
      { file_path: 'a.txt', old_string: 'bar', new_string: 'baz' },
      context(dir, { assertWriteAllowed: guard }),
    )).rejects.toThrow('write blocked by test guard')
    expect(guard).toHaveBeenCalledTimes(1)
    expect(guard.mock.calls[0][0]).toMatch(/a\.txt$/)
    expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe('foo bar foo')
  })

  it('NotebookEdit calls the guard with the resolved target and leaves the notebook untouched when denied', async () => {
    dir = await mkdtemp(join(tmpdir(), 'native-guard-notebook-'))
    const notebook = {
      cells: [{ cell_type: 'markdown', id: 'cell-1', source: 'old', metadata: {} }],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    }
    const raw = JSON.stringify(notebook)
    await writeFile(join(dir, 'nb.ipynb'), raw)
    const guard = deniedGuard()
    await expect(notebookEditTool.run(
      { notebook_path: 'nb.ipynb', cell_id: 'cell-1', new_source: 'new', edit_mode: 'replace' },
      context(dir, { assertWriteAllowed: guard }),
    )).rejects.toThrow('write blocked by test guard')
    expect(guard).toHaveBeenCalledTimes(1)
    expect(guard.mock.calls[0][0]).toMatch(/nb\.ipynb$/)
    expect(await readFile(join(dir, 'nb.ipynb'), 'utf8')).toBe(raw)
  })
})
