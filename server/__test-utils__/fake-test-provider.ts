// A MINIMAL test double for the provider seam, registered as 'test'. It exists
// so the SessionManager contract tests can drive a controllable frame stream and
// input queue beside the REAL native provider (which the native-specific
// describes use). The provider-agnostic manager behavior (rings, broadcasts,
// tombstones, op-lock, seq store, schedules, permissions, terminal, tasklist) is
// what these tests pin; 'test' is an arbitrary label the manager never
// special-cases (seam neutrality). It is NOT a second shipped provider — the
// claude provider was deleted in Phase 4 of the native-only removal, and its
// SDK-specific plumbing is not replicated here.
//
// Host reads (transcript probe / history pages / resumable listing / subagent
// transcripts) delegate to the SDK-free host readers (history-reader /
// jsonl-cache / subagent-transcripts), backed by injectable vi.fn mocks so tests
// control disk presence. Those CLI-JSONL readers survive for this double's
// fixtures — no production path reads them.

import { vi } from 'vitest'
import type { AgentMessage, AgentUserMessage } from '../agent-message.js'
import { copyConsumedAt, projectFileBlocksForProvider } from '../agent-message.js'
import { createPushable } from '../pushable.js'
import { readHistoryEntries, readHistorySnapshot, readLastUserPrompt } from '../history-reader.js'
import { jsonlPageCache } from '../jsonl-cache.js'
import { readSubagentTranscript } from '../subagent-transcripts.js'
import { condensePromptPreview } from '../../shared/prompt-preview.js'
import { stripHandles } from '../../shared/attachment-handle.js'
import { isSdkForwardedMode } from '../permission-modes.js'
import type {
  AgentProvider, CreateSessionOptions, ListResumableOptions,
  ProviderCapabilities, ProviderSessionHandle, ProviderSessionRef, ProviderInterruptReceipt,
} from '../providers/types.js'
import type { HistoryEntry, HistoryPage, HistoryReadResult } from '../history-reader.js'
import type { SessionMeta } from '../persistence.js'
import type { ResumableSession } from '../session-types.js'
import type { MpStore } from '../mp-store.js'
import type { AgentDefinitionStore } from '../agent-definition-store.js'

// ── Injectable disk-presence mocks (the SDK standalone functions the real
//    provider called; tests override per-case). ──────────────────────────────
export const fakeSdkMocks = {
  getSessionInfo: vi.fn<(id: string, opts?: { dir?: string }) => Promise<unknown>>(async (id) => ({ sessionId: id })),
  listSessions: vi.fn<(opts?: { dir?: string }) => Promise<unknown[]>>(async () => []),
  listSubagents: vi.fn<(id: string, opts?: { dir?: string }) => Promise<string[]>>(async () => []),
  renameSession: vi.fn<(id: string, title: string, opts?: { dir?: string }) => Promise<unknown>>(async () => {}),
}

export function resetFakeSdkMocks(): void {
  fakeSdkMocks.getSessionInfo.mockReset()
  fakeSdkMocks.getSessionInfo.mockImplementation(async (id) => ({ sessionId: id }))
  fakeSdkMocks.listSessions.mockReset()
  fakeSdkMocks.listSessions.mockImplementation(async () => [])
  fakeSdkMocks.listSubagents.mockReset()
  fakeSdkMocks.listSubagents.mockImplementation(async () => [])
  fakeSdkMocks.renameSession.mockReset()
  fakeSdkMocks.renameSession.mockImplementation(async () => {})
}

