import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nativeHistoryCache } from './cache.js'
import type { NativeEventInput } from './format.js'
import { NativeSessionLog, deleteNativeSessionLog } from './log.js'

const deferredRead = vi.hoisted(() => ({
  target: null as { path: string; bytes: Buffer; started: () => void } | null,
  release: null as (() => void) | null,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('node:fs/promises')
  return {
    ...actual,
    readFile: ((path: string) => {
      const target = deferredRead.target
      if (target && target.path === path) {
        deferredRead.target = null
        target.started()
        return new Promise<Buffer>((resolve) => {
          deferredRead.release = () => resolve(target.bytes)
        })
      }
      return actual.readFile(path)
    }) as typeof actual.readFile,
    open: (async (path: Parameters<typeof actual.open>[0], flags?: unknown, mode?: unknown) => {
      const target = deferredRead.target
      if (target && target.path === path && flags === 'r') {
        deferredRead.target = null
        return {
          async stat() {
            return { size: target.bytes.length, mtimeMs: 12345 }
          },
          async read(buffer: Buffer, offset: number, length: number, position: number) {
            target.started()
            await new Promise<void>((resolve) => {
              deferredRead.release = resolve
            })
            const chunk = target.bytes.subarray(position, position + length)
            chunk.copy(buffer, offset)
            return { bytesRead: chunk.length, buffer }
          },
          async close() {},
        }
      }
      return actual.open(path, flags as never, mode as never)
    }) as typeof actual.open,
  }
})

let dir: string | undefined

afterEach(async () => {
  deferredRead.target = null
  deferredRead.release?.()
  deferredRead.release = null
  nativeHistoryCache.invalidate('s1')
  if (dir) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    dir = undefined
  }
})

async function openLog(version?: number): Promise<NativeSessionLog> {
  dir = await mkdtemp(join(tmpdir(), 'native-cache-'))
  return NativeSessionLog.open({
    stateDir: dir, id: 's1', cwd: '/repo', resume: false,
    ...(version !== undefined ? { seed: { events: [], inheritedEventCount: 0, isSeeded: false, version } } : {}),
  })
}

function origin(id: string): NativeEventInput {
  return {
    type: 'assistant',
    uuid: `origin-${id}`,
    session_id: 's1',
    parent_tool_use_id: null,
    timestamp: '2026-11-12T00:00:00.000Z',
    message: {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id,
        name: 'Agent',
        input: { description: `label ${id}`, prompt: `prompt ${id}` },
      }],
    },
  }
}

function descriptor(id: string): NativeEventInput {
  return {
    type: 'subagent/descriptor',
    toolUseId: id,
    parentToolUseId: null,
    kind: 'agent',
    toolName: 'Agent',
    label: `label ${id}`,
    depth: 1,
    profile: null,
    timestamp: '2026-11-12T00:00:01.000Z',
  }
}

function skillInvocation(body: string): NativeEventInput {
  return {
    type: 'session/skill',
    name: 'alpha',
    body,
    timestamp: '2026-11-12T00:00:01.000Z',
  }
}

function startDeferredRead(path: string, bytes: Buffer): Promise<void> {
  let started!: () => void
  const pending = new Promise<void>((resolve) => { started = resolve })
  deferredRead.target = { path, bytes, started }
  return pending
}

async function createReplacement(stateDir: string): Promise<void> {
  const replacement = NativeSessionLog.open({ stateDir, id: 's1', cwd: '/repo', resume: false })
  replacement.append(origin('new'))
  replacement.append(descriptor('new'))
  replacement.append(origin('two'))
  replacement.append(descriptor('two'))
  await replacement.flush()
  await replacement.close()
}

describe('native history cache skill instructions', () => {
  it('parses a skill-only append without adding or replacing renderable lines', async () => {
    const log = await openLog()
    const stateDir = dir!
    log.append({
      type: 'user',
      uuid: 'u1',
      session_id: 's1',
      parent_tool_use_id: null,
      timestamp: '2026-11-12T00:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: '/alpha' }] },
    })
    await log.flush()

    const first = await nativeHistoryCache.load(stateDir, 's1')
    expect(first?.lines).toHaveLength(1)

    log.append(skillInvocation('PERSISTED SKILL BODY'))
    await log.flush()
    const second = await nativeHistoryCache.load(stateDir, 's1')

    expect(second?.lines).toBe(first?.lines)
    expect(JSON.stringify(second?.lines)).toContain('/alpha')
    expect(JSON.stringify(second?.lines)).not.toContain('PERSISTED SKILL BODY')
    expect(JSON.stringify(second?.lines)).not.toContain('session/skill')
    await log.close()
  })
})

