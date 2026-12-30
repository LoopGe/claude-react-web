// @claude-react-web/plugin-testkit
//
// A fake session-bound Tool Provider context and a small invoker. It lets a
// plugin author test handlers without booting the host, a session, or a repo.

import type {
  CallToolResult,
  PluginApprovalRequest,
  PluginApprovalResult,
  PluginClientHostApi,
  PluginContributionSource,
  PluginCtx,
  PluginDisposable,
  PluginPanelChild,
  PluginPanelNode,
  PluginPanelUiKit,
  PluginPanelViewDefinition,
  PluginToolContext,
  PluginToolDefinition,
  PluginToolServerLease,
  RpcCallContext,
  RpcCallError as RpcCallErrorShape,
  RpcClient,
  RpcClientOptions,
  RpcContract,
  RpcHandlers,
  RpcRegistration,
  RpcSessionInfo,
} from '@claude-react-web/plugin-api'
import { RpcHandlerError, isRpcHandlerError } from '@claude-react-web/plugin-api'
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
  /** Stub for the host approval dialog; defaults to `unavailable`. */
  approve?: (request: PluginApprovalRequest, api?: { signal?: AbortSignal }) => Promise<PluginApprovalResult>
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
    dialogs: {
      approve: options.approve ?? (async () => ({ outcome: 'unavailable' as const, reason: 'testkit' })),
    },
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

interface RecordedEffect {
  reverted: boolean
  cleanup: PluginDisposable | null
  setup: Promise<void> | null
}

/** In-package stand-in for the host's effect scope (the testkit is published
 *  on its own, so it cannot import `shared/`). Records each effect's cleanup
 *  and replays them LIFO on `dispose()`, which aborts the signal first. */
class RecordingScope {
  readonly signal: AbortSignal

  private readonly controller = new AbortController()
  private readonly effects: RecordedEffect[] = []
  private closed = false
  private teardown: Promise<void> | null = null

  constructor() {
    this.signal = this.controller.signal
  }

  effect(
    execute: () => PluginDisposable | void | Promise<PluginDisposable | void>,
    _label?: string,
  ): PluginDisposable {
    if (this.closed) return () => {}
    const entry: RecordedEffect = { reverted: false, cleanup: null, setup: null }
    this.effects.push(entry)
    let result: PluginDisposable | void | Promise<PluginDisposable | void>
    try {
      result = execute()
    } catch (error) {
      this.remove(entry)
      throw error
    }
    if (isThenable(result)) {
      entry.setup = Promise.resolve(result).then(
        (value) => {
          entry.cleanup = asCleanup(value)
        },
        () => {},
      )
    } else {
      entry.cleanup = asCleanup(result)
    }
    return () => this.revert(entry)
  }

  dispose(): Promise<void> {
    if (!this.teardown) {
      this.closed = true
      // Cache before abort() so an abort listener that re-enters dispose()
      // shares this teardown instead of scheduling a second walk.
      this.teardown = Promise.resolve().then(() => this.runCleanups())
      this.controller.abort()
    }
    return this.teardown
  }