// ── Controllable frame stream (the mock query the manager suite drives) ──────
export interface MockQueryHandle {
  options: Record<string, unknown>
  consumed: unknown[]
  emit: (msg: unknown) => void
  finish: () => void
  throwError: (err: unknown) => void
  interrupt: ReturnType<typeof vi.fn>
  backgroundTasks: ReturnType<typeof vi.fn>
  stopTask: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  setMaxThinkingTokens: ReturnType<typeof vi.fn>
  setModel: ReturnType<typeof vi.fn>
  setPermissionMode: ReturnType<typeof vi.fn>
  setPlanMode: ReturnType<typeof vi.fn>
  applyFlagSettings: ReturnType<typeof vi.fn>
  supportedModels: ReturnType<typeof vi.fn>
  supportedCommands: ReturnType<typeof vi.fn>
  supportedAgents: ReturnType<typeof vi.fn>
  mcpServerStatus: ReturnType<typeof vi.fn>
  readMcpResource: ReturnType<typeof vi.fn>
  toggleMcpServer: ReturnType<typeof vi.fn>
  reconnectMcpServer: ReturnType<typeof vi.fn>
  setMcpServers: ReturnType<typeof vi.fn>
  setMcpPermissionModeOverride: ReturnType<typeof vi.fn>
  getContextUsage: ReturnType<typeof vi.fn>
  generateSessionTitle: ReturnType<typeof vi.fn>
  readFile: ReturnType<typeof vi.fn>
  seedReadState: ReturnType<typeof vi.fn>
  reloadSkills: ReturnType<typeof vi.fn>
  reloadPlugins: ReturnType<typeof vi.fn>
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: ReturnType<typeof vi.fn>
}

export const mockHandles: MockQueryHandle[] = []

/** Build the controllable stream + handle. Mirrors the real SDK's prompt
 *  consumption pacing: one drain at spawn, then one pull after each `result`. */
export function createMockQuery(prompt: AsyncIterable<unknown>, options: Record<string, unknown>): MockQueryHandle & AsyncIterable<unknown> {
  const queue: unknown[] = []
  let waiter: ((v: IteratorResult<unknown>) => void) | null = null
  let done = false
  let errored: unknown = null

  const promptIter = prompt?.[Symbol.asyncIterator]?.()
  let drainInFlight = false
  const drainOne = () => {
    if (!promptIter || done || drainInFlight) return
    drainInFlight = true
    promptIter.next().then((r) => {
      if (!r.done) {
        handle.consumed.push(r.value)
        const consumedCb = (options as { onUserMessageConsumed?: (m: unknown) => void }).onUserMessageConsumed
        if (typeof consumedCb === 'function') {
          try { consumedCb(r.value) } catch { /* never break iteration */ }
        }
      }
    }).finally(() => { drainInFlight = false })
  }
  drainOne()

  const pushResolved = (r: IteratorResult<unknown>) => {
    if (waiter) { const w = waiter; waiter = null; w(r) }
  }

  const handle: MockQueryHandle = {
    options,
    consumed: [],
    emit: (msg) => {
      if (done) return
      if (waiter) pushResolved({ value: msg, done: false })
      else queue.push(msg)
      if ((msg as { type?: string })?.type === 'result') drainOne()
    },
    finish: () => { done = true; pushResolved({ value: undefined, done: true }) },
    throwError: (err) => { errored = err; done = true; pushResolved({ value: undefined, done: true }) },
    interrupt: vi.fn(async () => {}),
    backgroundTasks: vi.fn(async () => false),
    stopTask: vi.fn(async () => {}),
    close: vi.fn(() => { done = true; pushResolved({ value: undefined, done: true }) }),
    setMaxThinkingTokens: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setPermissionMode: vi.fn(async () => {}),
    setPlanMode: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    supportedModels: vi.fn(async () => []),
    supportedCommands: vi.fn(async () => []),
    supportedAgents: vi.fn(async () => []),
    mcpServerStatus: vi.fn(async () => ({})),
    readMcpResource: vi.fn(async (_serverName: string, uri: string) => ({
      contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: '<html>app</html>' }],
    })),
    toggleMcpServer: vi.fn(async () => {}),
    reconnectMcpServer: vi.fn(async () => {}),
    setMcpServers: vi.fn(async (servers: Record<string, unknown>) => ({ added: Object.keys(servers), removed: [], errors: {} })),
    setMcpPermissionModeOverride: vi.fn(async () => ({})),
    getContextUsage: vi.fn(async () => ({})),
    generateSessionTitle: vi.fn(async (_desc: string, _opts?: { persist?: boolean }) => 'Mock auto title'),
    readFile: vi.fn(async () => ({ available: false })),
    seedReadState: vi.fn(async () => {}),
    reloadSkills: vi.fn(async () => ({})),
    reloadPlugins: vi.fn(async () => ({})),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: vi.fn(async () => ({})),
  }
  mockHandles.push(handle)

  const iterable: AsyncIterable<unknown> = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<unknown>> {
          if (errored) { const e = errored; errored = null; return Promise.reject(e) }
          if (queue.length) return Promise.resolve({ value: queue.shift(), done: false })
          if (done) return Promise.resolve({ value: undefined, done: true })
          return new Promise((r) => { waiter = r })
        },
        return(): Promise<IteratorResult<unknown>> {
          done = true
          return Promise.resolve({ value: undefined, done: true })
        },
      }
    },
  }
  return Object.assign(handle, iterable)
}

