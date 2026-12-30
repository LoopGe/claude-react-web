import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { NativeSessionLog, loadNativeSessionLogSync } from './log.js'
import {
  locateNativeSessionLogPath,
  nativeSessionLogPath,
  nativeSessionLogZstdPath,
} from './paths.js'
import { decodeFirstZstdFrameSync, encodeZstdFrameSync, scanZstdFrames } from './zstd.js'
import { brandString } from '../vocabulary/brand.js'
import type { NativeNeutralEventInput } from './log.js'
import { listNativeResumableRows, readNativeResumableRow } from '../../native-resumable-listing.js'
import { nativeHistoryCache } from './cache.js'
import { readNativeHistoryPage } from './reader.js'
import { makeNativePorts } from '../../native-host-adapters.js'
import { NativeSessionStorageError } from './errors.js'

const transcriptPort = makeNativePorts().transcript

let dir: string | undefined
afterEach(async () => {
  nativeHistoryCache.invalidate('s1')
  if (dir) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    dir = undefined
  }
})

async function fresh(): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), 'native-zstd-log-'))
  return dir
}

const userInput = (uuid: string, text: string): NativeNeutralEventInput => ({
  type: 'user/message',
  time: 1000,
  parentToolUseId: null,
  data: {
    id: brandString<'MessageId'>(uuid),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  },
})

const titleInput = (title: string): NativeNeutralEventInput => ({
  type: 'session/title',
  time: 2000,
  data: { title },
})