describe('native history cache compact verdict', () => {
  it('folds retain markers on append and resets markers at a new legacy floor', async () => {
    const log = await openLog()
    const stateDir = dir!
    log.append({
      type: 'user',
      uuid: 'u1',
      session_id: 's1',
      parent_tool_use_id: null,
      timestamp: '2026-11-12T00:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'before' }] },
    })
    log.append({
      type: 'session/compact',
      time: Date.parse('2026-11-12T00:00:01.000Z'),
      data: {
        text: 'RETAIN 1',
        context: 'CTX',
        uuid: 'c1',
        timestamp: '2026-11-12T00:00:01.000Z',
        retainHistory: true,
        summaryUuid: 'sum-1',
      },
    })
    await log.flush()
    const first = await nativeHistoryCache.load(stateDir, 's1')
    expect(first?.compact.legacyFloor).toBeNull()
    expect(first?.compact.retainMarkers.map((event) => event.data.uuid)).toEqual(['c1'])

    log.append({
      type: 'session/compact',
      time: Date.parse('2026-11-12T00:00:02.000Z'),
      data: {
        text: 'LEGACY',
        context: 'CTX',
        uuid: 'c2',
        timestamp: '2026-11-12T00:00:02.000Z',
      },
    })
    await log.flush()
    const second = await nativeHistoryCache.load(stateDir, 's1')
    expect(second?.compact.legacyFloor?.data.uuid).toBe('c2')
    expect(second?.compact.retainMarkers).toEqual([])

    log.append({
      type: 'session/compact',
      time: Date.parse('2026-11-12T00:00:03.000Z'),
      data: {
        text: 'RETAIN 2',
        context: 'CTX',
        uuid: 'c3',
        timestamp: '2026-11-12T00:00:03.000Z',
        retainHistory: true,
        summaryUuid: 'sum-3',
      },
    })
    await log.flush()
    const third = await nativeHistoryCache.load(stateDir, 's1')
    expect(third?.compact.legacyFloor?.data.uuid).toBe('c2')
    expect(third?.compact.retainMarkers.map((event) => event.data.uuid)).toEqual(['c3'])
    await log.close()
  })
})

describe('native history cache v2 migration', () => {
  it('invalidates a warm v1 entry and fully reparses v2 attachments instead of using v1 appendParse', async () => {
    const log = await openLog(1)
    const stateDir = dir!
    log.append(origin('before'))
    await log.flush()
    const first = await nativeHistoryCache.load(stateDir, 's1')
    expect(first?.version).toBe(1)

    await log.migrateToV2()
    const attachment = {
      id: 'upload-1',
      name: 'notes.txt',
      size: 12,
      digest: 'c'.repeat(64),
      path: '/registry/notes.txt',
      mediaType: 'text/plain',
      modelForm: 'handle' as const,
    }
    log.append({
      type: 'user',
      uuid: 'structured-user',
      session_id: 's1',
      parent_tool_use_id: null,
      timestamp: '2026-11-13T00:00:00.000Z',
      message: { role: 'user', content: [{ type: 'file', attachment }] },
    })
    log.append({ type: 'session/attachments', attachments: [attachment], timestamp: '2026-11-13T00:00:01.000Z' })
    await log.flush()

    const migrated = await nativeHistoryCache.load(stateDir, 's1')
    expect(migrated?.version).toBe(2)
    expect(migrated?.lines.map((line) => line.uuid)).toEqual(['origin-before', 'structured-user'])
    expect(JSON.stringify(migrated?.lines)).not.toContain('session/attachments')
    await log.close()
  })
})