// ── The handle the manager sees ──────────────────────────────────────────────
export class FakeTestHandle implements ProviderSessionHandle {
  readonly provider = 'test'
  private isClosed = false
  constructor(
    private readonly q: MockQueryHandle & AsyncIterable<unknown>,
    private readonly input: ReturnType<typeof createPushable<AgentUserMessage>>,
    private readonly abortController: AbortController,
  ) {}
  get messages(): AsyncIterable<AgentMessage> { return this.q as AsyncIterable<AgentMessage> }
  get processExited(): Promise<unknown> { return Promise.resolve() }
  get queueDepth(): number { return this.input.queueDepth }
  get closed(): boolean { return this.isClosed }
  get abortSignal(): AbortSignal { return this.abortController.signal }
  enqueueUserMessage(message: AgentUserMessage): void {
    const projected = projectFileBlocksForProvider(message)
    this.input.push(projected)
    copyConsumedAt(projected, message)
  }
  sendControlMessage(message: AgentUserMessage): void {
    const projected = projectFileBlocksForProvider(message)
    this.input.push(projected)
    copyConsumedAt(projected, message)
  }
  clearQueuedInput(): number { return this.input.clearQueue() }
  drainQueuedInput(): AgentUserMessage[] { return this.input.drainQueue() }
  /** Single-message cancellation: drain, take the named host uuid, and push
   *  the rest back in order (the manager must be the only consumer at this
   *  instant — the fake pump reads through the same pushable iterator). */
  withdrawQueuedInput(uuid: string): AgentUserMessage | null {
    const items = this.input.drainQueue()
    const idx = items.findIndex((m) => m.uuid === uuid)
    if (idx < 0) {
      for (const m of items) this.input.push(m)
      return null
    }
    const [withdrawn] = items.splice(idx, 1)
    for (const m of items) this.input.push(m)
    return withdrawn
  }
  // Minimal mid-run steering double: a bounded supplement queue the manager
  // contract tests drive. The real CLI version gate / SupplementSession is gone
  // with the claude provider; native steering lives in the native core.
  private supplements: Array<{ uuid: string; text: string }> = []
  private admissionOpen = false
  enqueueSupplement(entry: { uuid: string; text: string }): boolean {
    if (!this.admissionOpen) return false
    this.supplements.push(entry)
    return true
  }
  drainSupplements(): Array<{ uuid: string }> { return this.supplements.splice(0).map(({ uuid }) => ({ uuid })) }
  noteTurnSettled(): void { this.admissionOpen = false }
  get steeringActive(): boolean { return true }
  abort(): void { this.input.detachWaiter(); this.abortController.abort() }
  destroy(): void {
    if (this.isClosed) return
    this.isClosed = true
    this.input.end()
    this.abortController.abort()
    try { this.q.close() } catch { /* already closed */ }
  }
  async interrupt(opts?: { cancelQueued?: boolean }): Promise<ProviderInterruptReceipt | void> {
    const receipt = await this.q.interrupt(opts) as { cancelled?: string[] } | undefined
    if (receipt?.cancelled?.length) return { cancelledQueued: receipt.cancelled }
  }
  backgroundTasks(toolUseId?: string): Promise<boolean> { return this.q.backgroundTasks(toolUseId) }
  stopTask(taskId: string): Promise<void> { return this.q.stopTask(taskId) }
  setMaxThinkingTokens(tokens: number | null, display?: 'summarized' | 'omitted' | 'highlights' | null): Promise<void> { return this.q.setMaxThinkingTokens(tokens, display) }
  setModel(model?: string): Promise<void> { return this.q.setModel(model) }
  setPermissionMode(mode: string): Promise<void> { return this.q.setPermissionMode(mode) }
  setPlanMode(active: boolean): Promise<void> { return this.q.setPlanMode(active) }
  applyFlagSettings(settings: Record<string, unknown>): Promise<void> { return this.q.applyFlagSettings(settings) }
  supportedModels(): Promise<unknown> { return this.q.supportedModels() }
  supportedCommands(): Promise<unknown> { return this.q.supportedCommands() }
  supportedAgents(): Promise<unknown> { return this.q.supportedAgents() }
  mcpServerStatus(): Promise<unknown> { return this.q.mcpServerStatus() }
  readMcpResource(serverName: string, uri: string): Promise<unknown> { return this.q.readMcpResource(serverName, uri) }
  reconnectMcpServer(name: string): Promise<void> { return this.q.reconnectMcpServer(name) }
  toggleMcpServer(name: string, enabled: boolean): Promise<void> { return this.q.toggleMcpServer(name, enabled) }
  setMcpServers(servers: Record<string, unknown>): Promise<unknown> { return this.q.setMcpServers(servers) }
  setMcpPermissionModeOverride(serverName: string, mode: 'default' | 'auto' | null): Promise<{ warning?: string }> { return this.q.setMcpPermissionModeOverride(serverName, mode) }
  reloadPlugins(): Promise<unknown> { return this.q.reloadPlugins() }
  reloadSkills(): Promise<unknown> { return this.q.reloadSkills() }
  getContextUsage(opts?: { detail?: 'summary' | 'full' }): Promise<unknown> { return this.q.getContextUsage(opts) }
  generateTitle(description: string): Promise<unknown> { return this.q.generateSessionTitle(description, { persist: true }) }
  readFile(path: string, options?: { maxBytes?: number; encoding?: 'utf-8' | 'base64' }): Promise<unknown> { return this.q.readFile(path, options) }
  seedReadState(path: string, mtime: number): Promise<void> { return this.q.seedReadState(path, mtime) }
  getUsage(): Promise<unknown> { return this.q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() }
}

