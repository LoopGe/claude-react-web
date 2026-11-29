// server/task-output-store.test.ts
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TaskOutputStore } from './task-output-store.js'
import type { TaskOutputChannel, TaskOutputChunk } from '../shared/task-output.js'

const roots: string[] = []

async function tempRoot(): Promise<string> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'task-output-store-'))
  roots.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

function chunk(at: number, text: string, channel: TaskOutputChannel = 'stdout'): TaskOutputChunk {
  return { at, bytes: Buffer.byteLength(text, 'utf8'), channel, text }
}

async function writeRun(
  store: TaskOutputStore,
  sessionId: string,
  taskId: string,
  chunks: readonly TaskOutputChunk[],
  opts: { exitCode?: number; droppedBytes?: number } = {},
): Promise<void> {
  const writer = store.writer(sessionId, taskId)
  if (!writer) throw new Error('writer unavailable')
  writer.append(chunks)
  await writer.finalize(opts)
}

async function segmentNames(dir: string): Promise<string[]> {
  return (await fs.readdir(dir)).filter((name) => name.endsWith('.jsonl')).sort()
}

describe('TaskOutputStore paths', () => {
  it('refuses hostile ids instead of sanitizing them', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root)
    expect(store.writer('../escape', 'task')).toBeNull()
    expect(store.writer('session', 'a/b')).toBeNull()
    expect(store.writer('session', 'x'.repeat(200))).toBeNull()
    expect(store.writer('session', 'task-1')).not.toBeNull()
    await expect(store.read('../escape', 'task')).resolves.toEqual({
      available: false,
      taskId: 'task',
      reason: 'none',
    })
  })

  it('is inert without a state dir', async () => {
    const store = new TaskOutputStore(undefined)
    expect(store.enabled).toBe(false)
    expect(store.writer('session', 'task')).toBeNull()
    await expect(store.read('session', 'task')).resolves.toMatchObject({ available: false })
  })

  it('answers unavailable for a run that never wrote', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root)
    const writer = store.writer('s1', 't1')
    await writer?.finalize()
    await expect(store.read('s1', 't1')).resolves.toMatchObject({ available: false, reason: 'none' })
    // No chunk was ever written, so no run directory exists at all.
    await expect(fs.readdir(join(root, 'task-outputs', 's1', 't1'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('TaskOutputStore segments', () => {
  it('rolls segments at the span budget and names them by their first `at`', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root, { segmentBytes: 40 })
    const dir = join(root, 'task-outputs', 's1', 't1')
    await writeRun(store, 's1', 't1', [
      chunk(0, 'aaaa\n'),
      chunk(5, 'bbbb\n'),
      chunk(10, 'cccc\n'),
    ])
    const names = await segmentNames(dir)
    expect(names.length).toBeGreaterThan(1)
    expect(names[0]).toBe('000000000000000.jsonl')
    // Names sort in offset order and equal the first record's `at`.
    for (const name of names) {
      const raw = await fs.readFile(join(dir, name), 'utf8')
      const first = JSON.parse(raw.split('\n')[0]) as { at: number }
      expect(`${String(first.at).padStart(15, '0')}.jsonl`).toBe(name)
    }
  })

  it('round-trips newlines, quotes, emoji and escapes', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root)
    const text = 'line1\nline2 "quoted" \u0001\u001b[31mred\u001b[0m 👍\n'
    await writeRun(store, 's1', 't1', [chunk(0, text)])
    const page = await store.read('s1', 't1')
    expect(page).toMatchObject({ available: true, total: Buffer.byteLength(text) })
    if (!page.available) throw new Error('unavailable')
    expect(page.chunks.map((c) => c.text).join('')).toBe(text)
    expect(page.complete).toBe(true)
  })

  it('skips a torn tail line and keeps the last complete record', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root)
    await writeRun(store, 's1', 't1', [chunk(0, 'ok\n')])
    const dir = join(root, 'task-outputs', 's1', 't1')
    const name = (await segmentNames(dir))[0]
    await fs.appendFile(join(dir, name), '{"at":2,"c":"stdout","n":3,"t":"tor')
    const page = await store.read('s1', 't1')
    if (!page.available) throw new Error('unavailable')
    expect(page.chunks.map((c) => c.text).join('')).toBe('ok\n')
  })

  it('reports complete false while no meta exists, then the terminal facts', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root)
    const writer = store.writer('s1', 't1')
    writer?.append([chunk(0, 'hello\n')])
    await new Promise((resolve) => setTimeout(resolve, 150))
    const live = await store.read('s1', 't1')
    expect(live).toMatchObject({ available: true, complete: false, total: 6 })
    await writer?.finalize({ exitCode: 3, droppedBytes: 10 })
    const done = await store.read('s1', 't1')
    expect(done).toMatchObject({ available: true, complete: true, exitCode: 3, droppedBytes: 10 })
  })
})

