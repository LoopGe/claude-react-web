import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { PRESENT_GUIDANCE, presentTool } from './present.js'
import { MAIN_THREAD_ONLY_TOOL_NAMES } from '../subagent.js'
import { ToolInputError, type ToolContext } from './types.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'present-tool-'))
  dirs.push(dir)
  return dir
}

function context(cwd: string, extraRoots?: ToolContext['extraRoots']): ToolContext {
  return { cwd, extraRoots, signal: new AbortController().signal }
}

describe('Present tool contract', () => {
  it('publishes the DSH-shaped description, guidance, and schema', () => {
    expect(presentTool).toMatchObject({
      name: 'Present',
      promptOrder: 200,
      readOnlyHint: true,
      guidance: PRESENT_GUIDANCE,
    })
    expect(presentTool.description).toContain('final deliverables')
    expect(presentTool.description).toContain('contents are not copied')
    expect(MAIN_THREAD_ONLY_TOOL_NAMES.has('Present')).toBe(true)
    const schema = presentTool.schema as {
      properties: { files: { description: string; items: { properties: Record<string, unknown> } } }
      required: string[]
    }
    expect(schema.required).toEqual(['files'])
    expect(schema.properties.files.description).toContain('1-2 most important')
    expect(Object.keys(schema.properties.files.items.properties)).toEqual(['path', 'description'])
  })
})

describe('Present tool execution', () => {
  it('records an existing file by absolute path without copying content', async () => {
    const cwd = await tempDir()
    await writeFile(join(cwd, 'report.txt'), 'secret bytes')
    const out = await presentTool.run(
      { files: [{ path: 'report.txt', description: 'M0 report' }] },
      context(cwd),
    )
    expect(out.isError).toBeUndefined()
    expect(out.text).toBe(`Presented ${resolve(cwd, 'report.txt')}`)
    expect(out.text).not.toContain('secret bytes')
  })

  it('accepts an absolute file inside an extra read root', async () => {
    const cwd = await tempDir()
    const extra = await tempDir()
    await writeFile(join(extra, 'chart.png'), 'png')
    const path = resolve(extra, 'chart.png')
    await expect(
      presentTool.run({ files: [{ path }] }, context(cwd, { write: [], read: [extra] })),
    ).resolves.toMatchObject({ text: `Presented ${path}` })
  })

  it('rejects directories, missing files, empty paths, and out-of-range batches', async () => {
    const cwd = await tempDir()
    await mkdir(join(cwd, 'folder'))
    await expect(presentTool.run({ files: [] }, context(cwd))).rejects.toBeInstanceOf(ToolInputError)
    await expect(
      presentTool.run({ files: [{ path: 'missing.txt' }] }, context(cwd)),
    ).rejects.toBeInstanceOf(ToolInputError)
    await expect(
      presentTool.run({ files: [{ path: 'folder' }] }, context(cwd)),
    ).rejects.toBeInstanceOf(ToolInputError)
    await expect(
      presentTool.run({ files: [{ path: '   ' }] }, context(cwd)),
    ).rejects.toBeInstanceOf(ToolInputError)
    const tooMany = Array.from({ length: 9 }, () => ({ path: 'folder' }))
    await expect(presentTool.run({ files: tooMany }, context(cwd))).rejects.toBeInstanceOf(ToolInputError)
  })
})