// ── The provider ─────────────────────────────────────────────────────────────
const CAPABILITIES: ProviderCapabilities = {
  supportsFineGrainedPermissions: true,
  supportsMcp: true,
  supportsModelSwitch: true,
  supportsInterrupt: true,
  supportsResume: true,
  supportsFork: true,
  supportsPlugins: true,
  supportsPluginSkills: true,
  supportsFastMode: true,
  supportsEffortLevel: true,
  supportsThinkingControl: true,
  supportsCommands: true,
  supportsAgents: true,
  supportsContextUsage: true,
  supportsUsage: true,
  supportsSessionTitle: true,
  supportsTaskControl: true,
  supportsStructuredOutput: true,
  supportsReadFile: true,
  supportsSubagentTranscripts: true,
  supportsTaskOutputStream: false,
  supportsSteering: true,
  supportsHooks: true,
  supportsMemory: true,
  tasksSurviveRestart: true,
  interleavedSubagentHistory: false,
  hostDrivenAutoCompact: false,
  persistentAttachmentRefs: false,
  hostAutoMemoryStore: false,
}

export interface FakeTestProviderOptions {
  mpStore?: MpStore
  agentStore?: AgentDefinitionStore
}

export class FakeTestProvider implements AgentProvider {
  readonly name = 'test'
  readonly capabilities = CAPABILITIES
  readonly subagentTranscripts = {
    listSubagents: (ref: ProviderSessionRef): Promise<string[]> => fakeSdkMocks.listSubagents(ref.id, { dir: ref.cwd }),
    readTranscript: (ref: ProviderSessionRef, agentId: string): Promise<unknown[]> => readSubagentTranscript(ref.id, agentId),
  }
  constructor(private readonly opts: FakeTestProviderOptions = {}) {}