describe('TaskOutputStore reads', () => {
  it('returns the newest page when `before` is absent', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root)
    const chunks = [chunk(0, 'a'.repeat(40)), chunk(40, 'b'.repeat(40)), chunk(80, 'c'.repeat(40))]
    await writeRun(store, 's1', 't1', chunks)
    const page = await store.read('s1', 't1', { bytes: 50 })
    if (!page.available) throw new Error('unavailable')
    expect(page.pageStart).toBe(80)
    expect(page.chunks.map((c) => c.text)).toEqual(['c'.repeat(40)])
    expect(page.pruned).toBe(false)
    expect(page.earliest).toBe(0)
    expect(page.total).toBe(120)
  })

  it('pages backwards with `before` and always keeps one chunk', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root)
    const chunks = [chunk(0, 'a'.repeat(40)), chunk(40, 'b'.repeat(40)), chunk(80, 'c'.repeat(40))]
    await writeRun(store, 's1', 't1', chunks)
    const page = await store.read('s1', 't1', { before: 80, bytes: 1 })
    if (!page.available) throw new Error('unavailable')
    expect(page.chunks.map((c) => c.at)).toEqual([40])
    expect(page.pageStart).toBe(40)
  })

  it('includes the zero-byte decoder tail sitting exactly at `before`', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root)
    await writeRun(store, 's1', 't1', [
      chunk(0, 'abc'),
      { at: 3, bytes: 0, channel: 'stderr', text: '\uFFFD' },
    ])
    const page = await store.read('s1', 't1', { before: 3 })
    if (!page.available) throw new Error('unavailable')
    expect(page.chunks.map((c) => c.text)).toEqual(['abc', '\uFFFD'])
  })

  it('serves a newest window when `before` is past `total` (the spool lags the ring)', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root)
    await writeRun(store, 's1', 't1', [chunk(0, 'aaaa'), chunk(4, 'bbbb')])
    const page = await store.read('s1', 't1', { before: 200 })
    if (!page.available) throw new Error('unavailable')
    expect(page.chunks.map((c) => c.text)).toEqual(['aaaa', 'bbbb'])
    expect(page.pageStart).toBe(0)
    expect(page.total).toBe(8)
  })

  it('reports an empty page at the retained start', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root)
    await writeRun(store, 's1', 't1', [chunk(0, 'aaaa')])
    const page = await store.read('s1', 't1', { before: 0 })
    if (!page.available) throw new Error('unavailable')
    expect(page.chunks).toEqual([])
    expect(page.pageStart).toBe(0)
  })

  it('caps a page by record count so tiny chunks cannot explode it', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root)
    const chunks: TaskOutputChunk[] = []
    for (let i = 0; i < 2100; i++) chunks.push(chunk(i, 'x'))
    await writeRun(store, 's1', 't1', chunks)
    const page = await store.read('s1', 't1')
    if (!page.available) throw new Error('unavailable')
    expect(page.chunks.length).toBeLessThanOrEqual(2048)
    expect(page.pageStart).toBeGreaterThan(0)
  })
})

