import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { NativeSessionEvent } from '../providers/native/vocabulary/session-event.js'
import { brandString } from '../providers/native/vocabulary/brand.js'
import { validateTranscriptEvents } from './validate.js'
import { TranscriptImporterRegistry } from './registry.js'
import { publishTranscriptLog } from './publish.js'
import { loadNativeSessionLog, NativeSessionLog } from '../providers/native/session-log/log.js'
import type { TranscriptImporterAdapter, TranscriptImporterCandidate } from './types.js'

const T0 = 1_700_000_000_000

function userLine(uuid: string, text: string) {
  return {
    type: 'user', uuid, timestamp: new Date(T0).toISOString(),
    cwd: '/repo', message: { role: 'user', content: text },
  }
}

function eventsFor(_id = 'import-test', text = 'hello'): NativeSessionEvent[] {
  return [{
    type: 'user/message',
    seq: 0,
    time: T0,
    parentToolUseId: null,
    data: {
      id: brandString<'MessageId'>('u1'),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    },
  }]
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'transcript-importers-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function fakeAdapter(opts: {
  id?: string
  pluginId?: string
  scan?: TranscriptImporterAdapter['scan']
  convert?: TranscriptImporterAdapter['convert']
} = {}): TranscriptImporterAdapter {
  return {
    id: opts.id ?? 'fake',
    title: 'Fake',
    format: 'fake-format',
    ...(opts.pluginId ? { pluginId: opts.pluginId } : {}),
    scan: opts.scan ?? (async () => []),
    convert: opts.convert ?? (async () => ({ ok: true, events: [] })),
  }
}

async function candidateAt(dir: string, sourceId = 'fake-session'): Promise<TranscriptImporterCandidate> {
  const file = join(dir, `${sourceId}.jsonl`)
  await writeFile(file, JSON.stringify(userLine('u1', 'hello')) + '\n', 'utf8')
  const s = await stat(file)
  return {
    sourceId, cwd: '/repo', updatedAt: s.mtimeMs, bytes: s.size, mtimeMs: s.mtimeMs, absolutePath: file,
  }
}

describe('validateTranscriptEvents', () => {
  it('accepts converted history and normalizes to contiguous seq', async () => {
    const events = await eventsFor()
    const result = validateTranscriptEvents(events, 'import-test')
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('narrow')
    expect(result.events.map((e) => e.seq)).toEqual([0])
  })

  it('refuses a session header', async () => {
    const result = validateTranscriptEvents([
      { type: 'session/header', v: 3, id: 'x', cwd: '/repo', createdAt: 1 },
    ], 'x')
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('narrow')
    expect(result.reason).toMatch(/not importable history/)
  })

  it('refuses a wrong sequence number', async () => {
    const events = await eventsFor()
    const result = validateTranscriptEvents([{ ...events[0], seq: 3 }], 'x')
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('narrow')
    expect(result.index).toBe(0)
    expect(result.reason).toMatch(/seq mismatch/)
  })

  it('refuses an unknown event type', () => {
    const result = validateTranscriptEvents([{ type: 'permission/request', seq: 0, time: 1, data: {} }], 'x')
    expect(result.ok).toBe(false)
  })

  it('accepts an empty proposal', () => {
    expect(validateTranscriptEvents([], 'x')).toEqual({ ok: true, events: [] })
  })
})

