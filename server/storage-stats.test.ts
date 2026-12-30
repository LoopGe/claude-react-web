import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { tempDir, rmRf } from './__test-utils__/index.js'
import { collectStorageStats, sliceStorageStats } from './storage-stats.js'
import type { StorageCategoryKey } from '../shared/storage-stats.js'

describe('collectStorageStats', () => {
  let dir: string

  beforeEach(() => { dir = tempDir('storage-stats') })
  afterEach(() => rmRf(dir))

  async function put(rel: string, content: string): Promise<void> {
    const full = join(dir, rel)
    await fs.mkdir(dirname(full), { recursive: true })
    await fs.writeFile(full, content, 'utf8')
  }

  async function seedFixture(): Promise<void> {
    // s1: 100 + 40 + 30 + 20 + 5 + 70 + 15 + 12 + 31 = 323 bytes
    // s2: 60 + 10 + 25 = 95 bytes
    await put('native-sessions/s1/session.v1.jsonl', 'a'.repeat(100))
    await put('native-sessions/s1/transcript.jsonl', 'b'.repeat(40))
    // Compressed authoritative log counts in sessionLog just like legacy plaintext.
    await put('native-sessions/s2/session.v1.jsonl.zstd', 'c'.repeat(60))
    // In-flight migration/compression temp files are ignored.
    await put('native-sessions/s1/session.v1.jsonl.migrating', '5'.repeat(99))
    await put('native-sessions/s1/session.v1.jsonl.zstd.compressing', '6'.repeat(88))
    await put('transcripts/s1.ndjson', 'd'.repeat(30))
    await put('transcripts/s2.ndjson', 'e'.repeat(10))
    await put('snapshots/captures/s1/hash-1', 'f'.repeat(20))
    await put('snapshots/meta/s1.json', 'g'.repeat(5))
    await put('snapshots/odb/s1/objects/aa/bb', 'h'.repeat(70))
    await put('snapshots/odb/s2/objects/aa/bb', 'i'.repeat(25))
    await put('task-results/s1.json', 'j'.repeat(15))
    await put('task-outputs/s1/seg-0.log', 'k'.repeat(12))
    await put('result-frames/s1.json', 'l'.repeat(3))
    await put('turn-anchors/s1.json', 'm'.repeat(4))
    await put('prompt-uuids/s1.json', 'n'.repeat(2))
    await put('client-operations/s1.json', 'o'.repeat(1))
    await put('steered/s1.json', 'p'.repeat(6))
    await put('fork-seeds/s1.json', 'q'.repeat(8))
    await put('reset-journals/s1.json', 'r'.repeat(7))
    await put('claude-web-attachments/v1/objects/x', 's'.repeat(50))
    await put('claude-web-uploads/up.bin', 't'.repeat(9))
    // Stray entries outside the fixed roster are ignored, not counted.
    await put('native-sessions/stray.txt', '1'.repeat(30))
    await put('transcripts/readme.txt', '2'.repeat(40))
    await put('task-outputs/stray-file', '3'.repeat(50))
    await put('snapshots/other/ignored.bin', '4'.repeat(60))
  }

  function categoryMap(snapshot: Awaited<ReturnType<typeof collectStorageStats>>): Record<StorageCategoryKey, { bytes: number; files: number }> {
    const out = {} as Record<StorageCategoryKey, { bytes: number; files: number }>
    for (const c of snapshot.categories) out[c.key] = { bytes: c.bytes, files: c.files }
    return out
  }

  it('sums each category and attributes per-session storage', async () => {
    await seedFixture()
    const snap = await collectStorageStats({
      stateDir: dir,
      sessions: [
        { id: 's1', title: 'First chat', cwd: 'D:\\work\\one' },
        { id: 's2', title: 'Second chat' },
      ],
    })

    expect(snap.categories.map((c) => c.key)).toEqual([
      'sessionLog', 'hookTranscript', 'transcriptSidecar', 'snapshots',
      'taskResults', 'taskOutputs', 'sessionSidecars', 'attachments',
    ])
    const cats = categoryMap(snap)
    expect(cats.sessionLog).toEqual({ bytes: 160, files: 2 })
    expect(cats.hookTranscript).toEqual({ bytes: 40, files: 1 })
    expect(cats.transcriptSidecar).toEqual({ bytes: 40, files: 2 })
    expect(cats.snapshots).toEqual({ bytes: 120, files: 4 })
    expect(cats.taskResults).toEqual({ bytes: 15, files: 1 })
    expect(cats.taskOutputs).toEqual({ bytes: 12, files: 1 })
    expect(cats.sessionSidecars).toEqual({ bytes: 31, files: 7 })
    expect(cats.attachments).toEqual({ bytes: 59, files: 2 })

    expect(snap.totals).toEqual({ bytes: 477, files: 20, sessions: 2 })
    expect(snap.sessionCount).toBe(2)
    expect(snap.sessionsTruncated).toBe(false)

    expect(snap.sessions.map((s) => s.id)).toEqual(['s1', 's2'])
    const s1 = snap.sessions[0]!
    expect(s1.title).toBe('First chat')
    expect(s1.cwd).toBe('D:\\work\\one')
    expect(s1.bytes).toBe(323)
    expect(s1.breakdown).toMatchObject({
      sessionLog: 100,
      hookTranscript: 40,
      transcriptSidecar: 30,
      snapshots: 95,
      taskResults: 15,
      taskOutputs: 12,
      sessionSidecars: 31,
    })
    expect(s1.breakdown.attachments).toBeUndefined()
    const s2 = snap.sessions[1]!
    expect(s2.title).toBe('Second chat')
    expect(s2.bytes).toBe(95)
    expect(s2.breakdown).toMatchObject({ sessionLog: 60, transcriptSidecar: 10, snapshots: 25 })
  })

  it('slices session rows to top and reports truncation', async () => {
    await seedFixture()
    const one = await collectStorageStats({ stateDir: dir, top: 1 })
    expect(one.sessions.map((s) => s.id)).toEqual(['s1'])
    expect(one.sessionCount).toBe(2)
    expect(one.sessionsTruncated).toBe(true)

    const full = await collectStorageStats({ stateDir: dir })
    const sliced = sliceStorageStats(full, 1)
    expect(sliced.sessions.map((s) => s.id)).toEqual(['s1'])
    expect(sliced.sessionsTruncated).toBe(true)
    expect(sliced.totals).toEqual(full.totals)
  })

  it('returns an empty snapshot when the state dir has no conversation folders', async () => {
    const snap = await collectStorageStats({ stateDir: join(dir, 'does-not-exist') })
    expect(snap.totals).toEqual({ bytes: 0, files: 0, sessions: 0 })
    expect(snap.categories.every((c) => c.bytes === 0 && c.files === 0)).toBe(true)
    expect(snap.sessions).toEqual([])
    expect(snap.sessionCount).toBe(0)
    expect(snap.sessionsTruncated).toBe(false)
    expect(snap.warnings).toEqual([])
  })

  it('does not follow symlinks or junctions out of the scanned tree', async () => {
    await seedFixture()
    await put('linked-target/session.v1.jsonl', 'z'.repeat(500))
    const linkPath = join(dir, 'native-sessions', 's-link')
    try {
      await fs.symlink(join(dir, 'linked-target'), linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      return // platform refuses link creation (e.g. unprivileged Windows symlink)
    }
    const snap = await collectStorageStats({ stateDir: dir })
    expect(snap.sessions.map((s) => s.id)).not.toContain('s-link')
    expect(categoryMap(snap).sessionLog.bytes).toBe(160)
    expect(snap.totals.bytes).toBe(477)
  })

  it('does not follow a symlinked roster root', async () => {
    await put('linked-target/transcripts/s1.ndjson', 'x'.repeat(123))
    try {
      await fs.symlink(
        join(dir, 'linked-target', 'transcripts'),
        join(dir, 'transcripts'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )
    } catch {
      return
    }
    const snap = await collectStorageStats({ stateDir: dir })
    expect(categoryMap(snap).transcriptSidecar.bytes).toBe(0)
    expect(snap.totals.bytes).toBe(0)
  })
})
