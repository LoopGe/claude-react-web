import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import service from '../../plugins/claude-adoption/dist/service.mjs'
import { createPluginTranscriptAdapter } from './plugin-adapter.js'
import { TranscriptImporterRegistry } from './registry.js'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'plugin-import-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function handlerFromPlugin(): any {
  let handler: any
  service.activate({
    transcripts: {
      register(_id: string, value: unknown) {
        handler = value
        return { dispose() {} }
      },
    },
  })
  return handler
}

async function fixture(cwd: string, text = 'hello'): Promise<string> {
  const dir = join(root, 'projects', 'project-alpha')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'session-a.jsonl')
  await writeFile(file, `${JSON.stringify({
    type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z',
    cwd, message: { role: 'user', content: text },
  })}\n`, 'utf8')
  return file
}

async function adapter(cwd: string) {
  await fixture(cwd)
  return createPluginTranscriptAdapter({
    id: 'claude-cli',
    title: 'Claude CLI',
    format: 'claude-cli',
    pluginId: 'claude-adoption.claude-react-web',
    roots: ['claude.projects'],
    adoptOnResume: true,
    handler: handlerFromPlugin(),
    rootPaths: { 'claude.projects': join(root, 'projects') },
    isWindows: process.platform === 'win32',
  })
}

describe('plugin transcript adapter + registry', () => {
  it('scans, imports, and revalidates a plugin proposal', async () => {
    const cwd = process.platform === 'win32' ? 'C:\\repo' : '/repo'
    const registry = new TranscriptImporterRegistry()
    const a = await adapter(cwd)
    registry.register(a)
    const scan = await registry.scan({ cwd })
    expect(scan.sessions).toHaveLength(1)
    expect(scan.sessions[0]).toMatchObject({ importerId: 'claude-cli', sourceId: 'session-a', cwd })
    expect(scan.sessions[0]).not.toHaveProperty('absolutePath')

    const result = await registry.import({ importerId: 'claude-cli', ref: scan.sessions[0].ref })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.reason)
    expect(result.targetId).toBe('session-a')
    expect(result.events).toHaveLength(1)
  })

  it('refuses an import after the source changes', async () => {
    const cwd = process.platform === 'win32' ? 'C:\\repo' : '/repo'
    const registry = new TranscriptImporterRegistry()
    const a = await adapter(cwd)
    registry.register(a)
    const scan = await registry.scan({ cwd })
    const file = join(root, 'projects', 'project-alpha', 'session-a.jsonl')
    await writeFile(file, 'changed\n', 'utf8')
    const result = await registry.import({ importerId: 'claude-cli', ref: scan.sessions[0].ref })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected stale refusal')
    expect(result.reason).toContain('changed since scan')
  })

  it('adopts by source id without a scan', async () => {
    const cwd = process.platform === 'win32' ? 'C:\\repo' : '/repo'
    const registry = new TranscriptImporterRegistry()
    registry.register(await adapter(cwd))
    const result = await registry.adopt('session-a')
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.reason)
    expect(result.targetId).toBe('session-a')
    expect(result.importerId).toBe('claude-cli')
  })

  it('returns a quiet noSource for an unknown session', async () => {
    const registry = new TranscriptImporterRegistry()
    registry.register(await adapter(process.platform === 'win32' ? 'C:\\repo' : '/repo'))
    const result = await registry.adopt('missing-session')
    expect(result).toMatchObject({ ok: false, noSource: true })
  })

  it('does not expose host-only IO methods to the plugin', async () => {
    const projects = join(root, 'projects')
    await mkdir(projects, { recursive: true })
    const a = createPluginTranscriptAdapter({
      id: 'claude-cli', title: 'Claude CLI', format: 'claude-cli',
      pluginId: 'claude-adoption.claude-react-web',
      roots: ['claude.projects'], adoptOnResume: false,
      rootPaths: { 'claude.projects': projects },
      handler: {
        async scan(io) {
          expect(io).not.toHaveProperty('resolve')
          expect(io).not.toHaveProperty('dispose')
          expect(Object.keys(io).sort()).toEqual(['read', 'walk'])
          return []
        },
        async convert() {
          return { ok: true, events: [] }
        },
      },
    })
    await a.scan({})
  })
})
