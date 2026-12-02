import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createTranscriptIO } from './io.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'transcript-io-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('createTranscriptIO', () => {
  it('walks a root and exposes only root-relative paths plus opaque refs', async () => {
    await mkdir(join(root, 'project-a'), { recursive: true })
    await writeFile(join(root, 'project-a', 's1.jsonl'), 'hello\n', 'utf8')
    const io = createTranscriptIO({ roots: { 'claude.projects': root } })
    const files = await io.walk('claude.projects')
    expect(files).toHaveLength(1)
    expect(files[0].relPath).toBe('project-a/s1.jsonl')
    expect(files[0]).not.toHaveProperty('path')
    expect(files[0].ref).not.toContain(root)
  })

  it('refuses a relative root and an unknown ref', async () => {
    const io = createTranscriptIO({ roots: { 'claude.projects': 'relative/projects' } })
    await expect(io.walk('claude.projects')).rejects.toThrow('not absolute')
    const good = createTranscriptIO({ roots: { 'claude.projects': root } })
    await expect(good.read({ ref: 'nope' })).rejects.toThrow('unknown or stale')
  })

  it('refuses a full read over the cap but truncates a head read', async () => {
    const file = join(root, 'big.jsonl')
    await writeFile(file, 'x'.repeat(100), 'utf8')
    const io = createTranscriptIO({ roots: { 'claude.projects': root } })
    const [entry] = await io.walk('claude.projects')
    await expect(io.read(entry, { maxBytes: 10 })).rejects.toThrow('exceeds the read cap')
    expect(await io.read(entry, { maxBytes: 10, from: 'start' })).toBe('x'.repeat(10))
    expect(await io.read(entry, { maxBytes: 10, from: 'end' })).toBe('x'.repeat(10))
  })

  it('rejects a permission before touching the filesystem', async () => {
    const deny = () => {
      throw new Error('denied')
    }
    const io = createTranscriptIO({
      roots: { 'claude.projects': root },
      assertPermission: deny,
    })
    await expect(io.walk('claude.projects')).rejects.toThrow('denied')
  })
})
