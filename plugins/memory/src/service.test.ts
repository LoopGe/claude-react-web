import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { PluginCtx } from '../../../packages/plugin-api/src/types.js'
import type { PluginMemoryProviderHandler } from '../../../shared/app-plugins/memory-provider.js'
import service from './service.js'

let dir: string
let stateDir: string
let cwd: string
let provider: PluginMemoryProviderHandler
let rpc: (context: unknown) => Promise<unknown>
let disposer: (() => void) | undefined
const memory = new Map<string, unknown>()

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'memory-plugin-service-'))
  stateDir = join(dir, 'state')
  cwd = join(dir, 'project')
  memory.clear()
  const effects: Array<() => void> = []
  const ctx = {
    pluginId: 'memory.claude-react-web',
    dataDir: join(dir, 'data'),
    paths: { stateDir },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    effect: (execute: () => () => void) => {
      const dispose = execute()
      effects.push(dispose)
      return dispose
    },
    config: { get: async () => ({}) },
    storage: {
      get: async (_scope: 'global', key: string) => memory.has(key) ? { value: memory.get(key) } : { found: false as const },
      set: async (_scope: 'global', key: string, value: unknown) => {
        memory.set(key, value)
        return { ok: true as const }
      },
      delete: async () => ({ ok: true as const }),
    },
    memoryProvider: {
      register: (localId: string, handler: PluginMemoryProviderHandler) => {
        expect(localId).toBe('auto-memory')
        provider = handler
        return { dispose: () => { disposer = undefined } }
      },
    },
    commands: {
      register: (commandId: string, handler: (context: unknown) => Promise<unknown>) => {
        expect(commandId).toBe('rpc')
        rpc = handler
      },
    },
  } as unknown as PluginCtx
  await service.activate(ctx)
  disposer = effects[0]
})

afterEach(async () => {
  disposer?.()
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('memory plugin service', () => {
  it('registers a provider that resolves, prompts, recalls and audits through sessionRpc', async () => {
    const settings = { autoMemoryEnabled: true, autoDreamEnabled: true }
    const rootsResult = await provider.resolve({
      sessionId: 's1',
      cwd,
      settings,
      externalStores: [],
      sessionLogsDir: join(stateDir, 'native-sessions'),
    })
    expect(rootsResult).not.toBeNull()
    const ownDir = rootsResult!.ownDir
    await writeFile(join(ownDir, 'deploy.md'), '---\ndescription: Deploy notes\n---\n\nUse the blue pipeline.\n')
    await writeFile(join(ownDir, 'MEMORY.md'), '- [Deploy](deploy.md) — notes\n')

    const state = {}
    const roots = { ownDir, externalStores: [], readRoots: [join(stateDir, 'native-sessions')] }
    const section = await provider.section({
      sessionId: 's1',
      cwd,
      settings,
      roots,
      state,
      signal: new AbortController().signal,
    })
    expect(section).toContain('# Memory')
    expect(section).toContain('Deploy')

    const aux = vi.fn(async () => JSON.stringify({ selected_memories: ['deploy.md'] }))
    const recall = await provider.recall({
      sessionId: 's1',
      cwd,
      settings,
      roots,
      state,
      queryText: 'deploy pipeline',
      readPaths: [],
      aux: { request: (req) => aux(req) },
      signal: new AbortController().signal,
    })
    expect(recall?.text).toContain('Use the blue pipeline.')
    expect(recall?.entries).toHaveLength(1)

    const auditContext = {
      invocationId: 'i1',
      commandId: 'memory.claude-react-web.rpc',
      invokedAt: 1,
      source: 'session',
      sessionId: 's1',
      session: { provider: 'native', cwd },
      sessionSettings: settings,
      op: 'audit',
    }
    const audit = (await rpc(auditContext)) as { content?: { text?: string } }
    const snapshot = JSON.parse(audit.content!.text!) as { files: Array<{ filename: string }> }
    expect(snapshot.files.map((f) => f.filename)).toEqual(['deploy.md'])

    const fileResult = (await rpc({ ...auditContext, op: 'file', params: { source: 'own', name: 'deploy.md' } })) as {
      content?: { text?: string }
    }
    expect(JSON.parse(fileResult.content!.text!).content).toContain('blue pipeline')

    const unknown = (await rpc({ ...auditContext, op: 'nope' })) as { level?: string }
    expect(unknown.level).toBe('error')
  })

  it('returns null roots when auto-memory is disabled', async () => {
    const result = await provider.resolve({
      sessionId: 's1',
      cwd,
      settings: { autoMemoryEnabled: false },
      externalStores: [],
      sessionLogsDir: join(stateDir, 'native-sessions'),
    })
    expect(result).toBeNull()
  })
})
