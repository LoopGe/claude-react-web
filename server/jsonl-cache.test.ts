import { describe, it, expect } from 'vitest'
import { createJsonlPageCache, type JsonlDeps } from './jsonl-cache.js'
import { paginateJsonl } from './history-reader.js'

function jsonl(lines: Array<Record<string, unknown>>): string {
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
}

const SID = 'cache-sess-1'

type FakeFile = { content: string; mtimeMs: number; size: number }

/** In-memory transcript store. Mutate `files` between calls to simulate
 *  appends / rewrites / deletes. `size` must be kept consistent with
 *  `content.length` by the caller (the helper below does it), EXCEPT in
 *  tests that deliberately fake a stat/read race. */
function makeDeps() {
  const files = new Map<string, FakeFile>()
  let readFileCalls = 0
  let readRangeCalls = 0
  let rangeBytesRead = 0
  const deps: JsonlDeps = {
    async locate(sessionId) {
      const f = files.get(sessionId)
      if (!f) return null
      return { path: sessionId, stat: { mtimeMs: f.mtimeMs, size: f.size } }
    },
    async readFile(path) {
      readFileCalls++
      const f = files.get(path)
      if (!f) throw new Error(`ENOENT: ${path}`)
      return f.content
    },
    async readRange(path, startByte) {
      readRangeCalls++
      const f = files.get(path)
      if (!f) throw new Error(`ENOENT: ${path}`)
      const bytes = Buffer.from(f.content, 'utf8')
      const suffix = bytes.subarray(Math.min(startByte, bytes.length))
      rangeBytesRead += suffix.length
      // Return the ACTUAL on-disk size (byte length of content), not the
      // possibly-lying located stat — mirrors open+fstat in production.
      return { text: suffix.toString('utf8'), size: bytes.length, mtimeMs: f.mtimeMs }
    },
  }
  return {
    deps,
    files,
    readFileCalls: () => readFileCalls,
    readRangeCalls: () => readRangeCalls,
    rangeBytesRead: () => rangeBytesRead,
    put(sessionId: string, content: string, mtimeMs = 1000) {
      files.set(sessionId, { content, mtimeMs, size: Buffer.byteLength(content, 'utf8') })
    },
  }
}

const TRANSCRIPT = jsonl([
  { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
  { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] } },
  { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second' } },
])

