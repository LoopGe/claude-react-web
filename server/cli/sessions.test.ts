import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { tempDir, rmRf } from '../__test-utils__/index.js'

import { SessionStore } from '../persistence.js'
import { sessionsGroup } from './sessions.js'
import { runCliCommand } from './index.js'
import { parseArgs } from './parser.js'
import { CliContext } from './types.js'
import type { StorageStatsSnapshot } from '../../shared/storage-stats.js'

describe('sessions group', () => {
  let dir: string
  let ctx: CliContext
  beforeEach(async () => { dir = tempDir('cli-sessions'); ctx = { stateDir: dir } })
  afterEach(() => rmRf(dir))
  const sub = (n: string) => sessionsGroup.subcommands.find((s) => s.name === n)!

  const seed = async (): Promise<void> => {
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    const now = Date.now()
    store.upsert({
      id: 's1',
      title: 'hello',
      provider: 'native',
      createdAt: now,
      lastActivityAt: now,
      messageCount: 1,
      cwd: '/tmp',
      model: 'claude-haiku-4-5',
      terminated: false,
    })
    await store.flush()
  }

  it('lists persisted sessions', async () => {
    await seed()
    const out = await sub('list').run(ctx, parseArgs([]))
    const sessions = (out as { sessions: Array<{ id: string }> }).sessions
    expect(sessions.map((s) => s.id)).toContain('s1')
  })

  it('deletes a persisted session only with --yes', async () => {
    await seed()
    await expect(sub('delete').run(ctx, parseArgs(['s1'], { minPositional: 1, maxPositional: 1 }))).rejects.toThrow(/--yes/)
    const res = await sub('delete').run(ctx, parseArgs(['s1', '--yes'], { minPositional: 1, maxPositional: 1 }))
    expect((res as { deleted: string }).deleted).toBe('s1')
    const after = await sub('list').run(ctx, parseArgs([]))
    expect((after as { sessions: Array<{ id: string }> }).sessions.map((s) => s.id)).not.toContain('s1')
  })

  it('reports read-only storage stats with session metadata and --top', async () => {
    await seed()
    const put = async (rel: string, content: string): Promise<void> => {
      const full = join(dir, rel)
      await fs.mkdir(dirname(full), { recursive: true })
      await fs.writeFile(full, content, 'utf8')
    }
    await put('native-sessions/s1/session.v1.jsonl', 'x'.repeat(10))
    await put('transcripts/s1.ndjson', 'y'.repeat(5))
    await put('native-sessions/s2/session.v1.jsonl', 'z'.repeat(20))

    const spec = { string: ['top'] }
    const full = (await sub('stats').run(ctx, parseArgs([], spec))) as StorageStatsSnapshot
    expect(full.totals.bytes).toBe(35)
    expect(full.sessionCount).toBe(2)
    expect(full.sessions.map((s) => s.id)).toEqual(['s2', 's1'])
    expect(full.sessions[1]!.title).toBe('hello')
    expect(full.sessions[1]!.breakdown).toMatchObject({ sessionLog: 10, transcriptSidecar: 5 })
    expect(sub('stats').render(full)).toContain('Storage total: 35 B')

    const top1 = (await sub('stats').run(ctx, parseArgs(['--top', '1'], spec))) as StorageStatsSnapshot
    expect(top1.sessions.map((s) => s.id)).toEqual(['s2'])
    expect(top1.sessionsTruncated).toBe(true)
    expect(sub('stats').render(top1)).toContain('1 of 2 sessions shown')
  })

  it('rejects an invalid --top value', async () => {
    await expect(sub('stats').run(ctx, parseArgs(['--top', '0'], { string: ['top'] }))).rejects.toThrow(/invalid --top/)
    await expect(sub('stats').run(ctx, parseArgs(['--top', 'abc'], { string: ['top'] }))).rejects.toThrow(/invalid --top/)
  })

  it('compresses legacy logs via --all and reports totals', async () => {
    const put = async (rel: string, content: string): Promise<void> => {
      const full = join(dir, rel)
      await fs.mkdir(dirname(full), { recursive: true })
      await fs.writeFile(full, content, 'utf8')
    }
    const header = JSON.stringify({ type: 'session/header', v: 3, id: 's1', cwd: '/repo', createdAt: 1, isSeeded: false, inheritedEventCount: 0 }) + '\n'
    await put('native-sessions/s1/session.v1.jsonl', header)
    await expect(sub('compress').run(ctx, parseArgs([], { boolean: ['all'] }))).rejects.toThrow(/--all/)
    const out = (await sub('compress').run(ctx, parseArgs(['--all'], { boolean: ['all'] }))) as {
      results: Array<{ id: string; status: string }>
      totals: { compressed: number; failed: number }
    }
    expect(out.results).toEqual([expect.objectContaining({ id: 's1', status: 'compressed' })])
    expect(out.totals.compressed).toBe(1)
    expect(out.totals.failed).toBe(0)
    expect(sub('compress').render(out)).toContain('Compressed 1 log(s)')
    await expect(fs.stat(join(dir, 'native-sessions', 's1', 'session.v1.jsonl.zstd'))).resolves.toBeTruthy()
  })

  it('dispatches sessions stats --json through the generic JSON output', async () => {
    await seed()
    const full = join(dir, 'native-sessions/s1/session.v1.jsonl')
    await fs.mkdir(dirname(full), { recursive: true })
    await fs.writeFile(full, 'x'.repeat(10), 'utf8')
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const code = await runCliCommand(ctx, 'sessions', ['stats', '--json'])
      expect(code).toBe(0)
      const printed = logSpy.mock.calls.map((call) => String(call[0])).join('')
      const parsed = JSON.parse(printed) as StorageStatsSnapshot
      expect(parsed.totals.bytes).toBe(10)
      expect(parsed.sessions.map((s) => s.id)).toEqual(['s1'])
      expect(parsed.sessions[0]!.title).toBe('hello')
    } finally {
      logSpy.mockRestore()
    }
  })
})
