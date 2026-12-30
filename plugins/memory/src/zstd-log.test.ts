import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DREAM_AFTER_MS_KEY, DREAM_SESSION_COUNT_KEY, runDreamTurn } from './dream.js'
import { listSessionsTouchedSince, resolveOwnRoot } from './store.js'

const COMPRESS_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }
const frame = (text: string): Buffer => zstdCompressSync(Buffer.from(text, 'utf8'), COMPRESS_OPTIONS)

let dir: string | undefined
afterEach(async () => {
  if (dir) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    dir = undefined
  }
})

describe('memory plugin compressed session logs', () => {
  it('reads the header from a compressed session log', async () => {
    dir = await mkdtemp(join(tmpdir(), 'memory-zstd-'))
    const cwd = join(dir, 'repo')
    const logDir = join(dir, 'native-sessions', 'sess-a')
    await mkdir(logDir, { recursive: true })
    const header = JSON.stringify({ type: 'session/header', v: 3, id: 'sess-a', cwd, createdAt: 1 }) + '\n'
    const event = JSON.stringify({ type: 'user/message', seq: 0, time: 1, parentToolUseId: null, data: {} }) + '\n'
    await writeFile(join(logDir, 'session.v1.jsonl.zstd'), Buffer.concat([frame(header), frame(event)]))

    const rows = await listSessionsTouchedSince(dir, cwd, 0)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: 'sess-a',
      encoding: 'zstd',
      logPath: join(logDir, 'session.v1.jsonl.zstd'),
    })
  })

  it('decodes compressed logs to temporary plaintext copies for dream and cleans them up', async () => {
    dir = await mkdtemp(join(tmpdir(), 'memory-zstd-dream-'))
    const cwd = join(dir, 'repo')
    const logDir = join(dir, 'native-sessions', 'sess-a')
    await mkdir(logDir, { recursive: true })
    const header = JSON.stringify({ type: 'session/header', v: 3, id: 'sess-a', cwd, createdAt: 1 }) + '\n'
    const event = JSON.stringify({ type: 'user/message', seq: 0, time: 1, parentToolUseId: null, data: {} }) + '\n'
    const decodedText = header + event
    await writeFile(join(logDir, 'session.v1.jsonl.zstd'), Buffer.concat([frame(header), frame(event)]))

    const own = await resolveOwnRoot(dir, cwd, undefined, [])
    const memory = new Map<string, unknown>()
    const storage = {
      get: vi.fn(async (_scope: 'global', key: string) => memory.has(key) ? { value: memory.get(key) } : { found: false as const }),
      set: vi.fn(async (_scope: 'global', key: string, value: unknown) => {
        memory.set(key, value)
        return { ok: true as const }
      }),
    }
    let tempLogPath = ''
    let tempText = ''
    const launchSubagent = vi.fn(async (req: { prompt: string }) => {
      const match = /Session logs \(read with the Read tool\):\n([^\n]+)/.exec(req.prompt)
      tempLogPath = match?.[1] ?? ''
      tempText = await readFile(tempLogPath, 'utf8')
      return { runId: 'r', settled: Promise.resolve({ isError: false, text: 'ok' }) }
    })
    await runDreamTurn({
      stateDir: dir,
      cwd,
      sessionId: 's2',
      settings: {},
      roots: { ownDir: own, externalStores: [], readRoots: [join(dir, 'native-sessions')] },
      state: {},
      config: { [DREAM_AFTER_MS_KEY]: 0, [DREAM_SESSION_COUNT_KEY]: 1 },
      claims: new Set<string>(),
      storage,
      launchSubagent,
      now: () => 5000,
    })
    expect(launchSubagent).toHaveBeenCalledTimes(1)
    expect(tempLogPath).toContain('.dream-logs')
    expect(tempLogPath.endsWith('.jsonl')).toBe(true)
    expect(tempText).toBe(decodedText)
    await expect(readFile(tempLogPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
