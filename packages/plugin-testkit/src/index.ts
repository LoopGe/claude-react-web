// @claude-react-web/plugin-testkit
//
// A fake session-bound Tool Provider context and a small invoker. It lets a
// plugin author test handlers without booting the host, a session, or a repo.

import type {
  CallToolResult,
  PluginCtx,
  PluginDisposable,
  PluginToolContext,
  PluginToolDefinition,
  PluginToolServerLease,
} from '@claude-react-web/plugin-api'
import * as z from 'zod'

export interface TestToolContextOptions {
  pluginId?: string
  sessionId?: string
  cwd?: string | null
  toolCallId?: string
  signal?: AbortSignal
  git?: Record<string, unknown>
  ai?: { request(params: unknown): Promise<unknown> }
  workspace?: { read(path: string): Promise<unknown>; write(path: string, body: string): Promise<unknown> }
  storage?: {
    get(scope: string, key: string): Promise<unknown>
    set(scope: string, key: string, value: unknown): Promise<unknown>
    delete(scope: string, key: string): Promise<unknown>
  }
}

export function createTestToolContext(options: TestToolContextOptions = {}): PluginToolContext {
  const sessionId = options.sessionId ?? 'test-session'
  const calls: string[] = []
  const log = {
    info: (m: string) => calls.push(`info:${m}`),
    warn: (m: string) => calls.push(`warn:${m}`),
    error: (m: string) => calls.push(`error:${m}`),
    debug: (m: string) => calls.push(`debug:${m}`),
  }

  return {
    pluginId: options.pluginId ?? 'test.plugin',
    sessionId,
    cwd: options.cwd === undefined ? '/repo' : options.cwd,
    toolCallId: options.toolCallId ?? 'tool-call-1',
    signal: options.signal ?? new AbortController().signal,
    log,
    git: (options.git ?? { sessionId }) as PluginToolContext['git'],
    ai: options.ai ?? { request: async () => ({ content: '' }) },
    storage: options.storage ?? {
      get: async () => ({ found: false }),
      set: async () => ({ ok: true as const }),
      delete: async () => ({ ok: true as const }),
    },
    secrets: { get: async () => ({ found: false }), set: async () => undefined },
    config: { get: async () => ({}) },
    workspace: options.workspace ?? {
      read: async () => '',
      write: async () => undefined,
    },
    session: {
      read: async () => ({ provider: 'native', cwd: '/repo' }),
      send: async () => undefined,
      interrupt: async () => undefined,
      list: async () => [],
      contextUsage: async () => null,
      compact: async () => ({ ok: true as const, sessionId }),
    },
    network: { fetch: async () => ({ status: 200, headers: {}, body: '', truncated: false }) },
  }
}

/** Invoke one tool definition with a fake context. Returns the handler's
 *  `CallToolResult`; handler exceptions propagate so a test can assert them. */
export async function invokeTool(
  tool: PluginToolDefinition<any>,
  args: Record<string, unknown>,
  context: PluginToolContext = createTestToolContext(),
): Promise<CallToolResult> {
  return await tool.handler(args, context)
}

/** Minimal server-runtime context for `activate(ctx)` tests. Tool registration
 *  is recorded and leases are inert; everything else is a no-op fake. */
export function createTestPluginContext(options: {
  pluginId?: string
  dataDir?: string
  tools?: PluginToolDefinition<any>[]
  config?: Record<string, unknown>
} = {}): PluginCtx & { registeredToolServers: Array<{ id: string; tools: PluginToolDefinition<any>[] }> } {
  const registeredToolServers: Array<{ id: string; tools: PluginToolDefinition<any>[] }> = []
  const controller = new AbortController()
  const ctx = {
    pluginId: options.pluginId ?? 'test.plugin',
    dataDir: options.dataDir ?? '/tmp/test-plugin',
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    signal: controller.signal,
    // No activation lifetime in the fake host: run the effect and hand its
    // cleanup back as the early-revert handle. Teardown never runs here; a
    // rejected async setup is dropped like the real scope's warn-and-continue.
    effect: (execute: () => PluginDisposable | void | Promise<PluginDisposable | void>) => {
      const cleanup = execute()
      if (cleanup instanceof Promise) cleanup.catch(() => {})
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
    ai: { request: async () => ({ content: '' }) },
    storage: {
      get: async () => ({ found: false as const }),
      set: async () => ({ ok: true as const }),
      delete: async () => ({ ok: true as const }),
    },
    secrets: { get: async () => ({ found: false as const }), set: async () => undefined },
    config: { get: async () => options.config ?? {} },
    session: {
      read: async () => null,
      send: async () => undefined,
      interrupt: async () => undefined,
      list: async () => [],
      contextUsage: async () => null,
      compact: async () => ({ ok: true as const, sessionId: 'test-session' }),
    },
    workspace: { read: async () => '', write: async () => undefined },
    git: {
      forSession: (sessionId: string) => ({ sessionId }),
    },
    tools: {
      z,
      defineTool: (def: PluginToolDefinition<any>) => def,
      register: (serverId: string, provider: { tools: PluginToolDefinition<any>[] }) => {
        registeredToolServers.push({ id: serverId, tools: provider.tools })
        return { serverId, leaseId: 'test-lease', active: true, dispose: () => {} } as PluginToolServerLease
      },
    },
    network: { fetch: async () => ({}) },
    commands: { register: () => {} },
    mentions: { register: () => {} },
    transcripts: { register: () => ({ dispose: () => {} }) },
    widgets: { update: () => {} },
    registeredToolServers,
  }
  return ctx
}
