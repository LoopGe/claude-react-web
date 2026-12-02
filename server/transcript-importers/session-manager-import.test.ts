import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionManager } from '../session-manager.js'
import { SessionStore } from '../persistence.js'
import type { SessionMeta } from '../persistence.js'
import { NativeSessionLog, loadNativeSessionLog } from '../providers/native/session-log/log.js'
import service from '../../plugins/claude-adoption/dist/service.mjs'
import { createPluginTranscriptAdapter } from './plugin-adapter.js'

vi.mock('../providers/native-availability.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../providers/native-availability.js')>()
  return { ...actual, canAdoptToNative: () => true }
})

function registerClaudePlugin(sm: SessionManager): void {
  let handler: any
  service.activate({
    transcripts: {
      register(_id: string, value: unknown) {
        handler = value
        return { dispose() {} }
      },
    },
  })
  sm.getTranscriptImporterRegistry().register(createPluginTranscriptAdapter({
    id: 'claude-cli',
    title: 'Claude CLI',
    format: 'claude-cli',
    pluginId: 'claude-adoption.claude-react-web',
    roots: ['claude.projects'],
    adoptOnResume: true,
    handler,
    rootPaths: sm.getTranscriptRootPaths(),
    isWindows: process.platform === 'win32',
  }))
}

const T0 = 1_700_000_000_000
let root: string
const prevEnv = process.env.CLAUDE_CONFIG_DIR

function userLine(uuid: string, text: string) {
  return {
    type: 'user', uuid, timestamp: new Date(T0).toISOString(), cwd: root,
    message: { role: 'user', content: text },
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'session-import-'))
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude')
  const projectDir = join(root, 'claude', 'projects', 'repo')
  await mkdir(projectDir, { recursive: true })
  await writeFile(
    join(projectDir, 'cli-session.jsonl'),
    JSON.stringify(userLine('u1', 'hello')) + '\n',
    'utf8',
  )
})

afterEach(async () => {
  if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = prevEnv
  await rm(root, { recursive: true, force: true })
})

describe('SessionManager transcript import', () => {
  it('lists, imports, commits meta, and reports a complete re-import as alreadyImported', async () => {
    const store = new SessionStore({ stateDir: join(root, 'state') })
    await store.load()
    const sm = new SessionManager({ store, defaultProvider: 'native', modelSwitchRetryDelayMs: 5 })
    registerClaudePlugin(sm)
    try {
      const listed = await sm.listImportableTranscripts()
      expect(listed.sessions.map((s) => s.sourceId)).toEqual(['cli-session'])
      const ref = listed.sessions[0].ref

      const imported = await sm.importTranscript({ importerId: 'claude-cli', ref })
      expect(imported).toMatchObject({ ok: true, status: 'imported', sessionId: 'cli-session', events: 1 })
      expect(store.get('cli-session')?.provider).toBe('native')
      expect(sm.get('cli-session').cwd).toBe(root)

      const again = await sm.importTranscript({ importerId: 'claude-cli', ref })
      expect(again).toMatchObject({ ok: true, status: 'alreadyImported', sessionId: 'cli-session' })

      // The now-native session is deduped out of the importable list.
      expect((await sm.listImportableTranscripts()).sessions).toEqual([])
    } finally {
      await sm.shutdown()
    }
  })

  it('rebuilds a torn native successor for an existing meta from the intact source', async () => {
    const stateDir = join(root, 'state')
    const store = new SessionStore({ stateDir })
    await store.load()
    const sm = new SessionManager({ store, defaultProvider: 'native', modelSwitchRetryDelayMs: 5 })
    registerClaudePlugin(sm)
    try {
      const listed = await sm.listImportableTranscripts()
      const ref = listed.sessions[0].ref
      store.upsert({
        id: 'cli-session', provider: 'native', createdAt: T0, lastActivityAt: T0,
        cwd: root, messageCount: 0, terminated: false, lastTurnAt: T0,
      })
      await mkdir(join(stateDir, 'native-sessions', 'cli-session'), { recursive: true })
      const writer = NativeSessionLog.open({
        stateDir, id: 'cli-session', cwd: root, resume: false,
        seed: { events: [], isSeeded: false, inheritedEventCount: 0 },
      })
      await writer.close()
      const logPath = join(stateDir, 'native-sessions', 'cli-session', 'session.v1.jsonl')
      const header = (await loadNativeSessionLog(stateDir, 'cli-session'))?.header
      if (!header) throw new Error('missing header')
      await writeFile(logPath, JSON.stringify(header) + '\n{"type":"user/message","seq":0,"time":1,"data":', 'utf8')

      const imported = await sm.importTranscript({ importerId: 'claude-cli', ref })
      expect(imported).toMatchObject({ ok: true, status: 'imported', sessionId: 'cli-session' })
      const snapshot = await loadNativeSessionLog(stateDir, 'cli-session')
      expect(snapshot?.totalBytes).toBe(snapshot?.completeBytes)
      expect(snapshot?.neutralEvents?.map((e) => e.type)).toEqual(['user/message'])
    } finally {
      await sm.shutdown()
    }
  })

  it('adopts an inactive CLI session through the plugin registry', async () => {
    const stateDir = join(root, 'state')
    const store = new SessionStore({ stateDir })
    await store.load()
    const sm = new SessionManager({ store, defaultProvider: 'native', modelSwitchRetryDelayMs: 5 })
    registerClaudePlugin(sm)
    try {
      store.upsert({
        id: 'cli-session', provider: 'claude', createdAt: T0, lastActivityAt: T0,
        cwd: root, messageCount: 0, terminated: false,
      })
      const meta = store.get('cli-session')
      if (!meta) throw new Error('missing meta')
      const adopted = await (sm as unknown as {
        adoptToNativeIfPossible(m: SessionMeta): Promise<SessionMeta>
      }).adoptToNativeIfPossible(meta)
      expect(adopted.provider).toBe('native')
      expect(store.get('cli-session')?.provider).toBe('native')
      const snapshot = await loadNativeSessionLog(stateDir, 'cli-session')
      expect(snapshot?.totalBytes).toBe(snapshot?.completeBytes)
      expect(snapshot?.neutralEvents?.map((e) => e.type)).toEqual(['user/message'])
    } finally {
      await sm.shutdown()
    }
  })
})