describe('TranscriptImporterRegistry', () => {
  it('registers an adapter, issues opaque refs, and imports a validated proposal', async () => {
    const dir = await tempDir()
    const candidate = await candidateAt(dir)
    const events = await eventsFor('fake-session')
    const registry = new TranscriptImporterRegistry()
    registry.register(fakeAdapter({ scan: async () => [candidate], convert: async () => ({ ok: true, events }) }))

    const listed = await registry.scan()
    expect(listed.diagnostics).toEqual([])
    expect(listed.sessions).toHaveLength(1)
    expect(listed.sessions[0].sourceId).toBe('fake-session')
    expect(listed.sessions[0].ref).not.toBe(candidate.absolutePath)
    expect(JSON.stringify(listed)).not.toContain(dir)

    const imported = await registry.import({ importerId: 'fake', ref: listed.sessions[0].ref })
    expect(imported.ok).toBe(true)
    if (!imported.ok) throw new Error('narrow')
    expect(imported.targetId).toBe('fake-session')
    expect(imported.events).toHaveLength(1)
  })

  it('refuses a forged ref and a ref from another importer', async () => {
    const dir = await tempDir()
    const candidate = await candidateAt(dir)
    const registry = new TranscriptImporterRegistry()
    registry.register(fakeAdapter({ scan: async () => [candidate] }))
    registry.register(fakeAdapter({ id: 'other', scan: async () => [candidate] }))
    const listed = await registry.scan()

    expect(await registry.import({ importerId: 'fake', ref: 'forged' })).toMatchObject({ ok: false })
    const otherRef = listed.sessions.find((s) => s.importerId === 'other')!.ref
    expect(await registry.import({ importerId: 'fake', ref: otherRef })).toMatchObject({ ok: false })
  })

  it('invalidates refs after a rescan', async () => {
    const dir = await tempDir()
    const candidate = await candidateAt(dir)
    const registry = new TranscriptImporterRegistry()
    registry.register(fakeAdapter({ scan: async () => [candidate] }))
    const first = await registry.scan()
    await registry.scan()
    expect(await registry.import({ importerId: 'fake', ref: first.sessions[0].ref })).toMatchObject({ ok: false })
  })

  it('refuses a source that changed after scan', async () => {
    const dir = await tempDir()
    const candidate = await candidateAt(dir)
    const registry = new TranscriptImporterRegistry()
    registry.register(fakeAdapter({ scan: async () => [candidate], convert: async () => ({ ok: true, events: [] }) }))
    const listed = await registry.scan()
    await writeFile(candidate.absolutePath, JSON.stringify(userLine('u2', 'changed')) + '\n', 'utf8')
    const result = await registry.import({ importerId: 'fake', ref: listed.sessions[0].ref })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('narrow')
    expect(result.reason).toMatch(/changed since scan/)
  })

  it('filters inactive importers and clears their refs', async () => {
    const dir = await tempDir()
    const candidate = await candidateAt(dir)
    const registry = new TranscriptImporterRegistry()
    registry.register(fakeAdapter({ scan: async () => [candidate] }))
    const listed = await registry.scan()
    registry.setActive('fake', false)
    expect((await registry.scan()).sessions).toEqual([])
    expect(await registry.import({ importerId: 'fake', ref: listed.sessions[0].ref })).toMatchObject({ ok: false })
  })

  it('contains a scan failure as a diagnostic', async () => {
    const registry = new TranscriptImporterRegistry({ scanTimeoutMs: 30 })
    registry.register(fakeAdapter({ scan: () => new Promise(() => {}) }))
    const result = await registry.scan()
    expect(result.sessions).toEqual([])
    expect(result.diagnostics).toHaveLength(1)
    expect(result.diagnostics[0].message).toMatch(/timed out/)
  })

  it('retains the latest scan diagnostics per owning plugin', async () => {
    let failing = true
    const registry = new TranscriptImporterRegistry()
    registry.register(fakeAdapter({
      id: 'plugin-importer',
      pluginId: 'test.plugin',
      scan: async () => {
        if (failing) throw new Error("root 'claude.projects' is unavailable")
        return []
      },
    }))

    await registry.scan()
    expect(registry.diagnosticsForPlugin('test.plugin')).toEqual(["root 'claude.projects' is unavailable"])
    expect(registry.diagnosticsForPlugin('other.plugin')).toEqual([])

    failing = false
    await registry.scan()
    expect(registry.diagnosticsForPlugin('test.plugin')).toEqual([])
  })

  it('drops plugin diagnostics when the importer is deactivated', async () => {
    const registry = new TranscriptImporterRegistry()
    registry.register(fakeAdapter({
      id: 'plugin-importer',
      pluginId: 'test.plugin',
      scan: async () => { throw new Error('scan failed') },
    }))
    await registry.scan()
    expect(registry.diagnosticsForPlugin('test.plugin')).toEqual(['scan failed'])

    registry.setActive('plugin-importer', false)
    expect(registry.diagnosticsForPlugin('test.plugin')).toEqual([])
  })

  it('rejects duplicate adapter ids', () => {
    const registry = new TranscriptImporterRegistry()
    registry.register(fakeAdapter())
    expect(() => registry.register(fakeAdapter())).toThrow(/already registered/)
  })

  it('caps rows newest-first', async () => {
    const dir = await tempDir()
    const a = await candidateAt(dir, 'a')
    const b = await candidateAt(dir, 'b')
    a.updatedAt = 100
    b.updatedAt = 200
    const registry = new TranscriptImporterRegistry({ maxRows: 1 })
    registry.register(fakeAdapter({ scan: async () => [a, b] }))
    const result = await registry.scan()
    expect(result.sessions.map((s) => s.sourceId)).toEqual(['b'])
  })
})

describe('publishTranscriptLog', () => {
  it('publishes a complete log and reports an existing completion as already', async () => {
    const stateDir = await tempDir()
    const events = await eventsFor('publish-test')
    expect(await publishTranscriptLog({ stateDir, id: 'publish-test', cwd: '/repo', events }))
      .toEqual({ status: 'published' })
    const snapshot = await loadNativeSessionLog(stateDir, 'publish-test')
    expect(snapshot?.neutralEvents?.map((e) => e.type)).toEqual(['user/message'])
    expect(await publishTranscriptLog({ stateDir, id: 'publish-test', cwd: '/repo', events }))
      .toEqual({ status: 'already' })
  })

  it('refuses to replace a torn log when replaceTorn is false', async () => {
    const stateDir = await tempDir()
    const events = await eventsFor('publish-refuse')
    await mkdir(join(stateDir, 'native-sessions', 'publish-refuse'), { recursive: true })
    const writer = NativeSessionLog.open({
      stateDir, id: 'publish-refuse', cwd: '/repo', resume: false,
      seed: { events: [], isSeeded: false, inheritedEventCount: 0 },
    })
    await writer.close()
    const logPath = join(stateDir, 'native-sessions', 'publish-refuse', 'session.v1.jsonl')
    const header = (await loadNativeSessionLog(stateDir, 'publish-refuse'))?.header
    if (!header) throw new Error('missing header')
    await writeFile(logPath, JSON.stringify(header) + '\n{"type":"user/message","seq":0,"time":1,"data":', 'utf8')
    expect(await publishTranscriptLog({
      stateDir, id: 'publish-refuse', cwd: '/repo', events, replaceTorn: false,
    })).toMatchObject({ status: 'refused' })
  })
})
