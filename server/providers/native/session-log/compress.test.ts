import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { brandString } from '../vocabulary/brand.js'
import { NativeSessionLog, loadNativeSessionLogSync, type NativeNeutralEventInput } from './log.js'
import { compressNativeSessionLog, listSessionLogIds } from './compress.js'
import { acquireNativeSessionWriteLease } from './lease.js'
import { nativeSessionLogPath, nativeSessionLogZstdPath } from './paths.js'
import { decodeZstdFramesSync } from './zstd.js'

let dir: string | undefined
afterEach(async () => {
  if (dir) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    dir = undefined
  }
})

async function fresh(): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), 'native-compress-'))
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

async function seedLegacy(stateDir: string, id = 's1'): Promise<string> {
  const log = NativeSessionLog.open({
    stateDir, id, cwd: '/repo', resume: false, encoding: 'jsonl',
    seed: { events: [], inheritedEventCount: 0, isSeeded: false, version: 3 },
  })
  log.append(userInput('u1', 'one'))
  log.append({ type: 'session/title', time: 2000, data: { title: 'Title' } } as NativeNeutralEventInput)
  await log.flush()
  await log.close()
  return readFile(nativeSessionLogPath(stateDir, id), 'utf8')
}

describe('compressNativeSessionLog', () => {
  it('converts a legacy plaintext log losslessly and removes the source', async () => {
    const stateDir = await fresh()
    const originalText = await seedLegacy(stateDir)
    const before = loadNativeSessionLogSync(stateDir, 's1')!

    const result = await compressNativeSessionLog(stateDir, 's1')
    expect(result.status).toBe('compressed')
    expect(result.beforeBytes).toBe(Buffer.byteLength(originalText, 'utf8'))
    expect(result.afterBytes).toBe((await stat(nativeSessionLogZstdPath(stateDir, 's1'))).size)
    await expect(stat(nativeSessionLogPath(stateDir, 's1'))).rejects.toMatchObject({ code: 'ENOENT' })

    const encoded = await readFile(nativeSessionLogZstdPath(stateDir, 's1'))
    expect(decodeZstdFramesSync(encoded).text).toBe(originalText)
    const after = loadNativeSessionLogSync(stateDir, 's1')!
    expect(after.encoding).toBe('zstd')
    expect(after.neutralEvents).toEqual(before.neutralEvents)

    // Idempotent: an already compressed log is skipped.
    const again = await compressNativeSessionLog(stateDir, 's1')
    expect(again.status).toBe('skipped')
    expect(await listSessionLogIds(stateDir)).toEqual(['s1'])
  })

  it('refuses while another writer owns the session lease', async () => {
    const stateDir = await fresh()
    await seedLegacy(stateDir)
    const lease = acquireNativeSessionWriteLease(stateDir, 's1')
    try {
      const result = await compressNativeSessionLog(stateDir, 's1')
      expect(result.status).toBe('failed')
      expect(result.reason).toMatch(/in use/)
      await expect(stat(nativeSessionLogZstdPath(stateDir, 's1'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      lease.release()
    }
    expect((await compressNativeSessionLog(stateDir, 's1')).status).toBe('compressed')
  })

  it('refuses a torn legacy log and an ambiguous both-formats state', async () => {
    const stateDir = await fresh()
    const text = await seedLegacy(stateDir)
    await writeFile(nativeSessionLogPath(stateDir, 's1'), text + '{"type":"session/title"')
    const torn = await compressNativeSessionLog(stateDir, 's1')
    expect(torn.status).toBe('failed')
    expect(torn.reason).toMatch(/torn tail/)

    // Clean it again, then create both formats: compression refuses.
    await writeFile(nativeSessionLogPath(stateDir, 's1'), text)
    await writeFile(nativeSessionLogZstdPath(stateDir, 's1'), Buffer.from('stray'))
    const ambiguous = await compressNativeSessionLog(stateDir, 's1')
    expect(ambiguous.status).toBe('failed')
    expect(ambiguous.reason).toMatch(/both plaintext and compressed/)
    expect((await stat(nativeSessionLogPath(stateDir, 's1'))).size).toBe(Buffer.byteLength(text, 'utf8'))
  })

  it('skips a session with no log', async () => {
    const stateDir = await fresh()
    const result = await compressNativeSessionLog(stateDir, 'missing')
    expect(result).toEqual({ id: 'missing', status: 'skipped', reason: 'no session log' })
  })
})