  private async runCleanups(): Promise<void> {
    const errors: unknown[] = []
    const pending = this.effects.splice(0).reverse()
    for (const entry of pending) {
      try {
        await this.revert(entry)
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'effect cleanup failed')
  }

  private revert(entry: RecordedEffect): void | Promise<void> {
    if (entry.reverted) return
    entry.reverted = true
    if (!entry.setup) {
      if (entry.cleanup) return entry.cleanup()
      return
    }
    return entry.setup.then(() => {
      if (entry.cleanup) return entry.cleanup()
    })
  }

  private remove(entry: RecordedEffect): void {
    const index = this.effects.indexOf(entry)
    if (index !== -1) this.effects.splice(index, 1)
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value != null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function asCleanup(value: unknown): PluginDisposable | null {
  return typeof value === 'function' ? (value as PluginDisposable) : null
}

/** Minimal server-runtime context for `activate(ctx)` tests. Tool registration
 *  is recorded, effect cleanups run on the returned `dispose()` (LIFO, after
 *  the signal aborts), and everything else is a no-op fake. */
export function createTestPluginContext(options: {
  pluginId?: string
  dataDir?: string
  stateDir?: string
  tools?: PluginToolDefinition<any>[]
  config?: Record<string, unknown>
  approve?: (sessionId: string, request: PluginApprovalRequest, api?: { signal?: AbortSignal }) => Promise<PluginApprovalResult>
} = {}): PluginCtx & {
  registeredToolServers: Array<{ id: string; tools: PluginToolDefinition<any>[] }>
  registeredContributionSources: Array<{ familyId: string; source: PluginContributionSource }>
  registeredRpcs: Array<{ contract: RpcContract; handlers: Record<string, unknown> }>
  dispose(): Promise<void>
} {
  const registeredToolServers: Array<{ id: string; tools: PluginToolDefinition<any>[] }> = []
  const registeredContributionSources: Array<{ familyId: string; source: PluginContributionSource }> = []
  const registeredRpcs: Array<{ contract: RpcContract; handlers: Record<string, unknown> }> = []
  const scope = new RecordingScope()
  const ctx = {
    pluginId: options.pluginId ?? 'test.plugin',
    dataDir: options.dataDir ?? '/tmp/test-plugin',
    paths: { stateDir: options.stateDir ?? '/tmp/test-state' },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    signal: scope.signal,
    effect: (execute: () => PluginDisposable | void | Promise<PluginDisposable | void>, label?: string) =>
      scope.effect(execute, label),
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
      subscribe: () => ({ ok: true as const, unsubscribe: () => {} }),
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
    dialogs: {
      approve:
        options.approve ??
        (async () => ({ outcome: 'unavailable' as const, reason: 'testkit' })),
    },
    commands: { register: () => {} },
    rpc: {
      register: <C extends RpcContract>(contract: C, handlers: RpcHandlers<C>): RpcRegistration<C> => {
        registeredRpcs.push({ contract, handlers: handlers as unknown as Record<string, unknown> })
        const entry = registeredRpcs[registeredRpcs.length - 1]
        return {
          dispose: () => {
            const index = registeredRpcs.indexOf(entry)
            if (index >= 0) registeredRpcs.splice(index, 1)
          },
          events: { emit: () => {} },
        } as unknown as RpcRegistration<C>
      },
    },
    mentions: { register: () => {} },
    transcripts: { register: () => ({ dispose: () => {} }) },
    memory: { register: () => ({ dispose: () => {} }) },
    memoryStores: { register: () => ({ dispose: () => {} }) },
    memoryProvider: { register: () => ({ dispose: () => {} }) },
    contributions: {
      register: (familyId: string, source: PluginContributionSource) => {
        registeredContributionSources.push({ familyId, source })
        return {
          dispose: () => {
            const index = registeredContributionSources.findIndex((entry) => entry.source === source)
            if (index >= 0) registeredContributionSources.splice(index, 1)
          },
        }
      },
      getSessionSelection: () => undefined,
      setSessionSelection: async () => undefined,
      getEnabledTokens: () => [],
      refresh: () => {},
    },
    widgets: { update: () => {} },
    panelState: { publish: () => {} },
    panelMedia: { publish: () => false },
    sessionBadges: { set: () => {}, clear: () => {} },
    mcpServers: {
      register: () => ({
        serverName: '',
        snapshot: () => ({ status: 'disabled' as const }),
        observe: () => () => {},
        check: async () => {},
        retry: async () => {},
        dispose: () => {},
      }),
    },
    cliAccounts: {
      register: () => ({
        snapshot: () => undefined,
        publish: () => {},
        refresh: async () => {},
        dispose: () => {},
      }),
    } as unknown as PluginCtx['cliAccounts'],
    upstreamSkills: {
      register: () => ({
        directory: undefined,
        installed: () => false,
        install: async () => {},
        entrySkill: () => null,
        dispose: () => {},
      }),
    },
    registeredToolServers,
    registeredContributionSources,
    registeredRpcs,
    dispose: () => scope.dispose(),
  }
  return ctx
}

// ── Host-rendered panel tree helpers (plugin API 2.10) ────────────────

function panelNode(
  type: string,
  input: object | undefined,
  children?: PluginPanelChild,
): PluginPanelNode {
  const props: Record<string, unknown> = { ...(input ?? {}) }
  if (children === undefined) return { type, props }
  // `children` is a structural field on the node, not a prop.
  delete props.children
  return { type, props, children }
}

/** DOM-free typed `host.ui` builders for plugin unit tests. Each builder
 *  returns a plain `PluginPanelNode` (`{ type, props, children? }`) with the
 *  same input shape as the real host kit, so a test can drive
 *  `registerPanelView` / view code and assert on the returned tree without a
 *  browser or React. It does not render — the host's own tests cover
 *  rendering. */
export function createTestPanelUiKit(): PluginPanelUiKit {
  return {
    page: (input) => panelNode('page', input, input.children),
    header: (input) => panelNode('header', input),
    iconButton: (input) => panelNode('iconButton', input),
    button: (input) => panelNode('button', input),
    copyButton: (input) => panelNode('copyButton', input),
    card: (input) => panelNode('card', input, input.children),
    cardHead: (input) => panelNode('cardHead', input),
    badge: (input) => panelNode('badge', input),
    dot: (tone = 'neutral') => panelNode('dot', { tone }),
    note: (input) => panelNode('note', input),
    caption: (input) => panelNode('caption', input),
    divider: () => panelNode('divider', {}),
    searchField: (input) => panelNode('searchField', input),
    settingsGroup: (input) => panelNode('settingsGroup', input, input.children),
    settingsRow: (input) => panelNode('settingsRow', input, input.children),
    switch: (input) => panelNode('switch', input),
    textField: (input) => panelNode('textField', input),
    linkButton: (input) => panelNode('linkButton', input),
    chips: (input) => panelNode('chips', input),
    list: (input) => panelNode('list', input, input.children),
    group: (input) => panelNode('group', input, input.children),
    row: (input) => panelNode('row', input),
    distribution: (input) => panelNode('distribution', input),
    copyField: (input) => panelNode('copyField', input),
    detailHeader: (input) => panelNode('detailHeader', input),
    markdown: (input) => panelNode('markdown', input),
    emptyState: (input) => panelNode('emptyState', input),
    skeleton: (input) => panelNode('skeleton', input ?? {}),
    icon: (input) => panelNode('icon', input),
  }
}

export interface TestClientHostApiOptions {
  pluginId?: string
  version?: string
  /** Override the panel UI kit builders (defaults to `createTestPanelUiKit()`). */
  ui?: PluginPanelUiKit
  /** Supply a fake `host.rpc` implementation (default: every method rejects
   *  as not stubbed and event subscriptions are no-ops). */
  rpc?: <C extends RpcContract>(contract: C, options?: RpcClientOptions) => RpcClient<C>
  /** Supply a fake `host.executeCommand` (default: rejects as not stubbed). */
  executeCommand?: PluginClientHostApi['executeCommand']
  /** Supply a fake `host.updateSessionSettings` (default: rejects as not stubbed). */
  updateSessionSettings?: PluginClientHostApi['updateSessionSettings']
}

// ── Test RPC host (server-handler) + client stub ──────────────────────

export class TestRpcCallError extends Error implements RpcCallErrorShape {
  readonly name = 'RpcCallError'
  constructor(
    readonly type: string,
    message: string,
    readonly data?: unknown,
    readonly status?: number,
  ) {
    super(message)
  }
}

export interface TestRpcEventRecord {
  rpcId: string
  event: string
  data: unknown
  sessionId?: string
}

export interface TestRpcInvokeOptions {
  sessionId?: string
  session?: RpcSessionInfo
  sessionSettings?: Record<string, boolean | string>
  signal?: AbortSignal
}

export interface TestRpcHost {
  readonly ctx: Pick<PluginCtx, 'rpc'>
  readonly registeredRpcs: Array<{ contract: RpcContract; handlers: Record<string, unknown> }>
  readonly events: TestRpcEventRecord[]
  invoke(rpcId: string, method: string, params?: unknown, options?: TestRpcInvokeOptions): Promise<unknown>
  dispose(): void
}

type TestSchemaLike = {
  readonly '~standard'?: { readonly validate?: (value: unknown) => unknown }
  parse?: (value: unknown) => unknown
}

function schemaFailure(result: unknown): string[] {
  if (!result || typeof result !== 'object' || !Array.isArray((result as { issues?: unknown }).issues)) {
    return []
  }
  return ((result as { issues: Array<{ message?: unknown }> }).issues).map((issue) =>
    typeof issue?.message === 'string' ? issue.message : 'invalid value',
  )
}

async function validateTestSchema(schema: unknown, value: unknown): Promise<unknown> {
  if (!schema || typeof schema !== 'object') throw new Error('invalid rpc schema')
  const schemaLike = schema as TestSchemaLike
  const std = schemaLike['~standard']
  if (std && typeof std.validate === 'function') {
    const result = await std.validate(value)
    const issues = schemaFailure(result)
    if (issues.length > 0) throw new Error(issues.join('; '))
    if (result && typeof result === 'object' && 'value' in result) {
      return (result as { value: unknown }).value
    }
    throw new Error('schema returned no value')
  }
  if (typeof schemaLike.parse === 'function') {
    return await schemaLike.parse.call(schema, value)
  }
  throw new Error('invalid rpc schema')
}

function validateTestSchemaSync(schema: unknown, value: unknown): unknown {
  if (!schema || typeof schema !== 'object') throw new Error('invalid rpc schema')
  const schemaLike = schema as TestSchemaLike
  const std = schemaLike['~standard']
  if (std && typeof std.validate === 'function') {
    const result = std.validate(value)
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      throw new Error('async schemas are not supported for events')
    }
    const issues = schemaFailure(result)
    if (issues.length > 0) throw new Error(issues.join('; '))
    if (result && typeof result === 'object' && 'value' in result) {
      return (result as { value: unknown }).value
    }
    throw new Error('schema returned no value')
  }
  if (typeof schemaLike.parse === 'function') {
    return schemaLike.parse.call(schema, value)
  }
  throw new Error('invalid rpc schema')
}

/** In-memory host for `ctx.rpc.register` + `invoke` tests. Mirrors the host's
 *  contract lookup, schema validation, declared-error mapping (thrown as
 *  `TestRpcCallError`), and event recording without booting the plugin host. */
export function createTestRpcHost(options: { pluginId?: string } = {}): TestRpcHost {
  const pluginId = options.pluginId ?? 'test.plugin'
  const registeredRpcs: Array<{ contract: RpcContract; handlers: Record<string, unknown> }> = []
  const events: TestRpcEventRecord[] = []
  const entries = new Map<string, { contract: RpcContract; handlers: Record<string, unknown> }>()

  const ctx: Pick<PluginCtx, 'rpc'> = {
    rpc: {
      register: <C extends RpcContract>(contract: C, handlers: RpcHandlers<C>): RpcRegistration<C> => {
        if (entries.has(contract.id)) throw new Error(`rpc '${contract.id}' is already registered`)
        if (!handlers || typeof handlers !== 'object') {
          throw new Error(`rpc '${contract.id}' needs a handlers object`)
        }
        for (const name of Object.keys(contract.methods)) {
          if (typeof (handlers as Record<string, unknown>)[name] !== 'function') {
            throw new Error(`rpc '${contract.id}' is missing a handler for method '${name}'`)
          }
        }
        for (const name of Object.keys(handlers)) {
          if (!Object.prototype.hasOwnProperty.call(contract.methods, name)) {
            throw new Error(`rpc '${contract.id}' declares no method '${name}'`)
          }
        }
        const entry = { contract, handlers: handlers as unknown as Record<string, unknown> }
        entries.set(contract.id, entry)
        registeredRpcs.push(entry)
        let disposed = false
        const emit = (name: string, data: unknown, emitOptions?: { sessionId?: string }): void => {
          if (disposed) return
          const def = contract.events?.[name]
          if (!def) throw new Error(`rpc '${contract.id}' declares no event '${name}'`)
          const scope = def.scope ?? 'global'
          let sessionId: string | undefined
          if (scope === 'session') {
            if (typeof emitOptions?.sessionId !== 'string' || emitOptions.sessionId.length === 0) {
              throw new Error(`rpc event '${contract.id}.${name}' requires a sessionId`)
            }
            sessionId = emitOptions.sessionId
          }
          const checked = validateTestSchemaSync(def.data, data)
          events.push({
            rpcId: contract.id,
            event: name,
            data: checked,
            ...(sessionId !== undefined ? { sessionId } : {}),
          })
        }
        return {
          dispose: () => {
            if (disposed) return
            disposed = true
            if (entries.get(contract.id) === entry) entries.delete(contract.id)
            const index = registeredRpcs.indexOf(entry)
            if (index >= 0) registeredRpcs.splice(index, 1)
          },
          events: { emit: emit as RpcRegistration<C>['events']['emit'] },
        }
      },
    },
  }

  return {
    ctx,
    registeredRpcs,
    events,
    async invoke(rpcId, method, params, invokeOptions) {
      const entry = entries.get(rpcId)
      const def = entry?.contract.methods[method]
      const handler = entry?.handlers[method]
      if (!entry || !def || typeof handler !== 'function') {
        throw new Error(`unknown rpc '${rpcId}.${method}'`)
      }
      const scope = def.scope ?? 'global'
      if (scope === 'session' && (typeof invokeOptions?.sessionId !== 'string' || invokeOptions.sessionId.length === 0)) {
        throw new Error(`rpc '${rpcId}.${method}' requires a sessionId`)
      }
      const input = await validateTestSchema(def.input, params)
      const sessionId = invokeOptions?.sessionId
      const session =
        sessionId !== undefined
          ? invokeOptions?.session ?? { provider: 'native', cwd: '/repo' }
          : invokeOptions?.session
      const call: RpcCallContext = {
        invocationId: 'test-invocation',
        pluginId,
        rpcId,
        method,
        ...(sessionId !== undefined ? { sessionId, session } : {}),
        ...(invokeOptions?.sessionSettings !== undefined
          ? { sessionSettings: invokeOptions.sessionSettings }
          : scope === 'session'
            ? { sessionSettings: {} }
            : {}),
        signal: invokeOptions?.signal ?? new AbortController().signal,
        error: (type, message, data) => new RpcHandlerError(type, message, data),
      }
      let result: unknown
      try {
        result = await (handler as (input: unknown, call: RpcCallContext) => unknown)(input, call)
      } catch (err) {
        if (isRpcHandlerError(err) || err instanceof RpcHandlerError) {
          result = err
        } else {
          throw err
        }
      }
      if (isRpcHandlerError(result) || result instanceof RpcHandlerError) {
        const declared = def.errors?.[result.type]
        if (!declared) throw new Error(`rpc '${rpcId}.${method}' emitted undeclared error '${result.type}'`)
        const errorData = result.data === undefined ? undefined : await validateTestSchema(declared, result.data)
        throw new TestRpcCallError(result.type, result.message, errorData, 422)
      }
      return validateTestSchema(def.output, result)
    },
    dispose() {
      entries.clear()
      registeredRpcs.length = 0
    },
  }
}

export interface TestRpcClientCall {
  sessionId?: string
  op: string
  params?: unknown
}

export type TestRpcClientHandler = (
  params: any,
  call: { sessionId?: string },
) => unknown | Promise<unknown>

export interface TestRpcClientStub {
  readonly rpc: <C extends RpcContract>(contract: C, options?: RpcClientOptions) => RpcClient<C>
  readonly calls: TestRpcClientCall[]
}

/** Client-side fake `host.rpc` backed by method callbacks. Records each call
 *  (and sessionId) in `calls`; missing handlers reject as not stubbed. */
export function createTestRpcClientStub(handlers: Record<string, TestRpcClientHandler>): TestRpcClientStub {
  const calls: TestRpcClientCall[] = []
  const rpc = <C extends RpcContract>(contract: C, options?: RpcClientOptions): RpcClient<C> => {
    const client: Record<string, unknown> = {}
    for (const name of Object.keys(contract.methods)) {
      client[name] = async (params: unknown) => {
        calls.push({
          ...(options?.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
          op: name,
          ...(params !== undefined ? { params } : {}),
        })
        const handler = handlers[`${contract.id}.${name}`] ?? handlers[name]
        if (!handler) throw new Error(`createTestRpcClientStub: rpc '${contract.id}.${name}' is not stubbed`)
        return handler(params, {
          ...(options?.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        })
      }
    }
    return {
      ...client,
      events: { on: () => () => {} },
    } as unknown as RpcClient<C>
  }
  return { rpc, calls }
}

function createDefaultTestRpcClient<C extends RpcContract>(
  contract: C,
  _options?: RpcClientOptions,
): RpcClient<C> {
  const client: Record<string, unknown> = {}
  for (const name of Object.keys(contract.methods)) {
    client[name] = async () => {
      throw new Error(`createTestClientHostApi: rpc '${contract.id}.${name}' is not stubbed`)
    }
  }
  return {
    ...client,
    events: { on: () => () => {} },
  } as unknown as RpcClient<C>
}

export interface TestClientHostApi extends PluginClientHostApi {
  readonly registeredPanels: Array<{ panelId: string; mount: unknown }>
  readonly registeredPanelViews: Array<{ panelId: string; definition: PluginPanelViewDefinition }>
  readonly registeredSettingsPages: Array<{ pageId: string; mount: unknown }>
  readonly logs: Array<{ level: string; message: string }>
  /** Abort the activation signal and run registered effect cleanups LIFO. */
  dispose(): Promise<void>
}

/** DOM-free client host API for `activate(host)` tests: records panel /
 *  panel-view / settings-page registrations and logs, provides the typed
 *  `createTestPanelUiKit()` builders, and backs `effect` / `signal` with a
 *  small recording scope. Network entry points (`executeCommand`,
 *  `sessionRpc`) reject until a test supplies its own stub. */
export function createTestClientHostApi(options: TestClientHostApiOptions = {}): TestClientHostApi {
  const pluginId = options.pluginId ?? 'test.plugin'
  const registeredPanels: Array<{ panelId: string; mount: unknown }> = []
  const registeredPanelViews: Array<{ panelId: string; definition: PluginPanelViewDefinition }> = []
  const registeredSettingsPages: Array<{ pageId: string; mount: unknown }> = []
  const logs: Array<{ level: string; message: string }> = []
  const scope = new RecordingScope()
  let closed = false

  return {
    pluginId,
    version: options.version ?? '2.14.0',
    signal: scope.signal,
    ui: options.ui ?? createTestPanelUiKit(),
    registeredPanels,
    registeredPanelViews,
    registeredSettingsPages,
    logs,
    effect: (execute, label) => scope.effect(execute, label),
    executeCommand: options.executeCommand ?? (async () => {
      throw new Error('createTestClientHostApi: executeCommand is not stubbed')
    }),
    async sessionRpc() {
      throw new Error('createTestClientHostApi: sessionRpc is not stubbed')
    },
    rpc(contract, rpcOptions) {
      return (options.rpc ?? createDefaultTestRpcClient)(contract, rpcOptions)
    },
    updateSessionSettings: options.updateSessionSettings ?? (async () => {
      throw new Error('createTestClientHostApi: updateSessionSettings is not stubbed')
    }),
    log(level, message) {
      logs.push({ level, message })
    },
    registerPanel(panelId, mount) {
      if (closed) return () => {}
      registeredPanels.push({ panelId, mount })
      return () => {
        const index = registeredPanels.findIndex((entry) => entry.panelId === panelId)
        if (index >= 0) registeredPanels.splice(index, 1)
      }
    },
    registerSettingsPage(pageId, mount) {
      if (closed) return () => {}
      registeredSettingsPages.push({ pageId, mount })
      return () => {
        const index = registeredSettingsPages.findIndex((entry) => entry.pageId === pageId)
        if (index >= 0) registeredSettingsPages.splice(index, 1)
      }
    },
    registerPanelView(panelId, definition) {
      if (closed) return () => {}
      registeredPanelViews.push({ panelId, definition })
      return () => {
        const index = registeredPanelViews.findIndex((entry) => entry.panelId === panelId)
        if (index >= 0) registeredPanelViews.splice(index, 1)
      }
    },
    async dispose() {
      if (closed) return
      closed = true
      await scope.dispose()
    },
  }
}