describe('native history cache subagent catalogs', () => {
  it('updates the catalog on a descriptor-only append without replacing renderable lines', async () => {
    const stateDir = dir = await mkdtemp(join(tmpdir(), 'native-cache-'))
    const log = NativeSessionLog.open({ stateDir, id: 's1', cwd: '/repo', resume: false })
    log.append(origin('a'))
    await log.flush()

    const first = await nativeHistoryCache.load(stateDir, 's1')
    expect(first?.lines).toHaveLength(1)
    expect(first?.subagents.entries).toEqual([])

    log.append(descriptor('a'))
    await log.flush()
    const second = await nativeHistoryCache.load(stateDir, 's1')

    expect(second?.lines).toBe(first?.lines)
    expect(second?.subagents).not.toBe(first?.subagents)
    expect(second?.subagents.entries.map((entry) => entry.agentId)).toEqual(['a'])
    expect(second?.subagents.byId.get('a')).toMatchObject({
      metadataComplete: true,
      prompt: 'prompt a',
      timestamp: '2026-11-12T00:00:01.000Z',
    })

    const freshHit = await nativeHistoryCache.load(stateDir, 's1')
    expect(freshHit?.lines).toBe(second?.lines)
    expect(freshHit?.subagents).toBe(second?.subagents)
    await log.close()
  })

  it('does not return a deleted catalog after invalidation and same-id recreation', async () => {
    const log = await openLog()
    const stateDir = dir!
    log.append(origin('old'))
    log.append(descriptor('old'))
    await log.flush()
    await log.close()

    const first = await nativeHistoryCache.load(stateDir, 's1')
    expect(first?.subagents.entries.map((entry) => entry.agentId)).toEqual(['old'])

    await deleteNativeSessionLog(stateDir, 's1')
    nativeHistoryCache.invalidate('s1')
    expect(await nativeHistoryCache.load(stateDir, 's1')).toBeNull()

    const replacement = NativeSessionLog.open({ stateDir, id: 's1', cwd: '/repo', resume: false })
    replacement.append(origin('new'))
    replacement.append(descriptor('new'))
    await replacement.flush()
    await replacement.close()

    const recreated = await nativeHistoryCache.load(stateDir, 's1')
    expect(recreated?.subagents.entries.map((entry) => entry.agentId)).toEqual(['new'])
    expect(recreated?.subagents.byId.has('old')).toBe(false)
  })

  it('does not commit an invalidated in-flight full parse over a same-id replacement', async () => {
    const log = await openLog()
    const stateDir = dir!
    log.append(origin('old'))
    log.append(descriptor('old'))
    await log.flush()
    await log.close()
    const path = log.path
    const oldBytes = await readFile(path)

    const readStarted = startDeferredRead(path, oldBytes)
    const staleLoad = nativeHistoryCache.load(stateDir, 's1')
    await readStarted

    await deleteNativeSessionLog(stateDir, 's1')
    nativeHistoryCache.invalidate('s1')
    await createReplacement(stateDir)
    deferredRead.release!()
    deferredRead.release = null
    await staleLoad

    const fresh = await nativeHistoryCache.load(stateDir, 's1')
    expect(fresh?.subagents.entries.map((entry) => entry.agentId)).toEqual(['new', 'two'])
  })

  it('does not commit an invalidated in-flight append parse over a same-id replacement', async () => {
    const log = await openLog()
    const stateDir = dir!
    log.append(origin('old'))
    log.append(descriptor('old'))
    await log.flush()
    expect((await nativeHistoryCache.load(stateDir, 's1'))?.subagents.entries.map(
      (entry) => entry.agentId,
    )).toEqual(['old'])

    log.append({ type: 'session/end-seed' })
    await log.flush()
    await log.close()
    const path = log.path
    const oldBytes = await readFile(path)

    const readStarted = startDeferredRead(path, oldBytes)
    const staleLoad = nativeHistoryCache.load(stateDir, 's1')
    await readStarted

    await deleteNativeSessionLog(stateDir, 's1')
    nativeHistoryCache.invalidate('s1')
    await createReplacement(stateDir)
    deferredRead.release!()
    deferredRead.release = null
    await staleLoad

    const fresh = await nativeHistoryCache.load(stateDir, 's1')
    expect(fresh?.subagents.entries.map((entry) => entry.agentId)).toEqual(['new', 'two'])
  })
})