  createSession(opts: CreateSessionOptions): ProviderSessionHandle {
    // Record the spawn options the manager passed (passthrough) plus the
    // derived SDK payload it hands via providerExtras.sdkOptions (systemPrompt /
    // settings / toolProfile / additionalDirectories) and the derived fields the
    // contract tests assert. Claude-specific subprocess plumbing (env tiers /
    // updater / plugin-delivery / steering version gate) is gone.
    const extras = (opts as { providerExtras?: { sdkOptions?: Record<string, unknown> } }).providerExtras?.sdkOptions
    const options: Record<string, unknown> = { ...opts, ...(extras ?? {}) }
    // App-level fields the provider consumes rather than forwarding to the SDK
    // payload (the real claude provider resolved enabledPlugins into plugins and
    // never leaked the string[] into Options).
    delete options.enabledPlugins
    delete options.providerExtras
    delete options.memory
    const requestedMode = opts.permissionMode
    options.permissionMode = requestedMode && isSdkForwardedMode(requestedMode as never) ? requestedMode : 'default'
    if (!opts.resume || opts.forkSession) options.sessionId = opts.id
    if (opts.includePartialMessages === undefined) options.includePartialMessages = true
    if (this.opts.mpStore) {
      const enabledPaths = opts.enabledPlugins !== undefined
        ? this.opts.mpStore.getEnabledPluginAbsolutePathsFor(opts.enabledPlugins)
        : this.opts.mpStore.getEnabledPluginAbsolutePaths()
      if (enabledPaths.length > 0) {
        options.plugins = enabledPaths.map((path) => ({ type: 'local' as const, path }))
      }
    }
    const input = createPushable<AgentUserMessage>(
      'input-' + opts.id.slice(0, 8),
      64,
      (m) => { opts.onUserMessageConsumed?.(m) },
    )
    const abortController = new AbortController()
    options.abortController = abortController
    const q = createMockQuery(input.iterable as AsyncIterable<unknown>, options)
    // The auto-memory intent is an app-level create-body field the provider
    // re-applies post-spawn through the flag-settings layer (spawn-time values
    // are never null — nulls only arrive via the live route).
    if (opts.memory) void q.applyFlagSettings({ ...opts.memory })
    return new FakeTestHandle(q, input, abortController)
  }

  async getSessionInfo(id: string, opts?: { dir?: string }): Promise<ResumableSession | undefined> {
    const info = await fakeSdkMocks.getSessionInfo(id, opts?.dir ? { dir: opts.dir } : undefined) as Record<string, unknown> | undefined
    return info ? this.toResumable(info) : undefined
  }

  async listResumable(opts?: ListResumableOptions): Promise<ResumableSession[]> {
    const raw = await fakeSdkMocks.listSessions(opts?.dir ? { dir: opts.dir } : undefined) as Array<Record<string, unknown>>
    const out: ResumableSession[] = new Array(raw.length)
    const CHUNK = 16
    for (let start = 0; start < raw.length; start += CHUNK) {
      const chunk = raw.slice(start, start + CHUNK)
      await Promise.all(chunk.map(async (session, j) => {
        const lastPrompt = await readLastUserPrompt(session.sessionId as string)
        const resumable = this.toResumable(session)
        out[start + j] = {
          ...resumable,
          lastPrompt: lastPrompt !== undefined && lastPrompt !== condensePromptPreview(resumable.firstPrompt ?? '') ? lastPrompt : undefined,
        }
      }))
    }
    return out
  }

  readHistoryPage(id: string, opts: { before?: number; beforeUuid?: string; limit: number; afterUuid?: string }): Promise<HistoryPage> {
    return jsonlPageCache.readPage(id, opts)
  }
  readHistoryEntries(id: string, opts: { afterUuid?: string }): Promise<HistoryEntry[]> {
    return readHistoryEntries(id, opts)
  }
  readHistoryForReconcile(id: string, opts: { afterUuid?: string }): Promise<HistoryReadResult> {
    return readHistorySnapshot(id, opts)
  }
  async hasTranscript(meta: SessionMeta): Promise<boolean> {
    const info = await fakeSdkMocks.getSessionInfo(meta.id)
    return !!info
  }
  async renameSession(sessionId: string, title: string, opts?: { dir?: string }): Promise<void> {
    await fakeSdkMocks.renameSession(sessionId, title, opts?.dir ? { dir: opts.dir } : undefined)
  }

  private toResumable(info: Record<string, unknown>): ResumableSession {
    const firstPrompt = info.firstPrompt === undefined ? undefined : stripHandles(info.firstPrompt as string) || undefined
    return {
      provider: this.name,
      sessionId: info.sessionId as string,
      title: info.customTitle as string | undefined,
      firstPrompt,
      customTitle: info.customTitle as string | undefined,
      cwd: info.cwd as string | undefined,
      createdAt: info.createdAt as number | undefined,
      lastModified: (info.lastModified as number | undefined) ?? 0,
      gitBranch: info.gitBranch as string | undefined,
      known: false,
      running: false,
      terminated: false,
    }
  }
}