describe('jsonl-cache — full parse, hit, invalidation', () => {
  it('first read parses the file and returns a correct page', async () => {
    const t = makeDeps()
    t.put(SID, TRANSCRIPT)
    const cache = createJsonlPageCache(t.deps)
    const page = await cache.readPage(SID, { limit: 100 })
    expect(page.totalCount).toBe(3)
    expect(page.messages.map((m) => (m as { uuid?: string }).uuid)).toEqual(['u1', 'a1', 'u2'])
    expect(t.readFileCalls()).toBe(1)
  })

  it('unchanged stat → cache hit: no readFile, identical page', async () => {
    const t = makeDeps()
    t.put(SID, TRANSCRIPT)
    const cache = createJsonlPageCache(t.deps)
    const first = await cache.readPage(SID, { limit: 100 })
    const second = await cache.readPage(SID, { limit: 100 })
    expect(t.readFileCalls()).toBe(1)
    expect(second).toEqual(first)
  })

  it('cached pages match paginateJsonl exactly (all window shapes)', async () => {
    const t = makeDeps()
    t.put(SID, TRANSCRIPT)
    const cache = createJsonlPageCache(t.deps)
    for (const opts of [
      { limit: 100 },
      { limit: 2 },
      { before: 2, limit: 2 },
      { before: 0, limit: 2 },
      { beforeUuid: 'u2', limit: 2 },
      { beforeUuid: 'missing', limit: 2 },
    ]) {
      const viaCache = await cache.readPage(SID, opts)
      const direct = paginateJsonl(TRANSCRIPT, SID, opts)
      expect(viaCache).toEqual(direct)
    }
  })

  it('file shrank → full re-parse (rewritten transcript)', async () => {
    const t = makeDeps()
    t.put(SID, TRANSCRIPT)
    const cache = createJsonlPageCache(t.deps)
    await cache.readPage(SID, { limit: 100 })
    // Rewrite with SHORTER content: only one message survives.
    t.put(SID, jsonl([{ type: 'user', uuid: 'u9', message: { role: 'user', content: 'new' } }]), 2000)
    const page = await cache.readPage(SID, { limit: 100 })
    expect(t.readFileCalls()).toBe(2)
    expect(page.totalCount).toBe(1)
    expect(page.messages.map((m) => (m as { uuid?: string }).uuid)).toEqual(['u9'])
  })

  it('same size but new mtime → full re-parse (defensive)', async () => {
    const t = makeDeps()
    t.put(SID, TRANSCRIPT)
    const cache = createJsonlPageCache(t.deps)
    await cache.readPage(SID, { limit: 100 })
    // Same length, different content: uuid swap keeps length identical.
    const sameLength = TRANSCRIPT.replace('first', 'firsT')
    t.put(SID, sameLength, 3000)
    const page = await cache.readPage(SID, { limit: 100 })
    expect(t.readFileCalls()).toBe(2)
    expect((page.messages[0] as { message?: { content?: string } }).message?.content).toBe('firsT')
  })

  it('normalizes once at parse time: consumedAt stamped, trim applied', async () => {
    const t = makeDeps()
    t.put(
      SID,
      jsonl([
        { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi' } },
        { type: 'user', uuid: 't1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'r' }] } },
      ]),
    )
    const cache = createJsonlPageCache(t.deps)
    const page = await cache.readPage(SID, { limit: 100 })
    const prompt = page.messages[0] as { consumedAt?: number; parent_tool_use_id?: string | null }
    const toolResult = page.messages[1] as { parent_tool_use_id?: string | null; consumedAt?: number }
    expect(prompt.consumedAt).toBe(Date.parse('2026-01-01T00:00:00.000Z'))
    expect(prompt.parent_tool_use_id).toBeNull()
    expect(toolResult.parent_tool_use_id).toBe('tu1')
    expect(toolResult.consumedAt).toBeUndefined()
  })
})

describe('jsonl-cache — incremental append', () => {
  it('append-only growth parses the suffix and keeps old lines', async () => {
    const t = makeDeps()
    t.put(SID, TRANSCRIPT)
    const cache = createJsonlPageCache(t.deps)
    await cache.readPage(SID, { limit: 100 })
    expect(t.readFileCalls()).toBe(1)
    // Append two more messages (file grows by exactly the new bytes).
    const suffix = '\n' + jsonl([
      { type: 'user', uuid: 'u3', message: { role: 'user', content: 'third' } },
      { type: 'assistant', uuid: 'a3', message: { role: 'assistant', content: [] } },
    ]) + '\n'
    const grown = TRANSCRIPT + suffix
    t.put(SID, grown, 4000)
    const page = await cache.readPage(SID, { limit: 100 })
    // Incremental refresh reads ONLY the appended suffix — no whole-file read.
    expect(t.readFileCalls()).toBe(1)
    expect(t.readRangeCalls()).toBe(1)
    expect(t.rangeBytesRead()).toBe(Buffer.byteLength(suffix, 'utf8'))
    expect(page.totalCount).toBe(5)
    expect(page.messages.map((m) => (m as { uuid?: string }).uuid)).toEqual(['u1', 'a1', 'u2', 'u3', 'a3'])
    // And a third read hits the cache again.
    await cache.readPage(SID, { limit: 100 })
    expect(t.readFileCalls()).toBe(1)
    expect(t.readRangeCalls()).toBe(1)
  })

  it('torn final line is NOT parsed until the line completes', async () => {
    const t = makeDeps()
    const full = TRANSCRIPT + '\n' + jsonl([{ type: 'user', uuid: 'u3', message: { role: 'user', content: 'third' } }]) + '\n'
    // Simulate a writer mid-line: the file holds everything up to mid-JSON.
    const torn = full.slice(0, full.length - 20)
    t.put(SID, torn, 5000)
    const cache = createJsonlPageCache(t.deps)
    const before = await cache.readPage(SID, { limit: 100 })
    expect(before.totalCount).toBe(3) // torn line not counted
    // The writer finishes the line (same total content as `full`).
    t.put(SID, full, 6000)
    const after = await cache.readPage(SID, { limit: 100 })
    expect(after.totalCount).toBe(4)
    expect((after.messages.at(-1) as { uuid?: string }).uuid).toBe('u3')
  })

  it('multi-byte growth reads the byte suffix and yields the correct page', async () => {
    const t = makeDeps()
    // Multi-byte-heavy content: 10 CJK chars = 30 bytes but 10 chars.
    const cjk = '你好'.repeat(5)
    const first = jsonl([{ type: 'user', uuid: 'u1', message: { role: 'user', content: cjk } }]) + '\n'
    t.put(SID, first, 7000)
    const cache = createJsonlPageCache(t.deps)
    await cache.readPage(SID, { limit: 100 })
    const suffix = jsonl([{ type: 'user', uuid: 'u2', message: { role: 'user', content: cjk } }]) + '\n'
    const grown = first + suffix
    t.put(SID, grown, 8000)
    const page = await cache.readPage(SID, { limit: 100 })
    expect(page.totalCount).toBe(2)
    expect(page.messages.map((m) => (m as { uuid?: string }).uuid)).toEqual(['u1', 'u2'])
    expect(t.readFileCalls()).toBe(1)
    expect(t.rangeBytesRead()).toBe(Buffer.byteLength(suffix, 'utf8'))
  })

  it('stat/read race (read shorter than parse offset) falls back to a full re-parse', async () => {
    const t = makeDeps()
    t.put(SID, TRANSCRIPT)
    const cache = createJsonlPageCache(t.deps)
    await cache.readPage(SID, { limit: 100 })
    // Lie about size (as if it grew), but serve the OLD short content.
    const f = t.files.get(SID)!
    t.files.set(SID, { content: TRANSCRIPT, mtimeMs: 9000, size: f.size + 50 })
    const page = await cache.readPage(SID, { limit: 100 })
    expect(page.totalCount).toBe(3)
    expect(page.messages.map((m) => (m as { uuid?: string }).uuid)).toEqual(['u1', 'a1', 'u2'])
    expect(t.readRangeCalls()).toBe(1)

    // A genuine shrink mid-read falls back to a full re-parse.
    const shorter = jsonl([{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } }])
    t.files.set(SID, { content: shorter, mtimeMs: 9100, size: 99999 })
    const shrunk = await cache.readPage(SID, { limit: 100 })
    expect(shrunk.totalCount).toBe(1)
    expect((shrunk.messages[0] as { uuid?: string }).uuid).toBe('u1')
  })
})

describe('jsonl-cache — LRU, inflight, disappearance', () => {
  it('evicts the least-recently-used session beyond maxSessions', async () => {
    const t = makeDeps()
    t.put('s1', TRANSCRIPT)
    t.put('s2', TRANSCRIPT)
    t.put('s3', TRANSCRIPT)
    const cache = createJsonlPageCache(t.deps, 2)
    await cache.readPage('s1', { limit: 100 })
    await cache.readPage('s2', { limit: 100 })
    await cache.readPage('s3', { limit: 100 })
    expect(cache.size()).toBe(2)
    // s1 was evicted; reading it again re-parses (readFile count grows).
    const before = t.readFileCalls()
    await cache.readPage('s1', { limit: 100 })
    expect(t.readFileCalls()).toBe(before + 1)
    // Touching s1 made IT the newest; s2 is now the eviction victim.
    await cache.readPage('s2', { limit: 100 })
    expect(t.readFileCalls()).toBe(before + 2)
  })

  it('get refreshes LRU recency (re-read s1 keeps it alive over s2)', async () => {
    const t = makeDeps()
    t.put('s1', TRANSCRIPT)
    t.put('s2', TRANSCRIPT)
    const cache = createJsonlPageCache(t.deps, 2)
    await cache.readPage('s1', { limit: 100 })
    await cache.readPage('s2', { limit: 100 })
    await cache.readPage('s1', { limit: 100 }) // touch s1 → s2 becomes oldest
    t.put('s3', TRANSCRIPT)
    await cache.readPage('s3', { limit: 100 })
    expect(cache.size()).toBe(2)
    const before = t.readFileCalls()
    await cache.readPage('s1', { limit: 100 }) // still cached
    expect(t.readFileCalls()).toBe(before)
  })

  it('concurrent reads of one session share a single parse', async () => {
    const t = makeDeps()
    t.put(SID, TRANSCRIPT)
    // Gate locate until both callers have entered.
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const gated: JsonlDeps = {
      locate: async (id) => {
        await gate
        return t.deps.locate(id)
      },
      readFile: t.deps.readFile,
      readRange: t.deps.readRange,
    }
    const cache = createJsonlPageCache(gated)
    const p1 = cache.readPage(SID, { limit: 100 })
    const p2 = cache.readPage(SID, { limit: 100 })
    release()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual(r2)
    expect(t.readFileCalls()).toBe(1)
  })

  it('vanished file → empty page, entry dropped; reappearing file re-parses', async () => {
    const t = makeDeps()
    t.put(SID, TRANSCRIPT)
    const cache = createJsonlPageCache(t.deps)
    await cache.readPage(SID, { limit: 100 })
    t.files.delete(SID)
    const empty = await cache.readPage(SID, { limit: 100 })
    expect(empty).toEqual({ messages: [], totalCount: 0, startIndex: 0, hasMore: false })
    expect(cache.size()).toBe(0)
    t.put(SID, TRANSCRIPT, 9000)
    const back = await cache.readPage(SID, { limit: 100 })
    expect(back.totalCount).toBe(3)
  })

  it('readFile throws → empty page shape (error handling regression)', async () => {
    const t = makeDeps()
    t.put(SID, TRANSCRIPT)
    const cache = createJsonlPageCache(t.deps)
    await cache.readPage(SID, { limit: 100 })
    // Force a cache miss (new mtime) AND make readFile throw — simulates a
    // transient IO error (file deleted between stat and read, EACCES, etc.).
    t.put(SID, TRANSCRIPT, 2000)
    const origReadFile = t.deps.readFile
    t.deps.readFile = async () => { throw new Error('EACCES') }
    const page = await cache.readPage(SID, { limit: 100 })
    expect(page).toEqual({ messages: [], totalCount: 0, startIndex: 0, hasMore: false })
    // Restore — the cache entry was NOT cleared, so a normal read works again.
    t.deps.readFile = origReadFile
    const recovered = await cache.readPage(SID, { limit: 100 })
    expect(recovered.totalCount).toBe(3)
  })
})