describe('compressed native session log', () => {
  it('writes fresh v3 logs as zstd frames with a header-only first frame', async () => {
    const stateDir = await fresh()
    const log = NativeSessionLog.open({ stateDir, id: 's1', cwd: '/repo', resume: false })
    log.append(userInput('u1', 'hello'))
    log.append(titleInput('Greeting'))
    await log.flush()
    await log.close()

    const located = await locateNativeSessionLogPath(stateDir, 's1')
    expect(located).toEqual({ path: nativeSessionLogZstdPath(stateDir, 's1'), encoding: 'zstd' })
    const bytes = await readFile(located!.path)
    const frames = scanZstdFrames(bytes)
    expect(frames.tornStart).toBeNull()
    expect(frames.frames.length).toBeGreaterThanOrEqual(2)
    const headerFrame = decodeFirstZstdFrameSync(bytes)!.toString('utf8')
    expect(headerFrame.split('\n').filter(Boolean)).toHaveLength(1)
    expect(JSON.parse(headerFrame).type).toBe('session/header')

    const snap = loadNativeSessionLogSync(stateDir, 's1')!
    expect(snap.encoding).toBe('zstd')
    expect(snap.path).toBe(nativeSessionLogZstdPath(stateDir, 's1'))
    expect(snap.neutralEvents!.map((e) => e.type)).toEqual(['user/message', 'session/title'])

    // Projection readers work unchanged over the compressed log.
    const rows = await listNativeResumableRows(stateDir)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ sessionId: 's1', cwd: '/repo', title: 'Greeting', firstPrompt: 'hello', lastPrompt: 'hello' })
    expect(rows[0]!.lastModified).toBe((await stat(located!.path)).mtimeMs)
    const single = await readNativeResumableRow(stateDir, 's1')
    expect(single?.title).toBe('Greeting')

    const page = await readNativeHistoryPage(stateDir, 's1', transcriptPort, { limit: 10 })
    expect(page.totalCount).toBe(1)
    nativeHistoryCache.invalidate('s1')
  })

  it('incrementally parses appended compressed frames through the history cache', async () => {
    const stateDir = await fresh()
    const first = NativeSessionLog.open({ stateDir, id: 's1', cwd: '/repo', resume: false })
    first.append(userInput('u1', 'one'))
    await first.flush()
    await first.close()

    const page1 = await readNativeHistoryPage(stateDir, 's1', transcriptPort, { limit: 10 })
    expect(page1.totalCount).toBe(1)

    const resumed = NativeSessionLog.open({ stateDir, id: 's1', cwd: '/repo', resume: true })
    resumed.append(userInput('u2', 'two'))
    await resumed.flush()
    await resumed.close()

    const page2 = await readNativeHistoryPage(stateDir, 's1', transcriptPort, { limit: 10 })
    expect(page2.totalCount).toBe(2)
    expect((page2.messages as Array<{ uuid: string }>).map((m) => m.uuid)).toEqual(['u1', 'u2'])
  })

  it('truncates a torn final frame on resume and keeps appending valid frames', async () => {
    const stateDir = await fresh()
    const log = NativeSessionLog.open({ stateDir, id: 's1', cwd: '/repo', resume: false })
    log.append(userInput('u1', 'one'))
    await log.flush()
    await log.close()

    const path = nativeSessionLogZstdPath(stateDir, 's1')
    const committed = await readFile(path)
    // Append a partial next frame (an interrupted append that never resolved).
    const nextFrame = encodeZstdFrameSync('{"type":"session/title","seq":1,"time":2,"data":{"title":"t"}}\n')
    await writeFile(path, Buffer.concat([committed, nextFrame.subarray(0, Math.max(1, nextFrame.length - 2))]))

    const torn = loadNativeSessionLogSync(stateDir, 's1')!
    expect(torn.totalBytes).toBeGreaterThan(torn.completeBytes)
    expect(torn.completeBytes).toBe(committed.length)
    expect(torn.neutralEvents!.map((e) => e.type)).toEqual(['user/message'])

    const resumed = NativeSessionLog.open({ stateDir, id: 's1', cwd: '/repo', resume: true })
    try {
      resumed.append(titleInput('after-resume'))
      await resumed.flush()
    } finally {
      await resumed.close()
    }
    expect((await stat(path)).size).toBeGreaterThan(committed.length)
    const after = loadNativeSessionLogSync(stateDir, 's1')!
    expect(after.totalBytes).toBe(after.completeBytes)
    expect(after.neutralEvents!.map((e) => e.type)).toEqual(['user/message', 'session/title'])
  })

  it('rolls back a partially written frame and re-buffers the pending lines', async () => {
    const stateDir = await fresh()
    const log = NativeSessionLog.open({ stateDir, id: 's1', cwd: '/repo', resume: false })
    await log.flush()
    const path = nativeSessionLogZstdPath(stateDir, 's1')
    const before = (await stat(path)).size
    const target = log as unknown as { ensureHandle: () => Promise<unknown> }
    const originalEnsure = target.ensureHandle.bind(log)
    let shouldFail = true
    target.ensureHandle = async () => ({
      write: async (chunk: Buffer, offset: number, length: number) => {
        if (shouldFail) {
          await writeFile(path, chunk.subarray(offset, offset + Math.min(4, length)), { flag: 'a' })
          throw new Error('partial compressed write')
        }
        await writeFile(path, chunk.subarray(offset, offset + length), { flag: 'a' })
        return { bytesWritten: length, buffer: chunk }
      },
      close: async () => undefined,
      sync: async () => undefined,
    })

    log.append(userInput('u1', 'retry me'))
    await expect(log.flush()).rejects.toThrow('partial compressed write')
    expect((await stat(path)).size).toBe(before)
    shouldFail = false
    target.ensureHandle = originalEnsure
    await log.flush()
    await log.close()

    const snap = loadNativeSessionLogSync(stateDir, 's1')!
    expect(snap.totalBytes).toBe(snap.completeBytes)
    expect(snap.neutralEvents!.map((e) => e.type)).toEqual(['user/message'])
  })

  it('still reads legacy plaintext logs and rejects both formats present', async () => {
    const stateDir = await fresh()
    const legacy = NativeSessionLog.open({
      stateDir, id: 's1', cwd: '/repo', resume: false, encoding: 'jsonl',
      seed: { events: [], inheritedEventCount: 0, isSeeded: false, version: 3 },
    })
    legacy.append(userInput('u1', 'legacy'))
    await legacy.flush()
    await legacy.close()
    expect(await locateNativeSessionLogPath(stateDir, 's1')).toEqual({
      path: nativeSessionLogPath(stateDir, 's1'),
      encoding: 'jsonl',
    })
    expect(loadNativeSessionLogSync(stateDir, 's1')!.encoding).toBe('jsonl')

    // A stray compressed sibling makes the log ambiguous, never silently picked.
    await writeFile(nativeSessionLogZstdPath(stateDir, 's1'), encodeZstdFrameSync('{"type":"session/header"}\n'))
    try {
      loadNativeSessionLogSync(stateDir, 's1')
      throw new Error('expected corrupt error')
    } catch (err) {
      expect(err).toBeInstanceOf(NativeSessionStorageError)
      expect((err as NativeSessionStorageError).kind).toBe('corrupt')
    }
    await expect(locateNativeSessionLogPath(stateDir, 's1')).rejects.toThrow(/both plaintext and compressed/)
  })
})