describe('TaskOutputStore retention', () => {
  it('evicts the oldest segment past the per-run cap and keeps `total`', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root, { runBytes: 60, segmentBytes: 32 })
    const chunks: TaskOutputChunk[] = []
    for (let i = 0; i < 20; i++) chunks.push(chunk(i * 3, 'abc'))
    await writeRun(store, 's1', 't1', chunks)
    const page = await store.read('s1', 't1')
    if (!page.available) throw new Error('unavailable')
    expect(page.total).toBe(60)
    expect(page.earliest).toBeGreaterThan(0)
    expect(page.pruned).toBe(true)
  })

  it('evicts the oldest-finalized run past the per-session cap', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root, { runBytes: 10_000, sessionBytes: 200, sessionPruneDebounceMs: 0 })
    const big = 'y'.repeat(120)
    await writeRun(store, 's1', 'old', [chunk(0, big)])
    await new Promise((resolve) => setTimeout(resolve, 5))
    await writeRun(store, 's1', 'new', [chunk(0, big)])
    await new Promise((resolve) => setTimeout(resolve, 20))
    const dir = join(root, 'task-outputs', 's1')
    expect((await fs.readdir(dir)).sort()).toEqual(['new'])
    await expect(store.read('s1', 'new')).resolves.toMatchObject({ available: true })
  })

  it('never evicts an unfinished run for the session cap', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root, { runBytes: 10_000, sessionBytes: 200, sessionPruneDebounceMs: 0 })
    const writer = store.writer('s1', 'live')
    writer?.append([chunk(0, 'y'.repeat(120))])
    await new Promise((resolve) => setTimeout(resolve, 120))
    await writeRun(store, 's1', 'done', [chunk(0, 'y'.repeat(120))])
    await new Promise((resolve) => setTimeout(resolve, 20))
    await expect(store.read('s1', 'live')).resolves.toMatchObject({ available: true, complete: false })
  })

  it('removes a session directory and refuses further writes', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root)
    await writeRun(store, 's1', 't1', [chunk(0, 'hi')])
    await store.removeSession('s1')
    await expect(fs.readdir(join(root, 'task-outputs', 's1'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(store.writer('s1', 't2')).toBeNull()
    store.revive('s1')
    expect(store.writer('s1', 't2')).not.toBeNull()
  })

  it('sweeps run directories the session no longer knows about, once', async () => {
    const root = await tempRoot()
    const store = new TaskOutputStore(root)
    await writeRun(store, 's1', 'keep', [chunk(0, 'hi')])
    await writeRun(store, 's1', 'orphan', [chunk(0, 'hi')])
    await store.reconcile('s1', new Set(['keep']))
    expect((await fs.readdir(join(root, 'task-outputs', 's1'))).sort()).toEqual(['keep'])
    // One sweep per process: a later orphan is left alone (bounded, not fatal).
    await writeRun(store, 's1', 'later', [chunk(0, 'hi')])
    await store.reconcile('s1', new Set(['keep']))
    expect((await fs.readdir(join(root, 'task-outputs', 's1'))).sort()).toEqual(['keep', 'later'])
  })

  it('seals a failed write into meta.json and keeps what already landed', async () => {
    const root = await tempRoot()
    // Tiny segments force a rollover on the second append; making the NEXT
    // segment's path a directory turns that open into EISDIR.
    const store = new TaskOutputStore(root, { segmentBytes: 32 })
    const dir = join(root, 'task-outputs', 'session', 'run')
    const writer = store.writer('session', 'run')
    if (!writer) throw new Error('writer unavailable')
    writer.append([chunk(0, 'aaaaaaaa')])
    await new Promise((resolve) => setTimeout(resolve, 20))
    await fs.mkdir(join(dir, '000000000000008.jsonl'), { recursive: true })
    writer.append([chunk(8, 'bbbbbbbb')])
    await writer.finalize({ exitCode: 1 })

    const page = await store.read('session', 'run')
    if (page.available !== true) throw new Error('expected the first segment to survive')
    expect(page.complete).toBe(true)
    expect(page.error).toBeTruthy()
    expect(page.chunks.map((c) => c.text)).toEqual(['aaaaaaaa'])
  })
})
