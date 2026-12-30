import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { PluginCtx, RpcCallContext } from '@claude-react-web/plugin-api'
import { RpcHandlerError, type RpcContract } from '@claude-react-web/plugin-api/rpc'
import type { PluginMemoryProviderHandler } from '../../../shared/app-plugins/memory-provider.js'
import { validateRpcSchema } from '../../../shared/app-plugins/rpc.js'
import service from './service.js'

let dir: string
let stateDir: string
let cwd: string
let provider: PluginMemoryProviderHandler
let rpcContract: RpcContract
let rpcHandlers: Record<string, (input: unknown, call: RpcCallContext) => unknown | Promise<unknown>>
let disposer: (() => void) | undefined
let configGet: ReturnType<typeof vi.fn>
const memory = new Map<string, unknown>()

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'memory-plugin-service-'))
  stateDir = join(dir, 'state')
  cwd = join(dir, 'project')
  memory.clear()
  configGet = vi.fn(async () => ({}))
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
    config: { get: configGet },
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
    rpc: {
      register: (contract: RpcContract, handlers: typeof rpcHandlers) => {
        rpcContract = contract
        rpcHandlers = handlers
        return { dispose: () => {}, events: { emit: () => {} } }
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

async function callRpc(
  op: string,
  params: unknown,
  options: { sessionId: string; settings: Record<string, boolean | string> },
): Promise<unknown> {
  const def = rpcContract.methods[op]
  const handler = rpcHandlers[op]
  if (!def || !handler) throw new Error(`unknown rpc op '${op}'`)
  const check = await validateRpcSchema(def.input, params)
  if (!check.ok) throw new Error(check.issues.join('; '))
  const call: RpcCallContext = {
    invocationId: 'i1',
    pluginId: 'memory.claude-react-web',
    rpcId: rpcContract.id,
    method: op,
    sessionId: options.sessionId,
    session: { provider: 'native', cwd },
    sessionSettings: options.settings,
    signal: new AbortController().signal,
    error: (type, message, data) => new RpcHandlerError(type, message, data),
  }
  const output = await handler(check.value, call)
  const outCheck = await validateRpcSchema(def.output, output)
  if (!outCheck.ok) throw new Error(`invalid output: ${outCheck.issues.join('; ')}`)
  return outCheck.value
}

describe('memory plugin service', () => {
  it('registers a provider that resolves, prompts, recalls and audits through typed RPC', async () => {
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

    const aux = vi.fn(async (_req: unknown) => JSON.stringify({ selected_memories: ['deploy.md'] }))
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

    const options = { sessionId: 's1', settings }
    const snapshot = (await callRpc('audit', undefined, options)) as {
      files: Array<{ filename: string }>
    }
    expect(snapshot.files.map((f) => f.filename)).toEqual(['deploy.md'])

    const fileResult = (await callRpc('file', { source: 'own', name: 'deploy.md' }, options)) as {
      content: string
    }
    expect(fileResult.content).toContain('blue pipeline')

    await expect(callRpc('nope', undefined, options)).rejects.toThrow(/unknown rpc op/)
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

  it('caches only existing external store directories for the audit listing', async () => {
    const existingDir = join(dir, 'external-existing')
    const missingDir = join(dir, 'external-missing')
    await mkdir(existingDir, { recursive: true })
    const settings = { autoMemoryEnabled: true, autoDreamEnabled: true }
    await provider.resolve({
      sessionId: 's9',
      cwd,
      settings,
      externalStores: [
        { id: 'test.existing', title: { en: 'Existing' }, dir: existingDir },
        { id: 'test.missing', title: { en: 'Missing' }, dir: missingDir },
      ],
      sessionLogsDir: join(stateDir, 'native-sessions'),
    })
    const snapshot = (await callRpc('audit', undefined, { sessionId: 's9', settings })) as {
      externalStores: Array<{ id: string }>
    }
    expect(snapshot.externalStores.map((store) => store.id)).toEqual(['test.existing'])
  })

  it('uses the host-provided turn config instead of reading ctx.config', async () => {
    const ownDir = join(dir, 'dream-own')
    await mkdir(ownDir, { recursive: true })
    await mkdir(join(stateDir, 'native-sessions', 's1'), { recursive: true })
    await writeFile(
      join(stateDir, 'native-sessions', 's1', 'session.v1.jsonl'),
      JSON.stringify({ type: 'session/header', v: 3, id: 's1', cwd, createdAt: 1 }) + '\n',
    )
    const launchSubagent = vi.fn(async () => ({
      runId: 'run-1',
      settled: Promise.resolve({ isError: false, text: 'ok' }),
    }))
    provider.turnEnd({
      sessionId: 's2',
      cwd,
      settings: { autoMemoryEnabled: true, autoDreamEnabled: true },
      roots: { ownDir, externalStores: [], readRoots: [join(stateDir, 'native-sessions')] },
      state: {},
      config: {
        'memory.claude-react-web.dreamAfterMs': 0,
        'memory.claude-react-web.dreamSessionCount': 1,
      },
      launchSubagent,
    })
    await vi.waitFor(() => expect(launchSubagent).toHaveBeenCalledTimes(1))
    expect(configGet).not.toHaveBeenCalled()
  })
})
